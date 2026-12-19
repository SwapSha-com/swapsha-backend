/**
 * SwapSha D30 (amended Nov 4): wall-clock timelocks.
 *
 * A timelock counted in one chain's blocks expires at a time that depends on
 * that chain's pace, and the two chains run at very different and changing
 * paces (testnet4 data: SwapSha_Phase2_Scope.md section 8). Each currency may
 * set measured bounds in minutes per block; conversions between chains then
 * assume the worst pairing. Without bounds, a chain is taken at its nominal
 * block time, which keeps the upstream Boltz behaviour.
 */

export type PaceBounds = {
  /** Fastest measured pace, minutes per block */
  fastMinutesPerBlock: number;
  /** Slowest measured pace, minutes per block */
  slowMinutesPerBlock: number;
  /** Stall guard: refuse Lightning swaps when the tip is older than this */
  maxTipAgeMinutes?: number;
  /**
   * Review finding H1 (Dec 18): how far this chain's pace is taken to swing
   * for the length of one swap when someone adds or removes hashrate on
   * purpose. The measured bounds above describe the chain left alone; a
   * chain with little hashrate can be pushed far outside them for hours,
   * and its difficulty does not answer until the next retarget. A chain
   * swap's two time limits are sized against these when they are set.
   */
  swingFastMinutesPerBlock?: number;
  swingSlowMinutesPerBlock?: number;
};

const bounds = new Map<string, PaceBounds>();

export const setPaceBounds = (symbol: string, pace: PaceBounds): void => {
  const { fastMinutesPerBlock: fast, slowMinutesPerBlock: slow } = pace;
  if (!(fast > 0) || !(slow >= fast)) {
    throw new Error(
      `${symbol}: pace needs 0 < fastMinutesPerBlock <= slowMinutesPerBlock (got ${fast}, ${slow})`,
    );
  }
  if (pace.maxTipAgeMinutes !== undefined && !(pace.maxTipAgeMinutes > 0)) {
    throw new Error(`${symbol}: maxTipAgeMinutes must be positive`);
  }
  const swingFast = pace.swingFastMinutesPerBlock;
  const swingSlow = pace.swingSlowMinutesPerBlock;
  if (
    (swingFast !== undefined && !(swingFast > 0 && swingFast <= fast)) ||
    (swingSlow !== undefined && !(swingSlow >= slow))
  ) {
    throw new Error(
      `${symbol}: the swing bounds must lie outside the measured ones (got ${swingFast}, ${swingSlow} around ${fast}, ${slow})`,
    );
  }
  bounds.set(symbol, pace);
};

/** Test hook */
export const resetPaceBounds = (): void => bounds.clear();

export const getPaceBounds = (
  symbol: string,
  nominalMinutesPerBlock: number,
): PaceBounds =>
  bounds.get(symbol) ?? {
    fastMinutesPerBlock: nominalMinutesPerBlock,
    slowMinutesPerBlock: nominalMinutesPerBlock,
  };

/**
 * Blocks on `to` that are sure to outlast `blocks` on `from`: `from` at its
 * slowest, `to` at its fastest. For a leg that must still be open when the
 * other one has expired (the first leg of a reverse or chain swap, the chain
 * HTLC behind a Lightning payment).
 */
export const blocksToOutlast = (
  blocks: number,
  from: PaceBounds,
  to: PaceBounds,
): number =>
  Math.ceil((blocks * from.slowMinutesPerBlock) / to.fastMinutesPerBlock);

/**
 * Blocks on `to` that are sure to end before `blocks` on `from`: `from` at its
 * fastest, `to` at its slowest. For a leg that must be over before the other
 * one expires (SwapSha's outgoing Lightning payment against the user's
 * on-chain refund).
 */
export const blocksWithin = (
  blocks: number,
  from: PaceBounds,
  to: PaceBounds,
): number =>
  Math.floor((blocks * from.fastMinutesPerBlock) / to.slowMinutesPerBlock);

/**
 * Stall guard. A stall has no upper bound (BLAKE2b testnet4 had no block for
 * 39.9 hours), so no margin covers it; instead Lightning swaps are not offered,
 * paid or locked while a chain's tip is too old. Returns a reason, or
 * undefined when fresh or when the currency sets no maxTipAgeMinutes.
 */
export const staleTipReason = (
  symbol: string,
  tipTimeSeconds: number,
  nowSeconds: number,
): string | undefined => {
  const maxAge = bounds.get(symbol)?.maxTipAgeMinutes;
  if (maxAge === undefined) return undefined;
  const ageMinutes = (nowSeconds - tipTimeSeconds) / 60;
  if (ageMinutes <= maxAge) return undefined;
  return `${symbol} chain tip is ${Math.floor(ageMinutes)} minutes old (limit ${maxAge}); Lightning swaps are paused until it moves`;
};

/** Whether a currency has the stall guard on */
export const hasStallGuard = (symbol: string): boolean =>
  bounds.get(symbol)?.maxTipAgeMinutes !== undefined;

type TipClient = {
  symbol: string;
  getBlockchainInfo(): Promise<{ bestblockhash: string }>;
  getBlock(hash: string): Promise<{ time: number }>;
};

/**
 * Stall guard over the given chain clients: the first reason found, or
 * undefined when every guarded chain is fresh. Chains without the guard are
 * not asked anything.
 */
export const staleChainReason = async (
  clients: (TipClient | undefined)[],
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string | undefined> => {
  for (const client of clients) {
    if (client === undefined || !hasStallGuard(client.symbol)) continue;
    const { bestblockhash } = await client.getBlockchainInfo();
    const { time } = await client.getBlock(bestblockhash);
    const reason = staleTipReason(client.symbol, time, nowSeconds);
    if (reason !== undefined) return reason;
  }
  return undefined;
};

/**
 * Review finding H1 (Dec 18). The two time limits of a chain swap are block
 * counts on two chains, fixed when the swap is made. The user's leg has to
 * be still locked when SwapSha's has expired, or the user refunds their own
 * lockup and then claims SwapSha's too. With `blocks` on `from` (SwapSha's
 * leg), this is the number of blocks on `to` (the user's leg) that outlasts
 * them even when `from` runs at its swing-slowest and `to` at its
 * swing-fastest. A chain without swing bounds is taken at its measured ones.
 */
export const blocksToOutlastSwing = (
  blocks: number,
  from: PaceBounds,
  to: PaceBounds,
): number =>
  Math.ceil(
    (blocks * (from.swingSlowMinutesPerBlock ?? from.slowMinutesPerBlock)) /
      (to.swingFastMinutesPerBlock ?? to.fastMinutesPerBlock),
  );

/** Blocks the pace guard averages over */
export const PACE_GUARD_BLOCKS = 12;

/**
 * Review finding H1: the chain swap's counterpart of the stall guard. Why a
 * chain is not fit to start or lock a swap on right now, or undefined: its
 * tip is too old, or its last PACE_GUARD_BLOCKS blocks came faster or
 * slower than its measured bounds allow. Left alone, a chain at ten minutes
 * a block averages under 3 or over 20 minutes across twelve blocks well
 * under once in a hundred times, so a refusal here means the pace is being
 * moved. Only for chains that set maxTipAgeMinutes, like the stall guard.
 */
/** How far ahead of the clock the newest block's time may be */
export const MAX_TIP_AHEAD_MINUTES = 10;

export const paceReason = (
  symbol: string,
  tipTimeSeconds: number,
  earlierTimeSeconds: number,
  blocksBetween: number,
  nowSeconds: number,
): string | undefined => {
  const pace = bounds.get(symbol);
  if (pace?.maxTipAgeMinutes === undefined) return undefined;

  const ageMinutes = (nowSeconds - tipTimeSeconds) / 60;
  // Follow-up review N3 (Dec 19): block times are the miners' to choose, up
  // to two hours ahead of the clock. Blocks stamped into the future can make
  // a burst of fast blocks look like the usual pace, so a newest block from
  // the future is a reason by itself.
  if (-ageMinutes > MAX_TIP_AHEAD_MINUTES) {
    return `the newest ${symbol} block is stamped ${Math.floor(-ageMinutes)} minutes ahead of this server's clock (limit ${MAX_TIP_AHEAD_MINUTES})`;
  }
  if (ageMinutes > pace.maxTipAgeMinutes) {
    return `the newest ${symbol} block is ${Math.floor(ageMinutes)} minutes old (limit ${pace.maxTipAgeMinutes})`;
  }
  if (blocksBetween <= 0) return undefined;

  const minutesPerBlock =
    (tipTimeSeconds - earlierTimeSeconds) / 60 / blocksBetween;
  const shown = Math.round(minutesPerBlock * 10) / 10;
  if (minutesPerBlock < pace.fastMinutesPerBlock) {
    return `the last ${blocksBetween} ${symbol} blocks came ${shown} minutes apart, faster than the ${pace.fastMinutesPerBlock} this SwapSha allows`;
  }
  if (minutesPerBlock > pace.slowMinutesPerBlock) {
    return `the last ${blocksBetween} ${symbol} blocks came ${shown} minutes apart, slower than the ${pace.slowMinutesPerBlock} this SwapSha allows`;
  }
  return undefined;
};

type PaceClient = {
  symbol: string;
  getBlockchainInfo(): Promise<{ bestblockhash: string; blocks: number }>;
  getBlock(hash: string): Promise<{ time: number }>;
  getBlockhash(height: number): Promise<string>;
};

/**
 * The pace guard over both chains of a chain swap: the first reason found,
 * worded for the swap's refusal, or undefined. A chain that cannot be read
 * is a reason too: nothing is locked on a guess.
 */
export const chainPaceReason = async (
  clients: (PaceClient | undefined)[],
  nowSeconds = Math.floor(Date.now() / 1000),
): Promise<string | undefined> => {
  for (const client of clients) {
    if (client === undefined || !hasStallGuard(client.symbol)) continue;
    try {
      const { bestblockhash, blocks } = await client.getBlockchainInfo();
      const between = Math.min(PACE_GUARD_BLOCKS, blocks);
      const [tip, earlier] = await Promise.all([
        client.getBlock(bestblockhash),
        client
          .getBlockhash(blocks - between)
          .then((hash) => client.getBlock(hash)),
      ]);
      const reason = paceReason(
        client.symbol,
        tip.time,
        earlier.time,
        between,
        nowSeconds,
      );
      if (reason !== undefined) {
        return `CHAIN_PACE: ${reason}; swaps wait until the chain is back at its usual pace`;
      }
    } catch (error) {
      return `CHAIN_PACE: the pace of the ${client.symbol} chain could not be read (${(error as Error).message ?? error})`;
    }
  }
  return undefined;
};
