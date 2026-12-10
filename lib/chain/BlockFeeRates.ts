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
 * fee rate at the PERCENTILE-th percentile by size: the median keeps one
 * odd block (empty, or one miner's own transactions) from deciding it.
 */
export const BLOCKS_READ = 3;
export const PERCENTILE = 25;

// getblockstats gives the 10th, 25th, 50th, 75th and 90th percentiles
const STATS_PERCENTILES = [10, 25, 50, 75, 90];

type Rpc = <T>(method: string, params?: unknown[]) => Promise<T>;

type VerboseBlockTransaction = {
  fee?: number;
  vsize?: number;
  weight?: number;
  vin: { coinbase?: string }[];
};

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
  // getblockstats is cheap; a node or RPC proxy that refuses it is read
  // block by block instead (getblock with fees)
  private useStats = true;
  private failedTip?: string;

  constructor(
    private readonly logger: Logger,
    private readonly symbol: string,
    private readonly rpc: Rpc,
  ) {}

  /** undefined when the blocks cannot be read; never throws */
  public get = async (): Promise<BlockFeeRate | undefined> => {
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
        blocks.push(await this.blockRate(height - i));
      }

      this.cached = { rate: median(blocks), tip, height, blocks };
      return this.cached;
    } catch (error) {
      // Once per tip, so a node that cannot answer does not fill the log
      if (tip === undefined || this.failedTip !== tip) {
        this.failedTip = tip;
        this.logger.warn(
          `D60: could not read what the last ${BLOCKS_READ} ${this.symbol} blocks took, using the node's estimate only: ${formatError(error)}`,
        );
      }
      return undefined;
    }
  };

  private blockRate = async (height: number): Promise<number> => {
    if (this.useStats) {
      try {
        const stats = await this.rpc<{ feerate_percentiles: number[] }>(
          'getblockstats',
          [height, ['feerate_percentiles']],
        );
        return stats.feerate_percentiles[STATS_PERCENTILES.indexOf(PERCENTILE)];
      } catch (error) {
        this.useStats = false;
        this.logger.info(
          `D60: ${this.symbol} node did not answer getblockstats (${formatError(error)}); reading the blocks' fees instead`,
        );
      }
    }

    const hash = await this.rpc<string>('getblockhash', [height]);
    const block = await this.rpc<{ tx: VerboseBlockTransaction[] }>(
      'getblock',
      [hash, 2],
    );
    const transactions = block.tx
      .filter((tx) => tx.vin[0]?.coinbase === undefined)
      .filter((tx) => tx.fee !== undefined)
      .map((tx) => {
        const vsize = tx.vsize ?? Math.ceil((tx.weight ?? 0) / 4);
        return {
          vsize,
          rate: vsize > 0 ? Math.round((tx.fee! * 100_000_000) / vsize) : 0,
        };
      });
    return weightedPercentile(transactions, PERCENTILE);
  };
}

export default BlockFeeRates;
