import type { ethers } from 'ethers';
import { TreasuryTransactions, TokenOperations } from './database/service';
import {
  prepareAwardTransactionRecovery,
  recoverAwardOperation,
  AwardTransactionReplayRequest,
} from './awardExecutor';
import { replaySavedAwardTransaction } from './transactionReliability';
import type { ReplaySavedAwardTransactionResult } from './transactionReliability';
import type { NormalisedSession } from './types';

/** Keep one restart pass bounded even when a queue contains a large backlog. */
export const DEFAULT_AWARD_RECOVERY_LIMIT = 10;
export const MAX_AWARD_RECOVERY_LIMIT = 50;
/** Recheck after the lease's initial grace window without creating a tight loop. */
export const DEFAULT_AWARD_RECOVERY_INTERVAL_MS = 30_000;

export interface AwardRecoveryTreasuryTransactions {
  claimDueAwardRecoveries(limit: number): Promise<string[]>;
  completeAwardRecovery(operationKey: string): Promise<void>;
  replaySavedAwardTransaction(request: AwardTransactionReplayRequest): Promise<ReplaySavedAwardTransactionResult>;
}

export type AwardRecoverySettlement = (session: NormalisedSession) => Promise<unknown>;

export interface AwardRecoveryPassOptions {
  treasurySigner: ethers.Signer;
  settleReservationFromCdr: AwardRecoverySettlement;
  limit?: number;
  treasuryTransactions?: AwardRecoveryTreasuryTransactions;
}

export interface AwardRecoveryWorkerOptions extends AwardRecoveryPassOptions {
  intervalMs?: number;
}

export interface AwardRecoveryPassResult {
  claimed: number;
  completed: number;
  pending: number;
  skipped: number;
}

function enabled(): boolean {
  return process.env.ENABLE_AWARD_TRANSACTION_RECOVERY?.trim().toLowerCase() === 'true';
}

function boundedLimit(value: number | undefined): number {
  if (!Number.isSafeInteger(value) || !value || value < 1) return DEFAULT_AWARD_RECOVERY_LIMIT;
  return Math.min(value, MAX_AWARD_RECOVERY_LIMIT);
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

/** A null result is the documented no-reservation match; terminal rows are final. */
export function isFinalAwardReservationSettlement(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  const record = asRecord(value);
  const status = record?.status;
  if (status === 'released') return true;
  // A positive settlement is terminal only after the signed spend receipt is
  // present.  A settled reservation without it must remain retryable so a
  // restart can re-enter receipt recovery.
  return status === 'settled'
    && Boolean(record?.spendReceipt && typeof record.spendReceipt === 'object');
}

function projected(result: { success: boolean; operationStatus?: string }): boolean {
  return result.success && result.operationStatus === 'projected';
}

function recoveryTreasury(): AwardRecoveryTreasuryTransactions {
  // Queue/lease state lives with the settlement service; exact signed-byte
  // replay deliberately lives in transactionReliability and is composed here
  // without exposing encrypted payload columns to the worker.
  return {
    claimDueAwardRecoveries: (limit: number) => TreasuryTransactions.claimDueAwardRecoveries(limit),
    completeAwardRecovery: (operationKey: string) => TreasuryTransactions.completeAwardRecovery(operationKey),
    replaySavedAwardTransaction,
  };
}

async function recoverOne(
  operationKey: string,
  options: Required<Pick<AwardRecoveryPassOptions, 'treasurySigner' | 'settleReservationFromCdr'>>
    & { treasuryTransactions: AwardRecoveryTreasuryTransactions },
): Promise<'completed' | 'pending' | 'skipped'> {
  let result;
  try {
    // A read-only evidence/projection pass comes first.  This handles a
    // process that projected the award before it lost the caller's CDR and
    // avoids rebroadcasting a transaction whose receipt is already visible.
    result = await recoverAwardOperation(operationKey, options.treasurySigner, {
      requireFreshEvidence: true,
      triggerManagedApproval: true,
    });
  } catch {
    return 'pending';
  }

  let context;
  if (!projected(result)) {
    try {
      context = await prepareAwardTransactionRecovery(operationKey, options.treasurySigner);
    } catch {
      return 'pending';
    }

    // No saved hash means no exact signed transaction can be replayed.  The
    // lease stays due for later reconciliation; this worker never creates a
    // replacement award from a new CDR or current policy.
    if (!context.replay) return 'pending';

    try {
      await options.treasuryTransactions.replaySavedAwardTransaction(context.replay);
    } catch {
      return 'pending';
    }

    try {
      result = await recoverAwardOperation(operationKey, options.treasurySigner, {
        requireFreshEvidence: true,
        triggerManagedApproval: true,
      });
    } catch {
      return 'pending';
    }
  }

  if (!projected(result)) return 'pending';

  if (!context) {
    try {
      context = await prepareAwardTransactionRecovery(operationKey, options.treasurySigner);
    } catch {
      // Old operations without the new immutable CDR snapshot remain
      // supported by the existing admin/read-only paths but cannot safely
      // settle a reservation without the original session context.
      return 'pending';
    }
  }

  let reservationSettlement: unknown;
  try {
    reservationSettlement = await options.settleReservationFromCdr(context.normalised);
  } catch {
    // Includes cross-provider, expired, inconsistent, receipt-pending and
    // other review states.  Do not hide them by completing the recovery job.
    return 'pending';
  }
  if (!isFinalAwardReservationSettlement(reservationSettlement)) return 'pending';

  try {
    await options.treasuryTransactions.completeAwardRecovery(operationKey);
  } catch {
    // The settlement is already idempotently final.  Leaving the recovery
    // lease due is safe; the next pass will only replay the saved operation
    // and re-enter the same reservation terminal-state check.
    return 'pending';
  }
  return 'completed';
}

let activePass: Promise<AwardRecoveryPassResult> | undefined;

/**
 * Run one bounded, non-overlapping recovery pass.  The queue claim is owned
 * by TreasuryTransactions so separate application processes cannot claim the
 * same due work; this in-process guard also prevents overlapping startup/test
 * invocations in one process.
 */
export function runAwardTransactionRecoveryPass(options: AwardRecoveryPassOptions): Promise<AwardRecoveryPassResult> {
  if (!enabled()) {
    return Promise.resolve({ claimed: 0, completed: 0, pending: 0, skipped: 0 });
  }
  if (activePass) return activePass;

  const treasuryTransactions = options.treasuryTransactions || recoveryTreasury();
  const limit = boundedLimit(options.limit);
  const pass = (async (): Promise<AwardRecoveryPassResult> => {
    const keys = await treasuryTransactions.claimDueAwardRecoveries(limit);
    const uniqueKeys = [...new Set(keys.filter(key => typeof key === 'string' && key.trim()).map(key => key.trim()))].slice(0, limit);
    const counts: AwardRecoveryPassResult = { claimed: uniqueKeys.length, completed: 0, pending: 0, skipped: 0 };
    for (const operationKey of uniqueKeys) {
      let operation;
      try {
        operation = await TokenOperations.findByKey(operationKey);
      } catch {
        counts.pending += 1;
        continue;
      }
      if (!operation || (operation.operation_type && operation.operation_type !== 'award')) {
        counts.skipped += 1;
        continue;
      }
      const outcome = await recoverOne(operationKey, {
        treasurySigner: options.treasurySigner,
        settleReservationFromCdr: options.settleReservationFromCdr,
        treasuryTransactions,
      });
      counts[outcome] += 1;
    }
    return counts;
  })();
  activePass = pass;
  void pass.then(
    () => { if (activePass === pass) activePass = undefined; },
    () => { if (activePass === pass) activePass = undefined; },
  );
  return pass;
}

/**
 * Start the opt-in worker after the HTTP server is listening.  The immediate
 * pass catches older due rows; the bounded interval catches rows saved during
 * the initial lease grace window.  The returned disposer is owned by the HTTP
 * server lifecycle so tests and shutdowns cannot leave a timer behind.
 */
export function startAwardTransactionRecovery(options: AwardRecoveryWorkerOptions): () => void {
  if (!enabled()) return () => undefined;
  const configuredInterval = options.intervalMs;
  const intervalMs = Number.isFinite(configuredInterval) && (configuredInterval || 0) >= 1_000
    ? Math.floor(configuredInterval as number)
    : DEFAULT_AWARD_RECOVERY_INTERVAL_MS;
  let stopped = false;
  const run = () => {
    if (stopped) return;
    void runAwardTransactionRecoveryPass(options).catch(() => {
      // Recovery diagnostics must not expose provider errors, signed data or
      // credentials.  The durable lease remains due for the next pass.
      console.error('Award transaction recovery pass failed');
    });
  };
  run();
  const timer = setInterval(run, intervalMs);
  // Keep a worker from preventing a clean CLI/test shutdown.  The HTTP server
  // remains an active event-loop handle in production.
  timer.unref?.();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}

/** Complete a normal caller path only after reservation settlement is final. */
export async function completeAwardRecoveryAfterSettlement(
  operationKey: string,
  reservationSettlement: unknown,
  treasuryTransactions: AwardRecoveryTreasuryTransactions = recoveryTreasury(),
): Promise<boolean> {
  if (!enabled() || !isFinalAwardReservationSettlement(reservationSettlement)) return false;
  try {
    await treasuryTransactions.completeAwardRecovery(operationKey);
    return true;
  } catch {
    console.error('Award recovery completion could not be recorded');
    return false;
  }
}
