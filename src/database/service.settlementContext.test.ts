import { isAtomicSettlementClaimContext, SpendReservations } from './service';
import { getDatabase } from './connection';

jest.mock('./connection', () => ({
  getDatabase: jest.fn(),
}));

const mockedGetDatabase = getDatabase as jest.MockedFunction<typeof getDatabase>;

describe('SpendReservations.persistSettlementContext', () => {
  it('writes the full three-decimal context once and rejects mismatches', async () => {
    const state: Record<string, unknown> = {
      id: 'reservation-1',
      delivered_kwh: null,
      status: 'settling',
    };
    const makeQuery = () => {
      const query: Record<string, (...args: any[]) => unknown> = {};
      query.where = () => query;
      query.forUpdate = () => query;
      query.first = async () => ({ ...state });
      query.update = (values: Record<string, unknown>) => ({
        returning: async () => {
          Object.assign(state, values);
          return [{ ...state }];
        },
      });
      return query;
    };
    let trx: any;
    trx = Object.assign(
      ((table: string) => {
        if (table !== 'spend_reservations') throw new Error(`unexpected table ${table}`);
        return makeQuery();
      }) as unknown as Record<string, unknown>,
      {
        transaction: async (callback: (inner: any) => Promise<unknown>) => callback(trx),
        fn: { now: () => new Date() },
      },
    ) as unknown as ReturnType<typeof getDatabase>;
    mockedGetDatabase.mockReturnValue(trx);

    const first = await SpendReservations.persistSettlementContext('reservation-1', 1.913);
    expect(first.delivered_kwh).toBe('1.913');

    const replay = await SpendReservations.persistSettlementContext('reservation-1', 1.913);
    expect(replay.delivered_kwh).toBe('1.913');

    await expect(SpendReservations.persistSettlementContext('reservation-1', 1.914))
      .rejects.toThrow('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
    expect(state.delivered_kwh).toBe('1.913');
  });

  it('truncates storage at three decimals while retaining a boundary CDR value', async () => {
    const state: Record<string, unknown> = { id: 'reservation-2', delivered_kwh: null, settlement_context: null };
    const makeQuery = () => {
      const query: Record<string, (...args: any[]) => unknown> = {};
      query.where = () => query;
      query.forUpdate = () => query;
      query.first = async () => ({ ...state });
      query.update = (values: Record<string, unknown>) => ({
        returning: async () => {
          Object.assign(state, values);
          return [{ ...state }];
        },
      });
      return query;
    };
    let trx: any;
    trx = Object.assign(((table: string) => makeQuery()) as unknown as Record<string, unknown>, {
      transaction: async (callback: (inner: any) => Promise<unknown>) => callback(trx),
      fn: { now: () => new Date() },
    }) as unknown as ReturnType<typeof getDatabase>;
    mockedGetDatabase.mockReturnValue(trx);

    await SpendReservations.persistSettlementContext('reservation-2', 1.9999);
    expect(state.delivered_kwh).toBe('1.999');
    expect(state.settlement_context).toEqual({
      deliveredKwh: '1.9999',
      normalizedThreeDecimal: '1.999',
      sourcePrecision: 4,
    });
    await expect(SpendReservations.persistSettlementContext('reservation-2', 1.9998))
      .rejects.toThrow('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
  });
});

describe('SpendReservations.claimForSettlement', () => {
  it('atomically records a reservation-bound claim marker and delivery context', async () => {
    const state: Record<string, unknown> = {
      id: 'reservation-claim',
      uid: 'uid-claim',
      wallet_address: '0x1111111111111111111111111111111111111111',
      session_id: 'session-claim',
      provider_id: 'provider-claim',
      reserved_amount: '2.00',
      delivered_kwh: null,
      settlement_context: null,
      status: 'reserved',
    };
    const makeQuery = () => {
      const query: Record<string, (...args: any[]) => unknown> = {};
      query.where = () => query;
      query.forUpdate = () => query;
      query.first = async () => ({ ...state });
      query.update = (values: Record<string, unknown>) => ({
        returning: async () => {
          Object.assign(state, values);
          return [{ ...state }];
        },
      });
      return query;
    };
    let trx: any;
    trx = Object.assign(
      ((table: string) => {
        if (table !== 'spend_reservations') throw new Error(`unexpected table ${table}`);
        return makeQuery();
      }) as unknown as Record<string, unknown>,
      {
        transaction: async (callback: (inner: any) => Promise<unknown>) => callback(trx),
        fn: { now: () => new Date() },
      },
    ) as unknown as ReturnType<typeof getDatabase>;
    mockedGetDatabase.mockReturnValue(trx);

    const claimed = await SpendReservations.claimForSettlement('uid-claim', 'session-claim', 'provider-claim', 1.913);
    expect(claimed?.status).toBe('settling');
    expect(state.status).toBe('settling');
    expect(state.delivered_kwh).toBe('1.913');
    expect(state.settlement_context).toMatchObject({
      version: 2,
      marker: 'atomic_claim',
      reservationId: 'reservation-claim',
      uid: 'uid-claim',
      sessionId: 'session-claim',
      providerId: 'provider-claim',
      reservedAmount: '2.00',
      deliveredKwh: '1.913',
      normalizedThreeDecimal: '1.913',
      sourcePrecision: 3,
    });
    expect(isAtomicSettlementClaimContext(
      state.settlement_context as any,
      state as any,
      1.913,
    )).toBe(true);
    expect(isAtomicSettlementClaimContext(
      { ...(state.settlement_context as any), marker: 'legacy' },
      state as any,
      1.913,
    )).toBe(false);
  });

  it.each([
    ['delivered_kwh-only evidence', { delivered_kwh: '1.913', settlement_context: null }],
    ['unversioned settlement context', {
      delivered_kwh: '1.913',
      settlement_context: {
        deliveredKwh: '1.913',
        normalizedThreeDecimal: '1.913',
        sourcePrecision: 3,
      },
    }],
  ])('preserves matching legacy %s while adding the claim marker', async (_label, legacy) => {
    const state: Record<string, unknown> = {
      id: 'reservation-legacy-claim',
      uid: 'uid-legacy-claim',
      wallet_address: '0x1111111111111111111111111111111111111111',
      session_id: 'session-legacy-claim',
      provider_id: 'provider-legacy-claim',
      reserved_amount: '2.00',
      status: 'reserved',
      ...legacy,
    };
    const makeQuery = () => {
      const query: Record<string, (...args: any[]) => unknown> = {};
      query.where = () => query;
      query.forUpdate = () => query;
      query.first = async () => ({ ...state });
      query.update = (values: Record<string, unknown>) => ({
        returning: async () => {
          Object.assign(state, values);
          return [{ ...state }];
        },
      });
      return query;
    };
    let trx: any;
    trx = Object.assign(
      ((table: string) => {
        if (table !== 'spend_reservations') throw new Error(`unexpected table ${table}`);
        return makeQuery();
      }) as unknown as Record<string, unknown>,
      {
        transaction: async (callback: (inner: any) => Promise<unknown>) => callback(trx),
        fn: { now: () => new Date() },
      },
    ) as unknown as ReturnType<typeof getDatabase>;
    mockedGetDatabase.mockReturnValue(trx);

    await SpendReservations.claimForSettlement('uid-legacy-claim', 'session-legacy-claim', 'provider-legacy-claim', 1.913);

    expect(state.status).toBe('settling');
    expect(state.delivered_kwh).toBe('1.913');
    expect(state.settlement_context).toMatchObject({
      deliveredKwh: '1.913',
      normalizedThreeDecimal: '1.913',
      sourcePrecision: 3,
      version: 2,
      marker: 'atomic_claim',
    });
  });

  it('rejects a conflicting legacy delivery before claiming the reservation', async () => {
    const state: Record<string, unknown> = {
      id: 'reservation-conflicting-claim',
      uid: 'uid-conflicting-claim',
      wallet_address: '0x1111111111111111111111111111111111111111',
      session_id: 'session-conflicting-claim',
      provider_id: 'provider-conflicting-claim',
      reserved_amount: '2.00',
      delivered_kwh: '1.913',
      settlement_context: null,
      status: 'reserved',
    };
    const makeQuery = () => {
      const query: Record<string, (...args: any[]) => unknown> = {};
      query.where = () => query;
      query.forUpdate = () => query;
      query.first = async () => ({ ...state });
      query.update = (values: Record<string, unknown>) => ({
        returning: async () => {
          Object.assign(state, values);
          return [{ ...state }];
        },
      });
      return query;
    };
    let trx: any;
    trx = Object.assign(
      ((table: string) => makeQuery()) as unknown as Record<string, unknown>,
      {
        transaction: async (callback: (inner: any) => Promise<unknown>) => callback(trx),
        fn: { now: () => new Date() },
      },
    ) as unknown as ReturnType<typeof getDatabase>;
    mockedGetDatabase.mockReturnValue(trx);

    await expect(SpendReservations.claimForSettlement(
      'uid-conflicting-claim',
      'session-conflicting-claim',
      'provider-conflicting-claim',
      1.914,
    )).rejects.toThrow('RESERVATION_SETTLEMENT_CONTEXT_MISMATCH');
    expect(state.status).toBe('reserved');
  });
});
