import {
  BLAKE2B_LOCKUP_CONFIRMATIONS,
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

  test('two on the BLAKE2b chain, one on the SHA-256 chain', () => {
    expect(BLAKE2B_LOCKUP_CONFIRMATIONS).toEqual(2);
    expect(lockupConfirmationsNeeded('BTC')).toEqual(2);
    expect(lockupConfirmationsNeeded('SHA256')).toEqual(1);
  });

  test('a SHA-256 lockup is not waited for: its node is not even asked', async () => {
    const sha = node('SHA256', [1]);
    await expect(wait(sha.client)).resolves.toBeUndefined();
    expect(sha.asked()).toEqual(0);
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
