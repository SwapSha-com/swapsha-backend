import { splitPairId } from '../Utils';
import { SwapUpdateEvent } from '../consts/Enums';
import { type PaceBounds, blocksToOutlast } from './ChainPace';

/**
 * The second reviewer's finding G (Dec 21), accepted with guards by the
 * operator (Dec 23). After SwapSha locks, a chain that nearly stops can keep
 * SwapSha's leg from expiring while the user's leg on the other chain does:
 * the user then refunds their payment and still claims SwapSha's lockup.
 * Nothing SwapSha does after locking stops that, and locks by clock time do
 * not either (a time lock is judged by the median time of the last eleven
 * blocks, which barely moves after a stall). So the loss is capped and the
 * operator warned instead:
 *
 * - the coins SwapSha has locked and users have not claimed yet, all swaps
 *   in one direction together, may not pass the operator's largest swap
 *   (the pair's maxSwapAmount, in its unit: SHA-256 sats). New swaps wait
 *   while paid ones count against it; a lockup is refused if it would pass
 *   it (the user refunds with SwapSha's help);
 * - right before SwapSha locks, the user's remaining blocks must still
 *   outlast SwapSha's remaining ones at the measured pace bounds (the
 *   reviewer's note on H1: the gap is otherwise only judged when the swap
 *   is made). Not the swing bounds: the swap was sized at creation to
 *   exactly those, so a single block on the user's chain before one on
 *   SwapSha's would have refused a healthy swap;
 * - the package's alerts health check names any unclaimed lockup on a
 *   chain whose newest block is too old (startos/overview.ts).
 */

/** SwapSha has locked; the user has not claimed yet */
export const LOCKED_STATUSES: string[] = [
  SwapUpdateEvent.TransactionServerMempool,
  SwapUpdateEvent.TransactionServerConfirmed,
];

/** The user has paid; SwapSha has not locked yet */
export const PAID_STATUSES: string[] = [
  SwapUpdateEvent.TransactionMempool,
  SwapUpdateEvent.TransactionConfirmed,
];

const caps = new Map<string, number>();

/** The operator's largest swap for a pair, set from the pair's config */
export const setOpenLockupCap = (
  pairId: string,
  maximal: number | undefined,
): void => {
  if (maximal !== undefined && Number.isFinite(maximal) && maximal > 0) {
    caps.set(pairId, maximal);
  } else {
    caps.delete(pairId);
  }
};

export const openLockupCap = (pairId: string): number | undefined =>
  caps.get(pairId);

type SizedSwap = {
  pair: string;
  sendingData: { symbol: string; amount?: number; expectedAmount?: number };
  receivingData: { symbol: string; amount?: number; expectedAmount?: number };
};

/**
 * A swap's size in the unit of its pair's limits: its leg on the pair's
 * quote chain (the user's payment, or SwapSha's lockup)
 */
export const swapSize = (swap: SizedSwap): number => {
  const { quote } = splitPairId(swap.pair);
  const leg =
    swap.receivingData.symbol === quote ? swap.receivingData : swap.sendingData;
  return leg.expectedAmount ?? leg.amount ?? 0;
};

/** Sum of the sizes of `swaps`, leaving out the swap `exceptId` */
export const heldSize = (swaps: SizedSwap[], exceptId?: string): number =>
  swaps
    .filter((swap) => (swap as { id?: string }).id !== exceptId)
    .reduce((total, swap) => total + swapSize(swap), 0);

/**
 * Why a swap of `adding` may not be held on top of `held`, or undefined.
 * `when` says whether a new swap is being made or SwapSha is about to lock.
 */
export const openLockupReason = (
  cap: number | undefined,
  held: number,
  adding: number,
  chain: string,
  when: 'create' | 'lock',
): string | undefined => {
  if (cap === undefined || held + adding <= cap) return undefined;
  return when === 'create'
    ? `SwapSha already holds as much as it allows for open swaps that lock on ${chain} (${held} of ${cap}); try again in a few minutes, once they are claimed`
    : `OPEN_LOCKUPS: locking ${adding} more on ${chain} would hold ${held + adding} for unclaimed swaps, above the operator's largest swap of ${cap}`;
};

/**
 * Why SwapSha may not lock now, or undefined: the user's leg no longer
 * outlasts SwapSha's at the measured pace bounds (SwapSha's chain at its
 * slowest, the user's at its fastest). `server` is SwapSha's chain.
 */
export const timeoutGapReason = (
  server: { symbol: string; pace: PaceBounds; blocksLeft: number },
  user: { symbol: string; pace: PaceBounds; blocksLeft: number },
): string | undefined => {
  const needed = blocksToOutlast(
    Math.max(0, server.blocksLeft),
    server.pace,
    user.pace,
  );
  if (user.blocksLeft >= needed) return undefined;
  return `TIMEOUT_GAP: the user's refund opens in ${user.blocksLeft} ${user.symbol} block(s), and ${needed} are needed to outlast SwapSha's ${server.blocksLeft} ${server.symbol} block(s) left`;
};
