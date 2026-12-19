import {
  PACE_GUARD_BLOCKS,
  blocksToOutlast,
  blocksToOutlastSwing,
  chainPaceReason,
  paceReason,
  resetPaceBounds,
  setPaceBounds,
} from '../../../lib/blake2b/ChainPace';
import { MIN_BLOCKS_LEFT_TO_LOCK } from '../../../lib/blake2b/ReplayGuard';

// Review of Dec 18, finding H1: a chain swap's two time limits are block
// counts on two chains. A swing of the BLAKE2b chain's pace must not let the
// user's leg expire while SwapSha's is still open.

// The package's mainnet bounds
const SHA = {
  fastMinutesPerBlock: 4,
  slowMinutesPerBlock: 20,
  maxTipAgeMinutes: 120,
};
const BTC = {
  fastMinutesPerBlock: 3,
  slowMinutesPerBlock: 20,
  maxTipAgeMinutes: 120,
  swingFastMinutesPerBlock: 1,
  swingSlowMinutesPerBlock: 100,
};
// SwapSha's own leg: 180 minutes at the nominal ten minutes a block
const OWN = 18;

describe('time limits against a swing of pace (H1)', () => {
  test('BTC to SHA-256: the user cannot reach their refund before SwapSha is out, even at a block a minute', () => {
    // SwapSha locks on SHA-256, the user on BLAKE2b
    const user = blocksToOutlastSwing(OWN, SHA, BTC);
    expect(user).toEqual(360);

    // SwapSha's leg at SHA-256's slowest lasts 360 minutes; the user's leg
    // at ten times the usual BLAKE2b pace lasts as long, not less
    const ownMinutes = OWN * SHA.slowMinutesPerBlock;
    expect(user * 1).toBeGreaterThanOrEqual(ownMinutes);

    // What it was: 90 blocks, over in 90 minutes at that pace
    const before = blocksToOutlast(OWN * 1.5, SHA, {
      fastMinutesPerBlock: 3,
      slowMinutesPerBlock: 20,
    });
    expect(before).toBeLessThan(ownMinutes);
  });

  test('SHA-256 to BTC: nor when the BLAKE2b chain slows to a tenth', () => {
    // SwapSha locks on BLAKE2b, the user on SHA-256
    const user = blocksToOutlastSwing(OWN, BTC, SHA);
    expect(user).toEqual(450);

    // SwapSha's 18 BLAKE2b blocks at 100 minutes each are 30 hours; the
    // user's SHA-256 leg at its fastest lasts as long
    expect(user * SHA.fastMinutesPerBlock).toBeGreaterThanOrEqual(
      OWN * BTC.swingSlowMinutesPerBlock!,
    );
  });

  test('a chain without swing bounds is taken at its measured ones', () => {
    expect(blocksToOutlastSwing(OWN, SHA, SHA)).toEqual(
      blocksToOutlast(OWN, SHA, SHA),
    );
  });

  test('swing bounds must lie outside the measured ones', () => {
    expect(() =>
      setPaceBounds('BTC', { ...BTC, swingFastMinutesPerBlock: 5 }),
    ).toThrow('swing bounds');
    expect(() =>
      setPaceBounds('BTC', { ...BTC, swingSlowMinutesPerBlock: 10 }),
    ).toThrow('swing bounds');
    resetPaceBounds();
  });
});

describe('pace guard (H1)', () => {
  const NOW = 1_800_000_000;

  beforeEach(() => {
    setPaceBounds('BTC', BTC);
    setPaceBounds('SHA256', SHA);
  });
  afterEach(() => resetPaceBounds());

  const tipAnd = (minutesPerBlock: number, tipAgeMinutes = 5) => {
    const tip = NOW - tipAgeMinutes * 60;
    return [tip, tip - PACE_GUARD_BLOCKS * minutesPerBlock * 60] as const;
  };

  test('averages over twelve blocks', () => {
    expect(PACE_GUARD_BLOCKS).toEqual(12);
  });

  test('a chain at its usual pace passes', () => {
    for (const pace of [3, 10, 20]) {
      const [tip, earlier] = tipAnd(pace);
      expect(
        paceReason('BTC', tip, earlier, PACE_GUARD_BLOCKS, NOW),
      ).toBeUndefined();
    }
  });

  test('a burst of blocks is refused', () => {
    const [tip, earlier] = tipAnd(1);
    expect(paceReason('BTC', tip, earlier, PACE_GUARD_BLOCKS, NOW)).toEqual(
      'the last 12 BTC blocks came 1 minutes apart, faster than the 3 this SwapSha allows',
    );
  });

  test('a chain that has slowed down is refused', () => {
    const [tip, earlier] = tipAnd(45);
    expect(paceReason('BTC', tip, earlier, PACE_GUARD_BLOCKS, NOW)).toContain(
      'slower than the 20 this SwapSha allows',
    );
  });

  test('an old tip is refused whatever the pace before it', () => {
    const [tip, earlier] = tipAnd(10, 121);
    expect(paceReason('BTC', tip, earlier, PACE_GUARD_BLOCKS, NOW)).toEqual(
      'the newest BTC block is 121 minutes old (limit 120)',
    );
  });

  // Follow-up review N3 (Dec 19)
  test('a tip stamped into the future is refused, though the pace looks usual', () => {
    const [tip, earlier] = tipAnd(10, -11);
    expect(paceReason('BTC', tip, earlier, PACE_GUARD_BLOCKS, NOW)).toEqual(
      "the newest BTC block is stamped 11 minutes ahead of this server's clock (limit 10)",
    );
    const [near, before] = tipAnd(10, -10);
    expect(
      paceReason('BTC', near, before, PACE_GUARD_BLOCKS, NOW),
    ).toBeUndefined();
  });

  test('a chain without the guard is not judged', () => {
    resetPaceBounds();
    const [tip, earlier] = tipAnd(1);
    expect(
      paceReason('BTC', tip, earlier, PACE_GUARD_BLOCKS, NOW),
    ).toBeUndefined();
  });

  // What the node gives: the tip, and the block twelve below it
  const node = (symbol: string, minutesPerBlock: number, height = 1_000) => {
    const [tip, earlier] = tipAnd(minutesPerBlock);
    const asked: number[] = [];
    return {
      asked,
      client: {
        symbol,
        getBlockchainInfo: async () => ({
          bestblockhash: 'tip',
          blocks: height,
        }),
        getBlockhash: async (at: number) => {
          asked.push(at);
          return 'earlier';
        },
        getBlock: async (hash: string) => ({
          time: hash === 'tip' ? tip : earlier,
        }),
      },
    };
  };

  test('both chains of a swap are asked, and the first reason is given', async () => {
    const sha = node('SHA256', 10);
    const btc = node('BTC', 10);
    await expect(
      chainPaceReason([sha.client, btc.client], NOW),
    ).resolves.toBeUndefined();
    expect(sha.asked).toEqual([1_000 - PACE_GUARD_BLOCKS]);
    expect(btc.asked).toEqual([1_000 - PACE_GUARD_BLOCKS]);

    const fast = node('BTC', 1);
    await expect(
      chainPaceReason([sha.client, fast.client], NOW),
    ).resolves.toEqual(
      'CHAIN_PACE: the last 12 BTC blocks came 1 minutes apart, faster than the 3 this SwapSha allows; swaps wait until the chain is back at its usual pace',
    );
  });

  test('a chain that cannot be read is a reason too', async () => {
    const broken = {
      symbol: 'BTC',
      getBlockchainInfo: async () => {
        throw new Error('connection refused');
      },
      getBlockhash: async () => '',
      getBlock: async () => ({ time: 0 }),
    };
    await expect(chainPaceReason([broken], NOW)).resolves.toEqual(
      'CHAIN_PACE: the pace of the BTC chain could not be read (connection refused)',
    );
  });

  test('a missing client is passed over', async () => {
    await expect(chainPaceReason([undefined], NOW)).resolves.toBeUndefined();
  });
});

describe('room to claim (M4)', () => {
  test('SwapSha locks only with eight of its eighteen blocks left', () => {
    expect(MIN_BLOCKS_LEFT_TO_LOCK).toEqual(8);
    expect(MIN_BLOCKS_LEFT_TO_LOCK).toBeLessThan(OWN);
  });
});
