import { ChainIdentityError } from '../../../lib/blake2b/ChainIdentity';
import {
  RESTARTED_REASON,
  WALLET_PAGE,
  WALLET_PAGES_MAX,
  cutOffByRestart,
  findWalletPayment,
} from '../../../lib/blake2b/RestartedSwaps';
import type { IChainClient } from '../../../lib/chain/ChainClient';
import { SwapUpdateEvent } from '../../../lib/consts/Enums';

// D65: a swap cut off by a restart is refused so the user refunds at once,
// unless SwapSha's wallet shows it had already locked.

describe('cutOffByRestart (D65)', () => {
  const swap = (over: object = {}) => ({
    status: SwapUpdateEvent.TransactionConfirmed,
    createdRefundSignature: false,
    receivingData: { transactionId: 'user-lockup' },
    sendingData: { transactionId: null },
    ...over,
  });

  test('paid, confirmed, and nothing locked', () => {
    expect(cutOffByRestart(swap())).toEqual(true);
  });

  test.each([
    ['still waiting for a confirmation', SwapUpdateEvent.TransactionMempool],
    [
      'unconfirmed and waiting for its block',
      SwapUpdateEvent.TransactionZeroConfRejected,
    ],
    ['not paid yet', SwapUpdateEvent.SwapCreated],
    ['already refused', SwapUpdateEvent.TransactionLockupFailed],
    ['locked', SwapUpdateEvent.TransactionServerMempool],
    ['expired', SwapUpdateEvent.SwapExpired],
  ])('not a swap that is %s', (_what, status) => {
    expect(cutOffByRestart(swap({ status }))).toEqual(false);
  });

  test("not a swap with SwapSha's lockup on record", () => {
    expect(
      cutOffByRestart(swap({ sendingData: { transactionId: 'ours' } })),
    ).toEqual(false);
  });

  test('not a swap whose payment is not recorded', () => {
    expect(
      cutOffByRestart(swap({ receivingData: { transactionId: null } })),
    ).toEqual(false);
  });

  test('not a swap that already signed a refund', () => {
    expect(cutOffByRestart(swap({ createdRefundSignature: true }))).toEqual(
      false,
    );
  });

  test('the reason fits the column and tells the user what to do', () => {
    expect(RESTARTED_REASON.length).toBeLessThanOrEqual(255);
    expect(RESTARTED_REASON.startsWith('RESTARTED: ')).toEqual(true);
    expect(RESTARTED_REASON).toContain('refund');
  });
});

describe('findWalletPayment (D65)', () => {
  const SINCE = new Date('2026-12-10T18:00:00Z');
  const AFTER = Math.floor(SINCE.getTime() / 1000) + 600;
  const BEFORE = Math.floor(SINCE.getTime() / 1000) - 600;

  type Entry = {
    address?: string;
    category: string;
    amount: number;
    txid: string;
    confirmations?: number;
    abandoned?: boolean;
    time?: number;
  };

  // The wallet's transactions, oldest first, as listtransactions pages them
  const wallet = (history: Entry[]) => {
    const walletRpc = jest.fn(async (method: string, params: unknown[]) => {
      if (method !== 'listtransactions') throw new Error(method);
      const [, count, skip] = params as [string, number, number];
      const end = history.length - skip;
      return history.slice(Math.max(0, end - count), Math.max(0, end));
    });
    return {
      client: { symbol: 'BTC', walletRpc } as unknown as IChainClient,
      walletRpc,
    };
  };

  const lockup = (over: Partial<Entry> = {}): Entry => ({
    address: 'lockup-address',
    category: 'send',
    amount: -0.00048681,
    txid: 'our-lockup',
    confirmations: 0,
    time: AFTER,
    ...over,
  });

  test('finds the payment to the lockup address, in sats', async () => {
    const { client } = wallet([
      { address: 'elsewhere', category: 'send', amount: -0.5, txid: 'other' },
      lockup(),
    ]);
    await expect(
      findWalletPayment(client, 'lockup-address', SINCE),
    ).resolves.toEqual({ transactionId: 'our-lockup', amount: 48_681 });
  });

  test('nothing sent there: undefined', async () => {
    const { client } = wallet([
      { address: 'elsewhere', category: 'send', amount: -0.5, txid: 'other' },
      // Coins received on an address of the same name are not a lockup
      lockup({ category: 'receive', amount: 0.0005 }),
    ]);
    await expect(
      findWalletPayment(client, 'lockup-address', SINCE),
    ).resolves.toBeUndefined();
  });

  test('an empty wallet: undefined', async () => {
    const { client } = wallet([]);
    await expect(
      findWalletPayment(client, 'lockup-address', SINCE),
    ).resolves.toBeUndefined();
  });

  test('a payment that was abandoned or conflicted does not count', async () => {
    const { client } = wallet([
      lockup({ abandoned: true, txid: 'abandoned' }),
      lockup({ confirmations: -3, txid: 'conflicted' }),
    ]);
    await expect(
      findWalletPayment(client, 'lockup-address', SINCE),
    ).resolves.toBeUndefined();
  });

  test('reads further back while a page is full and still newer than the swap', async () => {
    const newer: Entry[] = Array.from({ length: WALLET_PAGE }, (_, i) => ({
      address: 'elsewhere',
      category: 'send',
      amount: -0.001,
      txid: `newer${i}`,
      time: AFTER,
    }));
    const { client, walletRpc } = wallet([lockup(), ...newer]);

    await expect(
      findWalletPayment(client, 'lockup-address', SINCE),
    ).resolves.toEqual({ transactionId: 'our-lockup', amount: 48_681 });
    expect(walletRpc).toHaveBeenCalledTimes(2);
    expect(walletRpc.mock.calls[1][1]).toEqual(['*', WALLET_PAGE, WALLET_PAGE]);
  });

  test('stops once a page reaches back before the swap was made', async () => {
    const page: Entry[] = Array.from({ length: WALLET_PAGE }, (_, i) => ({
      address: 'elsewhere',
      category: 'send',
      amount: -0.001,
      txid: `tx${i}`,
      time: i === 0 ? BEFORE : AFTER,
    }));
    const older: Entry[] = Array.from({ length: 5 }, (_, i) => ({
      address: 'elsewhere',
      category: 'send',
      amount: -0.001,
      txid: `old${i}`,
      time: BEFORE,
    }));
    const { client, walletRpc } = wallet([...older, ...page]);

    await expect(
      findWalletPayment(client, 'lockup-address', SINCE),
    ).resolves.toBeUndefined();
    expect(walletRpc).toHaveBeenCalledTimes(1);
  });

  test('a wallet that cannot be read throws: nothing may be concluded', async () => {
    const client = {
      symbol: 'BTC',
      walletRpc: jest.fn(async () => {
        throw new Error('wallet not loaded');
      }),
    } as unknown as IChainClient;
    await expect(
      findWalletPayment(client, 'lockup-address', SINCE),
    ).rejects.toThrow('wallet not loaded');
  });

  test('a client without a wallet path throws', async () => {
    await expect(
      findWalletPayment(
        { symbol: 'BTC' } as unknown as IChainClient,
        'lockup-address',
        SINCE,
      ),
    ).rejects.toBeInstanceOf(ChainIdentityError);
  });

  test('gives up, loudly, on a wallet too busy to search', async () => {
    const full: Entry[] = Array.from({ length: WALLET_PAGE }, (_, i) => ({
      address: 'elsewhere',
      category: 'send',
      amount: -0.001,
      txid: `tx${i}`,
      time: AFTER,
    }));
    const walletRpc = jest.fn(async () => full);
    const client = { symbol: 'BTC', walletRpc } as unknown as IChainClient;

    await expect(
      findWalletPayment(client, 'lockup-address', SINCE),
    ).rejects.toThrow('cannot tell whether lockup-address was paid');
    expect(walletRpc).toHaveBeenCalledTimes(WALLET_PAGES_MAX);
  });
});
