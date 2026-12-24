import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { ChainIdentityError } from '../../../lib/blake2b/ChainIdentity';
import {
  dataPushes,
  isUnifiedSignature,
  provenSignature,
  resetUniqueCache,
  verifyProviderCoins,
} from '../../../lib/blake2b/ProviderCoins';
import type { IChainClient } from '../../../lib/chain/ChainClient';

const FORK = 200;
const TIP = 300;

type FakeTx = {
  height?: number;
  coinbase?: boolean;
  parents?: string[];
  witness0?: string;
  // A whole witness, when the first item alone is not the story
  witness?: string[];
  scriptSigHex?: string;
  asm?: string;
  // scriptPubKey of output 0, what a spender of it spends
  spk?: string;
};

// Real signature shapes: DER + 0x21, Schnorr + 0x21, DER + 0x01, Schnorr 64B
const DER_UNIFIED = `3044${'00'.repeat(68)}21`;
const SCHNORR_UNIFIED = `${'ab'.repeat(64)}21`;
const DER_ALL = `3044${'00'.repeat(68)}01`;
const SCHNORR_DEFAULT = 'ab'.repeat(64);

const hash160 = (hex: string) =>
  Buffer.from(ripemd160(sha256(Buffer.from(hex, 'hex')))).toString('hex');
const KEY = `02${'22'.repeat(32)}`;
const P2WPKH = `0014${hash160(KEY)}`;
const P2PKH = `76a914${hash160(KEY)}88ac`;
const P2TR = `5120${'33'.repeat(32)}`;
const push = (hex: string) =>
  `${(hex.length / 2).toString(16).padStart(2, '0')}${hex}`;
// Review finding 5: a junk item shaped like a unified signature
const JUNK_UNIFIED = `${'00'.repeat(64)}21`;
// <key> OP_CHECKSIGVERIFY, and a 33 byte script that checks nothing
const CHECKSIG_SCRIPT = `21${KEY}ad`;
const NO_CHECK_SCRIPT = `02aabb1d${'44'.repeat(28)}`;

const chain = (
  symbol: string,
  txs: Record<string, FakeTx>,
  utxos: string[],
  elsewhere: string[] = [],
) =>
  ({
    symbol,
    getBlockchainInfo: jest.fn(async () => ({ blocks: TIP })),
    listUnspent: jest.fn(async () =>
      utxos.map((txid) => ({ txid, vout: 0, amount: 1, confirmations: 1 })),
    ),
    getRawTransactionVerbose: jest.fn(async (txid: string) => {
      const t = txs[txid];
      if (t === undefined)
        throw new Error('No such mempool or blockchain transaction');
      return {
        txid,
        confirmations: t.height === undefined ? 0 : TIP - t.height + 1,
        vin: t.coinbase
          ? [{ coinbase: '03' }]
          : (t.parents ?? []).map((p) => ({
              txid: p,
              vout: 0,
              scriptSig: { asm: t.asm ?? '', hex: t.scriptSigHex ?? '' },
              txinwitness:
                t.witness ?? (t.witness0 === undefined ? [] : [t.witness0]),
            })),
        vout: [{ n: 0, value: 1, scriptPubKey: { hex: t.spk ?? '' } }],
      };
    }),
    // Like RpcClient: a null result is rejected, not returned
    rpc: jest.fn(async (method: string, params: unknown[]) => {
      if (method === 'gettxout' && elsewhere.includes(params[0] as string)) {
        return { value: 1 };
      }
      throw 'no result in RPC response';
    }),
  }) as unknown as IChainClient;

const other = (elsewhere: string[] = []) => chain('XBT', {}, [], elsewhere);

describe('isUnifiedSignature', () => {
  test.each([
    [DER_UNIFIED, true],
    [SCHNORR_UNIFIED, true],
    [DER_ALL, false],
    [SCHNORR_DEFAULT, false],
    // A 32-byte preimage ending in 0x21 is not a signature
    [`${'00'.repeat(31)}21`, false],
  ])('%s -> %s', (sig, want) => {
    expect(isUnifiedSignature(sig)).toBe(want);
  });
});

describe('verifyProviderCoins', () => {
  // Verdicts are remembered between checks; fake txids repeat across tests
  beforeEach(() => resetUniqueCache());

  test('passes post-fork coinbases and their descendants', async () => {
    const btc = chain(
      'BTC',
      {
        cb: { height: 250, coinbase: true },
        change: { height: 260, parents: ['cb'], witness0: SCHNORR_DEFAULT },
      },
      ['cb', 'change'],
    );
    await expect(
      verifyProviderCoins(btc, other(), FORK, { isBlake2b: false }),
    ).resolves.toContain('all unique to this chain');
  });

  test('refuses a coin confirmed before the fork', async () => {
    const btc = chain('BTC', { old: { height: 150, coinbase: true } }, ['old']);
    await expect(
      verifyProviderCoins(btc, other(), FORK, { isBlake2b: false }),
    ).rejects.toThrow(/before the fork/);
  });

  test('refuses a post-fork deposit that spent a pre-fork coin without opting in', async () => {
    // The gap a height-only check misses: the deposit is at 280, after the
    // fork, but it is replayable, so the same coin can appear on XBT.
    const btc = chain(
      'BTC',
      {
        old: { height: 150, coinbase: true },
        deposit: { height: 280, parents: ['old'], witness0: DER_ALL },
      },
      ['deposit'],
    );
    await expect(
      verifyProviderCoins(btc, other(), FORK, { isBlake2b: false }),
    ).rejects.toThrow(/can be replayed|can exist on the XBT chain too/);
  });

  test('on XBT, accepts a pre-fork-derived deposit that opted in', async () => {
    const xbt = chain(
      'XBT',
      {
        old: { height: 150, coinbase: true, spk: P2TR },
        deposit: { height: 280, parents: ['old'], witness0: SCHNORR_UNIFIED },
      },
      ['deposit'],
    );
    await expect(
      verifyProviderCoins(xbt, chain('BTC', {}, []), FORK, { isBlake2b: true }),
    ).resolves.toContain('all unique');
  });

  test('on XBT, a P2WPKH spend signed unified counts as opted in', async () => {
    const xbt = chain(
      'XBT',
      {
        old: { height: 150, coinbase: true, spk: P2WPKH },
        deposit: {
          height: 280,
          parents: ['old'],
          witness: [DER_UNIFIED, KEY],
        },
      },
      ['deposit'],
    );
    await expect(
      verifyProviderCoins(xbt, chain('BTC', {}, []), FORK, { isBlake2b: true }),
    ).resolves.toContain('all unique');
  });

  describe('a fake signature does not opt in (review finding 5)', () => {
    const refused = (txs: Record<string, FakeTx>) =>
      expect(
        verifyProviderCoins(
          chain('XBT', txs, ['deposit']),
          chain('BTC', {}, []),
          FORK,
          { isBlake2b: true },
        ),
      ).rejects.toThrow(
        /can be replayed|can exist on the BTC chain too|cannot fetch ancestor/,
      );

    test('junk item first, a legacy signature below it, in a P2WSH spend', () =>
      // The reference proof of concept: script <key> OP_CHECKSIGVERIFY, the
      // real signature is legacy and the item in front of it is junk
      refused({
        old: {
          height: 150,
          coinbase: true,
          spk: `0020${Buffer.from(sha256(Buffer.from(CHECKSIG_SCRIPT, 'hex'))).toString('hex')}`,
        },
        deposit: {
          height: 280,
          parents: ['old'],
          witness: [JUNK_UNIFIED, DER_ALL, CHECKSIG_SCRIPT],
        },
      }));

    test('a P2WSH spend whose script checks nothing, shaped like P2WPKH', () =>
      refused({
        old: {
          height: 150,
          coinbase: true,
          spk: `0020${Buffer.from(sha256(Buffer.from(NO_CHECK_SCRIPT, 'hex'))).toString('hex')}`,
        },
        deposit: {
          height: 280,
          parents: ['old'],
          witness: [DER_UNIFIED, NO_CHECK_SCRIPT],
        },
      }));

    test('a unified-looking item in a tapscript spend', () =>
      refused({
        old: { height: 150, coinbase: true, spk: P2TR },
        deposit: {
          height: 280,
          parents: ['old'],
          witness: [SCHNORR_UNIFIED, '51', `c0${'55'.repeat(32)}`],
        },
      }));

    test('a P2WPKH shaped witness whose key is not the spent key', () =>
      refused({
        old: { height: 150, coinbase: true, spk: P2WPKH },
        deposit: {
          height: 280,
          parents: ['old'],
          witness: [DER_UNIFIED, `03${'99'.repeat(32)}`],
        },
      }));

    test('an asm that says UNIFIED without a signature behind it', () =>
      refused({
        old: { height: 150, coinbase: true, spk: P2PKH },
        deposit: {
          height: 280,
          parents: ['old'],
          asm: '3044...[ALL|UNIFIED] 02ab',
          scriptSigHex: push(DER_ALL) + push(KEY),
        },
      }));

    test('a parent that cannot be read is not proven', () =>
      refused({
        deposit: {
          height: 280,
          parents: ['missing'],
          witness0: SCHNORR_UNIFIED,
        },
      }));
  });

  describe('provenSignature', () => {
    const input = (witness: string[], scriptSigHex = '') =>
      ({
        txid: 'p',
        vout: 0,
        scriptSig: { asm: '', hex: scriptSigHex },
        txinwitness: witness,
        sequence: 0,
      }) as any;

    test('P2WPKH, P2PKH, P2SH-P2WPKH and the Taproot key path', () => {
      expect(provenSignature(input([DER_UNIFIED, KEY]), P2WPKH)).toBe(
        DER_UNIFIED,
      );
      expect(
        provenSignature(input([], push(DER_UNIFIED) + push(KEY)), P2PKH),
      ).toBe(DER_UNIFIED);
      const redeem = `0014${hash160(KEY)}`;
      expect(
        provenSignature(
          input([DER_UNIFIED, KEY], push(redeem)),
          `a914${hash160(redeem)}87`,
        ),
      ).toBe(DER_UNIFIED);
      expect(provenSignature(input([SCHNORR_UNIFIED]), P2TR)).toBe(
        SCHNORR_UNIFIED,
      );
    });

    test('nothing for scripts that do not fix the signature', () => {
      expect(provenSignature(input([SCHNORR_UNIFIED, '51', 'c0']), P2TR)).toBe(
        undefined,
      );
      expect(
        provenSignature(
          input([JUNK_UNIFIED, CHECKSIG_SCRIPT]),
          `0020${'11'.repeat(32)}`,
        ),
      ).toBe(undefined);
      expect(provenSignature(input([DER_UNIFIED, KEY]), '')).toBe(undefined);
    });

    test('dataPushes reads pushes only', () => {
      expect(dataPushes(push('aabb') + push('cc'))).toEqual(['aabb', 'cc']);
      expect(dataPushes(`${push('aabb')}ac`)).toBeUndefined();
      expect(dataPushes('4c')).toBeUndefined();
      expect(dataPushes('05aabb')).toBeUndefined();
    });
  });

  test('on XBT, a P2PKH scriptSig with a unified signature counts as opted in', async () => {
    const xbt = chain(
      'XBT',
      {
        old: { height: 150, coinbase: true, spk: P2PKH },
        deposit: {
          height: 280,
          parents: ['old'],
          asm: '3044...[ALL|UNIFIED] 02ab',
          scriptSigHex: push(DER_UNIFIED) + push(KEY),
        },
      },
      ['deposit'],
    );
    await expect(
      verifyProviderCoins(xbt, chain('BTC', {}, []), FORK, { isBlake2b: true }),
    ).resolves.toContain('all unique');
  });

  test('on BTC, an opt-in-looking signature does not make a coin unique', async () => {
    const btc = chain(
      'BTC',
      {
        old: { height: 150, coinbase: true },
        deposit: { height: 280, parents: ['old'], witness0: DER_UNIFIED },
      },
      ['deposit'],
    );
    await expect(
      verifyProviderCoins(btc, other(), FORK, { isBlake2b: false }),
    ).rejects.toThrow(ChainIdentityError);
  });

  test('one unique input is enough', async () => {
    const btc = chain(
      'BTC',
      {
        old: { height: 150, coinbase: true },
        fresh: { height: 250, coinbase: true },
        mix: { height: 270, parents: ['old', 'fresh'], witness0: DER_ALL },
      },
      ['mix'],
    );
    await expect(
      verifyProviderCoins(btc, other(), FORK, { isBlake2b: false }),
    ).resolves.toContain('all unique');
  });

  test('refuses a coin the other chain already has, whatever its ancestry', async () => {
    const btc = chain('BTC', { cb: { height: 250, coinbase: true } }, ['cb']);
    await expect(
      verifyProviderCoins(btc, other(['cb']), FORK, { isBlake2b: false }),
    ).rejects.toThrow(/also exists on the XBT chain/);
  });

  test('fails closed when an ancestor cannot be fetched', async () => {
    const btc = chain(
      'BTC',
      { deposit: { height: 280, parents: ['gone'], witness0: DER_ALL } },
      ['deposit'],
    );
    await expect(
      verifyProviderCoins(btc, other(), FORK, { isBlake2b: false }),
    ).rejects.toThrow(/txindex/);
  });

  test('fails closed when the walk is too long', async () => {
    const txs: Record<string, FakeTx> = { t0: { height: 150, coinbase: true } };
    for (let i = 1; i <= 20; i++) {
      txs[`t${i}`] = {
        height: 210 + i,
        parents: [`t${i - 1}`],
        witness0: DER_ALL,
      };
    }
    const btc = chain('BTC', txs, ['t20']);
    await expect(
      verifyProviderCoins(btc, other(), FORK, {
        isBlake2b: false,
        maxVisits: 5,
      }),
    ).rejects.toThrow(/longer than 5/);
  });

  test('passes an empty wallet', async () => {
    await expect(
      verifyProviderCoins(chain('BTC', {}, []), other(), FORK, {
        isBlake2b: false,
      }),
    ).resolves.toContain('0 coin(s)');
  });

  test('fails closed on any other gettxout error', async () => {
    const btc = chain('BTC', { cb: { height: 250, coinbase: true } }, ['cb']);
    const broken = other();
    (broken as unknown as { rpc: jest.Mock }).rpc.mockRejectedValue(
      new Error('connection refused'),
    );
    await expect(
      verifyProviderCoins(btc, broken, FORK, { isBlake2b: false }),
    ).rejects.toThrow('connection refused');
  });

  test('checks unconfirmed deposits too, so they cannot slip past startup', async () => {
    const btc = chain(
      'BTC',
      {
        old: { height: 150, coinbase: true },
        // In the mempool: no height yet
        deposit: { parents: ['old'], witness0: DER_ALL },
      },
      ['deposit'],
    );
    await expect(
      verifyProviderCoins(btc, other(), FORK, { isBlake2b: false }),
    ).rejects.toThrow(/before the fork/);
    expect(
      (btc as unknown as { listUnspent: jest.Mock }).listUnspent,
    ).toHaveBeenCalledWith(0);
  });
});
