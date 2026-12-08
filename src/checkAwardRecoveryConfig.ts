import {
  isAwardTransactionRecoveryCaptureEnabled,
  validateAwardTransactionRecoveryConfiguration,
} from './database/service';

export type AwardRecoveryConfigCode =
  | 'AWARD_RECOVERY_CONFIG_OK'
  | 'AWARD_RECOVERY_DISABLED'
  | 'AWARD_RECOVERY_REQUIRED'
  | 'AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID'
  | 'AWARD_RECOVERY_ACTIVE_KEY_INVALID'
  | 'AWARD_RECOVERY_ACTIVE_KEY_UNAVAILABLE'
  | 'AWARD_RECOVERY_CONFIG_INVALID';

export interface AwardRecoveryConfigCheck {
  ok: boolean;
  enabled: boolean;
  code: AwardRecoveryConfigCode;
}

const SAFE_PARSER_CODES = new Set<AwardRecoveryConfigCode>([
  'AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID',
  'AWARD_RECOVERY_ACTIVE_KEY_INVALID',
  'AWARD_RECOVERY_ACTIVE_KEY_UNAVAILABLE',
]);

function parserCode(error: unknown): AwardRecoveryConfigCode {
  const code = error instanceof Error ? error.message : '';
  return SAFE_PARSER_CODES.has(code as AwardRecoveryConfigCode)
    ? code as AwardRecoveryConfigCode
    : 'AWARD_RECOVERY_CONFIG_INVALID';
}

/**
 * Check the process environment without opening a database or contacting a
 * chain provider.  Disabled mode remains valid for local fixtures and an
 * intentional operational pause unless the rollout requires it explicitly.
 */
export function checkAwardRecoveryConfiguration(requireEnabled = false): AwardRecoveryConfigCheck {
  const enabled = isAwardTransactionRecoveryCaptureEnabled();
  if (!enabled) {
    return requireEnabled
      ? { ok: false, enabled: false, code: 'AWARD_RECOVERY_REQUIRED' }
      : { ok: true, enabled: false, code: 'AWARD_RECOVERY_DISABLED' };
  }

  try {
    validateAwardTransactionRecoveryConfiguration();
    return { ok: true, enabled: true, code: 'AWARD_RECOVERY_CONFIG_OK' };
  } catch (error) {
    return { ok: false, enabled: true, code: parserCode(error) };
  }
}

function requireEnabledFlag(argv: string[]): boolean {
  const supported = new Set(['--require-enabled']);
  for (const arg of argv) {
    if (!supported.has(arg)) throw new Error('AWARD_RECOVERY_CONFIG_INVALID');
  }
  return argv.includes('--require-enabled');
}

export function runAwardRecoveryConfigPreflight(argv = process.argv.slice(2)): number {
  try {
    const result = checkAwardRecoveryConfiguration(requireEnabledFlag(argv));
    console.log(result.code);
    return result.ok ? 0 : 1;
  } catch {
    console.error('AWARD_RECOVERY_CONFIG_INVALID');
    return 1;
  }
}

if (require.main === module) {
  process.exitCode = runAwardRecoveryConfigPreflight();
}
