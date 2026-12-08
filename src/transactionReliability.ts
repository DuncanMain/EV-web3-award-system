import { ethers } from 'ethers';
import {
  decryptAwardRecoveryTransaction,
  isAwardTransactionRecoveryCaptureEnabled,
  TreasuryTransactionPreparationError,
  TreasuryTransactions,
  TreasuryTransactionTargetType,
} from './database/service';
import type { TreasuryTransactionLeaseRecord } from './database/service';
import { canonicalTokenAmount, requireCanonicalTransactionHash } from './database/tokenOperation';
import {
  extractRpcDiagnostic,
  isTransientRpcReadError,
  withNullableRpcReadRetry,
  withRpcReadRetry,
} from './rpcProvider';
import type {
  PreparedTransactionContext,
  PreparedTreasuryTransaction,
  TransactionDiagnostic,
  TransactionDiagnosticCategory,
  TransactionDiagnosticStage,
} from './types';

export interface TreasuryTransactionRequest {
  operationKey: string;
  targetOperationKey?: string;
  targetType: TreasuryTransactionTargetType;
  signer: ethers.Signer;
  chainId: string | number;
  to: string;
  data?: string;
  value?: ethers.BigNumberish;
  accessList?: ethers.AccessList;
}

export interface TransactionReliabilityResult {
  txHash: string;
  context: PreparedTransactionContext;
  broadcasted: boolean;
  alreadyPrepared: boolean;
}

export interface ReplaySavedAwardTransactionRequest {
  operationKey: string;
  txHash: string;
  provider: ethers.Provider;
  signerAddress: string;
  chainId: string | number;
  tokenContractAddress: string;
  recipient: string;
  amountUnits: ethers.BigNumberish;
}

export type ReplaySavedAwardTransactionOutcome =
  | 'pending'
  | 'review'
  | 'sent'
  | 'receipt_present'
  | 'no_movement';

export interface ReplaySavedAwardTransactionResult {
  outcome: ReplaySavedAwardTransactionOutcome;
  txHash: string;
  retryable: boolean;
  reasonCode?: string;
}

export class TransactionReliabilityError extends Error {
  readonly diagnostic: TransactionDiagnostic;

  constructor(diagnostic: TransactionDiagnostic) {
    super(diagnostic.errorCode);
    this.name = 'TransactionReliabilityError';
    this.diagnostic = diagnostic;
  }
}

/** A diagnostic at or before durable hash persistence proves no broadcast. */
export function isPreBroadcastTransactionDiagnostic(diagnostic: TransactionDiagnostic | undefined): boolean {
  return Boolean(diagnostic
    && !diagnostic.savedHash
    && ['asset_context', 'preflight', 'prepare', 'persist_hash'].includes(diagnostic.stage));
}

function boundedString(value: unknown, max = 96): string | undefined {
  if (value === undefined || value === null) return undefined;
  const text = String(value).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return text ? text.slice(0, max) : undefined;
}

function safeProviderDetails(error: unknown): Pick<
  TransactionDiagnostic,
  'providerCode' | 'rpcCode' | 'httpStatus' | 'traceId' | 'rpcEndpoint' | 'rpcFailover'
> {
  const details = extractRpcDiagnostic(error);
  return {
    ...(details.providerCode ? { providerCode: details.providerCode } : {}),
    ...(details.rpcCode === undefined ? {} : { rpcCode: details.rpcCode }),
    ...(details.httpStatus === undefined ? {} : { httpStatus: details.httpStatus }),
    ...(details.traceId ? { traceId: details.traceId } : {}),
    ...(details.endpointLabel ? { rpcEndpoint: details.endpointLabel } : {}),
    ...(details.failover?.length ? { rpcFailover: details.failover } : {}),
  };
}

function diagnosticFor(
  stage: TransactionDiagnosticStage,
  errorCode: string,
  error: unknown,
  options: {
    rpcMethod?: string;
    retryable?: boolean;
    category?: TransactionDiagnosticCategory;
    savedHash?: string;
    nonce?: number;
  } = {},
): TransactionDiagnostic {
  return {
    stage,
    errorCode,
    retryable: options.retryable ?? false,
    ...(options.category ? { category: options.category } : {}),
    ...(options.rpcMethod ? { rpcMethod: options.rpcMethod } : {}),
    ...safeProviderDetails(error),
    ...(options.savedHash ? { savedHash: options.savedHash } : {}),
    ...(options.nonce === undefined ? {} : { nonce: options.nonce }),
  };
}

export function createTransactionDiagnostic(
  stage: TransactionDiagnosticStage,
  errorCode: string,
  error: unknown,
  options: {
    rpcMethod?: string;
    retryable?: boolean;
    category?: TransactionDiagnosticCategory;
    savedHash?: string;
    nonce?: number;
  } = {},
): TransactionDiagnostic {
  return diagnosticFor(stage, errorCode, error, options);
}

function requestValue(value: ethers.BigNumberish | undefined): bigint {
  if (value === undefined) return 0n;
  return BigInt(value.toString());
}

function toContext(
  request: TreasuryTransactionRequest,
  signerAddress: string,
  nonce: number,
  tx: ethers.TransactionRequest,
): PreparedTransactionContext {
  const accessList = tx.accessList as unknown;
  let normalizedAccessList: Array<[string, string[]]> | undefined;
  if (accessList !== null && accessList !== undefined) {
    const entries = accessList as unknown[];
    normalizedAccessList = entries.map(entry => {
      if (Array.isArray(entry)) {
        return [ethers.getAddress(String(entry[0])), [...(entry[1] as string[])]] as [string, string[]];
      }
      const objectEntry = entry as { address?: unknown; storageKeys?: unknown };
      if (typeof objectEntry.address !== 'string' || !Array.isArray(objectEntry.storageKeys)) {
        throw new Error('INVALID_ACCESS_LIST');
      }
      return [ethers.getAddress(objectEntry.address), objectEntry.storageKeys.map(key => String(key))] as [string, string[]];
    });
  }
  const context: PreparedTransactionContext = {
    chainId: String(request.chainId),
    signerAddress,
    nonce,
    to: ethers.getAddress(request.to),
    // `baseRequest` always supplies data to ethers, including the explicit
    // `0x` value for native transfers. Persist that actual signing field so a
    // standalone lease can be compared against the complete request intent.
    data: typeof tx.data === 'string' ? tx.data : '0x',
    value: requestValue(request.value).toString(),
    ...(tx.gasLimit === undefined || tx.gasLimit === null ? {} : { gasLimit: BigInt(tx.gasLimit.toString()).toString() }),
    ...(tx.gasPrice === undefined || tx.gasPrice === null ? {} : { gasPrice: BigInt(tx.gasPrice.toString()).toString() }),
    ...(tx.maxFeePerGas === undefined || tx.maxFeePerGas === null ? {} : { maxFeePerGas: BigInt(tx.maxFeePerGas.toString()).toString() }),
    ...(tx.maxPriorityFeePerGas === undefined || tx.maxPriorityFeePerGas === null ? {} : { maxPriorityFeePerGas: BigInt(tx.maxPriorityFeePerGas.toString()).toString() }),
    ...(tx.type === undefined || tx.type === null
      ? (tx.gasPrice === undefined || tx.gasPrice === null ? {} : { type: 0 })
      : { type: Number(tx.type) }),
    ...(normalizedAccessList === undefined ? {} : { accessList: normalizedAccessList }),
  };
  return context;
}

/**
 * Prepare, durably save, and broadcast one treasury transaction. Reads are
 * retried within the existing bounded read policy. One signed transaction
 * identity is retained; an ambiguous raw send may be replayed to a configured
 * fallback endpoint using the same bytes and original hash.
 */
export async function prepareAndBroadcastTransaction(
  request: TreasuryTransactionRequest,
): Promise<TransactionReliabilityResult> {
  const provider = request.signer.provider;
  if (!provider) {
    const diagnostic = diagnosticFor('asset_context', 'PROVIDER_REQUIRED', undefined, {
      retryable: true,
      category: 'rpc_unavailable',
    });
    throw new TransactionReliabilityError(diagnostic);
  }

  let signerAddress: string;
  try {
    signerAddress = ethers.getAddress(await request.signer.getAddress());
  } catch (error) {
    throw new TransactionReliabilityError(diagnosticFor('prepare', 'SIGNER_ADDRESS_UNAVAILABLE', error, {
      rpcMethod: 'signer.getAddress', retryable: true, category: 'rpc_unavailable',
    }));
  }

  const prepared = await TreasuryTransactions.prepare({
    operationKey: request.operationKey,
    targetOperationKey: request.targetOperationKey,
    targetType: request.targetType,
    chainId: request.chainId,
    signerAddress,
    to: request.to,
    data: request.data,
    value: request.value,
    accessList: request.accessList,
    getPendingNonce: async () => {
      try {
        return await withRpcReadRetry(() => provider.getTransactionCount(signerAddress, 'pending'));
      } catch (error) {
        throw new TransactionReliabilityError(diagnosticFor('prepare', 'RPC_READ_UNAVAILABLE', error, {
          rpcMethod: 'eth_getTransactionCount',
          retryable: isTransientRpcReadError(error),
          category: 'rpc_unavailable',
        }));
      }
    },
    prepare: async nonce => {
      let feeData: ethers.FeeData;
      try {
        feeData = await withRpcReadRetry(() => provider.getFeeData());
      } catch (error) {
        throw new TransactionReliabilityError(diagnosticFor('prepare', 'RPC_READ_UNAVAILABLE', error, {
          rpcMethod: 'provider.getFeeData',
          retryable: isTransientRpcReadError(error),
          category: 'rpc_unavailable', nonce,
        }));
      }

      const baseRequest: ethers.TransactionRequest = {
        to: request.to,
        data: request.data || '0x',
        value: requestValue(request.value),
        nonce,
        chainId: request.chainId,
        ...(request.accessList === undefined ? {} : { accessList: request.accessList }),
      };
      if (feeData.maxFeePerGas !== null && feeData.maxPriorityFeePerGas !== null) {
        baseRequest.type = 2;
        baseRequest.maxFeePerGas = feeData.maxFeePerGas;
        baseRequest.maxPriorityFeePerGas = feeData.maxPriorityFeePerGas;
      } else if (feeData.gasPrice !== null) {
        baseRequest.gasPrice = feeData.gasPrice;
      } else {
        throw new TransactionReliabilityError(diagnosticFor('prepare', 'FEE_DATA_UNAVAILABLE', undefined, {
          rpcMethod: 'provider.getFeeData', retryable: true, category: 'rpc_unavailable', nonce,
        }));
      }

      try {
        baseRequest.gasLimit = await withRpcReadRetry(() => provider.estimateGas({
          ...baseRequest,
          from: signerAddress,
        }));
      } catch (error) {
        const retryable = isTransientRpcReadError(error);
        throw new TransactionReliabilityError(diagnosticFor(
          'prepare',
          retryable ? 'RPC_READ_UNAVAILABLE' : 'TRANSACTION_ESTIMATE_REJECTED',
          error,
          {
          rpcMethod: 'eth_estimateGas',
          retryable,
          category: retryable ? 'rpc_unavailable' : 'preflight', nonce,
          },
        ));
      }

      let rawTransaction: string;
      try {
        if (typeof (request.signer as ethers.Signer & { signTransaction?: unknown }).signTransaction !== 'function') {
          throw new Error('SIGN_TRANSACTION_UNAVAILABLE');
        }
        rawTransaction = await (request.signer as ethers.Signer & { signTransaction(tx: ethers.TransactionRequest): Promise<string> }).signTransaction(baseRequest);
      } catch (error) {
        throw new TransactionReliabilityError(diagnosticFor('prepare', 'SIGN_TRANSACTION_FAILED', error, {
          rpcMethod: 'signTransaction', retryable: false, category: 'preflight', nonce,
        }));
      }
      const txHash = ethers.keccak256(rawTransaction);
      let context: PreparedTransactionContext;
      try {
        context = toContext(request, signerAddress, nonce, baseRequest);
      } catch (error) {
        throw new TransactionReliabilityError(diagnosticFor('prepare', 'SIGNING_CONTEXT_INVALID', error, {
          retryable: false, category: 'preflight', nonce,
        }));
      }
      return {
        txHash,
        rawTransaction,
        context,
      } satisfies PreparedTreasuryTransaction;
    },
  }).catch(error => {
    if (error instanceof TransactionReliabilityError) throw error;
    const preparationMessage = error instanceof Error ? error.message : String(error);
    const preparationCode = preparationMessage.split(':', 1)[0].slice(0, 96);
    // These are bounded coordinator outcomes from TreasuryTransactions.prepare.
    // They happen before the signed hash is durably saved and must retain their
    // real stage/code instead of being reported as hash-persistence failures.
    const coordinatorDiagnostics: Record<string, {
      stage: TransactionDiagnosticStage;
      retryable: boolean;
      category: TransactionDiagnosticCategory;
      rpcMethod?: string;
    }> = {
      TREASURY_NONCE_LOCK_TIMEOUT: {
        stage: 'prepare',
        retryable: true,
        category: 'database_unavailable',
      },
      TREASURY_NONCE_BUSY_RETRYABLE: {
        stage: 'prepare',
        retryable: true,
        category: 'database_unavailable',
      },
      TREASURY_PENDING_NONCE_UNAVAILABLE: {
        stage: 'prepare',
        retryable: true,
        category: 'rpc_unavailable',
        rpcMethod: 'eth_getTransactionCount',
      },
      TREASURY_NONCE_UNAVAILABLE: {
        stage: 'prepare',
        retryable: true,
        category: 'database_unavailable',
      },
      TREASURY_NONCE_GAP_REQUIRES_REVIEW: {
        stage: 'prepare',
        retryable: false,
        category: 'review_required',
      },
    };
    const coordinatorDiagnostic = error instanceof TreasuryTransactionPreparationError
      ? coordinatorDiagnostics[preparationCode]
      : undefined;
    const permanentPreparationCodes = [
      'TREASURY_TRANSACTION_INTENT_MISMATCH',
      'TREASURY_TRANSACTION_CONTEXT_MISMATCH',
      'TOKEN_OPERATION_NOT_FOUND',
      'TOKEN_OPERATION_TERMINAL_STATE',
      'TOKEN_OPERATION_TX_HASH_MISMATCH',
      'APPROVAL_PREPARATION_NOT_FOUND',
      'APPROVAL_PREPARATION_TERMINAL_STATE',
      'APPROVAL_FUNDING_ATTEMPT_MISMATCH',
      'APPROVAL_FUNDING_TX_HASH_MISMATCH',
      'AWARD_RECOVERY_CAPTURE_FAILED',
    ];
    const permanentPreparationCode = error instanceof TreasuryTransactionPreparationError
      ? permanentPreparationCodes.find(code => code === preparationCode)
      : undefined;
    const permanentPreparation = error instanceof TreasuryTransactionPreparationError
      && Boolean(permanentPreparationCode);
    const diagnostic = diagnosticFor(
      coordinatorDiagnostic?.stage
        ?? (error instanceof TreasuryTransactionPreparationError ? 'persist_hash' : 'prepare'),
      coordinatorDiagnostic
        ? preparationCode
        : permanentPreparationCode
        ? permanentPreparationCode
        : error instanceof TreasuryTransactionPreparationError ? 'TRANSACTION_HASH_PERSISTENCE_FAILED' : 'TRANSACTION_PREPARATION_FAILED',
      error,
      {
        retryable: coordinatorDiagnostic?.retryable ?? !permanentPreparation,
        category: coordinatorDiagnostic?.category
          ?? (permanentPreparation ? 'review_required' : 'database_unavailable'),
        ...(coordinatorDiagnostic?.rpcMethod ? { rpcMethod: coordinatorDiagnostic.rpcMethod } : {}),
      },
    );
    throw new TransactionReliabilityError(diagnostic);
  });

  if (prepared.alreadyPrepared) {
    // A committed `prepared` lease means the signed bytes were saved but the
    // process may have stopped before broadcast. Raw bytes are intentionally
    // never persisted, so a retry cannot safely send this transaction. Keep
    // the original hash and move the lease/target into review instead of
    // pretending that the chain saw it.
    if (prepared.lease.status === 'prepared') {
      const diagnostic = diagnosticFor('persist_hash', 'TRANSACTION_PREPARED_REVIEW_REQUIRED', undefined, {
        retryable: false,
        category: 'review_required',
        savedHash: prepared.lease.tx_hash,
        nonce: Number.isSafeInteger(Number(prepared.lease.nonce)) ? Number(prepared.lease.nonce) : undefined,
      });
      try {
        await TreasuryTransactions.markUnknown(request.operationKey, diagnostic);
      } catch {
        // The in-memory diagnostic remains authoritative if the durable
        // review-state update is temporarily unavailable.
      }
      throw new TransactionReliabilityError(diagnostic);
    }
    return {
      txHash: prepared.lease.tx_hash,
      context: prepared.lease.tx_context,
      broadcasted: false,
      alreadyPrepared: true,
    };
  }

  try {
    const response = await provider.broadcastTransaction(
      // The raw bytes exist only for this in-memory call and are not included
      // in the diagnostic or durable lease.
      prepared.rawTransaction as string,
    );
    if (response.hash.toLowerCase() !== prepared.lease.tx_hash.toLowerCase()) {
      const diagnostic = diagnosticFor('broadcast', 'BROADCAST_HASH_MISMATCH', undefined, {
        rpcMethod: 'eth_sendRawTransaction', retryable: false, category: 'review_required',
        savedHash: prepared.lease.tx_hash, nonce: Number(prepared.lease.nonce),
      });
      try {
        await TreasuryTransactions.markUnknown(request.operationKey, diagnostic);
      } catch {
        // The in-memory diagnostic remains authoritative if the durable
        // review-state update is temporarily unavailable.
      }
      throw new TransactionReliabilityError(diagnostic);
    }
    await TreasuryTransactions.markSubmitted(request.operationKey, prepared.lease.tx_hash);
    return {
      txHash: prepared.lease.tx_hash,
      context: prepared.lease.tx_context,
      broadcasted: true,
      alreadyPrepared: false,
    };
  } catch (error) {
    if (error instanceof TransactionReliabilityError) throw error;
    const diagnostic = diagnosticFor('broadcast', 'CHAIN_OUTCOME_UNKNOWN', error, {
      rpcMethod: 'eth_sendRawTransaction', retryable: false, category: 'review_required',
      savedHash: prepared.lease.tx_hash, nonce: Number(prepared.lease.nonce),
    });
    try {
      await TreasuryTransactions.markUnknown(request.operationKey, diagnostic);
    } catch {
      // The in-memory diagnostic remains authoritative if the durable
      // review-state update is temporarily unavailable.
    }
    throw new TransactionReliabilityError(diagnostic);
  }
}

const AWARD_TRANSFER_INTERFACE = new ethers.Interface(['function transfer(address to,uint256 amount)']);
const AWARD_RECOVERY_READ_RETRY = { maxAttempts: 3, timeoutMs: 5_000, delayMs: 100 };

function replayHash(value: unknown): string | undefined {
  try {
    return requireCanonicalTransactionHash(value, 'saved award transaction hash');
  } catch {
    return undefined;
  }
}

function replayAddress(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    return ethers.getAddress(value);
  } catch {
    return undefined;
  }
}

function replayAmount(value: unknown): bigint | undefined {
  try {
    const amount = BigInt(String(value));
    return amount >= 0n ? amount : undefined;
  } catch {
    return undefined;
  }
}

function replayResult(
  outcome: ReplaySavedAwardTransactionOutcome,
  txHash: string,
  retryable: boolean,
  reasonCode?: string,
): ReplaySavedAwardTransactionResult {
  return {
    outcome,
    txHash,
    retryable,
    ...(reasonCode ? { reasonCode } : {}),
  };
}

function replayDiagnostic(
  stage: TransactionDiagnosticStage,
  errorCode: string,
  txHash: string,
  nonce: number,
  retryable: boolean,
  category: TransactionDiagnosticCategory,
): TransactionDiagnostic {
  return diagnosticFor(stage, errorCode, undefined, {
    savedHash: txHash,
    nonce,
    retryable,
    category,
  });
}

async function bestEffortMarkRecoveryUnknown(
  operationKey: string,
  txHash: string,
  nonce: number,
  errorCode: string,
  retryable: boolean,
): Promise<void> {
  try {
    await TreasuryTransactions.markUnknown(
      operationKey,
      replayDiagnostic('broadcast', errorCode, txHash, nonce, retryable, 'confirmation_pending'),
    );
  } catch {
    // The saved hash remains the no-replacement recovery identity if the
    // diagnostic state write is temporarily unavailable.
  }
}

function savedAwardIntentMatches(
  request: ReplaySavedAwardTransactionRequest,
  recovery: NonNullable<Awaited<ReturnType<typeof TreasuryTransactions.getAwardRecoveryForReplay>>>,
  tokenContractAddress: string,
  recipient: string,
  amountUnits: bigint,
): boolean {
  const lease = recovery.lease;
  const operation = recovery.operation;
  const context = lease.tx_context;
  if (!operation
    || operation.operation_type !== 'award'
    || !['submitting', 'submitted', 'unknown'].includes(operation.status)
    || !context) return false;
  const leaseHash = replayHash(lease.tx_hash);
  if (!leaseHash || (operation.tx_hash && replayHash(operation.tx_hash) !== leaseHash)) return false;
  if (replayAddress(operation.wallet_address)?.toLowerCase() !== recipient.toLowerCase()) return false;
  const canonicalAmount = canonicalTokenAmount(operation.amount);
  if (!canonicalAmount || canonicalAmount.units <= 0n) return false;
  let persistedAmount: bigint;
  try {
    persistedAmount = ethers.parseUnits(canonicalAmount.decimal, 18);
  } catch {
    return false;
  }
  if (persistedAmount !== amountUnits) return false;

  const expectedChain = String(request.chainId);
  const expectedSigner = replayAddress(request.signerAddress);
  const persistedSigner = replayAddress(context.signerAddress);
  const persistedTo = replayAddress(context.to);
  const leaseSigner = replayAddress(lease.signer_address);
  if (!expectedSigner || !persistedSigner || !leaseSigner || !persistedTo) return false;
  if (lease.chain_id !== expectedChain
    || context.chainId !== expectedChain
    || leaseSigner.toLowerCase() !== expectedSigner.toLowerCase()
    || persistedSigner.toLowerCase() !== expectedSigner.toLowerCase()
    || persistedTo.toLowerCase() !== tokenContractAddress.toLowerCase()
    || String(context.value || '0') !== '0') return false;

  const assetContext = operation.intent_context?.assetContext;
  if (!assetContext || typeof assetContext !== 'object') return false;
  const asset = assetContext as Record<string, unknown>;
  const assetContract = replayAddress(asset.tokenContractAddress);
  const assetSigner = replayAddress(asset.signerAddress);
  if (!assetContract || !assetSigner
    || assetContract.toLowerCase() !== tokenContractAddress.toLowerCase()
    || String(asset.chainId) !== expectedChain
    || assetSigner.toLowerCase() !== expectedSigner.toLowerCase()) return false;

  const expectedData = AWARD_TRANSFER_INTERFACE.encodeFunctionData('transfer', [recipient, amountUnits]);
  return (context.data || '0x').toLowerCase() === expectedData.toLowerCase();
}

function transactionMatchesSavedAward(
  transaction: ethers.TransactionResponse,
  rawTransaction: string,
  request: ReplaySavedAwardTransactionRequest,
  txHash: string,
  tokenContractAddress: string,
  recipient: string,
  amountUnits: bigint,
  nonce: number,
): boolean {
  const expectedData = AWARD_TRANSFER_INTERFACE.encodeFunctionData('transfer', [recipient, amountUnits]);
  const transactionHash = replayHash(transaction.hash);
  const transactionTo = transaction.to ? replayAddress(transaction.to) : undefined;
  const transactionFrom = replayAddress(transaction.from);
  if (transactionHash !== txHash
    || !transactionFrom
    || transactionFrom.toLowerCase() !== request.signerAddress.toLowerCase()
    || !transactionTo
    || transactionTo.toLowerCase() !== tokenContractAddress.toLowerCase()
    || transaction.data.toLowerCase() !== expectedData.toLowerCase()
    || transaction.value !== 0n
    || Number(transaction.nonce) !== nonce) return false;
  if (transaction.chainId !== undefined && String(transaction.chainId) !== String(request.chainId)) return false;
  // Keep this comparison explicit: the decrypted bytes are the only payload
  // that may be submitted, even if a provider reconstructs an equivalent
  // transaction object.
  return ethers.keccak256(rawTransaction) === txHash;
}

/**
 * Replays the exact encrypted bytes for an unresolved ordinary award.  This
 * path never signs, changes nonce, or submits a replacement.  A null receipt
 * plus a missing transaction is the only state in which the exact bytes are
 * sent; every read/send ambiguity remains pending for a later claim.
 */
export async function replaySavedAwardTransaction(
  request: ReplaySavedAwardTransactionRequest,
): Promise<ReplaySavedAwardTransactionResult> {
  const suppliedHash = replayHash(request.txHash);
  const resultHash = suppliedHash || (typeof request.txHash === 'string' ? request.txHash.trim().slice(0, 66).toLowerCase() : '');
  if (!isAwardTransactionRecoveryCaptureEnabled()) {
    return replayResult('review', resultHash, false, 'AWARD_RECOVERY_DISABLED');
  }
  if (!suppliedHash) return replayResult('review', resultHash, false, 'AWARD_RECOVERY_HASH_INVALID');

  const tokenContractAddress = replayAddress(request.tokenContractAddress);
  const recipient = replayAddress(request.recipient);
  const signerAddress = replayAddress(request.signerAddress);
  const amountUnits = replayAmount(request.amountUnits);
  if (!tokenContractAddress || !recipient || !signerAddress || amountUnits === undefined || amountUnits <= 0n) {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_EXPECTED_INTENT_INVALID');
  }
  const expectedChain = String(request.chainId);
  if (!/^\d+$/.test(expectedChain)) {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_CHAIN_INVALID');
  }

  let recovery: Awaited<ReturnType<typeof TreasuryTransactions.getAwardRecoveryForReplay>>;
  try {
    recovery = await TreasuryTransactions.getAwardRecoveryForReplay(request.operationKey);
  } catch {
    return replayResult('pending', suppliedHash, true, 'AWARD_RECOVERY_STATE_UNAVAILABLE');
  }
  if (!recovery) return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_NOT_FOUND');
  const savedHash = replayHash(recovery.lease.tx_hash);
  if (!savedHash || savedHash !== suppliedHash) {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_HASH_MISMATCH');
  }
  if (recovery.recoveryCompletedAt) {
    return replayResult('receipt_present', suppliedHash, false, 'AWARD_RECOVERY_ALREADY_COMPLETED');
  }
  if (!['prepared', 'submitted', 'unknown'].includes(recovery.lease.status)) {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_TERMINAL_STATE');
  }
  if (!recovery.recoveryKeyId
    || !recovery.recoveryIv
    || !recovery.recoveryAuthTag
    || !recovery.recoveryCiphertext) {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_BYTES_UNAVAILABLE');
  }
  if (!savedAwardIntentMatches(
    { ...request, signerAddress },
    recovery,
    tokenContractAddress,
    recipient,
    amountUnits,
  )) {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_INTENT_MISMATCH');
  }

  const nonce = Number(recovery.lease.nonce);
  if (!Number.isSafeInteger(nonce) || nonce < 0) {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_NONCE_INVALID');
  }

  // Check the original hash's receipt before decrypting or sending anything.
  let receipt: ethers.TransactionReceipt | null;
  try {
    receipt = await withNullableRpcReadRetry(
      () => request.provider.getTransactionReceipt(suppliedHash),
      AWARD_RECOVERY_READ_RETRY,
    );
  } catch {
    return replayResult('pending', suppliedHash, true, 'AWARD_RECOVERY_RECEIPT_READ_UNAVAILABLE');
  }
  if (receipt) {
    const receiptHash = replayHash((receipt as unknown as { hash?: unknown; transactionHash?: unknown }).hash)
      || replayHash((receipt as unknown as { transactionHash?: unknown }).transactionHash);
    // A receipt without an exact hash is not evidence for this lease.  In
    // particular, never mark a reverted receipt or clear recovery state from
    // a provider object that omits/rewrites its transaction identity.
    if (!receiptHash || receiptHash !== suppliedHash) {
      return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_RECEIPT_HASH_MISMATCH');
    }
    if (receipt.status === null || receipt.status === undefined) {
      return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_RECEIPT_STATUS_INVALID');
    }
    const status = Number(receipt.status);
    if (status === 1) {
      try { await TreasuryTransactions.markSubmitted(request.operationKey, suppliedHash); } catch { /* retry-safe */ }
      return replayResult('receipt_present', suppliedHash, false);
    }
    if (status === 0) {
      const diagnostic = replayDiagnostic('receipt', 'AWARD_TRANSACTION_REVERTED', suppliedHash, nonce, false, 'review_required');
      let failedLease: TreasuryTransactionLeaseRecord | undefined;
      try {
        failedLease = await TreasuryTransactions.markFailed(request.operationKey, diagnostic);
      } catch {
        // Keep the recovery due until the definitive no-movement marker is
        // durable; clearing its payload before that marker would hide a
        // reservation handoff that still needs review.
      }
      if (failedLease?.status === 'failed') {
        try { await TreasuryTransactions.completeAwardRecovery(request.operationKey); } catch { /* bounded cleanup can retry */ }
      }
      return replayResult('no_movement', suppliedHash, false, 'AWARD_TRANSACTION_REVERTED');
    }
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_RECEIPT_STATUS_INVALID');
  }

  let rawTransaction: string;
  try {
    rawTransaction = decryptAwardRecoveryTransaction({
      keyId: recovery.recoveryKeyId,
      iv: recovery.recoveryIv,
      authTag: recovery.recoveryAuthTag,
      ciphertext: recovery.recoveryCiphertext,
    });
  } catch (error) {
    const code = error instanceof Error && error.message === 'AWARD_RECOVERY_KEY_UNAVAILABLE'
      ? 'AWARD_RECOVERY_KEY_UNAVAILABLE'
      : 'AWARD_RECOVERY_PAYLOAD_INVALID';
    return replayResult('review', suppliedHash, false, code);
  }

  let parsed: ethers.Transaction;
  try {
    parsed = ethers.Transaction.from(rawTransaction);
  } catch {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_PAYLOAD_INVALID');
  }
  const expectedData = AWARD_TRANSFER_INTERFACE.encodeFunctionData('transfer', [recipient, amountUnits]);
  const parsedFrom = parsed.from ? replayAddress(parsed.from) : undefined;
  const parsedTo = parsed.to ? replayAddress(parsed.to) : undefined;
  const context = recovery.lease.tx_context;
  if (ethers.keccak256(rawTransaction) !== suppliedHash
    || !parsedFrom
    || parsedFrom.toLowerCase() !== signerAddress.toLowerCase()
    || parsedTo?.toLowerCase() !== tokenContractAddress.toLowerCase()
    || String(parsed.chainId) !== expectedChain
    || parsed.nonce !== nonce
    || parsed.value !== 0n
    || parsed.data.toLowerCase() !== expectedData.toLowerCase()
    || !context
    || context.chainId !== expectedChain
    || context.signerAddress.toLowerCase() !== signerAddress.toLowerCase()
    || context.nonce !== nonce
    || context.to.toLowerCase() !== tokenContractAddress.toLowerCase()
    || (context.data || '0x').toLowerCase() !== expectedData.toLowerCase()
    || String(context.value || '0') !== '0') {
    return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_PAYLOAD_INTENT_MISMATCH');
  }

  let existingTransaction: ethers.TransactionResponse | null;
  try {
    existingTransaction = await withNullableRpcReadRetry(
      () => request.provider.getTransaction(suppliedHash),
      AWARD_RECOVERY_READ_RETRY,
    );
  } catch {
    return replayResult('pending', suppliedHash, true, 'AWARD_RECOVERY_TRANSACTION_READ_UNAVAILABLE');
  }
  if (existingTransaction) {
    if (!transactionMatchesSavedAward(
      existingTransaction,
      rawTransaction,
      { ...request, signerAddress },
      suppliedHash,
      tokenContractAddress,
      recipient,
      amountUnits,
      nonce,
    )) {
      return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_CHAIN_INTENT_MISMATCH');
    }
    return replayResult('pending', suppliedHash, true, 'AWARD_RECOVERY_TRANSACTION_PENDING');
  }

  try {
    const response = await request.provider.broadcastTransaction(rawTransaction);
    const responseHash = replayHash(response.hash);
    if (!responseHash || responseHash !== suppliedHash) {
      await bestEffortMarkRecoveryUnknown(
        request.operationKey,
        suppliedHash,
        nonce,
        'AWARD_RECOVERY_BROADCAST_HASH_MISMATCH',
        false,
      );
      return replayResult('review', suppliedHash, false, 'AWARD_RECOVERY_BROADCAST_HASH_MISMATCH');
    }
    try {
      await TreasuryTransactions.markSubmitted(request.operationKey, suppliedHash);
    } catch {
      await bestEffortMarkRecoveryUnknown(request.operationKey, suppliedHash, nonce, 'AWARD_RECOVERY_STATE_WRITE_UNAVAILABLE', true);
      return replayResult('sent', suppliedHash, true, 'AWARD_RECOVERY_STATE_WRITE_UNAVAILABLE');
    }
    return replayResult('sent', suppliedHash, false);
  } catch {
    await bestEffortMarkRecoveryUnknown(request.operationKey, suppliedHash, nonce, 'AWARD_RECOVERY_BROADCAST_UNKNOWN', true);
    return replayResult('pending', suppliedHash, true, 'AWARD_RECOVERY_BROADCAST_UNKNOWN');
  }
}
