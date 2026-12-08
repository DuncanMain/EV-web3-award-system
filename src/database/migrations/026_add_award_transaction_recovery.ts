import type { Knex } from 'knex';
import {
  ensureAwardTransactionRecoveryColumns,
  TREASURY_AWARD_RECOVERY_DUE_INDEX,
  TREASURY_TRANSACTION_LEASES_TABLE,
} from '../tokenOperationSchema';

/**
 * Add only nullable/private recovery evidence.  Capture remains disabled
 * unless the explicit runtime flag and a valid AES-256 keyring are present.
 */
export async function up(knex: Knex): Promise<void> {
  await ensureAwardTransactionRecoveryColumns(knex);
}

export async function down(knex: Knex): Promise<void> {
  if (!(await knex.schema.hasTable(TREASURY_TRANSACTION_LEASES_TABLE))) return;

  const payload = await knex(TREASURY_TRANSACTION_LEASES_TABLE)
    .where(query => query
      .whereNotNull('award_recovery_key_id')
      .orWhereNotNull('award_recovery_iv')
      .orWhereNotNull('award_recovery_auth_tag')
      .orWhereNotNull('award_recovery_ciphertext')
      .orWhereNotNull('award_recovery_completed_at'))
    .count<{ count: string }>({ count: '*' })
    .first();
  if (Number(payload?.count || 0) > 0) {
    throw new Error('AWARD_RECOVERY_ROLLBACK_BLOCKED: encrypted recovery evidence exists');
  }

  await knex.raw(`drop index if exists "${TREASURY_AWARD_RECOVERY_DUE_INDEX}"`);
  for (const column of [
    'award_recovery_key_id',
    'award_recovery_iv',
    'award_recovery_auth_tag',
    'award_recovery_ciphertext',
    'award_recovery_next_at',
    'award_recovery_lease_until',
    'award_recovery_completed_at',
    'award_recovery_attempts',
  ]) {
    if (await knex.schema.hasColumn(TREASURY_TRANSACTION_LEASES_TABLE, column)) {
      await knex.schema.alterTable(TREASURY_TRANSACTION_LEASES_TABLE, table => table.dropColumn(column));
    }
  }
}
