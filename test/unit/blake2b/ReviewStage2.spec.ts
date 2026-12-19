import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  ChainIdentityError,
  verifyChainIdentity,
} from '../../../lib/blake2b/ChainIdentity';
import {
  MAX_VERDICTS_PER_CHAIN,
  classifyNearestFirst,
  flushVerdicts,
  rememberUnique,
  resetUniqueCache,
  seededMemo,
  setVerdictFile,
} from '../../../lib/blake2b/ProviderCoins';
import {
  WalkBudget,
  resetKnownTransactions,
} from '../../../lib/blake2b/PrunedHistory';
import {
  setSighashMode,
  sighashModeFor,
  signingModeFor,
} from '../../../lib/blake2b/SighashMode';
import type { IChainClient } from '../../../lib/chain/ChainClient';
import type ChainClient from '../../../lib/chain/ChainClient';

// Review of Dec 18, the low findings fixed in stage 2

const unique = (reason: string) => ({ verdict: 'unique' as const, reason });

describe('L7: the verdict store', () => {
  let file: string;

  beforeEach(() => {
    resetUniqueCache();
    file = path.join(
      fs.mkdtempSync(path.join(os.tmpdir(), 'verdicts-')),
      'unique.json',
    );
    setVerdictFile(file);
  });
  afterEach(() => {
    setVerdictFile(undefined);
    resetUniqueCache();
  });

  const stored = () =>
    JSON.parse(fs.readFileSync(file, 'utf8')) as Record<
      string,
      Record<string, string>
    >;

  test('a swap check is written to the file, but not on every addition', () => {
    rememberUnique('SHA256', new Map([['a', unique('why a')]]));
    // Not yet: writes are gathered
    expect(fs.existsSync(file)).toEqual(false);
    rememberUnique('SHA256', new Map([['b', unique('why b')]]));
    flushVerdicts();
    expect(stored()).toEqual({ SHA256: { a: 'why a', b: 'why b' } });
  });

  test('what the public coin check proves is kept in memory only', () => {
    rememberUnique('SHA256', new Map([['swap', unique('a swap')]]));
    rememberUnique('SHA256', new Map([['asked', unique('a stranger')]]), {
      persist: false,
    });
    flushVerdicts();

    // The next check still finds it
    expect(seededMemo('SHA256').get('asked')?.verdict).toEqual('unique');
    // The file does not
    expect(stored()).toEqual({ SHA256: { swap: 'a swap' } });
  });

  test("once a swap's own check reaches the same coin, it is kept", () => {
    rememberUnique('SHA256', new Map([['coin', unique('asked')]]), {
      persist: false,
    });
    rememberUnique('SHA256', new Map([['coin', unique('paid with')]]));
    flushVerdicts();
    expect(Object.keys(stored().SHA256)).toEqual(['coin']);
  });

  test('the oldest verdicts go once a chain holds too many', () => {
    expect(MAX_VERDICTS_PER_CHAIN).toEqual(20_000);
    const many = new Map(
      Array.from({ length: MAX_VERDICTS_PER_CHAIN + 5 }, (_, i) => [
        `tx${i}`,
        unique('x'),
      ]),
    );
    rememberUnique('SHA256', many, { persist: false });

    const kept = seededMemo('SHA256');
    expect(kept.size).toEqual(MAX_VERDICTS_PER_CHAIN);
    expect(kept.has('tx0')).toEqual(false);
    expect(kept.has('tx4')).toEqual(false);
    expect(kept.has('tx5')).toEqual(true);
    expect(kept.has(`tx${MAX_VERDICTS_PER_CHAIN + 4}`)).toEqual(true);
  });
});

describe('L9: nothing falls back to a legacy signature', () => {
  test('with currencies configured, an unknown symbol is not signed for', () => {
    setSighashMode('SHA256', 'legacy');
    setSighashMode('BTC', 'unified');

    expect(signingModeFor('BTC')).toEqual('unified');
    expect(signingModeFor('SHA256')).toEqual('legacy');
    expect(() => signingModeFor('XBT')).toThrow(
      'XBT: no signature hash mode is configured for this currency; not signing',
    );
    // The plain lookup, which only answers questions, still says legacy
    expect(sighashModeFor('XBT')).toEqual('legacy');
  });

  const node = (deploymentError: string) =>
    ({
      symbol: 'SHA256',
      rpc: async (method: string) => {
        if (method === 'getdeploymentinfo') throw new Error(deploymentError);
        if (method === 'getblockchaininfo') return { chain: 'regtest' };
        throw new Error(method);
      },
    }) as unknown as ChainClient;

  test('a node without getdeploymentinfo is a SHA-256 node', async () => {
    await expect(
      verifyChainIdentity(node('Method not found'), false, 'regtest'),
    ).resolves.toContain('SHA-256 chain');
  });

  test('a node that failed to answer is not taken for one', async () => {
    const attempt = verifyChainIdentity(
      node('connect ETIMEDOUT'),
      false,
      'regtest',
    );
    await expect(attempt).rejects.toThrow(ChainIdentityError);
    await expect(attempt).rejects.toThrow(
      "getdeploymentinfo failed, so the node's chain is not known",
    );
  });
});

describe('L6: a coinbase the other chain has too is not unique', () => {
  const TIP = 300;
  const own = {
    symbol: 'SHA256',
    getRawTransactionVerbose: async (txid: string) => ({
      txid,
      hex: '00',
      confirmations: TIP - 250 + 1,
      vin: [{ coinbase: '03' }],
    }),
  } as unknown as IChainClient;
  const otherWith = (has: boolean) =>
    ({
      symbol: 'BTC',
      getRawTransactionVerbose: async () => {
        if (!has) throw new Error('No such mempool or blockchain transaction');
        return { txid: 'cb' };
      },
    }) as unknown as IChainClient;

  beforeEach(() => {
    resetUniqueCache();
    resetKnownTransactions();
  });

  test('absent from the other chain: unique, as before', async () => {
    await expect(
      classifyNearestFirst(own, 200, TIP, 'cb', {
        isBlake2b: false,
        other: otherWith(false),
        budget: new WalkBudget(),
      }),
    ).resolves.toMatchObject({ verdict: 'unique' });
  });

  test('present on the other chain: shared', async () => {
    const verdict = await classifyNearestFirst(own, 200, TIP, 'cb', {
      isBlake2b: false,
      other: otherWith(true),
      budget: new WalkBudget(),
    });
    expect(verdict.verdict).toEqual('shared');
  });
});
