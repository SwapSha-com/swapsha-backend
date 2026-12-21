import {
  describeUndoLookups,
  prevoutHeight,
  resetUndoLookups,
  undoLookupCounts,
} from '../../../lib/blake2b/PrunedHistory';
import type { IChainClient } from '../../../lib/chain/ChainClient';

// Dec 20: the height an input was created at is read from the undo data of
// one transaction, not of its whole block. A walk of 200 transactions read
// about 200 whole blocks with all their prevouts and stalled the server.

type Call = { method: string; params: unknown[] };

type Fake = {
  /** txid -> heights of its inputs, given by getrawtransaction verbosity 2 */
  byTransaction?: Record<string, number[]>;
  /** blockhash -> its transactions, given by getblock verbosity 3 */
  byBlock?: Record<string, Record<string, number[]>>;
  /** getrawtransaction verbosity 2 answers, but without prevouts */
  noPrevouts?: boolean;
};

const node = (symbol: string, fake: Fake) => {
  const calls: Call[] = [];
  const client = {
    symbol,
    rpc: async (method: string, params: unknown[] = []) => {
      calls.push({ method, params });
      if (method === 'getrawtransaction') {
        const [txid, verbosity] = params as [string, number, string];
        if (verbosity !== 2) throw new Error('unexpected verbosity');
        const heights = fake.byTransaction?.[txid];
        if (heights === undefined && fake.noPrevouts !== true) {
          throw new Error('Invalid parameter, verbosity');
        }
        return {
          txid,
          vin: (heights ?? [0]).map((height) =>
            fake.noPrevouts === true ? {} : { prevout: { height } },
          ),
        };
      }
      if (method === 'getblock') {
        const [hash, verbosity] = params as [string, number];
        if (verbosity !== 3) throw new Error('unexpected verbosity');
        const txs = fake.byBlock?.[hash];
        if (txs === undefined) {
          throw new Error('Block not available (pruned data)');
        }
        return {
          tx: Object.entries(txs).map(([txid, heights]) => ({
            txid,
            vin: heights.map((height) => ({ prevout: { height } })),
          })),
        };
      }
      throw new Error(`unexpected ${method}`);
    },
  } as unknown as IChainClient;
  const count = (method: string) =>
    calls.filter((call) => call.method === method).length;
  return { client, calls, count };
};

describe('undo data of one transaction, not of its block', () => {
  beforeEach(() => {
    resetUndoLookups();
  });

  test('asks for the one transaction, with its block, and reads no block', async () => {
    const sha = node('SHA256', { byTransaction: { child: [210, 220] } });

    await expect(
      prevoutHeight(sha.client, {
        txid: 'child',
        blockhash: 'block250',
        input: 1,
      }),
    ).resolves.toEqual(220);

    expect(sha.calls).toEqual([
      { method: 'getrawtransaction', params: ['child', 2, 'block250'] },
    ]);
    expect(undoLookupCounts()).toEqual({ byTransaction: 1, byBlock: 0 });
  });

  test('another input of the same transaction is answered from what is kept', async () => {
    const sha = node('SHA256', { byTransaction: { child: [210, 220] } });
    const child = { txid: 'child', blockhash: 'block250' };

    await prevoutHeight(sha.client, { ...child, input: 1 });
    await expect(
      prevoutHeight(sha.client, { ...child, input: 0 }),
    ).resolves.toEqual(210);

    expect(sha.calls).toHaveLength(1);
  });

  test('a transaction without a known block is not asked about', async () => {
    const sha = node('SHA256', { byTransaction: { child: [210] } });

    await expect(
      prevoutHeight(sha.client, { txid: 'child', input: 0 }),
    ).resolves.toBeUndefined();
    expect(sha.calls).toEqual([]);
  });

  describe('a node that does not answer by transaction', () => {
    const block = { a: [210, 220], b: [230] };

    test('the whole block is asked for, as before, and kept for its other transactions', async () => {
      const old = node('SHA256', { byBlock: { block250: block } });

      await expect(
        prevoutHeight(old.client, {
          txid: 'a',
          blockhash: 'block250',
          input: 1,
        }),
      ).resolves.toEqual(220);
      expect(old.calls.map((call) => call.method)).toEqual([
        'getrawtransaction',
        'getblock',
      ]);

      // Another transaction of the same block: nothing more is asked
      await expect(
        prevoutHeight(old.client, {
          txid: 'b',
          blockhash: 'block250',
          input: 0,
        }),
      ).resolves.toEqual(230);
      // And one the block does not hold
      await expect(
        prevoutHeight(old.client, {
          txid: 'c',
          blockhash: 'block250',
          input: 0,
        }),
      ).resolves.toBeUndefined();
      expect(old.calls).toHaveLength(2);
      expect(undoLookupCounts()).toEqual({ byTransaction: 1, byBlock: 1 });
    });

    test('the same when the answer comes without prevouts (a proxy in between)', async () => {
      const proxied = node('SHA256', {
        noPrevouts: true,
        byBlock: { block250: block },
      });

      await expect(
        prevoutHeight(proxied.client, {
          txid: 'a',
          blockhash: 'block250',
          input: 0,
        }),
      ).resolves.toEqual(210);
      expect(proxied.count('getblock')).toEqual(1);
    });

    test('after three blocks in a row that node is asked by block only', async () => {
      const blocks = Object.fromEntries(
        [1, 2, 3, 4, 5].map((n) => [`block${n}`, { [`tx${n}`]: [100 + n] }]),
      );
      const old = node('SHA256', { byBlock: blocks });

      for (const n of [1, 2, 3, 4, 5]) {
        await expect(
          prevoutHeight(old.client, {
            txid: `tx${n}`,
            blockhash: `block${n}`,
            input: 0,
          }),
        ).resolves.toEqual(100 + n);
      }

      expect(old.count('getblock')).toEqual(5);
      expect(old.count('getrawtransaction')).toEqual(3);
    });

    test('the other chain is still asked by transaction', async () => {
      const old = node('SHA256', {
        byBlock: {
          block1: { tx1: [101] },
          block2: { tx2: [102] },
          block3: { tx3: [103] },
        },
      });
      for (const n of [1, 2, 3]) {
        await prevoutHeight(old.client, {
          txid: `tx${n}`,
          blockhash: `block${n}`,
          input: 0,
        });
      }

      const btc = node('BTC', { byTransaction: { child: [77] } });
      await expect(
        prevoutHeight(btc.client, {
          txid: 'child',
          blockhash: 'block9',
          input: 0,
        }),
      ).resolves.toEqual(77);
      expect(btc.count('getblock')).toEqual(0);
    });
  });

  test('a block the node has pruned gives nothing, and is not counted against the node', async () => {
    const pruned = node('SHA256', {});

    for (const n of [1, 2, 3, 4]) {
      await expect(
        prevoutHeight(pruned.client, {
          txid: `tx${n}`,
          blockhash: `block${n}`,
          input: 0,
        }),
      ).resolves.toBeUndefined();
    }
    // Still asked by transaction first, every time
    expect(pruned.count('getrawtransaction')).toEqual(4);
  });

  test('a check says in its closing line how its undo data was read', async () => {
    const sha = node('SHA256', {
      byTransaction: { child: [210] },
      byBlock: { block9: { other: [5] } },
    });
    const before = undoLookupCounts();

    await prevoutHeight(sha.client, {
      txid: 'child',
      blockhash: 'block250',
      input: 0,
    });
    await prevoutHeight(sha.client, {
      txid: 'other',
      blockhash: 'block9',
      input: 0,
    });

    expect(describeUndoLookups(before)).toEqual(
      'undo data read 2 time(s) by transaction, 1 by whole block',
    );
  });
});
