import { ethers } from 'ethers';
import type { NormalisedSession } from './types';

jest.mock('./awardExecutor', () => ({
  prepareAwardTransactionRecovery: jest.fn(),
  recoverAwardOperation: jest.fn(),
}));

jest.mock('./database/service', () => ({
  TreasuryTransactions: {},
  TokenOperations: { findByKey: jest.fn() },
}));

import {
  completeAwardRecoveryAfterSettlement,
  isFinalAwardReservationSettlement,
  runAwardTransactionRecoveryPass,
  startAwardTransactionRecovery,
} from './awardRecovery';
import {
  prepareAwardTransactionRecovery,
  recoverAwardOperation,
} from './awardExecutor';
import { TokenOperations } from './database/service';

describe('ordinary award recovery orchestration', () => {
  const operationKey = 'award:provider-1:session-1';
  const signer = {} as ethers.Signer;
  const normalised: NormalisedSession = {
    sessionId: 'session-1',
    providerId: 'provider-1',
    uid: 'contract-1',
    evseId: 'DE*NVF*RECOVERY01',
    startTime: new Date('2026-10-01T22:00:00.000Z'),
    endTime: new Date('2026-10-01T23:00:00.000Z'),
    energyKWh: 4,
    energyDirection: 'CHARGE',
  };
  const operation = {
    operation_key: operationKey,
    operation_type: 'award',
    status: 'submitted',
    amount: '1.00',
    tx_hash: `0x${'a'.repeat(64)}`,
    wallet_address: '0x1111111111111111111111111111111111111111',
  } as any;
  const replay = {
    operationKey,
    txHash: operation.tx_hash,
    provider: {} as ethers.Provider,
    signerAddress: '0x2222222222222222222222222222222222222222',
    chainId: '80002',
    tokenContractAddress: '0x3333333333333333333333333333333333333333',
    recipient: operation.wallet_address,
    amountUnits: 1000000000000000000n,
  };

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.ENABLE_AWARD_TRANSACTION_RECOVERY = 'true';
    (TokenOperations.findByKey as jest.Mock).mockResolvedValue(operation);
  });

  afterEach(() => {
    delete process.env.ENABLE_AWARD_TRANSACTION_RECOVERY;
  });

  function treasury() {
    return {
      claimDueAwardRecoveries: jest.fn().mockResolvedValue([operationKey]),
      completeAwardRecovery: jest.fn().mockResolvedValue(undefined),
      replaySavedAwardTransaction: jest.fn().mockResolvedValue(undefined),
    };
  }

  it('replays the saved award, settles the original reservation context, and completes only after a receipt', async () => {
    (recoverAwardOperation as jest.Mock)
      .mockResolvedValueOnce({ success: false, operationStatus: 'submitted' })
      .mockResolvedValueOnce({ success: true, operationStatus: 'projected' });
    (prepareAwardTransactionRecovery as jest.Mock).mockResolvedValue({
      operation,
      normalised,
      replay,
    });
    const service = treasury();
    const settle = jest.fn().mockResolvedValue({
      status: 'settled',
      id: 'reservation-1',
      spendReceipt: { payload: { receiptId: 'receipt-1' } },
    });

    const result = await runAwardTransactionRecoveryPass({
      treasurySigner: signer,
      settleReservationFromCdr: settle,
      treasuryTransactions: service,
    });

    expect(result).toEqual({ claimed: 1, completed: 1, pending: 0, skipped: 0 });
    expect(service.replaySavedAwardTransaction).toHaveBeenCalledWith(replay);
    expect(settle).toHaveBeenCalledWith(normalised);
    expect(service.completeAwardRecovery).toHaveBeenCalledWith(operationKey);
  });

  it('does not rebroadcast a projected award and keeps a settled row pending without its spend receipt', async () => {
    (recoverAwardOperation as jest.Mock).mockResolvedValue({ success: true, operationStatus: 'projected' });
    (prepareAwardTransactionRecovery as jest.Mock).mockResolvedValue({ operation: { ...operation, status: 'projected' }, normalised });
    const service = treasury();
    const settle = jest.fn().mockResolvedValue({ status: 'settled', id: 'reservation-1' });

    const result = await runAwardTransactionRecoveryPass({
      treasurySigner: signer,
      settleReservationFromCdr: settle,
      treasuryTransactions: service,
    });

    expect(result).toEqual({ claimed: 1, completed: 0, pending: 1, skipped: 0 });
    expect(service.replaySavedAwardTransaction).not.toHaveBeenCalled();
    expect(service.completeAwardRecovery).not.toHaveBeenCalled();
    expect(isFinalAwardReservationSettlement({ status: 'settled' })).toBe(false);
    expect(isFinalAwardReservationSettlement({ status: 'settled', spendReceipt: {} })).toBe(true);
    expect(isFinalAwardReservationSettlement({ status: 'released' })).toBe(true);
    expect(isFinalAwardReservationSettlement(null)).toBe(true);
  });

  it('does not overlap two in-process passes', async () => {
    let releaseClaim: (() => void) | undefined;
    const claim = new Promise<string[]>(resolve => {
      releaseClaim = () => resolve([]);
    });
    const service = {
      claimDueAwardRecoveries: jest.fn().mockReturnValue(claim),
      completeAwardRecovery: jest.fn(),
      replaySavedAwardTransaction: jest.fn(),
    };

    const first = runAwardTransactionRecoveryPass({
      treasurySigner: signer,
      settleReservationFromCdr: jest.fn(),
      treasuryTransactions: service,
    });
    const second = runAwardTransactionRecoveryPass({
      treasurySigner: signer,
      settleReservationFromCdr: jest.fn(),
      treasuryTransactions: service,
    });

    expect(second).toBe(first);
    releaseClaim!();
    await expect(first).resolves.toEqual({ claimed: 0, completed: 0, pending: 0, skipped: 0 });
    expect(service.claimDueAwardRecoveries).toHaveBeenCalledTimes(1);
  });

  it('keeps recovery disabled by default', async () => {
    delete process.env.ENABLE_AWARD_TRANSACTION_RECOVERY;
    const service = treasury();

    await expect(runAwardTransactionRecoveryPass({
      treasurySigner: signer,
      settleReservationFromCdr: jest.fn(),
      treasuryTransactions: service,
    })).resolves.toEqual({ claimed: 0, completed: 0, pending: 0, skipped: 0 });
    expect(service.claimDueAwardRecoveries).not.toHaveBeenCalled();
  });

  it('does not complete a recovery when the reservation is still settling', async () => {
    const service = treasury();
    const result = await completeAwardRecoveryAfterSettlement(
      operationKey,
      { status: 'settling' },
      service,
    );
    expect(result).toBe(false);
    expect(service.completeAwardRecovery).not.toHaveBeenCalled();
  });

  it('rechecks after startup and stops when its disposer is called', async () => {
    jest.useFakeTimers();
    const service = treasury();
    const stop = startAwardTransactionRecovery({
      treasurySigner: signer,
      settleReservationFromCdr: jest.fn(),
      treasuryTransactions: service,
      intervalMs: 1_000,
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(service.claimDueAwardRecoveries).toHaveBeenCalledTimes(1);

    await jest.advanceTimersByTimeAsync(1_000);
    expect(service.claimDueAwardRecoveries).toHaveBeenCalledTimes(2);

    stop();
    await jest.advanceTimersByTimeAsync(2_000);
    expect(service.claimDueAwardRecoveries).toHaveBeenCalledTimes(2);
    jest.useRealTimers();
  });
});
