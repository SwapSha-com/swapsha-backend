import {
  BLAKE2B_LOCKUP_CONFIRMATIONS,
  SHA256_LOCKUP_CONFIRMATIONS,
  lockupConfirmationCount,
  lockupConfirmationsNeeded,
  waitForLockupConfirmations,
} from '../../../lib/blake2b/LockupChecks';
import { setSighashMode } from '../../../lib/blake2b/SighashMode';
import type { IChainClient } from '../../../lib/chain/ChainClient';

// Review finding M4, the part left open (the operator, Dec 19): two
// confirmations of a user's BLAKE2b lockup before SwapSha locks

describe('confirmations of the user lockup before SwapSha locks', () => {
  beforeAll(() => {
    setSighashMode('SHA256', 'legacy');
    setSighashMode('BTC', 'unified');
  });

  // A node whose answers are taken from a list, the last one repeating
  const node = (symbol: string, answers: (number | undefined | Error)[]) => {
    let asked = 0;
    const client = {
      symbol,
      getRawTransactionVerbose: async () => {
        const answer = answers[Math.min(asked, answers.length - 1)];
        asked += 1;
        if (answer instanceof Error) throw answer;
        return { txid: 'lockup', confirmations: answer };
      },
    } as unknown as IChainClient;
    return { client, asked: () => asked };
  };

  const lines: string[] = [];
  const logger = { info: (line: string) => void lines.push(line) };
  const wait = (
    receiving: IChainClient,
    stop: () => string | undefined = () => undefined,
  ) =>
    waitForLockupConfirmations({
      logger,
      swapId: 'swap',
      lockupId: 'lockup',
      receiving,
      stop,
      pollMs: 1,
    });

  beforeEach(() => {
    lines.length = 0;
  });

  // The second reviewer's finding H; the operator's choice of Dec 22
  test('two on both chains', () => {
    expect(BLAKE2B_LOCKUP_CONFIRMATIONS).toEqual(2);
    expect(SHA256_LOCKUP_CONFIRMATIONS).toEqual(2);
    expect(lockupConfirmationsNeeded('BTC')).toEqual(2);
    expect(lockupConfirmationsNeeded('SHA256')).toEqual(2);
  });

  test('a SHA-256 lockup with one confirmation waits for the next block', async () => {
    const sha = node('SHA256', [1, 2]);
    await expect(wait(sha.client)).resolves.toBeUndefined();
    expect(sha.asked()).toEqual(2);
    expect(lines[0]).toEqual(
      'Waiting for 2 confirmations of SHA256 lockup lockup of Chain Swap swap before locking (it has 1)',
    );
  });

  // The pruned SHA-256 node has no txindex: the unspent lockup output
  // gives the count
  describe('counting by the lockup output (gettxout)', () => {
    const withOutput = (answers: unknown[]) => {
      const calls: unknown[][] = [];
      let asked = 0;
      const client = {
        symbol: 'SHA256',
        rpc: async (method: string, params: unknown[]) => {
          calls.push([method, ...params]);
          const answer = answers[Math.min(asked, answers.length - 1)];
          asked += 1;
          if (answer instanceof Error) throw answer;
          return answer;
        },
        getRawTransactionVerbose: async () => ({
          txid: 'lockup',
          confirmations: 7,
        }),
      } as unknown as IChainClient;
      return { client, calls };
    };

    test('the confirmations of the output are used when the node has it', async () => {
      const { client, calls } = withOutput([{ confirmations: 2 }]);
      await expect(
        lockupConfirmationCount(client, 'lockup', 1),
      ).resolves.toEqual(2);
      expect(calls).toEqual([['gettxout', 'lockup', 1, true]]);
    });

    test('no such output, or an error: the transaction is asked for', async () => {
      const none = withOutput([null]);
      await expect(
        lockupConfirmationCount(none.client, 'lockup', 1),
      ).resolves.toEqual(7);
      const failing = withOutput([new Error('no result in RPC response')]);
      await expect(
        lockupConfirmationCount(failing.client, 'lockup', 1),
      ).resolves.toEqual(7);
    });

    test('without the index of the output, gettxout is not asked', async () => {
      const { client, calls } = withOutput([{ confirmations: 2 }]);
      await expect(lockupConfirmationCount(client, 'lockup')).resolves.toEqual(
        7,
      );
      expect(calls).toEqual([]);
    });

    test('the wait passes the output on', async () => {
      const { client, calls } = withOutput([
        { confirmations: 1 },
        { confirmations: 2 },
      ]);
      await expect(
        waitForLockupConfirmations({
          logger,
          swapId: 'swap',
          lockupId: 'lockup',
          receiving: client,
          lockupVout: 0,
          stop: () => undefined,
          pollMs: 1,
        }),
      ).resolves.toBeUndefined();
      expect(calls).toEqual([
        ['gettxout', 'lockup', 0, true],
        ['gettxout', 'lockup', 0, true],
      ]);
    });
  });

  test('a BLAKE2b lockup with two confirmations goes on at once', async () => {
    const btc = node('BTC', [2]);
    await expect(wait(btc.client)).resolves.toBeUndefined();
    expect(btc.asked()).toEqual(1);
    expect(lines).toEqual([]);
  });

  test('with one confirmation it waits for the next block, and says so', async () => {
    const btc = node('BTC', [1, 1, 2]);
    await expect(wait(btc.client)).resolves.toBeUndefined();
    expect(btc.asked()).toEqual(3);
    expect(lines).toEqual([
      'Waiting for 2 confirmations of BTC lockup lockup of Chain Swap swap before locking (it has 1)',
      'BTC lockup lockup of Chain Swap swap has 2 confirmations; going on',
    ]);
  });

  test('a node that cannot say counts as none', async () => {
    const btc = node('BTC', [new Error('timeout'), undefined, 3]);
    await expect(
      lockupConfirmationCount(btc.client, 'lockup'),
    ).resolves.toEqual(0);
    await expect(wait(btc.client)).resolves.toBeUndefined();
    expect(btc.asked()).toEqual(3);
  });

  test('when the swap can no longer be locked in time, it is refused', async () => {
    const btc = node('BTC', [1]);
    let polls = 0;
    const stop = () => {
      polls += 1;
      return polls < 3 ? undefined : 'the swap can no longer be locked in time';
    };
    await expect(wait(btc.client, stop)).resolves.toEqual(
      'LOCKUP_UNCONFIRMED: BTC lockup lockup has 1 of the 2 confirmations needed, and the swap can no longer be locked in time',
    );
  });
});
