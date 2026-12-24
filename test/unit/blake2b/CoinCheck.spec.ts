import {
  COIN_CHECKS_WAITING_MAX,
  COIN_CHECK_MAX_MS,
  COIN_CHECK_RETRY_MS,
  type CoinCheckState,
  CoinChecks,
} from '../../../lib/blake2b/CoinCheck';
import { WalkTurns } from '../../../lib/blake2b/LockupChecks';
import { resetUniqueCache } from '../../../lib/blake2b/ProviderCoins';
import {
  D18_LIMITS,
  resetKnownTransactions,
} from '../../../lib/blake2b/PrunedHistory';
import {
  checkLockupReplay,
  setReplayForkHeight,
} from '../../../lib/blake2b/ReplayGuard';
import { setSighashMode } from '../../../lib/blake2b/SighashMode';
import type { IChainClient } from '../../../lib/chain/ChainClient';

// D78: a coin is checked before a swap is made, by the walk a lockup that
// spends it would get (D18), at the same limits (D63).

const TIP = 300;
const FORK = 200;

type Txs = Record<
  string,
  { height: number; coinbase?: boolean; parents?: string[] }
>;

// The SHA-256 chain: what the node gives for each transaction
const own = (txs: Txs, gate?: () => Promise<void>) => {
  const fetched: string[] = [];
  const client = {
    symbol: 'SHA256',
    getBlockchainInfo: async () => ({ blocks: TIP }),
    getRawTransactionVerbose: async (txid: string) => {
      fetched.push(txid);
      await gate?.();
      const t = txs[txid];
      if (t === undefined) throw new Error('No such transaction');
      return {
        txid,
        hex: '00',
        confirmations: TIP - t.height + 1,
        vin: t.coinbase
          ? [{ coinbase: '03' }]
          : (t.parents ?? []).map((p) => ({
              txid: p,
              vout: 0,
              scriptSig: { asm: '', hex: '' },
              txinwitness: [],
            })),
      };
    },
  } as unknown as IChainClient;
  return { client, fetched };
};

// The BLAKE2b chain has none of these transactions and accepts none
const other = {
  symbol: 'BTC',
  getBlockchainInfo: async () => ({ blocks: 1_000_000 }),
  getRawTransaction: async () => {
    throw new Error('No such mempool or blockchain transaction');
  },
  getRawTransactionVerbose: async () => {
    throw new Error('No such mempool or blockchain transaction');
  },
  testMempoolAccept: async () => [
    {
      txid: 'id',
      wtxid: 'wid',
      allowed: false,
      'reject-reason': 'missing-inputs',
    },
  ],
} as unknown as IChainClient;

/** `count` transactions one after the other, the last one spends `from` */
const hops = (txs: Txs, name: string, count: number, from: string) => {
  for (let i = 1; i <= count; i++) {
    txs[`${name}${i}`] = {
      height: 290,
      parents: [i === count ? from : `${name}${i + 1}`],
    };
  }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks until the check has ended */
const settled = async (ask: () => CoinCheckState | undefined) => {
  for (let i = 0; i < 2_000; i++) {
    const state = ask();
    if (state !== undefined && state.state !== 'checking') return state;
    await sleep(1);
  }
  throw new Error('the check did not end');
};

describe('CoinChecks (D78)', () => {
  beforeAll(() => {
    setSighashMode('SHA256', 'legacy');
    setSighashMode('BTC', 'unified');
  });
  beforeEach(() => {
    resetUniqueCache();
    resetKnownTransactions();
    setReplayForkHeight(FORK);
  });
  afterEach(() => setReplayForkHeight(undefined));

  test('the limits are those of a D18 check, and a check ends in minutes', () => {
    expect(D18_LIMITS.transactions).toEqual(200);
    expect(COIN_CHECK_MAX_MS).toEqual(5 * 60_000);
    expect(COIN_CHECKS_WAITING_MAX).toEqual(3);
  });

  test('a coin that descends from a post-fork coinbase is proven', async () => {
    const chain = own({
      cb: { height: 250, coinbase: true },
      coin: { height: 280, parents: ['cb'] },
    });
    const checks = new CoinChecks(new WalkTurns(1, 5));

    const first = checks.ask(chain.client, other, 'coin', 0);
    // waiting 0: it is the one that runs
    expect(first).toEqual({ state: 'checking', transactions: 0, waiting: 0 });

    const state = await settled(() => checks.ask(chain.client, other, 'coin'));
    expect(state.state).toEqual('proven');
    expect((state as { reason: string }).reason).toContain(
      'post-fork coinbase cb',
    );
  });

  test('a coin out of an exchange is not proven: its history is too long', async () => {
    const txs: Txs = { far: { height: 201, coinbase: true } };
    hops(txs, 'exchange', 300, 'far');
    const chain = own(txs);
    const checks = new CoinChecks(new WalkTurns(1, 5));

    const state = await settled(() =>
      checks.ask(chain.client, other, 'exchange1'),
    );
    expect(state.state).toEqual('unproven');
    expect((state as { why: string }).why).toEqual('too-long');
    expect((state as { reason: string }).reason).toContain(
      'history too long to check',
    );
  });

  test('a coin from before the fork, never split, is shared', async () => {
    const chain = own({
      old: { height: 150, coinbase: true },
      coin: { height: 260, parents: ['old'] },
    });
    const checks = new CoinChecks(new WalkTurns(1, 5));

    const state = await settled(() => checks.ask(chain.client, other, 'coin'));
    expect(state).toMatchObject({ state: 'unproven', why: 'shared' });
  });

  // Option A: the remedy the page gives
  test('merged with a proven coin, the exchange coin is proven', async () => {
    const txs: Txs = {
      far: { height: 201, coinbase: true },
      cb: { height: 250, coinbase: true },
      received: { height: 285, parents: ['cb'] },
      merge: { height: 295, parents: ['exchange1', 'received'] },
    };
    hops(txs, 'exchange', 300, 'far');
    const chain = own(txs);
    const checks = new CoinChecks(new WalkTurns(1, 5));

    expect(
      await settled(() => checks.ask(chain.client, other, 'exchange1')),
    ).toMatchObject({ state: 'unproven', why: 'too-long' });
    expect(
      await settled(() => checks.ask(chain.client, other, 'merge')),
    ).toMatchObject({ state: 'proven' });
  });

  test('what it proves, the D18 check of the later lockup finds one step back', async () => {
    const txs: Txs = {
      far: { height: 201, coinbase: true },
      cb: { height: 250, coinbase: true },
      received: { height: 285, parents: ['cb'] },
      merge: { height: 295, parents: ['exchange1', 'received'] },
      lockup: { height: 299, parents: ['merge'] },
    };
    hops(txs, 'exchange', 300, 'far');
    const chain = own(txs);
    const checks = new CoinChecks(new WalkTurns(1, 5));
    await settled(() => checks.ask(chain.client, other, 'merge'));

    chain.fetched.length = 0;
    await expect(
      checkLockupReplay('lockup', 'hex', other, chain.client),
    ).resolves.toBeUndefined();
    // The lockup itself, and nothing behind it
    expect(chain.fetched).toEqual(['lockup']);
  });

  test('a proof stays; an unproven coin is checked anew after a while', async () => {
    let now = 1_000_000;
    const txs: Txs = {
      old: { height: 150, coinbase: true },
      coin: { height: 260, parents: ['old'] },
      cb: { height: 250, coinbase: true },
      good: { height: 280, parents: ['cb'] },
    };
    const chain = own(txs);
    const checks = new CoinChecks(new WalkTurns(1, 5), { now: () => now });

    await settled(() => checks.ask(chain.client, other, 'coin'));
    await settled(() => checks.ask(chain.client, other, 'good'));
    chain.fetched.length = 0;

    now += COIN_CHECK_RETRY_MS - 1;
    expect(checks.ask(chain.client, other, 'coin')?.state).toEqual('unproven');
    expect(chain.fetched).toEqual([]);

    now += 10 * 60_000;
    expect(checks.ask(chain.client, other, 'good')?.state).toEqual('proven');
    expect(chain.fetched).toEqual([]);
    expect(checks.ask(chain.client, other, 'coin')?.state).toEqual('checking');
    await settled(() => checks.ask(chain.client, other, 'coin'));
    expect(chain.fetched.length).toBeGreaterThan(0);
  });

  test('one at a time; the fourth waiting check is turned away', async () => {
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const txs: Txs = { cb: { height: 250, coinbase: true } };
    for (const name of ['a', 'b', 'c', 'd', 'e']) {
      txs[name] = { height: 280, parents: ['cb'] };
    }
    const chain = own(txs, () => gate);
    const checks = new CoinChecks(new WalkTurns(1, 5));

    // The first runs (and hangs at the node); three more wait
    expect(checks.ask(chain.client, other, 'a')?.state).toEqual('checking');
    await sleep(5);
    expect(checks.ask(chain.client, other, 'b')).toMatchObject({ waiting: 1 });
    expect(checks.ask(chain.client, other, 'c')).toMatchObject({ waiting: 2 });
    expect(checks.ask(chain.client, other, 'd')).toMatchObject({ waiting: 3 });
    expect(checks.ask(chain.client, other, 'e')).toBeUndefined();
    // Asking about one that is there is never turned away
    expect(checks.ask(chain.client, other, 'b')).toMatchObject({ waiting: 1 });
    expect(chain.fetched).toEqual(['a']);

    open();
    for (const name of ['a', 'b', 'c', 'd']) {
      expect(
        await settled(() => checks.ask(chain.client, other, name)),
      ).toMatchObject({ state: 'proven' });
    }
  });

  test("gives way when a swap's own check waits for the node", async () => {
    const txs: Txs = { far: { height: 201, coinbase: true } };
    hops(txs, 'exchange', 150, 'far');
    const turns = new WalkTurns(1, 5);
    let swapWaits: Promise<() => void> | undefined;
    let fetches = 0;
    // After a few transactions a swap's D18 check asks for its turn
    const chain = own(txs, async () => {
      fetches += 1;
      if (fetches === 4) swapWaits = turns.take('SHA256');
      await sleep(0);
    });
    const checks = new CoinChecks(turns);

    const state = await settled(() =>
      checks.ask(chain.client, other, 'exchange1'),
    );
    expect(state).toMatchObject({ state: 'unproven', why: 'busy' });
    expect((state as { reason: string }).reason).toContain(
      "a swap's own check needs the node now",
    );
    expect(fetches).toBeLessThan(10);

    // The swap got the turn the check gave up
    const end = await swapWaits!;
    expect(turns.walking).toEqual(1);
    end();
  });

  test("waits behind a swap's check that is running, then runs", async () => {
    const turns = new WalkTurns(1, 5);
    const endSwap = await turns.take('SHA256');
    const chain = own({
      cb: { height: 250, coinbase: true },
      coin: { height: 280, parents: ['cb'] },
    });
    const checks = new CoinChecks(turns);

    checks.ask(chain.client, other, 'coin');
    await sleep(20);
    expect(chain.fetched).toEqual([]);
    expect(checks.ask(chain.client, other, 'coin')?.state).toEqual('checking');

    endSwap();
    expect(
      await settled(() => checks.ask(chain.client, other, 'coin')),
    ).toMatchObject({ state: 'proven' });
  });

  test('ends when its time is up', async () => {
    let now = 0;
    const txs: Txs = { far: { height: 201, coinbase: true } };
    hops(txs, 'exchange', 150, 'far');
    const chain = own(txs, async () => {
      now += 1_000;
    });
    const checks = new CoinChecks(new WalkTurns(1, 5), {
      now: () => now,
      maxMs: 10_000,
    });

    const state = await settled(() =>
      checks.ask(chain.client, other, 'exchange1'),
    );
    expect(state).toMatchObject({ state: 'unproven', why: 'busy' });
    expect(chain.fetched.length).toBeLessThan(20);
  });

  test('a transaction the node cannot find is not proven', async () => {
    const chain = own({});
    const checks = new CoinChecks(new WalkTurns(1, 5));
    const state = await settled(() =>
      checks.ask(chain.client, other, 'nowhere'),
    );
    // Fails closed whatever the node's words were
    expect(state.state).toEqual('unproven');
  });

  test('without the fork height nothing is proven', async () => {
    setReplayForkHeight(undefined);
    const chain = own({ cb: { height: 250, coinbase: true } });
    const checks = new CoinChecks(new WalkTurns(1, 5));
    expect(
      await settled(() => checks.ask(chain.client, other, 'cb')),
    ).toMatchObject({ state: 'unproven', why: 'error' });
  });
});
