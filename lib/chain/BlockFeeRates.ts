import type Logger from '../Logger';
import { formatError } from '../Utils';

/**
 * D60: what the last blocks actually took. A Knots node only learns fee
 * rates from the transactions its policy lets into its mempool; when blocks
 * carry many it keeps out, its own estimate can sit well below what gets a
 * transaction mined (seen Dec 8 and 9: claims at 1.0 and 1.1 sat/vB waited
 * hours while blocks took 2 to 3 and up). So SwapSha also reads the blocks.
 *
 * The rate is the median, over the last BLOCKS_READ blocks, of each block's
 * fee rate at the PERCENTILE-th percentile by size (getblockstats): the
 * median keeps one odd block (empty, or one miner's own transactions) from
 * deciding it.
 *
 * Patch 0071, after Dec 10: a fee estimate never waits on this for more
 * than READ_WAIT_MS. One read runs at a time; one still running when an
 * estimate is asked for keeps going and fills the cache for later. A failed
 * or slow read only skips that tip: it is tried again at the next one, and
 * whole blocks are never read in its place (on Dec 10 a getblockstats that
 * timed out on a busy node switched 0069 to reading three whole blocks per
 * tip, which added to the load before the server went down).
 */
export const BLOCKS_READ = 3;
export const PERCENTILE = 25;
export const READ_WAIT_MS = 2_000;

// getblockstats gives the 10th, 25th, 50th, 75th and 90th percentiles
const STATS_PERCENTILES = [10, 25, 50, 75, 90];

type Rpc = <T>(method: string, params?: unknown[]) => Promise<T>;

export type BlockFeeRate = {
  /** sat/vB */
  rate: number;
  /** the tip this was read at */
  tip: string;
  height: number;
  /** each block's rate, newest first */
  blocks: number[];
};

/** The rate at which the transactions below it make up `percentile` % of the size */
export const weightedPercentile = (
  transactions: { rate: number; vsize: number }[],
  percentile: number,
): number => {
  const sorted = transactions
    .filter((tx) => tx.vsize > 0)
    .sort((a, b) => a.rate - b.rate);
  const total = sorted.reduce((sum, tx) => sum + tx.vsize, 0);
  if (total === 0) {
    return 0;
  }

  const target = (total * percentile) / 100;
  let covered = 0;
  for (const tx of sorted) {
    covered += tx.vsize;
    if (covered >= target) {
      return tx.rate;
    }
  }

  return sorted[sorted.length - 1].rate;
};

export const median = (values: number[]): number => {
  if (values.length === 0) {
    return 0;
  }

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

class BlockFeeRates {
  private cached?: BlockFeeRate;
  private reading?: Promise<BlockFeeRate | undefined>;
  private failedTip?: string;

  constructor(
    private readonly logger: Logger,
    private readonly symbol: string,
    private readonly rpc: Rpc,
    private readonly waitMs = READ_WAIT_MS,
  ) {}

  /**
   * What the last blocks took, or undefined when it is not known yet. Never
   * throws, and never waits longer than waitMs: a read still running then
   * is left to finish, and the last known rate (one block old at most, while
   * it runs) stands in.
   */
  public get = async (): Promise<BlockFeeRate | undefined> => {
    this.reading ??= this.read().finally(() => {
      this.reading = undefined;
    });

    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), this.waitMs);
    });
    try {
      return (await Promise.race([this.reading, late])) ?? this.cached;
    } finally {
      clearTimeout(timer);
    }
  };

  private read = async (): Promise<BlockFeeRate | undefined> => {
    let tip: string | undefined;
    try {
      tip = await this.rpc<string>('getbestblockhash');
      if (this.cached?.tip === tip) {
        return this.cached;
      }

      const { height } = await this.rpc<{ height: number }>('getblockheader', [
        tip,
      ]);
      const blocks: number[] = [];
      for (let i = 0; i < BLOCKS_READ && height - i >= 0; i++) {
        const stats = await this.rpc<{ feerate_percentiles: number[] }>(
          'getblockstats',
          [height - i, ['feerate_percentiles']],
        );
        blocks.push(
          stats.feerate_percentiles[STATS_PERCENTILES.indexOf(PERCENTILE)],
        );
      }

      this.cached = { rate: median(blocks), tip, height, blocks };
      return this.cached;
    } catch (error) {
      // Once per tip, so a node that cannot answer does not fill the log
      if (tip === undefined || this.failedTip !== tip) {
        this.failedTip = tip;
        this.logger.warn(
          `D60: could not read what the last ${BLOCKS_READ} ${this.symbol} blocks took, using the node's estimate for now: ${formatError(error)}`,
        );
      }
      return undefined;
    }
  };
}

export default BlockFeeRates;
