import {
  LOCKED_STATUSES,
  PAID_STATUSES,
  heldSize,
  openLockupCap,
  openLockupReason,
  setOpenLockupCap,
  swapSize,
  timeoutGapReason,
} from '../../../lib/blake2b/OpenLockups';
import { SwapUpdateEvent } from '../../../lib/consts/Enums';

// The second reviewer's finding G, accepted with guards (Dec 23)
describe('OpenLockups', () => {
  const pair = 'BTC/SHA256';

  // Spamcoin to Bitcoin (BLAKE2b): the user pays SHA256, SwapSha locks BTC
  const toBlake = (id: string, paid: number, locked: number) => ({
    id,
    pair,
    sendingData: { symbol: 'BTC', expectedAmount: locked, amount: locked },
    receivingData: { symbol: 'SHA256', expectedAmount: paid },
  });
  // Bitcoin (BLAKE2b) to Spamcoin: the user pays BTC, SwapSha locks SHA256
  const toSha = (id: string, paid: number, locked: number) => ({
    id,
    pair,
    sendingData: { symbol: 'SHA256', expectedAmount: locked, amount: locked },
    receivingData: { symbol: 'BTC', expectedAmount: paid },
  });

  test('counts locked and paid swaps, not unpaid or claimed ones', () => {
    expect(LOCKED_STATUSES).toEqual([
      SwapUpdateEvent.TransactionServerMempool,
      SwapUpdateEvent.TransactionServerConfirmed,
    ]);
    expect(PAID_STATUSES).toEqual([
      SwapUpdateEvent.TransactionMempool,
      SwapUpdateEvent.TransactionConfirmed,
    ]);
  });

  test('a swap is sized on the SHA-256 leg, the unit of the limits', () => {
    expect(swapSize(toBlake('a', 100_000, 19_769_546))).toEqual(100_000);
    expect(swapSize(toSha('b', 19_769_546, 95_552))).toEqual(95_552);
  });

  test('the cap is the operator largest swap, and follows it', () => {
    setOpenLockupCap(pair, 100_000);
    expect(openLockupCap(pair)).toEqual(100_000);
    setOpenLockupCap(pair, 250_000);
    expect(openLockupCap(pair)).toEqual(250_000);
    setOpenLockupCap(pair, undefined);
    expect(openLockupCap(pair)).toBeUndefined();
  });

  test('held sizes add up, leaving out the swap being locked', () => {
    const swaps = [toBlake('a', 40_000, 1), toBlake('b', 30_000, 1)];
    expect(heldSize(swaps)).toEqual(70_000);
    expect(heldSize(swaps, 'b')).toEqual(40_000);
    expect(heldSize([])).toEqual(0);
  });

  test('up to the cap is fine, past it is refused', () => {
    expect(openLockupReason(100_000, 60_000, 40_000, 'BTC', 'lock')).toBe(
      undefined,
    );
    expect(openLockupReason(100_000, 60_000, 40_001, 'BTC', 'lock')).toMatch(
      /^OPEN_LOCKUPS: /,
    );
    expect(
      openLockupReason(100_000, 100_000, 15_000, 'BTC', 'create'),
    ).toContain('try again in a few minutes');
    // No cap set, no limit
    expect(
      openLockupReason(undefined, 10 ** 9, 10 ** 9, 'BTC', 'lock'),
    ).toBeUndefined();
  });

  describe('timeout gap at lock', () => {
    // The package's mainnet pace (startos/main.ts)
    const btc = {
      fastMinutesPerBlock: 3,
      slowMinutesPerBlock: 20,
      swingFastMinutesPerBlock: 1,
      swingSlowMinutesPerBlock: 100,
    };
    const sha = { fastMinutesPerBlock: 4, slowMinutesPerBlock: 20 };

    test('a swap made with 18 and 450 blocks passes when locked soon after', () => {
      expect(
        timeoutGapReason(
          { symbol: 'BTC', pace: btc, blocksLeft: 16 },
          { symbol: 'SHA256', pace: sha, blocksLeft: 446 },
        ),
      ).toBeUndefined();
    });

    // The second reviewer's note: at the swing bounds this had no slack
    test('SHA-256 blocks while the BLAKE2b chain makes none do not refuse', () => {
      expect(
        timeoutGapReason(
          { symbol: 'BTC', pace: btc, blocksLeft: 18 },
          { symbol: 'SHA256', pace: sha, blocksLeft: 446 },
        ),
      ).toBeUndefined();
      expect(
        timeoutGapReason(
          { symbol: 'SHA256', pace: sha, blocksLeft: 18 },
          { symbol: 'BTC', pace: btc, blocksLeft: 355 },
        ),
      ).toBeUndefined();
    });

    test('refused once the user leg no longer outlasts SwapSha', () => {
      // 16 BTC blocks at 20 minutes need 80 SHA-256 blocks at 4
      expect(
        timeoutGapReason(
          { symbol: 'BTC', pace: btc, blocksLeft: 16 },
          { symbol: 'SHA256', pace: sha, blocksLeft: 79 },
        ),
      ).toMatch(/^TIMEOUT_GAP: .* 79 SHA256 .* 80 are needed/);
    });

    test('the other direction, SwapSha on SHA-256', () => {
      // 18 SHA-256 blocks at 20 minutes need 120 BTC blocks at 3
      expect(
        timeoutGapReason(
          { symbol: 'SHA256', pace: sha, blocksLeft: 18 },
          { symbol: 'BTC', pace: btc, blocksLeft: 120 },
        ),
      ).toBeUndefined();
      expect(
        timeoutGapReason(
          { symbol: 'SHA256', pace: sha, blocksLeft: 18 },
          { symbol: 'BTC', pace: btc, blocksLeft: 119 },
        ),
      ).toMatch(/^TIMEOUT_GAP: /);
    });
  });
});
