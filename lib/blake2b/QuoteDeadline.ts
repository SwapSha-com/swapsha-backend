/**
 * The second reviewer's finding A (Dec 21): a chain swap's amounts are fixed
 * when it is made, and nothing ended the quote before the swap's timeout. A
 * user could make a swap, watch the price, and pay only if it moved their
 * way. The operator's choice (Dec 22): a quote stands for 20 minutes, no
 * more and no less. A user lockup that SwapSha first sees later is not
 * honoured at the old rate: the swap fails with QUOTE_EXPIRED and the user
 * takes the payment back by refund.
 *
 * Judged when the lockup is first seen (in the mempool or, if it was never
 * seen there, in a block), not when it confirms, so a payment made in time
 * is not lost to the confirmations it then waits for.
 *
 * The swap page shows the same 20 minutes (QUOTE_MINUTES in the web app).
 */
export const QUOTE_MINUTES = 20;

/**
 * Whole minutes, at least 1, by which a lockup first seen at `now` is past
 * the quote of a swap made at `createdAt`; undefined when it is in time or
 * the swap's time of making is not known.
 */
export const quoteLateMinutes = (
  createdAt: Date | string | number | undefined,
  now = Date.now(),
): number | undefined => {
  if (createdAt === undefined) return undefined;
  const made = new Date(createdAt).getTime();
  if (!Number.isFinite(made)) return undefined;
  const lateMs = now - made - QUOTE_MINUTES * 60_000;
  if (!(lateMs > 0)) return undefined;
  return Math.max(1, Math.floor(lateMs / 60_000));
};
