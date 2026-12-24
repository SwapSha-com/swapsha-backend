import { resetUniqueCache } from '../../../lib/blake2b/ProviderCoins';
import {
  D18_LIMITS,
  WalkBudget,
  WalkStopped,
} from '../../../lib/blake2b/PrunedHistory';
import {
  MIN_BLOCKS_LEFT_TO_LOCK,
  checkLockupReplay,
  isReplayPair,
  setReplayForkHeight,
  watchLockWindow,
} from '../../../lib/blake2b/ReplayGuard';
import { setSighashMode } from '../../../lib/blake2b/SighashMode';
import type { IChainClient } from '../../../lib/chain/ChainClient';

const other = (opts: { known?: boolean; allowed?: boolean; reason?: string }) =>
  ({
    symbol: 'XBT',
    getRawTransaction: jest.fn(async () => {
      if (opts.known) return '00';
      throw new Error('No such mempool or blockchain transaction');
    }),
    // Asked about a coinbase of the lockup's chain (L6, N2): not there
    getRawTransactionVerbose: jest.fn(async () => {
      throw new Error('No such mempool or blockchain transaction');
    }),
    // and it is caught up (third review, P2)
    getBlockchainInfo: jest.fn(async () => ({ blocks: 1_000_000 })),
    testMempoolAccept: jest.fn(async () => [
      {
        txid: 'id',
        wtxid: 'wid',
        allowed: opts.allowed,
        'reject-reason': opts.reason,
      },
    ]),
  }) as unknown as IChainClient;

describe('ReplayGuard (D18)', () => {
  // D18 now keeps unique verdicts (D38 S3); the fake txids repeat across tests
  beforeEach(() => resetUniqueCache());

  beforeAll(() => {
    setSighashMode('BTC', 'legacy');
    setSighashMode('XBT', 'unified');
  });

  test('only BTC/XBT pairs are checked', () => {
    expect(isReplayPair('BTC', 'XBT')).toBe(true);
    expect(isReplayPair('XBT', 'BTC')).toBe(true);
    expect(isReplayPair('BTC', 'L-BTC')).toBe(false);
  });

  test('safe when the other chain lacks the inputs', async () => {
    await expect(
      checkLockupReplay(
        'id',
        'hex',
        other({ allowed: false, reason: 'missing-inputs' }),
      ),
    ).resolves.toBeUndefined();
  });

  test('safe when the other chain rejects the signature (SIGHASH_UNIFIED)', async () => {
    await expect(
      checkLockupReplay(
        'id',
        'hex',
        other({
          allowed: false,
          reason: 'mandatory-script-verify-flag-failed',
        }),
      ),
    ).resolves.toBeUndefined();
  });

  test('flags a lockup the other chain would accept', async () => {
    await expect(
      checkLockupReplay('id', 'hex', other({ allowed: true })),
    ).resolves.toContain('replayable');
  });

  test('flags a lockup already on the other chain', async () => {
    await expect(
      checkLockupReplay('id', 'hex', other({ known: true })),
    ).resolves.toContain('replayed');
  });

  test('flags a lockup already in the other mempool', async () => {
    await expect(
      checkLockupReplay(
        'id',
        'hex',
        other({ allowed: false, reason: 'txn-already-in-mempool' }),
      ),
    ).resolves.toContain('replayed');
  });

  describe('missing inputs: walk the lockup ancestry on its own chain', () => {
    const TIP = 300;
    const own = (
      txs: Record<
        string,
        { height: number; coinbase?: boolean; parents?: string[] }
      >,
    ) =>
      ({
        symbol: 'BTC',
        getBlockchainInfo: jest.fn(async () => ({ blocks: TIP })),
        getRawTransactionVerbose: jest.fn(async (txid: string) => {
          const t = txs[txid];
          if (t === undefined) throw new Error('No such transaction');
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
    const missing = () => other({ allowed: false, reason: 'missing-inputs' });

    afterEach(() => setReplayForkHeight(undefined));

    test('flags a lockup whose parent is a replayable, not yet replayed, deposit', async () => {
      setReplayForkHeight(200);
      const chain = own({
        old: { height: 150, coinbase: true },
        deposit: { height: 260, parents: ['old'] },
        lockup: { height: 280, parents: ['deposit'] },
      });
      await expect(
        checkLockupReplay('lockup', 'hex', missing(), chain),
      ).resolves.toContain('once its ancestry is replayed');
    });

    test('passes a lockup that descends from a post-fork coinbase', async () => {
      setReplayForkHeight(200);
      const chain = own({
        cb: { height: 250, coinbase: true },
        lockup: { height: 280, parents: ['cb'] },
      });
      await expect(
        checkLockupReplay('lockup', 'hex', missing(), chain),
      ).resolves.toBeUndefined();
    });

    test('a non-final rejection is not proof of safety either', async () => {
      setReplayForkHeight(200);
      const chain = own({
        old: { height: 150, coinbase: true },
        lockup: { height: 280, parents: ['old'] },
      });
      await expect(
        checkLockupReplay(
          'lockup',
          'hex',
          other({ allowed: false, reason: 'non-final' }),
          chain,
        ),
      ).resolves.toContain('once its ancestry is replayed');
    });

    test('fails closed when the fork height is unknown', async () => {
      await expect(
        checkLockupReplay('lockup', 'hex', missing(), own({})),
      ).resolves.toContain('fork height unknown');
    });

    test('fails closed when the ancestry cannot be fetched', async () => {
      setReplayForkHeight(200);
      await expect(
        checkLockupReplay('lockup', 'hex', missing(), own({})),
      ).resolves.toContain('txindex');
    });

    describe('patch 0068', () => {
      test('refuses a lockup when told to stop before it is proven', async () => {
        setReplayForkHeight(200);
        const chain = own({
          cb: { height: 250, coinbase: true },
          lockup: { height: 280, parents: ['cb'] },
        });
        const refusal = await checkLockupReplay(
          'lockup',
          'hex',
          missing(),
          chain,
          { stop: () => 'the swap can no longer be locked in time' },
        );
        expect(refusal).toContain('lockup');
        expect(refusal).toContain('the swap can no longer be locked in time');
        expect(chain.getRawTransactionVerbose).not.toHaveBeenCalled();
      });

      test('stops partway when the reason comes during the walk', async () => {
        setReplayForkHeight(200);
        let reason: string | undefined;
        const chain = own({
          cb: { height: 250, coinbase: true },
          mid: { height: 260, parents: ['cb'] },
          lockup: { height: 280, parents: ['mid'] },
        });
        const refusal = await checkLockupReplay(
          'lockup',
          'hex',
          missing(),
          chain,
          {
            stop: () => reason,
            onVisit: (txid) => {
              if (txid === 'mid') reason = 'window closed';
            },
          },
        );
        expect(refusal).toContain('stopped after 2 transaction(s)');
        expect(refusal).toContain('window closed');
      });

      test('tells why a lockup it passes is unique', async () => {
        setReplayForkHeight(200);
        const onProof = jest.fn();
        await expect(
          checkLockupReplay(
            'lockup',
            'hex',
            missing(),
            own({
              cb: { height: 250, coinbase: true },
              lockup: { height: 280, parents: ['cb'] },
            }),
            { onProof },
          ),
        ).resolves.toBeUndefined();
        expect(onProof).toHaveBeenCalledTimes(1);
        expect(onProof.mock.calls[0][0]).toBe(
          'the XBT node rejected it (missing-inputs), and post-fork coinbase cb',
        );
      });

      test('no proof is reported for a lockup it refuses', async () => {
        setReplayForkHeight(200);
        const onProof = jest.fn();
        await checkLockupReplay(
          'lockup',
          'hex',
          missing(),
          own({
            old: { height: 150, coinbase: true },
            lockup: { height: 280, parents: ['old'] },
          }),
          { onProof },
        );
        expect(onProof).not.toHaveBeenCalled();
      });

      test('reports every transaction it visits', async () => {
        setReplayForkHeight(200);
        const onVisit = jest.fn();
        await expect(
          checkLockupReplay(
            'lockup',
            'hex',
            missing(),
            own({
              cb: { height: 250, coinbase: true },
              lockup: { height: 280, parents: ['cb'] },
            }),
            { onVisit },
          ),
        ).resolves.toBeUndefined();
        expect(onVisit.mock.calls).toEqual([
          ['lockup', 1],
          ['cb', 2],
        ]);
      });

      test('an input already known unique decides before the inputs ahead of it are walked', async () => {
        setReplayForkHeight(200);
        // A first lockup proves the coinbase unique, and the verdict is kept
        await expect(
          checkLockupReplay(
            'first',
            'hex',
            missing(),
            own({
              cb: { height: 250, coinbase: true },
              first: { height: 270, parents: ['cb'] },
            }),
          ),
        ).resolves.toBeUndefined();

        // The second lockup's first input has a long shared history
        const chain = own({
          old: { height: 150, coinbase: true },
          deep: { height: 260, parents: ['old'] },
          cb: { height: 250, coinbase: true },
          second: { height: 290, parents: ['deep', 'cb'] },
        });
        await expect(
          checkLockupReplay('second', 'hex', missing(), chain),
        ).resolves.toBeUndefined();
        const fetched = (
          chain.getRawTransactionVerbose as jest.Mock
        ).mock.calls.map(([txid]) => txid);
        expect(fetched).toEqual(['second']);
      });
    });
    describe('patch 0073: the nearest proof is found first', () => {
      type Txs = Record<
        string,
        { height: number; coinbase?: boolean; parents?: string[] }
      >;
      const fetchedIds = (chain: IChainClient) =>
        (chain.getRawTransactionVerbose as jest.Mock).mock.calls.map(
          ([txid]) => txid,
        );
      // name1 <- name2 <- ... <- nameN <- end: shared hops, newest first
      const hops = (txs: Txs, name: string, length: number, end: string) => {
        for (let i = 1; i <= length; i++) {
          txs[`${name}${i}`] = {
            height: 290 - Math.min(i, 80),
            parents: [i === length ? end : `${name}${i + 1}`],
          };
        }
      };

      // Dec 11, swap kamSb3HUCzy4: the wallet merged coins withdrawn from an
      // exchange with one received from SwapSha, and the exchange's came first
      test('a provable coin merged behind a long history passes', async () => {
        setReplayForkHeight(200);
        const txs: Txs = {
          far: { height: 201, coinbase: true },
          cb: { height: 250, coinbase: true },
          received: { height: 285, parents: ['cb'] },
          merge: { height: 295, parents: ['exchange1', 'received'] },
          lockup: { height: 299, parents: ['merge'] },
        };
        hops(txs, 'exchange', 300, 'far');
        const chain = own(txs);
        const budget = new WalkBudget();
        const onProof = jest.fn();

        await expect(
          checkLockupReplay('lockup', 'hex', missing(), chain, {
            budget,
            onProof,
          }),
        ).resolves.toBeUndefined();
        expect(fetchedIds(chain)).toEqual([
          'lockup',
          'merge',
          'exchange1',
          'received',
          'exchange2',
          'cb',
        ]);
        expect(budget.used.transactions).toEqual(6);
        expect(onProof.mock.calls[0][0]).toContain('post-fork coinbase cb');
      });

      test('a coin SwapSha already knows is unique decides two steps back', async () => {
        setReplayForkHeight(200);
        // SwapSha's own lockup of an earlier swap is proven and remembered
        await expect(
          checkLockupReplay(
            'earlier',
            'hex',
            missing(),
            own({
              cb: { height: 250, coinbase: true },
              swapshaLockup: { height: 270, parents: ['cb'] },
              earlier: { height: 271, parents: ['swapshaLockup'] },
            }),
          ),
        ).resolves.toBeUndefined();

        // The user claimed it, merged the claim behind an exchange coin, and
        // pays a new swap from the merge
        const txs: Txs = {
          far: { height: 201, coinbase: true },
          claim: { height: 280, parents: ['swapshaLockup'] },
          merge: { height: 295, parents: ['exchange1', 'claim'] },
          lockup: { height: 299, parents: ['merge'] },
        };
        hops(txs, 'exchange', 300, 'far');
        const chain = own(txs);

        await expect(
          checkLockupReplay('lockup', 'hex', missing(), chain),
        ).resolves.toBeUndefined();
        expect(fetchedIds(chain)).toEqual([
          'lockup',
          'merge',
          'exchange1',
          'claim',
        ]);
      });

      test('reads the history level by level', async () => {
        setReplayForkHeight(200);
        const visited: string[] = [];
        await expect(
          checkLockupReplay(
            'lockup',
            'hex',
            missing(),
            own({
              old: { height: 150, coinbase: true },
              cb: { height: 250, coinbase: true },
              a2: { height: 260, parents: ['old'] },
              b2: { height: 261, parents: ['cb'] },
              a1: { height: 270, parents: ['a2'] },
              b1: { height: 271, parents: ['b2'] },
              lockup: { height: 280, parents: ['a1', 'b1'] },
            }),
            { onVisit: (txid) => visited.push(txid) },
          ),
        ).resolves.toBeUndefined();
        expect(visited).toEqual([
          'lockup',
          'a1',
          'b1',
          'a2',
          'b2',
          'old',
          'cb',
        ]);
      });

      test('the limits are spent on near history, across all inputs', async () => {
        setReplayForkHeight(200);
        const txs: Txs = {
          far: { height: 201, coinbase: true },
          lockup: { height: 299, parents: ['a1', 'b1'] },
        };
        hops(txs, 'a', 30, 'far');
        hops(txs, 'b', 30, 'far');
        const chain = own(txs);

        const refusal = await checkLockupReplay(
          'lockup',
          'hex',
          missing(),
          chain,
          { budget: new WalkBudget({ ...D18_LIMITS, transactions: 10 }) },
        );
        expect(refusal).toContain('D63 limit: 10 transactions');
        expect(fetchedIds(chain)).toEqual([
          'lockup',
          'a1',
          'b1',
          'a2',
          'b2',
          'a3',
          'b3',
          'a4',
          'b4',
          'a5',
        ]);
      });

      test('a coin with no proof anywhere is still refused, with its root cause', async () => {
        setReplayForkHeight(200);
        const chain = own({
          old: { height: 150, coinbase: true },
          older: { height: 140, coinbase: true },
          a: { height: 260, parents: ['old'] },
          b: { height: 261, parents: ['older'] },
          lockup: { height: 280, parents: ['a', 'b'] },
        });
        const onProof = jest.fn();
        await expect(
          checkLockupReplay('lockup', 'hex', missing(), chain, { onProof }),
        ).resolves.toContain(
          'once its ancestry is replayed: ancestor old confirmed at 150, before the fork',
        );
        expect(fetchedIds(chain)).toEqual(['lockup', 'a', 'b', 'old', 'older']);
        expect(onProof).not.toHaveBeenCalled();
      });

      describe('on a node without txindex (D38)', () => {
        const NOT_FOUND = 'No such mempool or blockchain transaction';
        // The other chain does not have the lockup or anything behind it
        const noCopy = () =>
          ({
            symbol: 'XBT',
            getRawTransaction: jest.fn(async () => {
              throw new Error(NOT_FOUND);
            }),
            getRawTransactionVerbose: jest.fn(async () => {
              throw new Error(NOT_FOUND);
            }),
            getBlockchainInfo: jest.fn(async () => ({ blocks: 1_000_000 })),
            testMempoolAccept: jest.fn(async () => [
              { allowed: false, 'reject-reason': 'missing-inputs' },
            ]),
          }) as unknown as IChainClient;
        // Like own(), but `gone` is found nowhere
        const pruned = (txs: Txs) => {
          const chain = own(txs);
          const read = chain.getRawTransactionVerbose as jest.Mock;
          const found = read.getMockImplementation()!;
          read.mockImplementation(async (txid: string) => {
            if (txid === 'gone') throw new Error(NOT_FOUND);
            return found(txid);
          });
          return chain;
        };

        test('a branch that cannot be found does not hide a proof on another', async () => {
          setReplayForkHeight(200);
          await expect(
            checkLockupReplay(
              'lockup',
              'hex',
              noCopy(),
              pruned({
                cb: { height: 250, coinbase: true },
                lockup: { height: 280, parents: ['gone', 'cb'] },
              }),
            ),
          ).resolves.toBeUndefined();
        });

        test('with no proof elsewhere the coin is unprovable, not called replayable', async () => {
          setReplayForkHeight(200);
          const refusal = await checkLockupReplay(
            'lockup',
            'hex',
            noCopy(),
            pruned({
              old: { height: 150, coinbase: true },
              lockup: { height: 280, parents: ['gone', 'old'] },
            }),
          );
          expect(refusal).toContain('cannot fetch ancestor gone');
          expect(refusal).not.toContain('replayable');
        });
      });
    });

    describe('D59: asked before the history is read', () => {
      const fetchedIds = (chain: IChainClient) =>
        (chain.getRawTransactionVerbose as jest.Mock).mock.calls.map(
          ([txid]) => txid,
        );

      test('a lockup proven by itself never asks', async () => {
        setReplayForkHeight(200);
        const beforeWalk = jest.fn(async () => undefined);
        await expect(
          checkLockupReplay(
            'lockup',
            'hex',
            missing(),
            own({ lockup: { height: 280, coinbase: true } }),
            { beforeWalk },
          ),
        ).resolves.toBeUndefined();
        expect(beforeWalk).not.toHaveBeenCalled();
      });

      test('a lockup the other chain accepts never asks', async () => {
        setReplayForkHeight(200);
        const beforeWalk = jest.fn(async () => undefined);
        await expect(
          checkLockupReplay(
            'lockup',
            'hex',
            other({ allowed: true }),
            own({
              old: { height: 150, coinbase: true },
              lockup: { height: 280, parents: ['old'] },
            }),
            { beforeWalk },
          ),
        ).resolves.toContain('valid on the XBT chain too');
        expect(beforeWalk).not.toHaveBeenCalled();
      });

      test('asks before the first parent is read', async () => {
        setReplayForkHeight(200);
        const chain = own({
          cb: { height: 250, coinbase: true },
          lockup: { height: 280, parents: ['cb'] },
        });
        const readWhenAsked: string[][] = [];
        await expect(
          checkLockupReplay('lockup', 'hex', missing(), chain, {
            beforeWalk: async () => {
              readWhenAsked.push(fetchedIds(chain));
            },
          }),
        ).resolves.toBeUndefined();
        expect(readWhenAsked[0]).toEqual(['lockup']);
        expect(fetchedIds(chain)).toEqual(['lockup', 'cb']);
      });

      test('an input already known unique decides without asking', async () => {
        setReplayForkHeight(200);
        await checkLockupReplay(
          'first',
          'hex',
          missing(),
          own({
            cb: { height: 250, coinbase: true },
            first: { height: 270, parents: ['cb'] },
          }),
        );
        const beforeWalk = jest.fn(async () => undefined);
        await expect(
          checkLockupReplay(
            'second',
            'hex',
            missing(),
            own({
              cb: { height: 250, coinbase: true },
              second: { height: 290, parents: ['cb'] },
            }),
            { beforeWalk },
          ),
        ).resolves.toBeUndefined();
        expect(beforeWalk).not.toHaveBeenCalled();
      });

      test('a refusal there refuses the lockup, with no history read', async () => {
        setReplayForkHeight(200);
        const chain = own({
          cb: { height: 250, coinbase: true },
          lockup: { height: 280, parents: ['cb'] },
        });
        const refusal = await checkLockupReplay(
          'lockup',
          'hex',
          missing(),
          chain,
          {
            beforeWalk: async () => {
              throw new WalkStopped(
                'BTC: stopped while it waited for its turn',
              );
            },
          },
        );
        expect(refusal).toContain('user lockup lockup');
        expect(refusal).toContain('stopped while it waited for its turn');
        expect(fetchedIds(chain)).toEqual(['lockup']);
      });
    });

    describe('D63: a check stays within its limits', () => {
      // lockup <- t1 <- t2 <- ... <- tN <- cb: shared hops back to a
      // post-fork coinbase, so the walk must go all the way down
      const longChain = (length: number) => {
        const txs: Record<
          string,
          { height: number; coinbase?: boolean; parents?: string[] }
        > = { cb: { height: 201, coinbase: true } };
        let below = 'cb';
        for (let i = length; i >= 1; i--) {
          txs[`t${i}`] = { height: 202 + (length - i), parents: [below] };
          below = `t${i}`;
        }
        txs.lockup = { height: 299, parents: [below] };
        return txs;
      };
      const fetchedIds = (chain: IChainClient) =>
        (chain.getRawTransactionVerbose as jest.Mock).mock.calls.map(
          ([txid]) => txid,
        );

      test('refuses a lockup whose history is longer than the limit', async () => {
        setReplayForkHeight(200);
        const chain = own(longChain(30));
        const budget = new WalkBudget({ ...D18_LIMITS, transactions: 10 });
        const refusal = await checkLockupReplay(
          'lockup',
          'hex',
          missing(),
          chain,
          { budget },
        );
        expect(refusal).toContain('history too long to check here');
        expect(refusal).toContain('D63 limit: 10 transactions');
        expect(fetchedIds(chain)).toHaveLength(10);
      });

      test('the same history passes within the limit', async () => {
        setReplayForkHeight(200);
        const budget = new WalkBudget();
        await expect(
          checkLockupReplay('lockup', 'hex', missing(), own(longChain(30)), {
            budget,
          }),
        ).resolves.toBeUndefined();
        expect(budget.used.transactions).toEqual(32);
      });

      test('a check without a budget of its own still gets the D18 limits', async () => {
        setReplayForkHeight(200);
        const chain = own(longChain(250));
        const refusal = await checkLockupReplay(
          'lockup',
          'hex',
          missing(),
          chain,
        );
        expect(refusal).toContain('D63 limit: 200 transactions');
        expect(fetchedIds(chain)).toHaveLength(200);
      });

      test('nearer history first: a later input from a coinbase decides before a long history ahead of it', async () => {
        setReplayForkHeight(200);
        const txs = longChain(20);
        // The lockup spends the long history first and a coinbase second
        txs.lockup = { height: 299, parents: ['t1', 'cb2'] };
        txs.cb2 = { height: 250, coinbase: true };
        const chain = own(txs);
        const onProof = jest.fn();
        await expect(
          checkLockupReplay('lockup', 'hex', missing(), chain, { onProof }),
        ).resolves.toBeUndefined();
        expect(fetchedIds(chain)).toEqual(['lockup', 't1', 'cb2']);
        expect(onProof.mock.calls[0][0]).toContain('post-fork coinbase cb2');
      });

      test('fetches each transaction once, however it is reached', async () => {
        setReplayForkHeight(200);
        const chain = own({
          cb: { height: 250, coinbase: true },
          p: { height: 260, parents: ['cb'] },
          a: { height: 270, parents: ['p'] },
          b: { height: 271, parents: ['p'] },
          lockup: { height: 280, parents: ['a', 'b'] },
        });
        const budget = new WalkBudget();
        await expect(
          checkLockupReplay('lockup', 'hex', missing(), chain, { budget }),
        ).resolves.toBeUndefined();
        const ids = fetchedIds(chain);
        expect(new Set(ids).size).toEqual(ids.length);
        expect(budget.used.transactions).toEqual(ids.length);
      });

      test('a parent from before the fork is known shared without walking it', async () => {
        setReplayForkHeight(200);
        const chain = own({
          old: { height: 150, coinbase: true },
          lockup: { height: 280, parents: ['old'] },
        });
        const budget = new WalkBudget();
        await expect(
          checkLockupReplay('lockup', 'hex', missing(), chain, { budget }),
        ).resolves.toContain('confirmed at 150, before the fork');
        expect(fetchedIds(chain)).toEqual(['lockup', 'old']);
      });
    });
  });

  describe('watchLockWindow (patch 0068)', () => {
    const sending = (heights: number[]) => {
      let call = 0;
      return {
        symbol: 'BTC',
        getBlockchainInfo: jest.fn(async () => {
          const blocks = heights[Math.min(call, heights.length - 1)];
          call++;
          if (blocks < 0) throw new Error('socket hang up');
          return { blocks };
        }),
      } as unknown as IChainClient;
    };

    test('open while enough blocks are left, closed once fewer are', async () => {
      const timeout = 1_000;
      const window = watchLockWindow(
        sending([
          timeout - MIN_BLOCKS_LEFT_TO_LOCK - 5,
          timeout - MIN_BLOCKS_LEFT_TO_LOCK,
          timeout - MIN_BLOCKS_LEFT_TO_LOCK + 1,
        ]),
        timeout,
      );
      try {
        await window.poll();
        expect(window.stop()).toBeUndefined();
        await window.poll();
        expect(window.stop()).toBeUndefined();
        await window.poll();
        expect(window.stop()).toBe(
          `the swap can no longer be locked in time: ${MIN_BLOCKS_LEFT_TO_LOCK - 1} BTC block(s) left before its timeout at ${timeout}, at least ${MIN_BLOCKS_LEFT_TO_LOCK} needed`,
        );
      } finally {
        window.close();
      }
    });

    test('a failed read leaves the window as it was', async () => {
      const window = watchLockWindow(sending([900, -1]), 1_000);
      try {
        await window.poll();
        await window.poll();
        expect(window.stop()).toBeUndefined();
      } finally {
        window.close();
      }
    });

    test('reads the height on its own every interval', async () => {
      jest.useFakeTimers();
      try {
        const chain = sending([900]);
        const window = watchLockWindow(chain, 1_000, 1_000);
        jest.advanceTimersByTime(3_000);
        window.close();
        jest.advanceTimersByTime(3_000);
        expect(chain.getBlockchainInfo).toHaveBeenCalledTimes(3);
      } finally {
        jest.useRealTimers();
      }
    });
  });
});
