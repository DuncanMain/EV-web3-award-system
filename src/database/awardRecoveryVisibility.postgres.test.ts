import 'dotenv/config';

import crypto from 'crypto';
import knex, { Knex } from 'knex';
import {
  TreasuryTransactions,
  TREASURY_NONCE_BUSY_WINDOW_MS,
} from './service';
import { closeDatabase } from './connection';
import {
  ensureAwardTransactionRecoveryColumns,
  ensureTokenOperationTables,
  ensureTreasuryTransactionTables,
} from './tokenOperationSchema';

function disposableUrl(): string {
  const value = process.env.AWARD_RECOVERY_VISIBILITY_DATABASE_URL;
  if (!value) throw new Error('RUN_LOCAL_AWARD_RECOVERY_VISIBILITY_TESTS requires AWARD_RECOVERY_VISIBILITY_DATABASE_URL');
  const target = new URL(value);
  const databaseName = decodeURIComponent(target.pathname.replace(/^\//, ''));
  if (target.protocol !== 'postgres:'
    || !['localhost', '127.0.0.1'].includes(target.hostname)
    || !target.port
    || target.search
    || target.hash
    || !/^nvf_award_(?:check|test)_[a-z0-9_-]+$/i.test(databaseName)) {
    throw new Error('AWARD_RECOVERY_VISIBILITY_DATABASE_URL must target a loopback disposable nvf_award_check_* or nvf_award_test_* database');
  }
  return value;
}

const describeIfEnabled = process.env.RUN_LOCAL_AWARD_RECOVERY_VISIBILITY_TESTS === '1' ? describe : describe.skip;

describeIfEnabled('award recovery readiness visibility (local PostgreSQL)', () => {
  jest.setTimeout(60_000);

  let database: Knex;
  const signerAddress = '0x9999999999999999999999999999999999999999';
  const recipient = '0x1111111111111111111111111111111111111111';
  const tokenContract = '0x2222222222222222222222222222222222222222';
  const chainId = '80002';
  const keys: string[] = [];

  function key(label: string): string {
    const value = `visibility-${label}-${crypto.randomUUID()}`;
    keys.push(value);
    return value;
  }

  async function insertOperation(operationKey: string, status: string, createdAt = new Date()): Promise<void> {
    await database('token_operations').insert({
      operation_key: operationKey,
      operation_type: 'award',
      request_fingerprint: `fingerprint-${operationKey}`,
      uid: `uid-${operationKey}`,
      wallet_address: recipient,
      amount: '1.00',
      intent_context: {
        assetContext: {
          tokenContractAddress: tokenContract,
          chainId,
          signerAddress,
        },
      },
      status,
      movement_outcome: 'unknown',
      created_at: createdAt,
      updated_at: createdAt,
    });
  }

  async function insertLease(operationKey: string, options: {
    nonce?: number;
    status?: string;
    createdAt?: Date;
    recovery?: boolean;
    completed?: boolean;
  } = {}): Promise<void> {
    const nonce = options.nonce ?? 7;
    const txHash = `0x${crypto.createHash('sha256').update(operationKey).digest('hex')}`;
    await database('treasury_transaction_leases').insert({
      operation_key: `${operationKey}:lease`,
      target_operation_key: operationKey,
      target_type: 'token_operation',
      chain_id: chainId,
      signer_address: signerAddress,
      nonce,
      tx_hash: txHash,
      tx_context: {
        chainId,
        signerAddress,
        nonce,
        to: tokenContract,
        data: '0x',
        value: '0',
      },
      status: options.status || 'submitted',
      created_at: options.createdAt || new Date(),
      updated_at: options.createdAt || new Date(),
      ...(options.recovery ? {
        award_recovery_key_id: 'primary',
        award_recovery_iv: 'iv',
        award_recovery_auth_tag: 'tag',
        award_recovery_ciphertext: 'ciphertext',
        award_recovery_next_at: new Date(Date.now() - 1_000),
        award_recovery_completed_at: options.completed ? new Date() : null,
      } : {}),
    });
  }

  beforeAll(async () => {
    const databaseUrl = disposableUrl();
    process.env.DATABASE_URL = databaseUrl;
    process.env.ENABLE_AWARD_TRANSACTION_RECOVERY = 'false';
    database = knex({ client: 'pg', connection: { connectionString: databaseUrl }, pool: { min: 1, max: 8 } });
    await ensureTokenOperationTables(database);
    await ensureTreasuryTransactionTables(database);
    await ensureAwardTransactionRecoveryColumns(database);
  });

  afterEach(async () => {
    await database('treasury_transaction_leases')
      .whereIn('target_operation_key', keys)
      .orWhereIn('operation_key', keys.map(value => `${value}:lease`))
      .delete();
    await database('token_operations').whereIn('operation_key', keys).delete();
    keys.splice(0, keys.length);
  });

  afterAll(async () => {
    await closeDatabase();
    await database?.destroy();
  });

  it('counts unresolved ordinary awards and projected work with an unfinished captured lease', async () => {
    const oldest = new Date(Date.now() - 60_000);
    const submitted = key('submitted');
    const confirmed = key('confirmed');
    const projected = key('projected');
    const completedProjected = key('completed-project');
    const spend = key('spend');
    await insertOperation(submitted, 'submitted', oldest);
    await insertOperation(confirmed, 'confirmed', new Date(Date.now() - 45_000));
    await insertOperation(projected, 'projected', new Date(Date.now() - 30_000));
    await insertOperation(completedProjected, 'projected');
    await database('token_operations').where({ operation_key: spend }).insert({
      operation_key: spend,
      operation_type: 'spend',
      request_fingerprint: `fingerprint-${spend}`,
      uid: 'spend',
      wallet_address: recipient,
      amount: '1.00',
      status: 'unknown',
      movement_outcome: 'unknown',
    });
    await insertLease(projected, { recovery: true, status: 'submitted' });
    await insertLease(completedProjected, { nonce: 9, recovery: true, status: 'submitted', completed: true });

    const snapshot = await TreasuryTransactions.getAwardRecoveryReadiness({
      chainId,
      signerAddress,
      getPendingNonce: async () => 7,
    });

    expect(snapshot.status).toBe('available');
    expect(snapshot.pendingCount).toBe(3);
    expect(snapshot.oldestPendingAt).toBe(oldest.toISOString());
    expect(snapshot.treasury).toBe('clear');
    expect(snapshot.lastCheckedAt).toEqual(expect.any(String));
    expect(JSON.stringify(snapshot)).not.toMatch(/ciphertext|signer|wallet|0x[0-9a-f]{64}/i);
  });

  it('reuses the coordinator fresh-versus-abandoned classification', async () => {
    const waiting = key('waiting');
    await insertOperation(waiting, 'submitted');
    await insertLease(waiting, { nonce: 7, status: 'prepared', createdAt: new Date() });
    await expect(TreasuryTransactions.getAwardRecoveryReadiness({
      chainId,
      signerAddress,
      getPendingNonce: async () => 7,
    })).resolves.toMatchObject({ treasury: 'waiting', status: 'available' });
    await database('treasury_transaction_leases')
      .where({ target_operation_key: waiting })
      .update({ status: 'submitted' });

    const blocked = key('blocked');
    await insertOperation(blocked, 'submitted');
    await insertLease(blocked, {
      nonce: 8,
      status: 'unknown',
      createdAt: new Date(Date.now() - TREASURY_NONCE_BUSY_WINDOW_MS - 1_000),
    });
    await expect(TreasuryTransactions.getAwardRecoveryReadiness({
      chainId,
      signerAddress,
      getPendingNonce: async () => 7,
    })).resolves.toMatchObject({ treasury: 'blocked', status: 'available' });
  });

  it('keeps pending data safe but marks the DTO unavailable when nonce reads fail', async () => {
    const operationKey = key('nonce-failure');
    await insertOperation(operationKey, 'unknown');
    const snapshot = await TreasuryTransactions.getAwardRecoveryReadiness({
      chainId,
      signerAddress,
      getPendingNonce: async () => { throw new Error('provider unavailable'); },
    });

    expect(snapshot).toMatchObject({
      status: 'available',
      pendingCount: 1,
      treasury: 'unknown',
      lastCheckedAt: null,
    });
  });
});
