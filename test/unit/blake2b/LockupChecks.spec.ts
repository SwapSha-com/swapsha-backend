import {
  LOCKED_GUARD_MS,
  LockupChecks,
  WALKS_AT_ONCE,
  WalkTurns,
  checkLockupOutsideLock,
  guardProviderCoins,
  lockDeadline,
  storedReason,
} from '../../../lib/blake2b/LockupChecks';
import { resetUniqueCache } from '../../../lib/blake2b/ProviderCoins';
import { WalkStopped } from '../../../lib/blake2b/PrunedHistory';
import { setReplayForkHeight } from '../../../lib/blake2b/ReplayGuard';
import { setSighashMode } from '../../../lib/blake2b/SighashMode';
import type { IChainClient } from '../../../lib/chain/ChainClient';

// D59: the checks before SwapSha locks run outside the chain swap lock,
// one per swap, and history walks of different swaps take turns.

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// The waits under test use timers that never keep the process alive; hold
// it open while one of them is all a test waits on
const whileAlive = async <T>(pending: Promise<T>): Promise<T> => {
  const alive = setInterval(() => undefined, 1_000);
  try {
    return await pending;
  } finally {
    clearInterval(alive);
  }
};

const fakeLogger = () => {
  const lines: string[] = [];
  const write = (line: string) => {
    lines.push(line);
  };
  return {
    lines,
    logger: { info: write, warn: write, error: write, debug: write } as any,
  };
};

describe('WalkTurns (D59)', () => {
  test('one history walk at a time (the operator, Dec 11)', () => {
    expect(WALKS_AT_ONCE).toEqual(1);
  });

  test('the first walk starts at once; the next ones wait, in order', async () => {
    const turns = new WalkTurns(1, 5);
    const order: string[] = [];

    const endFirst = await turns.take('SHA256');
    expect(turns.full).toEqual(true);
    const second = turns.take('SHA256').then((end) => {
      order.push('second');
      return end;
    });
    const third = turns.take('SHA256').then((end) => {
      order.push('third');
      return end;
    });
    await sleep(20);
    expect(order).toEqual([]);
    expect(turns.queued).toEqual(2);

    endFirst();
    const endSecond = await second;
    await sleep(20);
    expect(order).toEqual(['second']);

    endSecond();
    (await third)();
    expect(order).toEqual(['second', 'third']);
    expect(turns.walking).toEqual(0);
    expect(turns.full).toEqual(false);
  });

  test('ending a turn twice does not free a second one', async () => {
    const turns = new WalkTurns(1, 5);
    const end = await turns.take('SHA256');
    end();
    end();
    expect(turns.walking).toEqual(0);
    await turns.take('SHA256');
    expect(turns.walking).toEqual(1);
  });

  test('a waiting walk that is told to stop leaves the queue', async () => {
    const turns = new WalkTurns(1, 5);
    const endFirst = await turns.take('SHA256');
    const told: { reason?: string } = {};
    const waiting = turns.take('SHA256', () => told.reason);
    const settled = waiting.then(
      () => 'started',
      (error) => error,
    );
    await sleep(20);
    told.reason = 'the swap can no longer be locked in time';
    const error = await whileAlive(settled);
    expect(error).toBeInstanceOf(WalkStopped);
    expect((error as Error).message).toContain('waited for its turn');
    expect((error as Error).message).toContain(
      'the swap can no longer be locked in time',
    );
    expect(turns.queued).toEqual(0);

    // The turn it gave up goes to nobody: the next walk starts at once
    endFirst();
    expect(turns.walking).toEqual(0);
    (await turns.take('SHA256'))();
  });

  test('more walks at once when set so', async () => {
    const turns = new WalkTurns(2, 5);
    await turns.take('SHA256');
    expect(turns.full).toEqual(false);
    await turns.take('SHA256');
    expect(turns.full).toEqual(true);
  });
});

describe('LockupChecks (D59)', () => {
  test('a second trigger for the same lockup joins the check that is running', async () => {
    const checks = new LockupChecks();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const check = jest.fn(async () => {
      await gate;
      return { lockupId: 'lockup' };
    });

    const first = checks.run('swap', 'lockup', check);
    const second = checks.run('swap', 'lockup', check);
    let secondDone = false;
    void second.then(() => {
      secondDone = true;
    });
    await sleep(10);
    expect(secondDone).toEqual(false);

    release();
    await Promise.all([first, second]);
    expect(check).toHaveBeenCalledTimes(1);
  });

  test('a finished check is kept, used once, and not run again meanwhile', async () => {
    const checks = new LockupChecks();
    const check = jest.fn(async () => ({
      lockupId: 'lockup',
      refusal: 'REPLAY_FLAGGED: why',
    }));
    await checks.run('swap', 'lockup', check);
    // A held swap is retried later: no second walk
    await checks.run('swap', 'lockup', check);
    expect(check).toHaveBeenCalledTimes(1);

    expect(checks.take('swap', 'other-lockup')).toBeUndefined();
    expect(checks.take('swap', 'lockup')).toEqual({
      lockupId: 'lockup',
      refusal: 'REPLAY_FLAGGED: why',
    });
    expect(checks.take('swap', 'lockup')).toBeUndefined();
  });

  test('a check that throws leaves no result and is run again', async () => {
    const checks = new LockupChecks();
    const check = jest
      .fn()
      .mockRejectedValueOnce(new Error('node unreachable'))
      .mockResolvedValueOnce({ lockupId: 'lockup' });

    await expect(checks.run('swap', 'lockup', check)).resolves.toBeUndefined();
    expect(checks.take('swap', 'lockup')).toBeUndefined();

    await checks.run('swap', 'lockup', check);
    expect(check).toHaveBeenCalledTimes(2);
    expect(checks.take('swap', 'lockup')).toEqual({ lockupId: 'lockup' });
  });

  test('another lockup of the same swap is checked on its own', async () => {
    const checks = new LockupChecks();
    await checks.run('swap', 'a', async () => ({ lockupId: 'a' }));
    await checks.run('swap', 'b', async () => ({ lockupId: 'b' }));
    expect(checks.take('swap', 'a')).toBeUndefined();
    expect(checks.take('swap', 'b')).toEqual({ lockupId: 'b' });
  });

  test('checks of different swaps do not wait on each other', async () => {
    const checks = new LockupChecks();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = checks.run('slow', 'l1', async () => {
      await gate;
      return { lockupId: 'l1' };
    });
    await checks.run('quick', 'l2', async () => ({ lockupId: 'l2' }));
    expect(checks.take('quick', 'l2')).toEqual({ lockupId: 'l2' });
    release();
    await slow;
  });

  test('results nobody takes do not pile up', async () => {
    const checks = new LockupChecks();
    for (let i = 0; i < LockupChecks.maxKept + 10; i++) {
      await checks.run(`swap${i}`, 'l', async () => ({ lockupId: 'l' }));
    }
    expect(checks.take('swap0', 'l')).toBeUndefined();
    expect(checks.take(`swap${LockupChecks.maxKept + 9}`, 'l')).toEqual({
      lockupId: 'l',
    });
  });
});

describe('short helpers', () => {
  test('a stored reason fits the column', () => {
    expect(storedReason('short')).toEqual('short');
    const long = storedReason('x'.repeat(300));
    expect(long).toHaveLength(255);
    expect(long.endsWith('...')).toEqual(true);
  });

  test('the pass inside the lock is cut after a few seconds', async () => {
    expect(LOCKED_GUARD_MS).toBeLessThanOrEqual(10_000);
    const stop = lockDeadline(10);
    expect(stop()).toBeUndefined();
    await sleep(25);
    expect(stop()).toContain('D59');
  });
});

describe('checks outside the chain swap lock (D59)', () => {
  const TIP = 300;
  const TIMEOUT = 400;

  beforeAll(() => {
    setSighashMode('BTC', 'legacy');
    setSighashMode('XBT', 'unified');
  });
  beforeEach(() => {
    resetUniqueCache();
    setReplayForkHeight(200);
  });
  afterEach(() => setReplayForkHeight(undefined));

  type FakeTx = { height: number; coinbase?: boolean; parents?: string[] };

  // The chain of the user's lockup
  const receiving = (txs: Record<string, FakeTx>, gate?: Promise<void>) =>
    ({
      symbol: 'BTC',
      getBlockchainInfo: jest.fn(async () => ({ blocks: TIP })),
      getRawTransaction: jest.fn(async (txid: string) => {
        if (txs[txid] === undefined) throw new Error('No such transaction');
        return 'hex';
      }),
      getRawTransactionVerbose: jest.fn(async (txid: string) => {
        const t = txs[txid];
        if (t === undefined) throw new Error('No such transaction');
        // Only reads of history (not of the lockup itself) can be held up
        if (gate !== undefined && txid !== 'lockup') await gate;
        return {
          txid,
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
      }),
    }) as unknown as IChainClient;

  // The chain SwapSha locks on: it does not know the lockup, and its wallet
  // holds no coins
  const sending = (blocks = { now: TIP }) =>
    ({
      symbol: 'XBT',
      getBlockchainInfo: jest.fn(async () => ({ blocks: blocks.now })),
      getRawTransaction: jest.fn(async () => {
        throw new Error('No such mempool or blockchain transaction');
      }),
      // Asked about a coinbase of the lockup's chain (L6, N2): not there
      getRawTransactionVerbose: jest.fn(async () => {
        throw new Error('No such mempool or blockchain transaction');
      }),
      testMempoolAccept: jest.fn(async () => [
        {
          txid: 'id',
          wtxid: 'wid',
          allowed: false,
          'reject-reason': 'missing-inputs',
        },
      ]),
      listUnspent: jest.fn(async () => []),
    }) as unknown as IChainClient;

  const direct = <T>(_symbol: string, pass: () => Promise<T>) => pass();

  const args = (
    over: Partial<Parameters<typeof checkLockupOutsideLock>[0]> = {},
  ) => ({
    logger: fakeLogger().logger,
    swapId: 'swap',
    lockupId: 'lockup',
    lockupVout: 0,
    receiving: receiving({}),
    sending: sending(),
    timeoutBlockHeight: TIMEOUT,
    turns: new WalkTurns(1, 5),
    oneGuardAtATime: direct,
    ...over,
  });

  test('a lockup proven by itself never waits for a turn', async () => {
    const turns = new WalkTurns(1, 5);
    await turns.take('BTC'); // another swap's walk is running
    const { logger, lines } = fakeLogger();

    await expect(
      checkLockupOutsideLock(
        args({
          logger,
          turns,
          // A post-fork coinbase: decided by the lockup itself
          receiving: receiving({ lockup: { height: 280, coinbase: true } }),
        }),
      ),
    ).resolves.toEqual({ lockupId: 'lockup' });
    expect(turns.queued).toEqual(0);
    expect(lines.some((line) => line.includes('waits for its turn'))).toEqual(
      false,
    );
    expect(
      lines.some((line) => line.includes('passed after 1 transaction(s)')),
    ).toEqual(true);
  });

  test('a lockup whose history must be read waits for the walk ahead, then passes', async () => {
    const turns = new WalkTurns(1, 5);
    const endAhead = await turns.take('BTC');
    const { logger, lines } = fakeLogger();
    const chain = receiving({
      cb: { height: 250, coinbase: true },
      lockup: { height: 280, parents: ['cb'] },
    });

    let done = false;
    const check = checkLockupOutsideLock(
      args({ logger, turns, receiving: chain }),
    ).then((result) => {
      done = true;
      return result;
    });
    await sleep(30);
    expect(done).toEqual(false);
    // It has read the lockup, and nothing of its history yet
    expect(
      (chain.getRawTransactionVerbose as jest.Mock).mock.calls.map(
        ([txid]) => txid,
      ),
    ).toEqual(['lockup']);
    expect(lines.some((line) => line.includes('waits for its turn'))).toEqual(
      true,
    );

    endAhead();
    await expect(check).resolves.toEqual({ lockupId: 'lockup' });
    expect(lines.some((line) => line.includes('after waiting'))).toEqual(true);
    // The turn is given back
    expect(turns.walking).toEqual(0);
  });

  test('two walks never read history at the same time', async () => {
    const turns = new WalkTurns(1, 5);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const txs = {
      cb: { height: 250, coinbase: true },
      lockup: { height: 280, parents: ['cb'] },
    };
    const slow = receiving(txs, gate);
    const next = receiving(txs);

    const first = checkLockupOutsideLock(
      args({ swapId: 'first', turns, receiving: slow }),
    );
    await sleep(20);
    const second = checkLockupOutsideLock(
      args({ swapId: 'second', turns, receiving: next }),
    );
    await sleep(30);
    expect(turns.walking).toEqual(1);
    expect(turns.queued).toEqual(1);
    expect(
      (next.getRawTransactionVerbose as jest.Mock).mock.calls.map(
        ([txid]) => txid,
      ),
    ).toEqual(['lockup']);

    release();
    await expect(first).resolves.toEqual({ lockupId: 'lockup' });
    await expect(second).resolves.toEqual({ lockupId: 'lockup' });
    expect(turns.walking).toEqual(0);
  });

  test('refused when the swap can no longer be locked by the time its turn would come', async () => {
    const turns = new WalkTurns(1, 5);
    await turns.take('BTC'); // never ends
    const blocks = { now: TIP };
    const check = checkLockupOutsideLock(
      args({
        turns,
        sending: sending(blocks),
        receiving: receiving({
          cb: { height: 250, coinbase: true },
          lockup: { height: 280, parents: ['cb'] },
        }),
        windowPollMs: 5,
      }),
    );
    await sleep(20);
    blocks.now = TIMEOUT - 2; // fewer than 3 blocks left

    const result = await whileAlive(check);
    expect(result.refusal).toContain('REPLAY_FLAGGED');
    expect(result.refusal).toContain('waited for its turn');
    expect(result.refusal!.length).toBeLessThanOrEqual(255);
    expect(turns.queued).toEqual(0);
  });

  test('a replayable lockup is refused with the reason to store', async () => {
    const { logger, lines } = fakeLogger();
    const result = await checkLockupOutsideLock(
      args({
        logger,
        receiving: receiving({
          old: { height: 150, coinbase: true },
          lockup: { height: 280, parents: ['old'] },
        }),
      }),
    );
    expect(result.lockupId).toEqual('lockup');
    expect(result.refusal).toContain('REPLAY_FLAGGED: user lockup lockup');
    expect(
      lines.some((line) =>
        line.startsWith('Refusing to lock for Chain Swap swap'),
      ),
    ).toEqual(true);
    expect(lines.some((line) => line.includes('refused the lockup'))).toEqual(
      true,
    );
  });

  test("SwapSha's own coins are walked here, one pass per wallet at a time", async () => {
    const guarded: string[] = [];
    const xbt = sending();
    await checkLockupOutsideLock(
      args({
        sending: xbt,
        receiving: receiving({ lockup: { height: 280, coinbase: true } }),
        oneGuardAtATime: (symbol, pass) => {
          guarded.push(symbol);
          return pass();
        },
      }),
    );
    expect(guarded).toEqual(['XBT']);
    expect(xbt.listUnspent).toHaveBeenCalledTimes(1);
  });

  test('a refused lockup does not walk the provider coins', async () => {
    const xbt = sending();
    await checkLockupOutsideLock(
      args({
        sending: xbt,
        receiving: receiving({
          old: { height: 150, coinbase: true },
          lockup: { height: 280, parents: ['old'] },
        }),
      }),
    );
    expect(xbt.listUnspent).not.toHaveBeenCalled();
  });

  test('provider coins that cannot be proven here do not refuse yet: the pass inside the lock decides', async () => {
    const { logger, lines } = fakeLogger();
    const xbt = sending();
    (xbt.listUnspent as jest.Mock).mockRejectedValue(
      new Error('wallet not loaded'),
    );
    await expect(
      checkLockupOutsideLock(
        args({
          logger,
          sending: xbt,
          receiving: receiving({ lockup: { height: 280, coinbase: true } }),
        }),
      ),
    ).resolves.toEqual({ lockupId: 'lockup' });
    expect(
      lines.some(
        (line) =>
          line.includes('checked again right before it') &&
          line.includes('PROVIDER_GUARD'),
      ),
    ).toEqual(true);
  });

  test('throws when the lockup cannot be read, so it is tried again inside the lock', async () => {
    await expect(
      checkLockupOutsideLock(args({ receiving: receiving({}) })),
    ).rejects.toThrow('No such transaction');
  });

  describe('guardProviderCoins', () => {
    test('passes an empty wallet', async () => {
      await expect(
        guardProviderCoins(
          fakeLogger().logger,
          'swap',
          sending(),
          receiving({}),
        ),
      ).resolves.toBeUndefined();
    });

    test('fails closed when the fork height is unknown', async () => {
      setReplayForkHeight(undefined);
      await expect(
        guardProviderCoins(
          fakeLogger().logger,
          'swap',
          sending(),
          receiving({}),
        ),
      ).resolves.toContain(
        'PROVIDER_GUARD: cannot prove XBT provider coins are unique: fork height unknown',
      );
    });
  });
});
