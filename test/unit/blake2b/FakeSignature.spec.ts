import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { resetUniqueCache } from '../../../lib/blake2b/ProviderCoins';
import {
  checkLockupReplay,
  setReplayForkHeight,
} from '../../../lib/blake2b/ReplayGuard';
import { setSighashMode } from '../../../lib/blake2b/SighashMode';

// Review finding 5, ported from the reference proof of concept
// (claude-reports/poc/poc.ts): the replay check took the first witness item
// for a signature. BTC is the BLAKE2b chain here, as in the code.
const TIP = 300;
const id = (c: string) => c.repeat(64);
const P = id('a');
const T1 = id('b');
const T2 = id('c');
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const hash160 = (h: string) => hex(ripemd160(sha256(Buffer.from(h, 'hex'))));

const legacyDer = `3044${'11'.repeat(68)}01`;
const unifiedDer = `3044${'11'.repeat(68)}21`;
const junk = `${'00'.repeat(64)}21`; // not a signature at all
const pk = `02${'22'.repeat(32)}`;
const script = `21${pk}ad`; // <pk> OP_CHECKSIGVERIFY
const p2wsh = `0020${hex(sha256(Buffer.from(script, 'hex')))}`;
const p2wpkh = `0014${hash160(pk)}`;

const mk = (
  symbol: string,
  txs: Record<string, any>,
  accept: Record<string, unknown>,
) =>
  ({
    symbol,
    getBlockchainInfo: async () => ({ blocks: TIP }),
    getRawTransaction: async (t: string) => {
      if (!txs[t]) throw new Error('No such mempool or blockchain transaction');
      return '00';
    },
    getRawTransactionVerbose: async (t: string) => {
      if (!txs[t]) throw new Error('No such mempool or blockchain transaction');
      return { txid: t, hex: '00', ...txs[t] };
    },
    testMempoolAccept: async () => [accept],
    rpc: async (m: string, p: unknown[]) => {
      if (m === 'gettxout' && p[0] === P) {
        return { value: 1, confirmations: 150 };
      }
      throw 'no result in RPC response';
    },
  }) as any;

// P was confirmed before the fork (height 100, fork 200), so it is on both
// chains; T1 spends it; T2 is the user's lockup, spending T1
const run = async (spendOfP: {
  spk: string;
  witness: string[];
}): Promise<{ refusal?: string; proof: string }> => {
  resetUniqueCache();
  let proof = '';
  const pre = {
    confirmations: TIP - 100 + 1,
    vin: [{ txid: id('9'), vout: 0, txinwitness: [legacyDer, pk] }],
    vout: [{ n: 0, value: 1, scriptPubKey: { hex: spendOfP.spk } }],
  };
  const btc = mk(
    'BTC',
    {
      [P]: pre,
      [T1]: {
        confirmations: 11,
        vin: [{ txid: P, vout: 0, txinwitness: spendOfP.witness }],
        vout: [{ n: 0, value: 1, scriptPubKey: { hex: p2wpkh } }],
      },
      [T2]: {
        confirmations: 1,
        vin: [{ txid: T1, vout: 0, txinwitness: [legacyDer, pk] }],
        vout: [{ n: 0, value: 1, scriptPubKey: { hex: p2wpkh } }],
      },
    },
    {},
  );
  const sha = mk(
    'SHA256',
    { [P]: pre },
    { allowed: false, 'reject-reason': 'missing-inputs' },
  );
  const refusal = await checkLockupReplay(T2, '00', sha, btc, {
    onProof: (p) => {
      proof = p;
    },
  });
  return { refusal, proof };
};

describe('a fake signature does not make a lockup unique (review finding 5)', () => {
  beforeAll(() => {
    setSighashMode('BTC', 'unified');
    setSighashMode('SHA256', 'legacy');
    setReplayForkHeight(200);
  });

  test('control: a plain legacy P2WPKH spend is refused', async () => {
    const { refusal } = await run({
      spk: p2wpkh,
      witness: [legacyDer, pk],
    });
    expect(refusal).toMatch(/replayable onto the SHA256 chain/);
  });

  test('spoof: a junk 65 byte item above a real legacy signature is refused', async () => {
    const { refusal, proof } = await run({
      spk: p2wsh,
      witness: [junk, legacyDer, script],
    });
    expect(proof).toBe('');
    expect(refusal).toMatch(/replayable onto the SHA256 chain/);
  });

  test('a genuine SIGHASH_UNIFIED P2WPKH spend still passes', async () => {
    const { refusal, proof } = await run({
      spk: p2wpkh,
      witness: [unifiedDer, pk],
    });
    expect(refusal).toBeUndefined();
    expect(proof).toMatch(/signed with SIGHASH_UNIFIED/);
  });
});
