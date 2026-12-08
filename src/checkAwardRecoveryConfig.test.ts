import {
  checkAwardRecoveryConfiguration,
  runAwardRecoveryConfigPreflight,
} from './checkAwardRecoveryConfig';

const key = Buffer.alloc(32, 7).toString('base64');

describe('award recovery configuration preflight', () => {
  const saved = {
    enabled: process.env.ENABLE_AWARD_TRANSACTION_RECOVERY,
    keys: process.env.AWARD_RECOVERY_ENCRYPTION_KEYS,
    active: process.env.AWARD_RECOVERY_ACTIVE_KEY_ID,
  };

  afterEach(() => {
    if (saved.enabled === undefined) delete process.env.ENABLE_AWARD_TRANSACTION_RECOVERY;
    else process.env.ENABLE_AWARD_TRANSACTION_RECOVERY = saved.enabled;
    if (saved.keys === undefined) delete process.env.AWARD_RECOVERY_ENCRYPTION_KEYS;
    else process.env.AWARD_RECOVERY_ENCRYPTION_KEYS = saved.keys;
    if (saved.active === undefined) delete process.env.AWARD_RECOVERY_ACTIVE_KEY_ID;
    else process.env.AWARD_RECOVERY_ACTIVE_KEY_ID = saved.active;
  });

  it('allows explicitly disabled/default-off mode unless rollout requires it', () => {
    delete process.env.ENABLE_AWARD_TRANSACTION_RECOVERY;
    expect(checkAwardRecoveryConfiguration()).toEqual({
      ok: true,
      enabled: false,
      code: 'AWARD_RECOVERY_DISABLED',
    });
    expect(checkAwardRecoveryConfiguration(true)).toEqual({
      ok: false,
      enabled: false,
      code: 'AWARD_RECOVERY_REQUIRED',
    });
  });

  it('accepts a valid enabled keyring and matching active key', () => {
    process.env.ENABLE_AWARD_TRANSACTION_RECOVERY = 'true';
    process.env.AWARD_RECOVERY_ENCRYPTION_KEYS = JSON.stringify({ current: key });
    process.env.AWARD_RECOVERY_ACTIVE_KEY_ID = 'current';
    expect(checkAwardRecoveryConfiguration(true)).toEqual({
      ok: true,
      enabled: true,
      code: 'AWARD_RECOVERY_CONFIG_OK',
    });
  });

  it('rejects an enabled rollout with no keyring', () => {
    process.env.ENABLE_AWARD_TRANSACTION_RECOVERY = 'true';
    delete process.env.AWARD_RECOVERY_ENCRYPTION_KEYS;
    process.env.AWARD_RECOVERY_ACTIVE_KEY_ID = 'current';
    expect(checkAwardRecoveryConfiguration(true)).toEqual({
      ok: false,
      enabled: true,
      code: 'AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID',
    });
  });

  it('reports malformed key configuration without exposing values', () => {
    process.env.ENABLE_AWARD_TRANSACTION_RECOVERY = 'true';
    process.env.AWARD_RECOVERY_ENCRYPTION_KEYS = '{not-json';
    process.env.AWARD_RECOVERY_ACTIVE_KEY_ID = 'current';
    const result = checkAwardRecoveryConfiguration(true);
    expect(result).toEqual({
      ok: false,
      enabled: true,
      code: 'AWARD_RECOVERY_ENCRYPTION_CONFIG_INVALID',
    });
    expect(JSON.stringify(result)).not.toContain('not-json');
  });

  it('reports an active key that is absent from the keyring', () => {
    process.env.ENABLE_AWARD_TRANSACTION_RECOVERY = 'true';
    process.env.AWARD_RECOVERY_ENCRYPTION_KEYS = JSON.stringify({ previous: key });
    process.env.AWARD_RECOVERY_ACTIVE_KEY_ID = 'current';
    expect(checkAwardRecoveryConfiguration(true)).toEqual({
      ok: false,
      enabled: true,
      code: 'AWARD_RECOVERY_ACTIVE_KEY_UNAVAILABLE',
    });
  });

  it('keeps the compiled CLI result limited to a fixed code', () => {
    process.env.ENABLE_AWARD_TRANSACTION_RECOVERY = 'true';
    process.env.AWARD_RECOVERY_ENCRYPTION_KEYS = JSON.stringify({ current: key });
    process.env.AWARD_RECOVERY_ACTIVE_KEY_ID = 'current';
    const logSpy = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(runAwardRecoveryConfigPreflight(['--require-enabled'])).toBe(0);
      expect(logSpy).toHaveBeenCalledWith('AWARD_RECOVERY_CONFIG_OK');
      expect(runAwardRecoveryConfigPreflight(['--unexpected'])).toBe(1);
      expect(errorSpy).toHaveBeenCalledWith('AWARD_RECOVERY_CONFIG_INVALID');
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });
});
