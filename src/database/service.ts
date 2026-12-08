import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { getDatabase } from './connection';
import type { Knex } from 'knex';
import {
  DEFAULT_USER_ADDRESS_DERIVATION_SALT,
  deriveManagedWalletAddress,
} from '../user/walletDerivation';
import {
  canonicalTokenAmount,
  requireCanonicalTransactionHash,
  requireUnambiguousTransactionMatch,
  truncateTokenAmount,
} from './tokenOperation';
import type {
  PreparedTransactionContext,
  PreparedTreasuryTransaction,
  TransactionDiagnostic,
} from '../types';
import { TREASURY_TRANSACTION_LEASES_TABLE } from './tokenOperationSchema';

/**
 * Database service for managing application data
 * Mirrors blockchain state for API queries
 */

export interface UserRecord {
  id: string;
  uid: string;
  wallet_address: string;
  wallet_name?: string | null;
  is_active?: boolean;
  created_at: Date;
  updated_at: Date;
}

export interface AwardRecord {
  id: string;
  user_id: string;
  session_id: string;
  provider_id: string;
  dedup_key: string;
  amount: string; // Decimal as string
  cdr_data: string | null;
  tx_hash: string;
  awarded_at: Date;
  award_type?: string; // 'OFF_PEAK_CHARGING' | 'V2G_DISCHARGE'
  is_off_peak?: boolean; // Whether awarded during off-peak hours
  country_code?: string; // Country code derived from EVSEID
  local_time?: string; // Local time in HH:MM format
  status?: string;
  error_message?: string | null;
  confirmed_at?: Date | null;
  created_at: Date;
}

export interface BalanceRecord {
  id: string;
  user_id: string;
  wallet_address: string;
  balance: string; // Decimal as string
  total_awarded: string;
  total_spent: string;
  last_synced: Date;
  created_at: Date;
  updated_at: Date;
}

export interface SpendRecord {
  id: string;
  user_id: string;
  wallet_address: string;
  amount: string;
  tx_hash: string;
  session_id?: string;
  status?: string;
  error_message?: string | null;
  confirmed_at?: Date | null;
  created_at: Date;
}

export interface SpendReceiptRecord {
  id: string;
  receipt_id: string;
  uid: string;
  wallet_address: string;
  amount: string;
  session_id?: string | null;
  provider_id?: string | null;
  status: string;
  token_tx_hash: string;
  token_contract_address: string;
  chain_id: number;
  signer_address: string;
  canonical_payload: string;
  signature: string;
  issued_at: Date;
  created_at: Date;
  updated_at: Date;
}

export interface SpendReservationRecord {
  id: string;
  uid: string;
  wallet_address: string;
  session_id: string;
  provider_id: string;
  reserved_amount: string;
  settled_amount?: string | null;
  released_amount?: string | null;
  delivered_kwh?: string | null;
  settlement_context?: SettlementContextRecord | null;
  status: 'reserved' | 'settling' | 'settled' | 'released';
  tx_hash?: string | null;
  error_message?: string | null;
  authorization_tx_hash?: string | null;
  authorization_amount?: string | null;
  reserved_at: Date;
  settled_at?: Date | null;
  updated_at: Date;
}

/**
 * Versioned settlement evidence. Version 2 is written atomically with a
 * fresh reservation claim; older rows intentionally remain distinguishable so
 * a historical `settling` row cannot be resumed without a spend operation.
 */
export interface SettlementContextRecord {
  version?: number;
  marker?: string;
  reservationId?: string;
  uid?: string;
  walletAddress?: string;
  sessionId?: string;
  providerId?: string;
  reservedAmount?: string;
  deliveredKwh: string;
  normalizedThreeDecimal: string;
  sourcePrecision: number;
}

export type TokenOperationType = 'award' | 'spend';
export type TokenOperationStatus =
  | 'submitting'
  | 'submitted'
  | 'confirmed'
  | 'projected'
  | 'unknown'
  | 'failed';

/** Evidence classification used when deciding whether a wallet hold can be released. */
export type TokenMovementOutcome = 'unknown' | 'confirmed' | 'no_movement' | 'review';

/**
 * A distinct CDR key attempted to claim an already-owned physical charging
 * session. This is a review condition, never an automatic duplicate success
 * or reversal: the original operation may already have moved tokens.
 */
export class AwardChargingSessionCollisionError extends Error {
  readonly code = 'AWARD_CHARGING_SESSION_COLLISION_REVIEW' as const;
  readonly existingOperationKey: string;

  constructor(existingOperationKey: string) {
    super(
      'AWARD_CHARGING_SESSION_COLLISION_REVIEW: another CDR key already owns this provider charging session; operator review is required and no replacement award was submitted',
    );
    this.name = 'AwardChargingSessionCollisionError';
    this.existingOperationKey = existingOperationKey;
  }
}

export function isAwardChargingSessionCollisionError(error: unknown): error is AwardChargingSessionCollisionError {
  return error instanceof AwardChargingSessionCollisionError
    || (Boolean(error) && typeof error === 'object' && (error as { code?: unknown }).code === 'AWARD_CHARGING_SESSION_COLLISION_REVIEW');
}

/**
 * Durable claim for a token movement.  The operation row is written before
 * the chain call and retains the chain hash once one is available.  This is
 * deliberately separate from awards/spends: those tables are projections and
 * may be rebuilt after a database or receipt failure without moving tokens a
 * second time.
 */
export interface TokenOperationRecord {
  id: string;
  operation_key: string;
  operation_type: TokenOperationType;
  legacy_key?: string | null;
  request_fingerprint: string;
  uid: string;
  wallet_address: string;
  amount: string;
  session_id?: string | null;
  provider_id?: string | null;
  /** Explicit physical session provenance; NULL for historical/unbound claims. */
  charging_session_id?: string | null;
  reservation_id?: string | null;
  intent_context?: Record<string, unknown> | null;
  status: TokenOperationStatus;
  movement_outcome?: TokenMovementOutcome;
  tx_hash?: string | null;
  tx_nonce?: number | string | null;
  tx_context?: PreparedTransactionContext | null;
  diagnostic_context?: TransactionDiagnostic | null;
  error_message?: string | null;
  submitted_at?: Date | null;
  confirmed_at?: Date | null;
  projected_at?: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface TokenOperationClaim {
  operation: TokenOperationRecord;
  acquired: boolean;
  legacyRecord?: AwardRecord;
}

export interface AuditLogRecord {
  id: string;
  event_type: string;
  actor_type: string;
  actor_id?: string | null;
  target_type?: string | null;
  target_id?: string | null;
  status: string;
  metadata: Record<string, unknown>;
  created_at: Date;
}

export interface ReconciliationReportRecord {
  id: string;
  status: string;
  checked_count: number;
  matched_count: number;
  mismatch_count: number;
  items: Record<string, unknown>[];
  metadata: Record<string, unknown>;
  created_at: Date;
}

export interface LinkedWalletAddressRecord {
  id: string;
  uid: string;
  wallet_address: string;
  wallet_name?: string | null;
  created_at: Date;
  updated_at: Date;
}

const LINKED_WALLET_TABLE = 'linked_wallet_links';
const MAX_LINKED_WALLETS_PER_UID = 5;

function managedWalletAddressForUid(uid: string): string {
  return deriveManagedWalletAddress(
    uid,
    process.env.USER_ADDRESS_DERIVATION_SALT || DEFAULT_USER_ADDRESS_DERIVATION_SALT,
  );
}

async function hasActivityInTransaction(trx: Knex.Transaction, userId: string): Promise<boolean> {
  const [award, spend, balance] = await Promise.all([
    trx('awards').where({ user_id: userId }).first(),
    trx('spends').where({ user_id: userId }).first(),
    // A balance row is durable projection/history state even when its current
    // balance is zero. Deleting the user would cascade that row and erase its
    // cumulative awarded/spent totals.
    trx('balances').where({ user_id: userId }).first(),
  ]);
  return Boolean(award || spend || balance);
}

/**
 * Make the deterministic managed wallet the only active row for a UID.
 * Historical external rows remain available for projections and reporting,
 * but are never eligible for automatic replacement after unlink/delete.
 */
async function ensureManagedWalletInTransaction(trx: Knex.Transaction, uid: string): Promise<UserRecord> {
  const managedWalletAddress = managedWalletAddressForUid(uid);
  await trx('users').where({ uid }).update({ is_active: false });

  const existing = await trx('users')
    .where({ uid })
    .whereRaw('lower(wallet_address) = lower(?)', [managedWalletAddress])
    .first() as UserRecord | undefined;
  if (existing) {
    const [activated] = await trx('users')
      .where({ id: existing.id })
      .update({ is_active: true, updated_at: trx.fn.now() })
      .returning('*');
    return activated as UserRecord;
  }

  const [created] = await trx('users')
    .insert({
      uid,
      wallet_address: managedWalletAddress,
      wallet_name: null,
      is_active: true,
    })
    .returning('*');
  return created as UserRecord;
}

async function addLinkedWalletInTransaction(
  trx: Knex.Transaction,
  uid: string,
  walletAddress: string,
  walletName?: string | null,
): Promise<LinkedWalletAddressRecord> {
  const existingForUid = await trx(LINKED_WALLET_TABLE)
    .where({ uid })
    .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
    .first();
  if (existingForUid) return existingForUid as LinkedWalletAddressRecord;

  const existingForOtherUid = await trx(LINKED_WALLET_TABLE)
    .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
    .first();
  if (existingForOtherUid) {
    throw new Error('This wallet address is already linked. Unlink it before linking it again.');
  }

  const count = await trx(LINKED_WALLET_TABLE)
    .where({ uid })
    .count<{ count: string }>({ count: '*' })
    .first();
  if (Number(count?.count || 0) >= MAX_LINKED_WALLETS_PER_UID) {
    throw new Error(`A maximum of ${MAX_LINKED_WALLETS_PER_UID} wallet addresses can be linked`);
  }

  const [record] = await trx(LINKED_WALLET_TABLE)
    .insert({ uid, wallet_address: walletAddress, wallet_name: walletName || null })
    .returning('*');
  return record as LinkedWalletAddressRecord;
}

function decimalUnits(value: unknown): bigint {
  const text = String(value ?? '0').trim();
  if (!/^\d+(?:\.\d+)?$/.test(text)) throw new Error('INVALID_DECIMAL_AMOUNT');
  const [whole, fraction = ''] = text.split('.');
  if (fraction.length > 2) throw new Error('UNSUPPORTED_TOKEN_PRECISION');
  return BigInt(whole) * 100n + BigInt((fraction + '00').slice(0, 2));
}

export type TreasuryTransactionTargetType = 'token_operation' | 'approval_funding' | 'standalone';

/**
 * Ordinary-award recovery is deliberately opt-in.  The flag is read at the
 * point of capture/claim so a process restart cannot accidentally inherit a
 * stale module-level decision.
 */
export const AWARD_TRANSACTION_RECOVERY_FLAG = 'ENABLE_AWARD_TRANSACTION_RECOVERY';
export const AWARD_RECOVERY_ENCRYPTION_KEYS_ENV = 'AWARD_RECOVERY_ENCRYPTION_KEYS';
export const AWARD_RECOVERY_ACTIVE_KEY_ID_ENV = 'AWARD_RECOVERY_ACTIVE_KEY_ID';
export const AWARD_RECOVERY_INITIAL_GRACE_MS = 30 * 1_000;
export const AWARD_RECOVERY_LEASE_MS = 5 * 60 * 1_000;
export const AWARD_RECOVERY_RETRY_MS = 5 * 60 * 1_000;

const AWARD_RECOVERY_AAD = Buffer.from('neverflat-award-recovery:v1', 'utf8');
const AWARD_RECOVERY_KEY_BYTES = 32;

export interface EncryptedAwardRecoveryPayload {
  keyId: string;
  iv: string;
  authTag: string;
  ciphertext: string;
}

export interface AwardRecoveryLeaseRecord {
  lease: TreasuryTransactionLeaseRecord;
  recoveryKeyId?: string | null;
  recoveryIv?: string | null;
  recoveryAuthTag?: string | null;
  recoveryCiphertext?: string | null;
  recoveryNextAt?: Date | string | null;
  recoveryLeaseUntil?: Date | string | null;
  recoveryCompletedAt?: Date | string | null;
  recoveryAttempts?: number | string | null;
  operation?: TokenOperationRecord;
}

export type AwardRecoveryReadinessStatus = 'available' | 'unavailable';
export type AwardRecoveryTreasuryStatus = 'clear' | 'waiting' | 'blocked' | 'unknown';

export interface AwardRecoveryReadinessSnapshot {
  status: AwardRecoveryReadinessStatus;
  pendingCount: number | null;
  oldestPendingAt: string | null;
  treasury: AwardRecoveryTreasuryStatus;
  lastCheckedAt: string | null;
}

export interface AwardRecoveryReadinessRequest {
  chainId: string | number;
  signerAddress: string;
  getPendingNonce: () => Promise<number>;
}

export function isAwardTransactionRecoveryCaptureEnabled(): boolean {
  return process.env[AWARD_TRANSACTION_RECOVERY_FLAG]?.trim().toLowerCase() === 'true';
}

function strictBase64(value: unknown, expectedBytes: number): Buffer | undefined {
  if (typeof value !== 'string' || !value || !/^[A-Za-z0-9+/]+={0,2}$/.test(value)) return undefined;
  let decoded: Buffer;
  try {
    decoded = Buffer.from(value, 'base64');
  } catch {
    return undefined;
  }
  if (decoded.length !== expectedBytes) return undefined;
  const canonical = decoded.toString('base64').replace(/=+$/, '');
  return canonical === value.replace(/=+$/, '') ? decoded : undefined;
}

function awardRecoveryKeyring(): Map<string, Buffer> {
  const configured = process.env[AWARD_RECOVERY_ENCRYPTION_KEYS_ENV]?.trim();
  if (!configured) throw new Error('AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID');
  let parsed: unknown;
  try {
    parsed = JSON.parse(configured);
  } catch {
    throw new Error('AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID');
  }
  const keyring = new Map<string, Buffer>();
  for (const [keyId, encoded] of Object.entries(parsed as Record<string, unknown>)) {
    if (!/^[A-Za-z0-9_.:-]{1,120}$/.test(keyId)) {
      throw new Error('AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID');
    }
    const key = strictBase64(encoded, AWARD_RECOVERY_KEY_BYTES);
    if (!key) throw new Error('AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID');
    keyring.set(keyId, key);
  }
  if (keyring.size === 0) throw new Error('AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID');
  return keyring;
}

function activeAwardRecoveryKey(): { keyId: string; key: Buffer } {
  const keyId = process.env[AWARD_RECOVERY_ACTIVE_KEY_ID_ENV]?.trim();
  if (!keyId || !/^[A-Za-z0-9_.:-]{1,120}$/.test(keyId)) {
    throw new Error('AWARD_RECOVERY_ACTIVE_KEY_INVALID');
  }
  const key = awardRecoveryKeyring().get(keyId);
  if (!key) throw new Error('AWARD_RECOVERY_ACTIVE_KEY_UNAVAILABLE');
  return { keyId, key };
}

/**
 * Validate the complete configured recovery keyring without returning key
 * material.  The rollout preflight uses this exact parser before migrations;
 * encryption continues to call the same active-key resolver below.
 */
export function validateAwardTransactionRecoveryConfiguration(): void {
  activeAwardRecoveryKey();
}

/** Encrypt signed bytes without ever including them in diagnostics/results. */
export function encryptAwardRecoveryTransaction(rawTransaction: string): EncryptedAwardRecoveryPayload {
  if (typeof rawTransaction !== 'string'
    || !/^0x[0-9a-fA-F]+$/.test(rawTransaction)
    || rawTransaction.length % 2 !== 0) {
    throw new Error('AWARD_RECOVERY_SIGNED_BYTES_INVALID');
  }
  const { keyId, key } = activeAwardRecoveryKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(AWARD_RECOVERY_AAD);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(rawTransaction.slice(2), 'hex')),
    cipher.final(),
  ]);
  return {
    keyId,
    iv: iv.toString('base64'),
    authTag: cipher.getAuthTag().toString('base64'),
    ciphertext: ciphertext.toString('base64'),
  };
}

/** Decrypt only for the exact replay path; callers must validate the result. */
export function decryptAwardRecoveryTransaction(payload: {
  keyId?: unknown;
  iv?: unknown;
  authTag?: unknown;
  ciphertext?: unknown;
}): string {
  if (typeof payload.keyId !== 'string' || !/^[A-Za-z0-9_.:-]{1,120}$/.test(payload.keyId)) {
    throw new Error('AWARD_RECOVERY_PAYLOAD_INVALID');
  }
  const key = awardRecoveryKeyring().get(payload.keyId);
  if (!key) throw new Error('AWARD_RECOVERY_KEY_UNAVAILABLE');
  const iv = strictBase64(payload.iv, 12);
  const authTag = strictBase64(payload.authTag, 16);
  if (!iv || !authTag || typeof payload.ciphertext !== 'string') {
    throw new Error('AWARD_RECOVERY_PAYLOAD_INVALID');
  }
  let ciphertext: Buffer;
  try {
    ciphertext = Buffer.from(payload.ciphertext, 'base64');
  } catch {
    throw new Error('AWARD_RECOVERY_PAYLOAD_INVALID');
  }
  if (!ciphertext.length || ciphertext.toString('base64').replace(/=+$/, '')
    !== payload.ciphertext.replace(/=+$/, '')) {
    throw new Error('AWARD_RECOVERY_PAYLOAD_INVALID');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAAD(AWARD_RECOVERY_AAD);
    decipher.setAuthTag(authTag);
    const raw = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('hex');
    return `0x${raw}`;
  } catch {
    throw new Error('AWARD_RECOVERY_PAYLOAD_INVALID');
  }
}

export interface TreasuryTransactionPreparationRequest {
  operationKey: string;
  /** Durable movement row to update; defaults to operationKey. */
  targetOperationKey?: string;
  targetType: TreasuryTransactionTargetType;
  chainId: string | number;
  signerAddress: string;
  to: string;
  data?: string;
  value?: unknown;
  accessList?: unknown;
  getPendingNonce: () => Promise<number>;
  prepare: (nonce: number) => Promise<PreparedTreasuryTransaction>;
}

export class TreasuryTransactionPreparationError extends Error {
  readonly code = 'TREASURY_TRANSACTION_PREPARATION_FAILED' as const;

  constructor(message: string) {
    super(message);
    this.name = 'TreasuryTransactionPreparationError';
  }
}

export const TREASURY_NONCE_LOCK_TIMEOUT_MS = 5_000;
/**
 * A freshly committed prepared lease is still being actively started by
 * another request.  Report that bounded contention as a proven-unsent,
 * retryable result; older prepared/unknown leases remain fail-closed gaps.
 */
export const TREASURY_NONCE_BUSY_WINDOW_MS = 10_000;

export type TreasuryNonceLeaseClassification = 'waiting' | 'blocked';

/** Keep readiness and allocation on the same fresh-prepared/abandoned rule. */
export function classifyTreasuryNonceLease(
  status: string,
  timestamp: Date | string | null | undefined,
  now = Date.now(),
): TreasuryNonceLeaseClassification {
  const leaseAge = timestamp ? now - new Date(timestamp).getTime() : Number.POSITIVE_INFINITY;
  return status === 'prepared'
    && Number.isFinite(leaseAge)
    && leaseAge >= 0
    && leaseAge <= TREASURY_NONCE_BUSY_WINDOW_MS
    ? 'waiting'
    : 'blocked';
}

function normaliseLeaseAccessList(value: unknown): Array<[string, string[]]> {
  if (value === undefined || value === null) return [];
  return (value as unknown[]).map(entry => {
    if (Array.isArray(entry)) {
      return [String(entry[0]).toLowerCase(), (entry[1] as unknown[]).map(key => String(key).toLowerCase())] as [string, string[]];
    }
    const objectEntry = entry as { address?: unknown; storageKeys?: unknown };
    return [
      String(objectEntry.address || '').toLowerCase(),
      Array.isArray(objectEntry.storageKeys) ? objectEntry.storageKeys.map(key => String(key).toLowerCase()) : [],
    ] as [string, string[]];
  });
}

function treasuryIntentMatches(
  existing: TreasuryTransactionLeaseRecord,
  requested: {
    targetOperationKey: string;
    targetType: TreasuryTransactionTargetType;
    chainId: string;
    signerAddress: string;
    to: string;
    data?: string;
    value?: unknown;
    accessList?: unknown;
  },
): boolean {
  const context = existing.tx_context;
  if (existing.target_type !== requested.targetType
    || (existing.target_operation_key || existing.operation_key) !== requested.targetOperationKey
    || existing.chain_id !== requested.chainId
    || existing.signer_address.toLowerCase() !== requested.signerAddress.toLowerCase()) return false;
  if (!context || context.to.toLowerCase() !== requested.to.toLowerCase()) return false;
  if ((context.data || '0x').toLowerCase() !== (requested.data || '0x').toLowerCase()) return false;
  try {
    if (BigInt(context.value || '0') !== BigInt(String(requested.value === undefined ? 0 : requested.value))) return false;
  } catch {
    return false;
  }
  return JSON.stringify(normaliseLeaseAccessList(context.accessList))
    === JSON.stringify(normaliseLeaseAccessList(requested.accessList));
}

/**
 * Update an approval funding parent only while the lease is the parent's
 * current funding attempt. A terminal lease callback can arrive after a
 * later top-up has replaced the parent's hash, so both the attempt key and
 * hash are required. A funded parent is retained as proven evidence.
 */
async function updateApprovalFundingParent(
  trx: Knex.Transaction,
  lease: TreasuryTransactionLeaseRecord,
  status: 'unknown' | 'failed',
  diagnostic: TransactionDiagnostic,
  errorMessage: string,
): Promise<void> {
  if (lease.target_type !== 'approval_funding') return;
  const targetKey = lease.target_operation_key || lease.operation_key;
  const current = await trx('approval_preparations')
    .where({ operation_key: targetKey })
    .forUpdate()
    .first() as ApprovalPreparationRecord | undefined;
  if (!current
    || !['funding', 'unknown'].includes(current.status)
    || !current.funding_attempt_key
    || current.funding_attempt_key !== lease.operation_key
    || !current.funding_tx_hash
    || current.funding_tx_hash.toLowerCase() !== lease.tx_hash.toLowerCase()) return;
  await trx('approval_preparations')
    .where({ operation_key: targetKey, funding_attempt_key: lease.operation_key })
    .whereRaw('lower(funding_tx_hash) = lower(?)', [lease.tx_hash])
    .whereIn('status', ['funding', 'unknown'])
    .update({
      status,
      diagnostic_context: diagnostic,
      error_message: errorMessage.slice(0, 500),
      updated_at: trx.fn.now(),
    });
}

type InternalTreasuryLeaseRecord = TreasuryTransactionLeaseRecord & {
  award_recovery_key_id?: string | null;
  award_recovery_iv?: string | null;
  award_recovery_auth_tag?: string | null;
  award_recovery_ciphertext?: string | null;
  award_recovery_next_at?: Date | string | null;
  award_recovery_lease_until?: Date | string | null;
  award_recovery_completed_at?: Date | string | null;
  award_recovery_attempts?: number | string | null;
};

function publicTreasuryLease(record: InternalTreasuryLeaseRecord): TreasuryTransactionLeaseRecord {
  return {
    id: record.id,
    operation_key: record.operation_key,
    target_operation_key: record.target_operation_key,
    target_type: record.target_type,
    chain_id: record.chain_id,
    signer_address: record.signer_address,
    nonce: record.nonce,
    tx_hash: record.tx_hash,
    tx_context: record.tx_context,
    status: record.status,
    diagnostic_context: record.diagnostic_context,
    error_message: record.error_message,
    created_at: record.created_at,
    updated_at: record.updated_at,
  };
}

function readinessTimestamp(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const parsed = value instanceof Date ? value : new Date(String(value));
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

function unavailableAwardRecoveryReadiness(
  pendingCount: number | null = null,
  oldestPendingAt: string | null = null,
): AwardRecoveryReadinessSnapshot {
  return {
    status: 'unavailable',
    pendingCount,
    oldestPendingAt,
    treasury: 'unknown',
    lastCheckedAt: null,
  };
}

async function readAwardRecoveryReadiness(
  data: AwardRecoveryReadinessRequest,
): Promise<AwardRecoveryReadinessSnapshot> {
  const db = getDatabase();
  if (!(await db.schema.hasTable('token_operations'))) {
    return unavailableAwardRecoveryReadiness();
  }

  const hasLeaseTable = await db.schema.hasTable(TREASURY_TRANSACTION_LEASES_TABLE);
  const hasRecoveryColumns = hasLeaseTable
    && await db.schema.hasColumn(TREASURY_TRANSACTION_LEASES_TABLE, 'award_recovery_ciphertext')
    && await db.schema.hasColumn(TREASURY_TRANSACTION_LEASES_TABLE, 'award_recovery_completed_at');

  let pendingCount: number;
  let oldestPendingAt: string | null;
  try {
    const pendingQuery = hasRecoveryColumns
      ? await db.raw(
        `select count(distinct o.operation_key)::int as pending_count,
                min(o.created_at) as oldest_pending_at
           from "token_operations" o
           left join "${TREASURY_TRANSACTION_LEASES_TABLE}" l
             on l.target_type = 'token_operation'
            and coalesce(l.target_operation_key, l.operation_key) = o.operation_key
            and l.status in ('prepared', 'submitted', 'unknown')
            and l.award_recovery_ciphertext is not null
            and l.award_recovery_completed_at is null
          where o.operation_type = 'award'
            and (
              o.status in ('submitting', 'submitted', 'confirmed', 'unknown')
              or (o.status = 'projected' and l.operation_key is not null)
            )`,
      )
      : await db.raw(
        `select count(*)::int as pending_count,
                min(o.created_at) as oldest_pending_at
           from "token_operations" o
          where o.operation_type = 'award'
            and o.status in ('submitting', 'submitted', 'confirmed', 'unknown')`,
      );
    const row = pendingQuery.rows?.[0] as { pending_count?: unknown; oldest_pending_at?: unknown } | undefined;
    pendingCount = Number(row?.pending_count || 0);
    oldestPendingAt = readinessTimestamp(row?.oldest_pending_at);
  } catch {
    return unavailableAwardRecoveryReadiness();
  }

  if (!hasLeaseTable) {
    // Historical schemas can still expose the safe ordinary-award count, but
    // cannot classify nonce contention without the shared lease journal.
    return {
      status: 'available',
      pendingCount,
      oldestPendingAt,
      treasury: 'unknown',
      lastCheckedAt: null,
    };
  }

  let pendingNonce: number;
  try {
    pendingNonce = Number(await data.getPendingNonce());
  } catch {
    return {
      status: 'available',
      pendingCount,
      oldestPendingAt,
      treasury: 'unknown',
      lastCheckedAt: null,
    };
  }
  if (!Number.isSafeInteger(pendingNonce) || pendingNonce < 0) {
    return {
      status: 'available',
      pendingCount,
      oldestPendingAt,
      treasury: 'unknown',
      lastCheckedAt: null,
    };
  }

  let unresolved: Pick<TreasuryTransactionLeaseRecord, 'nonce' | 'status' | 'created_at' | 'updated_at'> | undefined;
  try {
    unresolved = await db(TREASURY_TRANSACTION_LEASES_TABLE)
      .where({ chain_id: String(data.chainId) })
      .whereRaw('lower(signer_address) = lower(?)', [data.signerAddress])
      .whereIn('status', ['prepared', 'unknown'])
      .where('nonce', '>=', pendingNonce)
      .orderBy('nonce', 'asc')
      .first() as Pick<TreasuryTransactionLeaseRecord, 'nonce' | 'status' | 'created_at' | 'updated_at'> | undefined;
  } catch {
    return {
      status: 'available',
      pendingCount,
      oldestPendingAt,
      treasury: 'unknown',
      lastCheckedAt: null,
    };
  }

  let treasury: AwardRecoveryTreasuryStatus = 'clear';
  if (unresolved) {
    const leaseTimestamp = unresolved.updated_at || unresolved.created_at;
    treasury = classifyTreasuryNonceLease(unresolved.status, leaseTimestamp);
  }

  return {
    status: 'available',
    pendingCount,
    oldestPendingAt,
    treasury,
    lastCheckedAt: new Date().toISOString(),
  };
}

/**
 * Durable nonce coordination shared by award, spend, and treasury gas
 * funding. Signing happens while the chain/signer advisory lock is held.
 * Ordinary-award signed bytes, when explicitly enabled, are encrypted into
 * private recovery columns in the same transaction as this lease; they are
 * never returned in a lease, diagnostic, or public projection.
 */
export const TreasuryTransactions = {
  async findByOperationKey(operationKey: string): Promise<TreasuryTransactionLeaseRecord | undefined> {
    const db = getDatabase();
    const row = await db(TREASURY_TRANSACTION_LEASES_TABLE)
      .where({ operation_key: operationKey })
      .first() as InternalTreasuryLeaseRecord | undefined;
    return row ? publicTreasuryLease(row) : undefined;
  },

  async getAwardRecoveryReadiness(
    data: AwardRecoveryReadinessRequest,
  ): Promise<AwardRecoveryReadinessSnapshot> {
    return readAwardRecoveryReadiness(data);
  },

  /** Internal recovery lookup; encrypted columns never leave this boundary. */
  async getAwardRecoveryForReplay(operationKey: string): Promise<AwardRecoveryLeaseRecord | undefined> {
    const db = getDatabase();
    const lease = await db(TREASURY_TRANSACTION_LEASES_TABLE)
      .where({ operation_key: operationKey })
      .first() as InternalTreasuryLeaseRecord | undefined;
    if (!lease || lease.target_type !== 'token_operation') return undefined;
    const targetKey = lease.target_operation_key || lease.operation_key;
    const operation = await db('token_operations')
      .where({ operation_key: targetKey })
      .first() as TokenOperationRecord | undefined;
    return {
      lease: publicTreasuryLease(lease),
      recoveryKeyId: lease.award_recovery_key_id,
      recoveryIv: lease.award_recovery_iv,
      recoveryAuthTag: lease.award_recovery_auth_tag,
      recoveryCiphertext: lease.award_recovery_ciphertext,
      recoveryNextAt: lease.award_recovery_next_at,
      recoveryLeaseUntil: lease.award_recovery_lease_until,
      recoveryCompletedAt: lease.award_recovery_completed_at,
      recoveryAttempts: lease.award_recovery_attempts,
      operation,
    };
  },

  async prepare(data: TreasuryTransactionPreparationRequest): Promise<{
    lease: TreasuryTransactionLeaseRecord;
    alreadyPrepared: boolean;
    rawTransaction?: string;
  }> {
    const db = getDatabase();
    const chainId = String(data.chainId);
    const signerAddress = data.signerAddress.toLowerCase();
    const targetOperationKey = data.targetOperationKey || data.operationKey;
    return db.transaction(async trx => {
      const lockKey = `treasury:${chainId}:${signerAddress}`;
      try {
        await trx.raw(`set local lock_timeout = '${TREASURY_NONCE_LOCK_TIMEOUT_MS}ms'`);
        await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [lockKey]);
      } catch {
        throw new TreasuryTransactionPreparationError('TREASURY_NONCE_LOCK_TIMEOUT');
      }
      const existing = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ operation_key: data.operationKey })
        .forUpdate()
        .first() as TreasuryTransactionLeaseRecord | undefined;
      if (existing) {
        if (!treasuryIntentMatches(existing, {
          targetOperationKey,
          targetType: data.targetType,
          chainId,
          signerAddress,
          to: data.to,
          data: data.data,
          value: data.value,
          accessList: data.accessList,
        })) {
          throw new TreasuryTransactionPreparationError('TREASURY_TRANSACTION_INTENT_MISMATCH');
        }
        return { lease: publicTreasuryLease(existing), alreadyPrepared: true };
      }

      const pendingNonce = Number(await data.getPendingNonce());
      if (!Number.isSafeInteger(pendingNonce) || pendingNonce < 0) {
        throw new TreasuryTransactionPreparationError('TREASURY_PENDING_NONCE_UNAVAILABLE');
      }
      const unresolvedLease = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ chain_id: chainId })
        .whereRaw('lower(signer_address) = lower(?)', [signerAddress])
        .whereIn('status', ['prepared', 'unknown'])
        .where('nonce', '>=', pendingNonce)
        .orderBy('nonce', 'asc')
        .first() as Pick<TreasuryTransactionLeaseRecord, 'operation_key' | 'nonce' | 'status' | 'created_at' | 'updated_at'> | undefined;
      if (unresolvedLease) {
        const leaseTimestamp = unresolvedLease.updated_at || unresolvedLease.created_at;
        if (classifyTreasuryNonceLease(unresolvedLease.status, leaseTimestamp) === 'waiting') {
          throw new TreasuryTransactionPreparationError(
            `TREASURY_NONCE_BUSY_RETRYABLE:${unresolvedLease.operation_key}:${unresolvedLease.nonce}:prepared`,
          );
        }
        throw new TreasuryTransactionPreparationError(
          `TREASURY_NONCE_GAP_REQUIRES_REVIEW:${unresolvedLease.operation_key}:${unresolvedLease.nonce}:${unresolvedLease.status}`,
        );
      }
      const maxLease = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ chain_id: chainId })
        .whereRaw('lower(signer_address) = lower(?)', [signerAddress])
        .whereNot({ status: 'failed' })
        .max({ maxNonce: 'nonce' })
        .first() as { maxNonce?: string | number | null } | undefined;
      const leasedNonce = maxLease?.maxNonce === null || maxLease?.maxNonce === undefined
        ? -1
        : Number(maxLease.maxNonce);
      const nonce = Math.max(pendingNonce, Number.isSafeInteger(leasedNonce) ? leasedNonce + 1 : pendingNonce);
      if (!Number.isSafeInteger(nonce) || nonce < 0) {
        throw new TreasuryTransactionPreparationError('TREASURY_NONCE_UNAVAILABLE');
      }

      let prepared: PreparedTreasuryTransaction;
      try {
        prepared = await data.prepare(nonce);
      } catch (error) {
        throw error;
      }
      const normalizedHash = requireCanonicalTransactionHash(prepared.txHash, 'prepared transaction hash');
      if (prepared.context.nonce !== nonce
        || prepared.context.chainId !== chainId
        || prepared.context.signerAddress.toLowerCase() !== signerAddress) {
        throw new TreasuryTransactionPreparationError('TREASURY_TRANSACTION_CONTEXT_MISMATCH');
      }

      let currentTokenOperation: TokenOperationRecord | undefined;
      if (data.targetType === 'token_operation') {
        currentTokenOperation = await trx('token_operations')
          .where({ operation_key: targetOperationKey })
          .forUpdate()
          .first() as TokenOperationRecord | undefined;
        if (!currentTokenOperation) throw new TreasuryTransactionPreparationError('TOKEN_OPERATION_NOT_FOUND');
        if (!['submitting', 'submitted', 'unknown'].includes(currentTokenOperation.status)) {
          throw new TreasuryTransactionPreparationError('TOKEN_OPERATION_TERMINAL_STATE');
        }
        if (currentTokenOperation.tx_hash
          && currentTokenOperation.tx_hash.toLowerCase() !== normalizedHash.toLowerCase()) {
          throw new TreasuryTransactionPreparationError('TOKEN_OPERATION_TX_HASH_MISMATCH');
        }
      }

      // Capture only an ordinary award target.  Spend and approval leases
      // retain their existing semantics and never receive recovery bytes.
      let recovery: EncryptedAwardRecoveryPayload | undefined;
      const captureAwardRecovery = isAwardTransactionRecoveryCaptureEnabled()
        && data.targetType === 'token_operation'
        && currentTokenOperation?.operation_type === 'award';
      if (captureAwardRecovery) {
        try {
          recovery = encryptAwardRecoveryTransaction(prepared.rawTransaction);
        } catch {
          // The signed bytes are still only in memory and the enclosing
          // transaction rolls back.  The caller therefore cannot broadcast
          // an award whose recovery record was not durably captured.
          throw new TreasuryTransactionPreparationError('AWARD_RECOVERY_CAPTURE_FAILED');
        }
      }

      await trx(TREASURY_TRANSACTION_LEASES_TABLE).insert({
        operation_key: data.operationKey,
        target_operation_key: targetOperationKey,
        target_type: data.targetType,
        chain_id: chainId,
        signer_address: signerAddress,
        nonce,
        tx_hash: normalizedHash,
        tx_context: prepared.context,
        status: 'prepared',
        diagnostic_context: null,
        error_message: null,
        ...(recovery ? {
          award_recovery_key_id: recovery.keyId,
          award_recovery_iv: recovery.iv,
          award_recovery_auth_tag: recovery.authTag,
          award_recovery_ciphertext: recovery.ciphertext,
          award_recovery_next_at: trx.raw("now() + (? * interval '1 millisecond')", [AWARD_RECOVERY_INITIAL_GRACE_MS]),
          award_recovery_lease_until: null,
          award_recovery_completed_at: null,
          award_recovery_attempts: 0,
        } : {}),
      });

      if (data.targetType === 'token_operation') {
        await trx('token_operations').where({ operation_key: targetOperationKey }).update({
          tx_hash: normalizedHash,
          tx_nonce: nonce,
          tx_context: prepared.context,
          status: 'submitting',
          movement_outcome: currentTokenOperation?.movement_outcome || 'unknown',
          error_message: null,
          updated_at: trx.fn.now(),
        });
      } else if (data.targetType === 'approval_funding') {
        const current = await trx('approval_preparations')
          .where({ operation_key: targetOperationKey })
          .forUpdate()
          .first() as ApprovalPreparationRecord | undefined;
        if (!current) throw new TreasuryTransactionPreparationError('APPROVAL_PREPARATION_NOT_FOUND');
        if (!['funding', 'funded', 'unknown'].includes(current.status)) {
          throw new TreasuryTransactionPreparationError('APPROVAL_PREPARATION_TERMINAL_STATE');
        }
        if (current.funding_attempt_key && current.funding_attempt_key !== data.operationKey) {
          throw new TreasuryTransactionPreparationError('APPROVAL_FUNDING_ATTEMPT_MISMATCH');
        }
        if (current.funding_tx_hash
          && current.funding_tx_hash.toLowerCase() !== normalizedHash.toLowerCase()
          && current.funding_attempt_key !== data.operationKey) {
          throw new TreasuryTransactionPreparationError('APPROVAL_FUNDING_TX_HASH_MISMATCH');
        }
        await trx('approval_preparations').where({ operation_key: targetOperationKey }).update({
          funding_tx_hash: normalizedHash,
          funding_tx_nonce: nonce,
          funding_tx_context: prepared.context,
          funding_attempt_key: data.operationKey,
          funding_attempt_value: prepared.context.value,
          status: 'funding',
          error_message: null,
          updated_at: trx.fn.now(),
        });
      }

      const inserted = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ operation_key: data.operationKey })
        .first() as TreasuryTransactionLeaseRecord;
      return { lease: publicTreasuryLease(inserted), alreadyPrepared: false, rawTransaction: prepared.rawTransaction };
    });
  },

  async markSubmitted(operationKey: string, txHash: string): Promise<TreasuryTransactionLeaseRecord | undefined> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(txHash, 'transaction hash');
    return db.transaction(async trx => {
      const existing = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ operation_key: operationKey })
        .where({ tx_hash: normalizedHash })
        .forUpdate()
        .first() as InternalTreasuryLeaseRecord | undefined;
      if (!existing) {
        const row = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
          .where({ operation_key: operationKey })
          .first() as InternalTreasuryLeaseRecord | undefined;
        return row ? publicTreasuryLease(row) : undefined;
      }
      const [record] = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ operation_key: operationKey })
        .where({ tx_hash: normalizedHash })
        .whereIn('status', ['prepared', 'submitted', 'unknown'])
        .update({ status: 'submitted', error_message: null, updated_at: trx.fn.now() })
        .returning('*') as TreasuryTransactionLeaseRecord[];
      const targetKey = existing.target_operation_key || operationKey;
      if (existing.target_type === 'token_operation') {
        await trx('token_operations')
          .where({ operation_key: targetKey })
          .whereIn('status', ['submitting', 'submitted', 'unknown'])
          .update({ status: 'submitted', updated_at: trx.fn.now() });
      }
      return record ? publicTreasuryLease(record as InternalTreasuryLeaseRecord) : publicTreasuryLease(existing);
    });
  },

  async markUnknown(
    operationKey: string,
    diagnostic: TransactionDiagnostic,
    errorMessage = diagnostic.errorCode,
  ): Promise<TreasuryTransactionLeaseRecord | undefined> {
    const db = getDatabase();
    return db.transaction(async trx => {
      const existing = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ operation_key: operationKey })
        .forUpdate()
        .first() as InternalTreasuryLeaseRecord | undefined;
      if (!existing) return undefined;
      const [record] = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ operation_key: operationKey })
        .whereIn('status', ['prepared', 'submitted', 'unknown'])
        .update({
          status: 'unknown',
          diagnostic_context: diagnostic,
          error_message: errorMessage.slice(0, 500),
          updated_at: trx.fn.now(),
        })
        .returning('*') as TreasuryTransactionLeaseRecord[];
      const targetKey = existing.target_operation_key || operationKey;
      if (!record) return publicTreasuryLease(existing);
      if (existing.target_type === 'token_operation') {
        await trx('token_operations')
          .where({ operation_key: targetKey })
          .whereIn('status', ['submitting', 'submitted', 'unknown'])
          .update({
            status: 'unknown',
            diagnostic_context: diagnostic,
            error_message: errorMessage.slice(0, 500),
            updated_at: trx.fn.now(),
          });
      } else if (existing.target_type === 'approval_funding') {
        await updateApprovalFundingParent(trx, existing, 'unknown', diagnostic, errorMessage);
      }
      return publicTreasuryLease(record as InternalTreasuryLeaseRecord);
    });
  },

  /**
   * Mark an original lease failed only when receipt/evidence proves no
   * movement. This keeps failed nonces out of future allocation while
   * retaining the original hash and diagnostic for idempotent review.
   */
  async markFailed(
    operationKey: string,
    diagnostic: TransactionDiagnostic,
    errorMessage = diagnostic.errorCode,
  ): Promise<TreasuryTransactionLeaseRecord | undefined> {
    const db = getDatabase();
    return db.transaction(async trx => {
      const existing = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ operation_key: operationKey })
        .forUpdate()
        .first() as InternalTreasuryLeaseRecord | undefined;
      if (!existing) return undefined;
      const [record] = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .where({ operation_key: operationKey })
        .whereIn('status', ['prepared', 'submitted', 'unknown'])
        .update({
          status: 'failed',
          diagnostic_context: diagnostic,
          error_message: errorMessage.slice(0, 500),
          updated_at: trx.fn.now(),
        })
        .returning('*') as TreasuryTransactionLeaseRecord[];
      const targetKey = existing.target_operation_key || operationKey;
      if (!record) return publicTreasuryLease(existing);
      if (existing.target_type === 'token_operation') {
        await trx('token_operations')
          .where({ operation_key: targetKey })
          .whereNotNull('tx_hash')
          .whereIn('status', ['submitting', 'submitted', 'unknown'])
          .update({
            status: 'failed',
            movement_outcome: 'no_movement',
            diagnostic_context: diagnostic,
            error_message: errorMessage.slice(0, 500),
            updated_at: trx.fn.now(),
          });
      } else if (existing.target_type === 'approval_funding') {
        await updateApprovalFundingParent(trx, existing, 'failed', diagnostic, errorMessage);
      }
      return publicTreasuryLease(record as InternalTreasuryLeaseRecord);
    });
  },

  /**
   * Claim a bounded batch of unresolved ordinary-award recoveries.  The
   * claim advances both timestamps in the same PostgreSQL transaction and
   * uses SKIP LOCKED so two workers cannot own the same operation.  The
   * token-operation row and its reservation are deliberately untouched: the
   * original movement claim remains the handoff record.
   */
  async claimDueAwardRecoveries(limit: number): Promise<string[]> {
    if (!isAwardTransactionRecoveryCaptureEnabled()) return [];
    const boundedLimit = Math.max(1, Math.min(100, Math.floor(Number(limit)) || 1));
    const db = getDatabase();
    return db.transaction(async trx => {
      const result = await trx.raw(
        `select l.operation_key
           from "${TREASURY_TRANSACTION_LEASES_TABLE}" l
           join "token_operations" o
             on o.operation_key = coalesce(l.target_operation_key, l.operation_key)
          where l.target_type = 'token_operation'
            and o.operation_type = 'award'
            and l.status in ('prepared', 'submitted', 'unknown')
            and l.award_recovery_ciphertext is not null
            and l.award_recovery_completed_at is null
            and (l.award_recovery_next_at is null or l.award_recovery_next_at <= now())
            and (l.award_recovery_lease_until is null or l.award_recovery_lease_until <= now())
          order by coalesce(l.award_recovery_next_at, l.updated_at), l.created_at
          for update of l skip locked
          limit ?`,
        [boundedLimit],
      );
      const keys = (result.rows || [])
        .map((row: { operation_key?: unknown }) => String(row.operation_key || ''))
        .filter(Boolean);
      if (keys.length === 0) return [];
      await trx(TREASURY_TRANSACTION_LEASES_TABLE)
        .whereIn('operation_key', keys)
        .update({
          award_recovery_next_at: trx.raw("now() + (? * interval '1 millisecond')", [AWARD_RECOVERY_RETRY_MS]),
          award_recovery_lease_until: trx.raw("now() + (? * interval '1 millisecond')", [AWARD_RECOVERY_LEASE_MS]),
          award_recovery_attempts: trx.raw('coalesce(award_recovery_attempts, 0) + 1'),
        });
      return keys;
    });
  },

  /** Close recovery and discard signed bytes while keeping the hash and nonce. */
  async completeAwardRecovery(operationKey: string): Promise<void> {
    const db = getDatabase();
    await db(TREASURY_TRANSACTION_LEASES_TABLE)
      .where({ operation_key: operationKey })
      .whereNotNull('award_recovery_ciphertext')
      .whereNull('award_recovery_completed_at')
      .update({
        award_recovery_completed_at: db.fn.now(),
        award_recovery_key_id: null,
        award_recovery_iv: null,
        award_recovery_auth_tag: null,
        award_recovery_ciphertext: null,
        award_recovery_next_at: null,
        award_recovery_lease_until: null,
        updated_at: db.fn.now(),
      });
  },
};

export type ApprovalPreparationStatus = 'funding' | 'funded' | 'approving' | 'approved' | 'unknown' | 'failed';

export interface ApprovalPreparationRecord {
  id: string;
  operation_key: string;
  wallet_address: string;
  token_contract_address: string;
  chain_id: string;
  treasury_address: string;
  status: ApprovalPreparationStatus;
  funding_tx_hash?: string | null;
  funding_tx_nonce?: number | string | null;
  funding_tx_context?: PreparedTransactionContext | null;
  funding_attempt_key?: string | null;
  funding_attempt_value?: string | null;
  approval_tx_hash?: string | null;
  diagnostic_context?: TransactionDiagnostic | null;
  error_message?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface TreasuryTransactionLeaseRecord {
  id: string;
  operation_key: string;
  target_operation_key?: string | null;
  target_type: 'token_operation' | 'approval_funding' | 'standalone';
  chain_id: string;
  signer_address: string;
  nonce: number | string;
  tx_hash: string;
  tx_context: PreparedTransactionContext;
  status: 'prepared' | 'submitted' | 'unknown' | 'confirmed' | 'failed';
  diagnostic_context?: TransactionDiagnostic | null;
  error_message?: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ApprovalSubmissionClaim {
  record: ApprovalPreparationRecord;
  acquired: boolean;
}

export interface ApprovalFundingClaim {
  record: ApprovalPreparationRecord;
  acquired: boolean;
}

/**
 * Durable state for managed-wallet gas/allowance preparation. A row is
 * committed before either transaction is submitted. `funding`, `approving`,
 * and `unknown` are deliberately non-retryable automatically because a
 * process can lose the response after the transaction was broadcast.
 */
export const ApprovalPreparations = {
  async findByKey(operationKey: string): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    return db('approval_preparations').where({ operation_key: operationKey }).first();
  },

  async claim(data: {
    operationKey: string;
    walletAddress: string;
    tokenContractAddress: string;
    chainId: string;
    treasuryAddress: string;
  }): Promise<{ record: ApprovalPreparationRecord; acquired: boolean }> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`approval:${data.operationKey}`]);
      const existing = await trx('approval_preparations').where({ operation_key: data.operationKey }).forUpdate().first() as ApprovalPreparationRecord | undefined;
      if (existing) {
        if (existing.wallet_address.toLowerCase() !== data.walletAddress.toLowerCase()
          || existing.token_contract_address.toLowerCase() !== data.tokenContractAddress.toLowerCase()
          || String(existing.chain_id) !== String(data.chainId)
          || existing.treasury_address.toLowerCase() !== data.treasuryAddress.toLowerCase()) {
          throw new Error('APPROVAL_PREPARATION_INTENT_MISMATCH: saved wallet, asset, chain, or treasury differs');
        }
        if (existing.status === 'failed'
          && !existing.funding_tx_hash
          && existing.diagnostic_context
          && ['prepare', 'persist_hash', 'preflight', 'asset_context'].includes(existing.diagnostic_context.stage)
          && !existing.diagnostic_context.savedHash) {
          const [reclaimed] = await trx('approval_preparations')
            .where({ operation_key: data.operationKey, status: 'failed' })
            .update({
              status: 'funding',
              funding_attempt_key: null,
              funding_attempt_value: null,
              error_message: null,
              updated_at: trx.fn.now(),
            })
            .returning('*') as ApprovalPreparationRecord[];
          if (reclaimed) return { record: reclaimed, acquired: true };
        }
        return { record: existing, acquired: false };
      }
      const [record] = await trx('approval_preparations').insert({
        operation_key: data.operationKey,
        wallet_address: data.walletAddress.toLowerCase(),
        token_contract_address: data.tokenContractAddress.toLowerCase(),
        chain_id: String(data.chainId),
        treasury_address: data.treasuryAddress.toLowerCase(),
        status: 'funding',
        funding_tx_hash: null,
        funding_attempt_key: null,
        funding_attempt_value: null,
        approval_tx_hash: null,
        error_message: null,
      }).returning('*') as ApprovalPreparationRecord[];
      return { record, acquired: true };
    });
  },

  async markFundingSubmitted(
    operationKey: string,
    txHash: string,
    options: {
      nonce?: number;
      context?: PreparedTransactionContext;
      diagnostic?: TransactionDiagnostic | null;
      attemptKey?: string;
    } = {},
  ): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(txHash, 'funding transaction hash');
    const current = await this.findByKey(operationKey);
    if (current?.funding_tx_hash
      && current.funding_tx_hash.toLowerCase() !== normalizedHash.toLowerCase()
      && current.funding_attempt_key !== options.attemptKey) {
      throw new Error('APPROVAL_FUNDING_TX_HASH_MISMATCH');
    }
    const [record] = await db('approval_preparations').where({ operation_key: operationKey })
      .whereIn('status', ['funding'])
      .update({
      funding_tx_hash: normalizedHash,
      ...(options.nonce === undefined ? {} : { funding_tx_nonce: options.nonce }),
      ...(options.context === undefined ? {} : { funding_tx_context: options.context }),
      ...(options.attemptKey === undefined ? {} : { funding_attempt_key: options.attemptKey }),
      ...(options.diagnostic === undefined ? {} : { diagnostic_context: options.diagnostic }),
      status: 'funding', error_message: null, updated_at: db.fn.now(),
    }).returning('*') as ApprovalPreparationRecord[];
    return record || this.findByKey(operationKey);
  },

  async markFundingPreflightFailed(
    operationKey: string,
    error: string,
    diagnostic?: TransactionDiagnostic | null,
  ): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('approval_preparations')
      .where({ operation_key: operationKey })
      .whereNull('funding_tx_hash')
      .whereIn('status', ['funding', 'failed'])
      .update({
        status: 'failed',
        error_message: error.slice(0, 500),
        funding_attempt_key: null,
        funding_attempt_value: null,
        ...(diagnostic === undefined ? {} : { diagnostic_context: diagnostic }),
        updated_at: db.fn.now(),
      })
      .returning('*') as ApprovalPreparationRecord[];
    return record || this.findByKey(operationKey);
  },

  async markFunded(operationKey: string): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('approval_preparations').where({ operation_key: operationKey })
      .whereIn('status', ['funding', 'funded'])
      .update({
      status: 'funded',
      funding_attempt_key: null,
      funding_attempt_value: null,
      error_message: null,
      updated_at: db.fn.now(),
    }).returning('*') as ApprovalPreparationRecord[];
    return record || this.findByKey(operationKey);
  },

  /**
   * Claim the single measured top-up permitted after confirmed funding was
   * found below the current gas target. The advisory lock and conditional
   * update mean a second API process receives `acquired: false` and cannot
   * broadcast its own funding transaction.
   */
  async claimFundingTopUp(
    operationKey: string,
    fundingAttemptKey: string,
    fundingAttemptValue: string,
  ): Promise<ApprovalFundingClaim> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`approval:${operationKey}`]);
      const current = await trx('approval_preparations')
        .where({ operation_key: operationKey })
        .forUpdate()
        .first() as ApprovalPreparationRecord | undefined;
      if (current?.status === 'funded' && !current.approval_tx_hash && current.funding_tx_hash) {
        // A legacy funded row may predate the treasury nonce journal. Its old
        // hash/context must remain independently durable before a new top-up
        // can replace the row's current funding fields.
        const priorLease = await trx(TREASURY_TRANSACTION_LEASES_TABLE)
          .where({ target_operation_key: operationKey, target_type: 'approval_funding' })
          .whereRaw('lower(tx_hash) = lower(?)', [current.funding_tx_hash])
          .orderBy('created_at', 'asc')
          .first() as TreasuryTransactionLeaseRecord | undefined;
        if (!priorLease || !priorLease.tx_context) {
          throw new Error('APPROVAL_FUNDING_PRIOR_EVIDENCE_REQUIRED');
        }
      }
      const [record] = current?.status === 'funded' && !current.approval_tx_hash
        ? await trx('approval_preparations')
          .where({ operation_key: operationKey, status: 'funded' })
          .whereNull('approval_tx_hash')
          .update({
            status: 'funding',
            funding_attempt_key: fundingAttemptKey,
            funding_attempt_value: fundingAttemptValue,
            error_message: null,
            updated_at: trx.fn.now(),
          })
          .returning('*') as ApprovalPreparationRecord[]
        : [];
      if (record) return { record, acquired: true };
      const existing = current || await trx('approval_preparations')
        .where({ operation_key: operationKey })
        .forUpdate()
        .first() as ApprovalPreparationRecord | undefined;
      if (!existing) throw new Error(`APPROVAL_PREPARATION_MISSING: ${operationKey}`);
      return { record: existing, acquired: false };
    });
  },

  /**
   * Adopt a previously ambiguous preparation only after the caller has made
   * an independent read-only chain proof that the funding transaction
   * succeeded and no approval transaction could have been accepted. The
   * conditional update keeps a concurrent reviewer/process from converting a
   * preparation that has since acquired an approval hash.
   */
  async recoverFundedAfterReadOnlyProof(operationKey: string): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('approval_preparations')
      .where({ operation_key: operationKey, status: 'unknown' })
      .whereNotNull('funding_tx_hash')
      .whereNull('approval_tx_hash')
      .update({
        status: 'funded',
        funding_attempt_key: null,
        funding_attempt_value: null,
        error_message: null,
        updated_at: db.fn.now(),
      })
      .returning('*') as ApprovalPreparationRecord[];
    return record || this.findByKey(operationKey);
  },

  async markApproving(operationKey: string): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('approval_preparations').where({ operation_key: operationKey })
      .whereIn('status', ['funded'])
      .update({
      status: 'approving', error_message: null, updated_at: db.fn.now(),
    }).returning('*') as ApprovalPreparationRecord[];
    return record || this.findByKey(operationKey);
  },

  /**
   * Atomically claim the right to submit the allowance transaction.
   *
   * `funded` is the only state from which a caller may broadcast approval.
   * The conditional update is protected by the same advisory lock used by
   * `claim`, so callers in separate API processes cannot both observe
   * `funded` and send an approval transaction.
   */
  async claimApprovalSubmission(operationKey: string): Promise<ApprovalSubmissionClaim> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`approval:${operationKey}`]);
      const [record] = await trx('approval_preparations')
        .where({ operation_key: operationKey, status: 'funded' })
        .update({ status: 'approving', error_message: null, updated_at: trx.fn.now() })
        .returning('*') as ApprovalPreparationRecord[];
      if (record) return { record, acquired: true };

      const existing = await trx('approval_preparations')
        .where({ operation_key: operationKey })
        .forUpdate()
        .first() as ApprovalPreparationRecord | undefined;
      if (!existing) throw new Error(`APPROVAL_PREPARATION_MISSING: ${operationKey}`);
      return { record: existing, acquired: false };
    });
  },

  async markApprovalSubmitted(operationKey: string, txHash: string): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(txHash, 'approval transaction hash');
    const [record] = await db('approval_preparations').where({ operation_key: operationKey })
      .whereIn('status', ['approving'])
      .update({
      approval_tx_hash: normalizedHash, status: 'approving', error_message: null, updated_at: db.fn.now(),
    }).returning('*') as ApprovalPreparationRecord[];
    return record || this.findByKey(operationKey);
  },

  async markApproved(operationKey: string): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('approval_preparations').where({ operation_key: operationKey })
      .whereIn('status', ['approving', 'approved'])
      .update({
      status: 'approved', error_message: null, updated_at: db.fn.now(),
    }).returning('*') as ApprovalPreparationRecord[];
    return record || this.findByKey(operationKey);
  },

  async markUnknown(
    operationKey: string,
    error: string,
    options: {
      fundingTxHash?: string;
      fundingAttemptKey?: string;
      clearFundingHash?: boolean;
      diagnostic?: TransactionDiagnostic | null;
    } = {},
  ): Promise<ApprovalPreparationRecord | undefined> {
    const db = getDatabase();
    return db.transaction(async trx => {
      const current = await trx('approval_preparations')
        .where({ operation_key: operationKey })
        .forUpdate()
        .first() as ApprovalPreparationRecord | undefined;
      if (!current) return undefined;
      // A delayed callback from an older funding attempt must not demote a
      // newer top-up or replace its hash. Returning the current row keeps the
      // callback idempotent while leaving the newer attempt untouched.
      if (options.fundingAttemptKey !== undefined
        && current.funding_attempt_key !== options.fundingAttemptKey) {
        return current;
      }
      const normalizedFundingHash = options.fundingTxHash
        ? requireCanonicalTransactionHash(options.fundingTxHash, 'funding transaction hash')
        : undefined;
      if (normalizedFundingHash
        && current.funding_tx_hash
        && normalizedFundingHash.toLowerCase() !== current.funding_tx_hash.toLowerCase()) {
        return current;
      }
      const update: Record<string, unknown> = {
        status: 'unknown', error_message: error.slice(0, 500), updated_at: trx.fn.now(),
      };
      if (normalizedFundingHash) update.funding_tx_hash = normalizedFundingHash;
      else if (options.clearFundingHash) update.funding_tx_hash = null;
      if (options.diagnostic !== undefined) update.diagnostic_context = options.diagnostic;
      const [record] = await trx('approval_preparations')
        .where({ operation_key: operationKey })
        .whereIn('status', ['funding', 'funded', 'approving', 'unknown'])
        .update({ ...update })
        .returning('*') as ApprovalPreparationRecord[];
      return record || current;
    });
  },
};

/**
 * User operations
 */
export const Users = {
  async create(uid: string, walletAddress: string, walletName?: string | null): Promise<UserRecord> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await lockUid(trx, uid);
      const existing = await trx('users')
        .where({ uid })
        .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
        .first();
      if (existing) return existing as UserRecord;

      const hasExistingUid = await trx('users').where({ uid }).first('id');
      const [record] = await trx('users')
        .insert({
          uid,
          wallet_address: walletAddress,
          wallet_name: walletName || null,
          is_active: !hasExistingUid,
        })
        .returning('*');
      return record as UserRecord;
    });
  },

  async findByUid(uid: string): Promise<UserRecord | undefined> {
    const db = getDatabase();
    return db('users').where({ uid, is_active: true }).first();
  },

  async findByUidAndWallet(uid: string, walletAddress: string): Promise<UserRecord | undefined> {
    const db = getDatabase();
    return db('users')
      .where({ uid })
      .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
      .first();
  },

  async findByWallet(walletAddress: string): Promise<UserRecord | undefined> {
    const db = getDatabase();
    return db('users')
      .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
      .first();
  },

  async findAllByWallet(walletAddress: string): Promise<UserRecord[]> {
    const db = getDatabase();
    return db('users')
      .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
      .orderBy('created_at', 'asc');
  },

  async updateWalletAddress(uid: string, walletAddress: string): Promise<UserRecord> {
    const db = getDatabase();
    const existing = await this.findByUid(uid);
    if (!existing) {
      throw new Error(`EMP contract ID "${uid}" not found`);
    }
    const [record] = await db('users')
      .where({ id: existing.id })
      .update({
        wallet_address: walletAddress,
        updated_at: db.fn.now(),
      })
      .returning('*');
    return record;
  },

  async updateWalletAddressById(id: string, walletAddress: string): Promise<UserRecord> {
    const db = getDatabase();
    const [record] = await db('users')
      .where({ id })
      .update({
        wallet_address: walletAddress,
        updated_at: db.fn.now(),
      })
      .returning('*');
    return record;
  },

  async updateWalletNameByAddress(walletAddress: string, walletName: string | null): Promise<UserRecord[]> {
    const db = getDatabase();
    return db('users')
      .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
      .update({
        wallet_name: walletName,
        updated_at: db.fn.now(),
      })
      .returning('*');
  },

  async linkContractId(uid: string, walletAddress: string, walletName?: string | null): Promise<UserRecord> {
    return this.create(uid, walletAddress, walletName || null);
  },

  /**
   * Link an externally controlled wallet and its historical user row under
   * one UID lock. Linking never changes the persisted active selection.
   */
  async linkLinkedWallet(
    uid: string,
    walletAddress: string,
    walletName?: string | null,
  ): Promise<UserRecord> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await lockUid(trx, uid);
      await addLinkedWalletInTransaction(trx, uid, walletAddress, walletName);

      const existing = await trx('users')
        .where({ uid })
        .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
        .first() as UserRecord | undefined;
      if (existing) return existing;

      const hasExistingUid = await trx('users').where({ uid }).first('id');
      const [record] = await trx('users')
        .insert({
          uid,
          wallet_address: walletAddress,
          wallet_name: walletName || null,
          is_active: !hasExistingUid,
        })
        .returning('*');
      return record as UserRecord;
    });
  },

  /**
   * Atomically select one historical or newly linked wallet for a UID.
   * Ordinary links use create() and remain inactive; only this method changes
   * the persisted selection.
   */
  async activateWallet(uid: string, walletAddress: string, walletName?: string | null): Promise<UserRecord> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await lockUid(trx, uid);
      const existing = await trx('users')
        .where({ uid })
        .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
        .first() as UserRecord | undefined;

      if (existing) {
        await trx('users')
          .where({ uid })
          .whereNot({ id: existing.id })
          .update({ is_active: false });
        const [activated] = await trx('users')
          .where({ id: existing.id })
          .update({ is_active: true })
          .returning('*');
        return activated as UserRecord;
      }

      await trx('users').where({ uid }).update({ is_active: false });
      const [created] = await trx('users')
        .insert({
          uid,
          wallet_address: walletAddress,
          wallet_name: walletName || null,
          is_active: true,
        })
        .returning('*');
      return created as UserRecord;
    });
  },

  async deleteByUidAndWallet(uid: string, walletAddress: string): Promise<number> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await lockUid(trx, uid);
      const existing = await trx('users')
        .where({ uid })
        .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
        .first() as UserRecord | undefined;
      if (!existing) return 0;

      const wasActive = existing.is_active === true;
      const hasActivity = await hasActivityInTransaction(trx, existing.id);
      let deleted = 0;
      if (hasActivity) {
        if (wasActive) {
          await trx('users').where({ id: existing.id }).update({ is_active: false, updated_at: trx.fn.now() });
        }
      } else {
        deleted = await trx('users').where({ id: existing.id }).delete();
      }
      if (wasActive) {
        await ensureManagedWalletInTransaction(trx, uid);
      }
      return deleted;
    });
  },

  /**
   * Remove a signed linked wallet and repair active selection atomically.
   * A removed active external wallet is retained when it has history, but it
   * is always made inactive and the deterministic managed row is selected.
   * An inactive wallet never affects the current selection.
   */
  async unlinkLinkedWallet(uid: string, walletAddress: string): Promise<{
    removedLink: number;
    deletedUser: number;
    activeWallet?: UserRecord;
  }> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await lockUid(trx, uid);

      const removedLink = await trx(LINKED_WALLET_TABLE)
        .where({ uid })
        .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
        .delete();
      const existing = await trx('users')
        .where({ uid })
        .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
        .first() as UserRecord | undefined;
      if (!existing) {
        return {
          removedLink,
          deletedUser: 0,
          activeWallet: await trx('users').where({ uid, is_active: true }).first() as UserRecord | undefined,
        };
      }

      // A previous release removed the link before deciding whether to delete
      // the user row. Repair that legacy state when the matching external row
      // is still active, while keeping unknown/inactive repeats idempotent and
      // never treating the managed row as an implicit unlink target.
      const isManagedWallet = existing.wallet_address.toLowerCase() === managedWalletAddressForUid(uid).toLowerCase();
      const shouldRepairLegacyActive = existing.is_active === true && !isManagedWallet;
      if (!removedLink && !shouldRepairLegacyActive) {
        return {
          removedLink: 0,
          deletedUser: 0,
          activeWallet: await trx('users').where({ uid, is_active: true }).first() as UserRecord | undefined,
        };
      }

      const wasActive = existing.is_active === true;
      const hasActivity = await hasActivityInTransaction(trx, existing.id);
      let deletedUser = 0;
      if (hasActivity) {
        if (wasActive) {
          await trx('users').where({ id: existing.id }).update({ is_active: false, updated_at: trx.fn.now() });
        }
      } else {
        deletedUser = await trx('users').where({ id: existing.id }).delete();
      }

      if (wasActive) {
        return { removedLink, deletedUser, activeWallet: await ensureManagedWalletInTransaction(trx, uid) };
      }
      return {
        removedLink,
        deletedUser,
        activeWallet: await trx('users').where({ uid, is_active: true }).first() as UserRecord | undefined,
      };
    });
  },

  async hasActivity(userId: string): Promise<boolean> {
    const db = getDatabase();
    const [award, spend, balance] = await Promise.all([
      db('awards').where({ user_id: userId }).first(),
      db('spends').where({ user_id: userId }).first(),
      db('balances').where({ user_id: userId }).first(),
    ]);
    return Boolean(award || spend || balance);
  },

  async getAll(): Promise<UserRecord[]> {
    const db = getDatabase();
    return db('users').orderBy('created_at', 'asc').orderBy('id', 'asc');
  },
};

async function lockUid(trx: Knex.Transaction, uid: string): Promise<void> {
  await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`users-active:${uid}`]);
}

/**
 * Address-based linked wallets.
 */
export const LinkedWallets = {
  tableName: LINKED_WALLET_TABLE,
  maxPerUid: MAX_LINKED_WALLETS_PER_UID,

  async findByUid(uid: string): Promise<LinkedWalletAddressRecord[]> {
    const db = getDatabase();
    return db(this.tableName)
      .where({ uid })
      .orderBy('created_at', 'asc');
  },

  async findByAddress(walletAddress: string): Promise<LinkedWalletAddressRecord | undefined> {
    const db = getDatabase();
    return db(this.tableName)
      .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
      .first();
  },

  async add(uid: string, walletAddress: string, walletName?: string | null): Promise<LinkedWalletAddressRecord> {
    const db = getDatabase();
    return db.transaction(async trx => {
      await lockUid(trx, uid);
      return addLinkedWalletInTransaction(trx, uid, walletAddress, walletName);
    });
  },

  async remove(uid: string, walletAddress: string): Promise<number> {
    const result = await Users.unlinkLinkedWallet(uid, walletAddress);
    return result.removedLink;
  },

  async updateName(uid: string, walletAddress: string, walletName: string | null): Promise<LinkedWalletAddressRecord | undefined> {
    const db = getDatabase();
    const [record] = await db(this.tableName)
      .where({ uid })
      .whereRaw('lower(wallet_address) = lower(?)', [walletAddress])
      .update({
        wallet_name: walletName,
        updated_at: db.fn.now(),
      })
      .returning('*');
    return record;
  },
};

/**
 * Award operations
 */
export const Awards = {
  async create(data: {
    userId: string;
    sessionId: string;
    providerId: string;
    dedupKey: string;
    amount: string;
    cdrData?: string;
    txHash: string;
    awardedAt: Date;
    awardType?: string;
    isOffPeak?: boolean;
    countryCode?: string;
    localTime?: string;
    status?: string;
    errorMessage?: string | null;
    confirmedAt?: Date | null;
  }): Promise<AwardRecord> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(data.txHash);
    const [record] = await db('awards')
      .insert({
        user_id: data.userId,
        session_id: data.sessionId,
        provider_id: data.providerId,
        dedup_key: data.dedupKey,
        amount: data.amount,
        cdr_data: data.cdrData || null,
        tx_hash: normalizedHash,
        awarded_at: data.awardedAt,
        award_type: data.awardType || null,
        is_off_peak: data.isOffPeak ?? false,
        country_code: data.countryCode || null,
        local_time: data.localTime || null,
        status: data.status || 'confirmed',
        error_message: data.errorMessage || null,
        confirmed_at: data.confirmedAt || data.awardedAt,
      })
      .returning('*');
    return record;
  },

  async findByDedupKey(dedupKey: string): Promise<AwardRecord | undefined> {
    const db = getDatabase();
    return db('awards').where({ dedup_key: dedupKey }).first();
  },

  async findByUser(userId: string): Promise<AwardRecord[]> {
    const db = getDatabase();
    return db('awards').where({ user_id: userId }).orderBy('awarded_at', 'desc');
  },

  async exists(dedupKey: string): Promise<boolean> {
    const db = getDatabase();
    const result = await db('awards').where({ dedup_key: dedupKey }).first();
    return !!result;
  },

  async getAll(): Promise<AwardRecord[]> {
    const db = getDatabase();
    return db('awards').orderBy('awarded_at', 'desc');
  },
};

/**
 * Balance operations
 */
export const Balances = {
  async upsert(data: {
    userId: string;
    walletAddress: string;
    balance: string;
    totalAwarded: string;
    totalSpent: string;
  }): Promise<BalanceRecord> {
    const db = getDatabase();
    const existing = await db('balances').where({ user_id: data.userId }).first();

    if (existing) {
      const [record] = await db('balances')
        .where({ user_id: data.userId })
        .update({
          balance: data.balance,
          total_awarded: data.totalAwarded,
          total_spent: data.totalSpent,
          last_synced: db.fn.now(),
        })
        .returning('*');
      return record;
    } else {
      const [record] = await db('balances')
        .insert({
          user_id: data.userId,
          wallet_address: data.walletAddress,
          balance: data.balance,
          total_awarded: data.totalAwarded,
          total_spent: data.totalSpent,
        })
        .returning('*');
      return record;
    }
  },

  async findByUser(userId: string): Promise<BalanceRecord | undefined> {
    const db = getDatabase();
    return db('balances').where({ user_id: userId }).first();
  },

  async findByWallet(walletAddress: string): Promise<BalanceRecord | undefined> {
    const db = getDatabase();
    return db('balances').where({ wallet_address: walletAddress }).first();
  },

  async getAll(): Promise<BalanceRecord[]> {
    const db = getDatabase();
    return db('balances').orderBy('total_awarded', 'desc');
  },
};

/**
 * Spend operations
 */
export const Spends = {
  async create(data: {
    userId: string;
    walletAddress: string;
    amount: string;
    txHash: string;
    sessionId?: string;
    status?: string;
    errorMessage?: string | null;
    confirmedAt?: Date | null;
  }): Promise<SpendRecord> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(data.txHash);
    const [record] = await db('spends')
      .insert({
        user_id: data.userId,
        wallet_address: data.walletAddress,
        amount: data.amount,
        tx_hash: normalizedHash,
        session_id: data.sessionId || null,
        status: data.status || 'confirmed',
        error_message: data.errorMessage || null,
        confirmed_at: data.confirmedAt || new Date(),
      })
      .returning('*');
    return record;
  },

  async findByUser(userId: string): Promise<SpendRecord[]> {
    const db = getDatabase();
    return db('spends').where({ user_id: userId }).orderBy('created_at', 'desc');
  },

  async findByWallet(walletAddress: string): Promise<SpendRecord[]> {
    const db = getDatabase();
    return db('spends').whereRaw('lower(wallet_address) = lower(?)', [walletAddress]).orderBy('created_at', 'desc');
  },

  async findByTxHash(txHash: string): Promise<SpendRecord | undefined> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(txHash);
    const matches = await db('spends').whereRaw('lower(tx_hash) = lower(?)', [normalizedHash]).limit(2);
    return requireUnambiguousTransactionMatch(matches, 'spend');
  },

  async getAll(): Promise<SpendRecord[]> {
    const db = getDatabase();
    return db('spends').orderBy('created_at', 'desc');
  },
};

/**
 * Durable token movement claims and recovery state.
 *
 * `claim` serialises only the claim decision.  The transaction is committed
 * before the caller submits a blockchain transaction, so a second request
 * cannot observe an unclaimed operation and submit the same movement.  A
 * claim without a hash is never taken over automatically: it is returned as
 * an in-flight/unknown operation and requires operator review.
 */
export const TokenOperations = {
  async findByKey(operationKey: string): Promise<TokenOperationRecord | undefined> {
    const db = getDatabase();
    return db('token_operations').where({ operation_key: operationKey }).first();
  },

  async findByTxHash(txHash: string): Promise<TokenOperationRecord | undefined> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(txHash);
    const matches = await db('token_operations').whereRaw('lower(tx_hash) = lower(?)', [normalizedHash]).limit(2);
    return requireUnambiguousTransactionMatch(matches, 'operation');
  },

  async claim(data: {
    operationKey: string;
    operationType: TokenOperationType;
    requestFingerprint: string;
    uid: string;
    walletAddress: string;
    amount: string;
    sessionId?: string | null;
    providerId?: string | null;
    chargingSessionId?: string | null;
    reservationId?: string | null;
    intentContext?: Record<string, unknown> | null;
    legacyKey?: string | null;
    /** Optional chain balance sampler used while holding the wallet lock. */
    getOnChainBalance?: () => Promise<number>;
  }): Promise<TokenOperationClaim> {
    const canonicalAmount = canonicalTokenAmount(data.amount);
    if (!canonicalAmount) throw new Error('UNSUPPORTED_TOKEN_PRECISION');
    const db = getDatabase();
    return db.transaction(async trx => {
      const walletLockKey = `wallet:${data.walletAddress.toLowerCase()}`;
      // Manual spends and reservations use the same wallet advisory lock.
      // Reservation-backed spends already have a reservation hold and must
      // not count that hold twice.
      if (data.operationType === 'spend' && !data.reservationId) {
        await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [walletLockKey]);
      }
      // The advisory lock protects the read-then-insert claim on PostgreSQL.
      // operation_key remains uniquely constrained as the final guard.
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [data.operationKey]);

      const checkManualCapacity = async (): Promise<void> => {
        if (data.operationType !== 'spend' || data.reservationId || !data.getOnChainBalance) return;
        const amount = canonicalTokenAmount(data.amount);
        if (!amount) throw new Error('UNSUPPORTED_TOKEN_PRECISION');
        const sampledBalance = await data.getOnChainBalance();
        const balance = truncateTokenAmount(sampledBalance);
        if (!balance || balance.units < 0n) {
          throw new Error('SPEND_BALANCE_UNAVAILABLE: on-chain balance could not be read');
        }
        const holds = await trx('spend_reservations')
          .whereRaw('lower(wallet_address) = lower(?)', [data.walletAddress])
          .whereIn('status', ['reserved', 'settling'])
          .sum({ total: 'reserved_amount' })
          .first();
        const unresolvedManual = await trx('token_operations')
          .where({ operation_type: 'spend' })
          .whereNull('reservation_id')
          .whereRaw('lower(wallet_address) = lower(?)', [data.walletAddress])
          .whereNot({ operation_key: data.operationKey })
          .whereNot({ status: 'projected' })
          .where(query => query.whereNull('movement_outcome').orWhereNot('movement_outcome', 'no_movement'))
          .where(query => query.whereNotNull('tx_hash').orWhereIn('status', ['submitting', 'submitted', 'confirmed', 'unknown']))
          .sum({ total: 'amount' })
          .first();
        const heldUnits = decimalUnits(holds?.total || 0) + decimalUnits(unresolvedManual?.total || 0);
        const availableUnits = balance.units - heldUnits;
        if (amount.units > availableUnits) {
          throw new Error(`INSUFFICIENT_SPARKZ_AVAILABLE:${Number(availableUnits > 0n ? availableUnits : 0n) / 100}`);
        }
      };

      const existing = await trx('token_operations')
        .where({ operation_key: data.operationKey })
        .first() as TokenOperationRecord | undefined;

      if (existing) {
        assertOperationIntent(existing, { ...data, amount: canonicalAmount.decimal }, data.operationType !== 'award');
        if (existing.status === 'failed' && !existing.tx_hash && existing.error_message?.startsWith('PREFLIGHT:')) {
          await checkManualCapacity();
          const [reclaimed] = await trx('token_operations')
            .where({ operation_key: data.operationKey })
            .update({ status: 'submitting', movement_outcome: 'unknown', error_message: null, updated_at: trx.fn.now() })
            .returning('*') as TokenOperationRecord[];
          return { operation: reclaimed, acquired: true };
        }
        return { operation: existing, acquired: false };
      }

      // A standard OCPI CDR can be replaced with a new CDR id while retaining
      // the same provider and physical charging session. Serialize that
      // association before inserting the operation so concurrent replacement
      // requests cannot both proceed to a chain call. The nullable field is
      // intentionally absent for legacy/unqualified payloads.
      if (data.operationType === 'award' && data.providerId && data.chargingSessionId) {
        const chargingSessionLockKey = `award-charging-session:${data.providerId}:${data.chargingSessionId}`;
        await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [chargingSessionLockKey]);
        const physicalSessionClaim = await trx('token_operations')
          .where({
            operation_type: 'award',
            provider_id: data.providerId,
            charging_session_id: data.chargingSessionId,
          })
          .whereNot({ operation_key: data.operationKey })
          .first() as TokenOperationRecord | undefined;
        if (physicalSessionClaim) {
          throw new AwardChargingSessionCollisionError(physicalSessionClaim.operation_key);
        }
      }

      // A legacy dedup key is not collision-safe. Serialize all durable award
      // claims on it and reject a distinct provider/session tuple before any
      // chain call can occur.
      if (data.operationType === 'award' && data.legacyKey) {
        await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`award-legacy:${data.legacyKey}`]);
        const otherClaim = await trx('token_operations')
          .where({ operation_type: 'award', legacy_key: data.legacyKey })
          .whereNot({ operation_key: data.operationKey })
          .first() as TokenOperationRecord | undefined;
        if (otherClaim) {
          throw new Error(
            `LEGACY_DEDUP_KEY_COLLISION_REVIEW: existing durable claim ${otherClaim.operation_key} owns legacy key ${data.legacyKey}`,
          );
        }
      }

      // Keep legacy deduplication behaviour for awards created before this
      // ledger existed, but verify the tuple before treating it as a match.
      // The old `${sessionId}-${providerId}` key is ambiguous for values that
      // themselves contain dashes, so a mismatch is a review condition.
      if (data.operationType === 'award' && data.legacyKey) {
        const legacy = await trx('awards').where({ dedup_key: data.legacyKey }).first() as AwardRecord | undefined;
        if (legacy) {
          if (legacy.session_id !== data.sessionId || legacy.provider_id !== data.providerId) {
            throw new Error('LEGACY_DEDUP_KEY_COLLISION_REVIEW: existing award does not match provider/session tuple');
          }
          const legacyUser = await trx('users').where({ id: legacy.user_id }).first() as UserRecord | undefined;
          if (!legacyUser
            || legacyUser.uid !== data.uid
            || legacyUser.wallet_address.toLowerCase() !== data.walletAddress.toLowerCase()) {
            throw new Error('LEGACY_DEDUP_KEY_COLLISION_REVIEW: existing award owner is not an exact intent match');
          }
          return { operation: undefined as never, acquired: false, legacyRecord: legacy };
        }
      }

      await checkManualCapacity();

      const [operation] = await trx('token_operations')
        .insert({
          operation_key: data.operationKey,
          operation_type: data.operationType,
          legacy_key: data.legacyKey || null,
          request_fingerprint: data.requestFingerprint,
          uid: data.uid,
          wallet_address: data.walletAddress,
          amount: canonicalAmount.decimal,
          session_id: data.sessionId || null,
          provider_id: data.providerId || null,
          ...(data.chargingSessionId ? { charging_session_id: data.chargingSessionId } : {}),
          reservation_id: data.reservationId || null,
          intent_context: data.intentContext || null,
          status: 'submitting',
          movement_outcome: 'unknown',
          error_message: null,
        })
        .returning('*') as TokenOperationRecord[];
      return { operation, acquired: true };
    });
  },

  async markSubmitted(operationKey: string, txHash: string): Promise<TokenOperationRecord> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(txHash);
    const [record] = await db('token_operations')
      .where({ operation_key: operationKey })
      .whereNull('tx_hash')
      .whereIn('status', ['submitting', 'submitted', 'unknown'])
      .update({
        tx_hash: normalizedHash,
        status: 'submitted',
        submitted_at: db.fn.now(),
        diagnostic_context: null,
        error_message: null,
        updated_at: db.fn.now(),
      })
      .returning('*') as TokenOperationRecord[];
    if (!record) {
      const current = await this.findByKey(operationKey);
      if (!current) throw new Error(`Token operation ${operationKey} was not found while saving transaction hash`);
      if (current.tx_hash && current.tx_hash.toLowerCase() !== normalizedHash) {
        throw new Error('TOKEN_OPERATION_TX_HASH_MISMATCH');
      }
      if (current.tx_hash) {
        const [updated] = await db('token_operations')
          .where({ operation_key: operationKey })
          .whereRaw('lower(tx_hash) = lower(?)', [normalizedHash])
          .whereIn('status', ['submitting', 'submitted', 'unknown'])
          .update({
            status: 'submitted',
            submitted_at: db.fn.now(),
            diagnostic_context: null,
            error_message: null,
            updated_at: db.fn.now(),
          })
          .returning('*') as TokenOperationRecord[];
        return updated || current;
      }
      return current;
    }
    return record;
  },

  async markUnknown(
    operationKey: string,
    error: string,
    diagnostic?: TransactionDiagnostic | null,
  ): Promise<TokenOperationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('token_operations')
      .where({ operation_key: operationKey })
      .whereIn('status', ['submitting', 'submitted', 'unknown'])
      .update({
        status: 'unknown',
        error_message: error.slice(0, 500),
        ...(diagnostic === undefined ? {} : { diagnostic_context: diagnostic }),
        updated_at: db.fn.now(),
      })
      .returning('*') as TokenOperationRecord[];
    return record || this.findByKey(operationKey);
  },

  async markConfirmed(operationKey: string, errorMessage?: string | null): Promise<TokenOperationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('token_operations')
      .where({ operation_key: operationKey })
      .whereNotNull('tx_hash')
      .whereIn('status', ['submitting', 'submitted', 'unknown', 'confirmed'])
      .update({
        status: 'confirmed',
        movement_outcome: 'confirmed',
        error_message: errorMessage || null,
        confirmed_at: db.fn.now(),
        updated_at: db.fn.now(),
      })
      .returning('*') as TokenOperationRecord[];
    return record || this.findByKey(operationKey);
  },

  async markProjectionError(operationKey: string, error: string): Promise<TokenOperationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('token_operations')
      .where({ operation_key: operationKey })
      .whereNotNull('tx_hash')
      .whereIn('status', ['submitting', 'submitted', 'unknown', 'confirmed'])
      .update({ status: 'confirmed', error_message: error, updated_at: db.fn.now() })
      .returning('*') as TokenOperationRecord[];
    return record || this.findByKey(operationKey);
  },

  async markProjected(operationKey: string): Promise<TokenOperationRecord | undefined> {
    const db = getDatabase();
    return db.transaction(async trx => {
      // Hold release is serialized with reservation/manual-spend capacity
      // checks. The wallet lock is acquired before the operation lock, which
      // is the same order used by claim().
      const candidate = await trx('token_operations').where({ operation_key: operationKey }).first() as TokenOperationRecord | undefined;
      if (!candidate) return undefined;
      if (candidate.operation_type === 'spend') {
        await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`wallet:${candidate.wallet_address.toLowerCase()}`]);
      }
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [operationKey]);
      const current = await trx('token_operations').where({ operation_key: operationKey }).forUpdate().first() as TokenOperationRecord | undefined;
      if (!current) return undefined;
      if (current.status === 'failed') return current;
      if (!current.tx_hash && decimalUnits(current.amount) !== 0n) return current;
      const movementOutcome: TokenMovementOutcome = decimalUnits(current.amount) === 0n ? 'no_movement' : 'confirmed';
      const [record] = await trx('token_operations')
        .where({ operation_key: operationKey })
        .whereNot({ status: 'failed' })
        .where(query => query.whereNotNull('tx_hash').orWhere('amount', '0'))
        .update({ status: 'projected', movement_outcome: movementOutcome, error_message: null, projected_at: trx.fn.now(), updated_at: trx.fn.now() })
        .returning('*') as TokenOperationRecord[];
      return record || current;
    });
  },

  async markFailed(
    operationKey: string,
    error: string,
    movementOutcome: TokenMovementOutcome = 'review',
    diagnostic?: TransactionDiagnostic | null,
  ): Promise<TokenOperationRecord | undefined> {
    const db = getDatabase();
    return db.transaction(async trx => {
      const candidate = await trx('token_operations').where({ operation_key: operationKey }).first() as TokenOperationRecord | undefined;
      if (!candidate) return undefined;
      if (candidate.operation_type === 'spend') {
        // A no_movement result releases the manual hold. It must use the same
        // wallet lock as reserve/claim so a capacity read cannot race it.
        await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`wallet:${candidate.wallet_address.toLowerCase()}`]);
      }
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [operationKey]);
      const [record] = await trx('token_operations')
        .where({ operation_key: operationKey })
        .whereNotNull('tx_hash')
        // A stale receipt/projection callback must not turn a confirmed
        // movement back into a failed one.  Failed is terminal for this
        // lifecycle; only pre-terminal states may enter it.
        .whereIn('status', ['submitting', 'submitted', 'unknown'])
        .update({
          status: 'failed',
          movement_outcome: movementOutcome,
          error_message: error,
          ...(diagnostic === undefined ? {} : { diagnostic_context: diagnostic }),
          updated_at: trx.fn.now(),
        })
        .returning('*') as TokenOperationRecord[];
      return record || (await trx('token_operations').where({ operation_key: operationKey }).first() as TokenOperationRecord | undefined);
    });
  },

  async markPreflightFailed(
    operationKey: string,
    error: string,
    diagnostic?: TransactionDiagnostic | null,
  ): Promise<TokenOperationRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('token_operations')
      .where({ operation_key: operationKey })
      .whereNull('tx_hash')
      .update({
        status: 'failed',
        movement_outcome: 'no_movement',
        error_message: `PREFLIGHT:${error}`,
        ...(diagnostic === undefined ? {} : { diagnostic_context: diagnostic }),
        updated_at: db.fn.now(),
      })
      .returning('*') as TokenOperationRecord[];
    return record || this.findByKey(operationKey);
  },
};

function assertOperationIntent(
  existing: TokenOperationRecord,
  requested: {
    operationType: TokenOperationType;
    requestFingerprint: string;
    uid: string;
    walletAddress: string;
    amount: string;
    chargingSessionId?: string | null;
  },
  compareAmount: boolean,
): void {
  const sameWallet = existing.wallet_address.toLowerCase() === requested.walletAddress.toLowerCase();
  if (existing.operation_type === 'award' && existing.charging_session_id) {
    if (existing.charging_session_id !== requested.chargingSessionId) {
      throw new Error(
        'TOKEN_OPERATION_CHARGING_SESSION_MISMATCH: original CDR is bound to a different charging session identity; operator review is required',
      );
    }
  }
  if (
    existing.operation_type !== requested.operationType
    || existing.request_fingerprint !== requested.requestFingerprint
    || existing.uid !== requested.uid
    || !sameWallet
    || (compareAmount && existing.amount !== requested.amount)
  ) {
    throw new Error('TOKEN_OPERATION_INTENT_MISMATCH: retry financial intent differs from the original request');
  }
}

/**
 * Signed spend receipt operations.
 */
export const SpendReceipts = {
  async create(data: {
    receiptId: string;
    uid: string;
    walletAddress: string;
    amount: string;
    sessionId?: string | null;
    providerId?: string | null;
    status: string;
    tokenTxHash: string;
    tokenContractAddress: string;
    chainId: number;
    signerAddress: string;
    canonicalPayload: string;
    signature: string;
    issuedAt: Date;
  }): Promise<SpendReceiptRecord> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(data.tokenTxHash, 'token transaction hash');
    const [record] = await db('spend_receipts')
      .insert({
        receipt_id: data.receiptId,
        uid: data.uid,
        wallet_address: data.walletAddress,
        amount: data.amount,
        session_id: data.sessionId || null,
        provider_id: data.providerId || null,
        status: data.status,
        token_tx_hash: normalizedHash,
        token_contract_address: data.tokenContractAddress,
        chain_id: data.chainId,
        signer_address: data.signerAddress,
        canonical_payload: data.canonicalPayload,
        signature: data.signature,
        issued_at: data.issuedAt,
      })
      .returning('*');
    return record;
  },

  async findByReceiptId(receiptId: string): Promise<SpendReceiptRecord | undefined> {
    const db = getDatabase();
    return db('spend_receipts').where({ receipt_id: receiptId }).first();
  },

  async findByTxHash(tokenTxHash: string): Promise<SpendReceiptRecord | undefined> {
    const db = getDatabase();
    const normalizedHash = requireCanonicalTransactionHash(tokenTxHash, 'token transaction hash');
    const matches = await db('spend_receipts')
      .whereRaw('lower(token_tx_hash) = lower(?)', [normalizedHash])
      .limit(2);
    return requireUnambiguousTransactionMatch(matches, 'receipt');
  },

  async findByUid(uid: string): Promise<SpendReceiptRecord[]> {
    const db = getDatabase();
    return db('spend_receipts').where({ uid }).orderBy('issued_at', 'desc');
  },
};

/** Durable session reservations. Active reservations reduce API availability but
 * do not move on-chain tokens until a matching final CDR is received. */
export const SETTLEMENT_CONTEXT_VERSION = 2 as const;
export const SETTLEMENT_CONTEXT_MARKER = 'atomic_claim' as const;

type SettlementDeliveryContext = Pick<SettlementContextRecord, 'deliveredKwh' | 'normalizedThreeDecimal' | 'sourcePrecision'>;

function settlementDeliveryContext(deliveredKwh: number): SettlementDeliveryContext {
  if (!Number.isFinite(deliveredKwh) || deliveredKwh < 0) {
    throw new Error('INVALID_SETTLEMENT_CONTEXT: deliveredKwh must be a finite non-negative value');
  }
  const raw = String(deliveredKwh).trim();
  if (!/^\d+(?:\.\d+)?$/.test(raw) || raw.split('.')[1]?.length > 12) {
    throw new Error('INVALID_SETTLEMENT_CONTEXT: deliveredKwh must be a bounded decimal value');
  }
  const [whole, fraction = ''] = raw.split('.');
  return {
    deliveredKwh: `${whole}.${fraction || '0'}`,
    normalizedThreeDecimal: `${whole}.${fraction.slice(0, 3).padEnd(3, '0')}`,
    sourcePrecision: fraction.length,
  };
}

function atomicSettlementContext(
  reservation: Pick<SpendReservationRecord, 'id' | 'uid' | 'wallet_address' | 'session_id' | 'provider_id' | 'reserved_amount'>,
  deliveredKwh: number,
): SettlementContextRecord {
  const amount = canonicalTokenAmount(reservation.reserved_amount);
  if (!amount) throw new Error('UNSUPPORTED_TOKEN_PRECISION: reservation amount is invalid');
  return {
    version: SETTLEMENT_CONTEXT_VERSION,
    marker: SETTLEMENT_CONTEXT_MARKER,
    reservationId: reservation.id,
    uid: reservation.uid,
    walletAddress: reservation.wallet_address,
    sessionId: reservation.session_id,
    providerId: reservation.provider_id,
    reservedAmount: amount.decimal,
    ...settlementDeliveryContext(deliveredKwh),
  };
}

/** Only a freshly claimed, reservation-bound context may resume a missing spend claim. */
export function isAtomicSettlementClaimContext(
  context: SettlementContextRecord | null | undefined,
  reservation: Pick<SpendReservationRecord, 'id' | 'uid' | 'wallet_address' | 'session_id' | 'provider_id' | 'reserved_amount'>,
  deliveredKwh: number,
): boolean {
  if (!context
    || context.version !== SETTLEMENT_CONTEXT_VERSION
    || context.marker !== SETTLEMENT_CONTEXT_MARKER) return false;
  let expected: SettlementContextRecord;
  try {
    expected = atomicSettlementContext(reservation, deliveredKwh);
  } catch {
    return false;
  }
  const expectedWalletAddress = typeof expected.walletAddress === 'string'
    ? expected.walletAddress.toLowerCase()
    : undefined;
  return context.reservationId === expected.reservationId
    && context.uid === expected.uid
    && typeof context.walletAddress === 'string'
    && expectedWalletAddress !== undefined
    && context.walletAddress.toLowerCase() === expectedWalletAddress
    && context.sessionId === expected.sessionId
    && context.providerId === expected.providerId
    && context.reservedAmount === expected.reservedAmount
    && context.deliveredKwh === expected.deliveredKwh
    && context.normalizedThreeDecimal === expected.normalizedThreeDecimal
    && context.sourcePrecision === expected.sourcePrecision;
}

/**
 * Add the claim marker without discarding compatible evidence written by an
 * older release while the row was still reserved. Conflicting evidence is
 * rejected before the status transition, so a retry cannot silently change
 * the delivered energy that the reservation records.
 */
function atomicClaimSettlementContext(
  reservation: SpendReservationRecord,
  deliveredKwh: number,
): SettlementContextRecord {
  const expected = atomicSettlementContext(reservation, deliveredKwh);
  const existing = reservation.settlement_context;
  if (existing) {
    if (existing.version === SETTLEMENT_CONTEXT_VERSION && existing.marker === SETTLEMENT_CONTEXT_MARKER) {
      if (!isAtomicSettlementClaimContext(existing, reservation, deliveredKwh)) {
        throw new Error('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
      }
    } else {
      if (existing.deliveredKwh !== expected.deliveredKwh
        || (existing.normalizedThreeDecimal !== undefined
          && existing.normalizedThreeDecimal !== expected.normalizedThreeDecimal)
        || (existing.sourcePrecision !== undefined && existing.sourcePrecision !== expected.sourcePrecision)) {
        throw new Error('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
      }
    }
  }
  if (reservation.delivered_kwh !== null && reservation.delivered_kwh !== undefined) {
    const [whole, fraction = ''] = String(reservation.delivered_kwh).split('.');
    const normalized = `${whole}.${fraction.slice(0, 3).padEnd(3, '0')}`;
    if (normalized !== expected.normalizedThreeDecimal) {
      throw new Error('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
    }
  }
  return { ...existing, ...expected };
}

export const SpendReservations = {
  async findByIdForUid(id: string, uid: string): Promise<SpendReservationRecord | undefined> {
    const db = getDatabase();
    return db('spend_reservations').where({ id, uid }).first();
  },

  async getActiveTotal(uid: string, walletAddress?: string): Promise<number> {
    const db = getDatabase();
    // When a wallet is supplied it is the accounting boundary: multiple
    // linked eMAIDs can share the same actual wallet, and their holds must
    // all reduce the same spendable balance. The uid-only form is retained
    // for callers that do not yet have a resolved wallet.
    const query = db('spend_reservations').whereIn('status', ['reserved', 'settling']);
    if (walletAddress) {
      query.whereRaw('lower(wallet_address) = lower(?)', [walletAddress]);
    } else {
      query.where({ uid });
    }
    const row = await query
      .sum({ total: 'reserved_amount' })
      .first();
    return Number(row?.total || 0);
  },

  async findBySession(uid: string, sessionId: string, providerId: string): Promise<SpendReservationRecord | undefined> {
    const db = getDatabase();
    return db('spend_reservations').where({ uid, session_id: sessionId, provider_id: providerId }).first();
  },

  async reserve(data: {
    uid: string;
    walletAddress: string;
    sessionId: string;
    providerId: string;
    amount: number;
    onChainBalance?: number;
    getOnChainBalance?: () => Promise<number>;
    authorizationTxHash?: string;
    authorizationAmount?: number;
  }): Promise<{ reservation: SpendReservationRecord; availableBalance: number; existing: boolean }> {
    const db = getDatabase();
    return db.transaction(async trx => {
      const requestedAmount = canonicalTokenAmount(data.amount);
      if (!requestedAmount) throw new Error('UNSUPPORTED_TOKEN_PRECISION: reservation amount must use at most 2 decimals');
      const authorizationAmount = data.authorizationAmount === undefined
        ? undefined
        : canonicalTokenAmount(data.authorizationAmount);
      if (data.authorizationAmount !== undefined && !authorizationAmount) {
        throw new Error('UNSUPPORTED_TOKEN_PRECISION: authorization amount must use at most 2 decimals');
      }
      // Reservations are backed by the actual wallet.  A contract may have
      // multiple linked eMAIDs, so serialise and total holds by wallet rather
      // than by uid alone.
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`wallet:${data.walletAddress.toLowerCase()}`]);
      const existing = await trx('spend_reservations').where({
        uid: data.uid,
        session_id: data.sessionId,
        provider_id: data.providerId,
      }).first();
      const totalRow = await trx('spend_reservations')
        .whereRaw('lower(wallet_address) = lower(?)', [data.walletAddress])
        .whereIn('status', ['reserved', 'settling'])
        .sum({ total: 'reserved_amount' })
        .first();
      if (existing) {
        if (existing.wallet_address.toLowerCase() !== data.walletAddress.toLowerCase()
          || decimalUnits(existing.reserved_amount) !== requestedAmount.units) {
          throw new Error('RESERVATION_INTENT_MISMATCH: retry does not match the original reservation amount or wallet');
        }
        // A retry returns the original reservation even if the current chain
        // balance has changed since the first request.
        return { reservation: existing, availableBalance: 0, existing: true };
      }
      const onChainBalance = data.getOnChainBalance
        ? await data.getOnChainBalance()
        : data.onChainBalance;
      const availableChainAmount = truncateTokenAmount(onChainBalance);
      if (!availableChainAmount || availableChainAmount.units < 0n) {
        throw new Error('SPEND_BALANCE_UNAVAILABLE: on-chain balance could not be read');
      }
      const unresolvedManual = await trx('token_operations')
        .where({ operation_type: 'spend' })
        .whereNull('reservation_id')
        .whereRaw('lower(wallet_address) = lower(?)', [data.walletAddress])
        .whereNot({ status: 'projected' })
        .where(query => query.whereNull('movement_outcome').orWhereNot('movement_outcome', 'no_movement'))
        .where(query => query.whereNotNull('tx_hash').orWhereIn('status', ['submitting', 'submitted', 'confirmed', 'unknown']))
        .sum({ total: 'amount' })
        .first();
      const availableUnits = availableChainAmount.units
        - decimalUnits(totalRow?.total || 0)
        - decimalUnits(unresolvedManual?.total || 0);
      const availableBalance = Number(availableUnits > 0n ? availableUnits : 0n) / 100;
      if (requestedAmount.units > availableUnits) throw new Error(`INSUFFICIENT_SPARKZ:${availableBalance}`);
      const [reservation] = await trx('spend_reservations').insert({
        uid: data.uid,
        wallet_address: data.walletAddress,
        session_id: data.sessionId,
        provider_id: data.providerId,
        reserved_amount: requestedAmount.decimal,
        authorization_tx_hash: data.authorizationTxHash
          ? requireCanonicalTransactionHash(data.authorizationTxHash, 'authorization transaction hash')
          : null,
        authorization_amount: authorizationAmount?.decimal || null,
        status: 'reserved',
      }).returning('*');
      return { reservation, availableBalance: availableBalance - requestedAmount.value, existing: false };
    });
  },

  async claimForSettlement(
    uid: string,
    sessionId: string,
    providerId: string,
    deliveredKwh: number,
  ): Promise<SpendReservationRecord | undefined> {
    const db = getDatabase();
    return db.transaction(async trx => {
      const current = await trx('spend_reservations')
        .where({ uid, session_id: sessionId, provider_id: providerId, status: 'reserved' })
        .forUpdate()
        .first() as SpendReservationRecord | undefined;
      if (!current) return undefined;

      const context = atomicClaimSettlementContext(current, deliveredKwh);
      const [record] = await trx('spend_reservations')
        .where({ id: current.id, status: 'reserved' })
        .update({
          status: 'settling',
          delivered_kwh: current.delivered_kwh ?? context.normalizedThreeDecimal,
          settlement_context: context,
          error_message: null,
          updated_at: trx.fn.now(),
        })
        .returning('*') as SpendReservationRecord[];
      return record;
    });
  },

  /**
   * Persist the immutable physical settlement context before any token send.
   * A repeated CDR must match byte-for-byte at declared three-decimal
   * precision; a mismatch is a review condition and leaves the original
   * context untouched.
   */
  async persistSettlementContext(id: string, deliveredKwh: number): Promise<SpendReservationRecord> {
    const settlementContext = settlementDeliveryContext(deliveredKwh);
    const db = getDatabase();
    return db.transaction(async trx => {
      const current = await trx('spend_reservations').where({ id }).forUpdate().first() as SpendReservationRecord | undefined;
      if (!current) throw new Error(`Reservation ${id} not found`);
      const existingContext = current.settlement_context;
      if (existingContext) {
        if (existingContext.deliveredKwh !== settlementContext.deliveredKwh) {
          throw new Error('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
        }
        return current;
      }
      if (current.delivered_kwh !== null && current.delivered_kwh !== undefined) {
        const existingRaw = String(current.delivered_kwh);
        const [existingWhole, existingFraction = ''] = existingRaw.split('.');
        const existingNormalized = `${existingWhole}.${existingFraction.slice(0, 3).padEnd(3, '0')}`;
        if (existingNormalized !== settlementContext.normalizedThreeDecimal) throw new Error('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
        return current;
      }
      const [record] = await trx('spend_reservations').where({ id }).update({
        delivered_kwh: settlementContext.normalizedThreeDecimal,
        settlement_context: settlementContext,
        updated_at: trx.fn.now(),
      }).returning('*') as SpendReservationRecord[];
      return record;
    });
  },

  async complete(id: string, deliveredKwh: number, settledAmount: number, txHash?: string): Promise<SpendReservationRecord> {
    const db = getDatabase();
    const normalizedHash = txHash
      ? requireCanonicalTransactionHash(txHash, 'reservation transaction hash')
      : undefined;
    return db.transaction(async trx => {
      // Completion releases part/all of the hold. Acquire the same wallet
      // advisory lock used by reserve/claim before locking the row so a
      // capacity sample cannot observe a stale hold and then race its release.
      const identity = await trx('spend_reservations').where({ id }).first() as Pick<SpendReservationRecord, 'wallet_address'> | undefined;
      if (!identity) throw new Error(`Reservation ${id} not found`);
      await trx.raw('select pg_advisory_xact_lock(hashtext(?))', [`wallet:${identity.wallet_address.toLowerCase()}`]);
      const current = await trx('spend_reservations').where({ id }).forUpdate().first() as SpendReservationRecord | undefined;
      if (!current) throw new Error(`Reservation ${id} not found`);
      if (current.status === 'settled' || current.status === 'released') {
        if (normalizedHash && current.tx_hash && current.tx_hash.toLowerCase() !== normalizedHash) {
          throw new Error('RESERVATION_TX_HASH_MISMATCH');
        }
        return current;
      }
      const reserved = canonicalTokenAmount(String(current.reserved_amount));
      const requestedSettled = canonicalTokenAmount(settledAmount);
      if (!reserved || !requestedSettled) throw new Error('UNSUPPORTED_TOKEN_PRECISION');
      if (!Number.isFinite(deliveredKwh) || deliveredKwh < 0 || !/^\d+(?:\.\d+)?$/.test(String(deliveredKwh))) {
        throw new Error('INVALID_SETTLEMENT_CONTEXT: deliveredKwh must be a bounded decimal value');
      }
      const [deliveredWhole, deliveredFraction = ''] = String(deliveredKwh).split('.');
      const deliveredContext = `${deliveredWhole}.${deliveredFraction.slice(0, 3).padEnd(3, '0')}`;
      const fullDelivered = `${deliveredWhole}.${deliveredFraction || '0'}`;
      if (current.settlement_context && current.settlement_context.deliveredKwh !== fullDelivered) {
        throw new Error('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
      }
      if (!current.settlement_context && current.delivered_kwh !== null && current.delivered_kwh !== undefined) {
        const [existingWhole, existingFraction = ''] = String(current.delivered_kwh).split('.');
        if (`${existingWhole}.${existingFraction.slice(0, 3).padEnd(3, '0')}` !== deliveredContext) {
          throw new Error('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
        }
      }
      const settledUnits = requestedSettled.units < reserved.units ? requestedSettled.units : reserved.units;
      const releasedUnits = reserved.units - settledUnits;
      const boundedSettled = Number(settledUnits) / 100;
      const releasedAmount = Number(releasedUnits) / 100;
      const [record] = await trx('spend_reservations').where({ id }).update({
        status: boundedSettled > 0 ? 'settled' : 'released',
        delivered_kwh: current.delivered_kwh || deliveredContext,
        settlement_context: current.settlement_context || {
          deliveredKwh: fullDelivered,
          normalizedThreeDecimal: deliveredContext,
          sourcePrecision: deliveredFraction.length,
        },
        settled_amount: boundedSettled.toFixed(2),
        released_amount: releasedAmount.toFixed(2),
        tx_hash: normalizedHash || current.tx_hash || null,
        settled_at: trx.fn.now(),
        updated_at: trx.fn.now(),
      }).returning('*');
      return record;
    });
  },

  async retry(id: string, error: string): Promise<void> {
    const db = getDatabase();
    await db.transaction(async trx => {
      const current = await trx('spend_reservations').where({ id }).forUpdate().first() as SpendReservationRecord | undefined;
      if (!current || current.status === 'settled' || current.status === 'released') return;
      // A failed settlement may already have submitted a token transfer.  A
      // reservation must remain claimed until an operator/recovery request
      // can inspect the durable token operation; resetting it to `reserved`
      // would permit a second transfer on replay.
      await trx('spend_reservations').where({ id }).whereNotIn('status', ['settled', 'released']).update({
        status: 'settling', error_message: error, updated_at: trx.fn.now(),
      });
    });
  },
};

/**
 * Append-only audit log operations.
 */
export const AuditLogs = {
  async create(data: {
    eventType: string;
    actorType: string;
    actorId?: string | null;
    targetType?: string | null;
    targetId?: string | null;
    status: string;
    metadata?: Record<string, unknown>;
  }): Promise<AuditLogRecord | undefined> {
    const db = getDatabase();
    const [record] = await db('audit_logs')
      .insert({
        event_type: data.eventType,
        actor_type: data.actorType,
        actor_id: data.actorId || null,
        target_type: data.targetType || null,
        target_id: data.targetId || null,
        status: data.status,
        metadata: data.metadata || {},
      })
      .returning('*');
    return record;
  },

  async findByTarget(targetType: string, targetId: string): Promise<AuditLogRecord[]> {
    const db = getDatabase();
    return db('audit_logs')
      .where({ target_type: targetType, target_id: targetId })
      .orderBy('created_at', 'desc');
  },

  async getRecent(limit = 100, filters?: {
    status?: string;
    eventType?: string;
  }): Promise<AuditLogRecord[]> {
    const db = getDatabase();
    let query = db('audit_logs').orderBy('created_at', 'desc').limit(limit);
    if (filters?.status) {
      query = query.where({ status: filters.status });
    }
    if (filters?.eventType) {
      query = query.where({ event_type: filters.eventType });
    }
    return query;
  },

  async getSince(since: Date, limit = 5000, filters?: {
    status?: string;
    eventType?: string;
  }): Promise<AuditLogRecord[]> {
    const db = getDatabase();
    let query = db('audit_logs')
      .where('created_at', '>=', since)
      .orderBy('created_at', 'desc')
      .limit(limit);
    if (filters?.status) {
      query = query.where({ status: filters.status });
    }
    if (filters?.eventType) {
      query = query.where({ event_type: filters.eventType });
    }
    return query;
  },
};

/**
 * Reconciliation report operations.
 */
export const ReconciliationReports = {
  async create(data: {
    status: string;
    checkedCount: number;
    matchedCount: number;
    mismatchCount: number;
    items: Record<string, unknown>[];
    metadata?: Record<string, unknown>;
  }): Promise<ReconciliationReportRecord> {
    const db = getDatabase();
    const [record] = await db('reconciliation_reports')
      .insert({
        status: data.status,
        checked_count: data.checkedCount,
        matched_count: data.matchedCount,
        mismatch_count: data.mismatchCount,
        // node-postgres treats a JavaScript array as a PostgreSQL array. The
        // column is JSON, so explicitly serialise the reconciliation items to
        // preserve the report shape on real PostgreSQL connections.
        items: JSON.stringify(data.items),
        metadata: data.metadata || {},
      })
      .returning('*');
    return record;
  },

  async latest(): Promise<ReconciliationReportRecord | undefined> {
    const db = getDatabase();
    return db('reconciliation_reports').orderBy('created_at', 'desc').first();
  },

  async getRecent(limit = 20): Promise<ReconciliationReportRecord[]> {
    const db = getDatabase();
    return db('reconciliation_reports')
      .orderBy('created_at', 'desc')
      .limit(limit);
  },
};
