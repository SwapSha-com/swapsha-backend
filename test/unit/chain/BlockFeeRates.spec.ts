import Logger from '../../../lib/Logger';
import BlockFeeRates, {
  BLOCKS_READ,
  median,
  weightedPercentile,
} from '../../../lib/chain/BlockFeeRates';

// D60: the starting fee also looks at what the last blocks took
describe('BlockFeeRates', () => {
  test('weightedPercentile weighs each rate by size', () => {
    expect(weightedPercentile([], 25)).toEqual(0);
    // 100 vB at 1, 300 vB at 5: a quarter of the size is at 1 sat/vB
    expect(
      weightedPercentile(
        [
          { rate: 5, vsize: 300 },
          { rate: 1, vsize: 100 },
        ],
        25,
      ),
    ).toEqual(1);
    // 50 vB at 1, 350 vB at 5: the 25th percentile falls among the 5s
    expect(
      weightedPercentile(
        [
          { rate: 1, vsize: 50 },
          { rate: 5, vsize: 350 },
        ],
        25,
      ),
    ).toEqual(5);
  });

  test('median', () => {
    expect(median([])).toEqual(0);
    expect(median([3, 1, 2])).toEqual(2);
    expect(median([4, 1, 3, 2])).toEqual(2.5);
  });

  const statsRpc = (
    tip: string,
    height: number,
    percentiles: Record<number, number[]>,
  ) =>
    jest.fn(async (method: string, params?: unknown[]) => {
      switch (method) {
        case 'getbestblockhash':
          return tip;
        case 'getblockheader':
          return { height };
        case 'getblockstats':
          return { feerate_percentiles: percentiles[params![0] as number] };
        default:
          throw new Error(`unexpected ${method}`);
      }
    });

  test('takes the median of the last blocks at the 25th percentile', async () => {
    const rpc = statsRpc('tip', 100, {
      100: [1, 4, 6, 9, 20],
      99: [1, 2, 3, 9, 20],
      98: [1, 3, 5, 9, 20],
    });
    const rates = new BlockFeeRates(
      Logger.disabledLogger,
      'SHA256',
      rpc as any,
    );

    await expect(rates.get()).resolves.toEqual({
      rate: 3,
      tip: 'tip',
      height: 100,
      blocks: [4, 2, 3],
    });
    expect(
      rpc.mock.calls.filter(([method]) => method === 'getblockstats'),
    ).toHaveLength(BLOCKS_READ);
  });

  test('reads the blocks again only when the tip moves', async () => {
    let tip = 'a';
    const rpc = jest.fn(async (method: string) => {
      switch (method) {
        case 'getbestblockhash':
          return tip;
        case 'getblockheader':
          return { height: tip === 'a' ? 10 : 11 };
        case 'getblockstats':
          return { feerate_percentiles: [1, 2, 3, 4, 5] };
      }
      throw new Error(method);
    });
    const rates = new BlockFeeRates(Logger.disabledLogger, 'BTC', rpc as any);

    await rates.get();
    await rates.get();
    const statsCalls = () =>
      rpc.mock.calls.filter(([method]) => method === 'getblockstats').length;
    expect(statsCalls()).toEqual(3);

    tip = 'b';
    await expect(rates.get()).resolves.toMatchObject({ tip: 'b', height: 11 });
    expect(statsCalls()).toEqual(6);
  });

  // Patch 0071, after Dec 10
  test('a failed read only skips that tip, and never reads whole blocks instead', async () => {
    let tip = 'a';
    let failStats = true;
    const rpc = jest.fn(async (method: string) => {
      switch (method) {
        case 'getbestblockhash':
          return tip;
        case 'getblockheader':
          return { height: tip === 'a' ? 10 : 11 };
        case 'getblockstats':
          if (failStats) throw new Error('timed out after 120s');
          return { feerate_percentiles: [1, 3, 5, 7, 9] };
      }
      throw new Error(`unexpected ${method}`);
    });
    const rates = new BlockFeeRates(
      Logger.disabledLogger,
      'SHA256',
      rpc as any,
    );

    await expect(rates.get()).resolves.toBeUndefined();
    failStats = false;
    tip = 'b';
    await expect(rates.get()).resolves.toMatchObject({ rate: 3, tip: 'b' });
    expect(rpc.mock.calls.map(([method]) => method)).not.toContain('getblock');
  });

  test('an estimate never waits long for a slow node; the read finishes for later', async () => {
    let release!: () => void;
    const slow = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rpc = jest.fn(async (method: string) => {
      switch (method) {
        case 'getbestblockhash':
          return 'tip';
        case 'getblockheader':
          return { height: 5 };
        case 'getblockstats':
          await slow;
          return { feerate_percentiles: [1, 4, 5, 7, 9] };
      }
      throw new Error(method);
    });
    const rates = new BlockFeeRates(
      Logger.disabledLogger,
      'SHA256',
      rpc as any,
      20,
    );

    const started = Date.now();
    await expect(rates.get()).resolves.toBeUndefined();
    expect(Date.now() - started).toBeLessThan(1_000);

    release();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(rates.get()).resolves.toMatchObject({ rate: 4 });
  });

  test('one read at a time', async () => {
    const rpc = statsRpc('tip', 100, {
      100: [1, 4, 6, 9, 20],
      99: [1, 2, 3, 9, 20],
      98: [1, 3, 5, 9, 20],
    });
    const rates = new BlockFeeRates(
      Logger.disabledLogger,
      'SHA256',
      rpc as any,
    );

    await Promise.all([rates.get(), rates.get(), rates.get()]);
    expect(
      rpc.mock.calls.filter(([method]) => method === 'getbestblockhash'),
    ).toHaveLength(1);
  });

  test('gives undefined and warns once per tip when the node cannot answer', async () => {
    const warn = jest.fn();
    const logger = { ...Logger.disabledLogger, warn } as unknown as Logger;
    const rpc = jest.fn(async (method: string) => {
      if (method === 'getbestblockhash') return 'tip';
      throw new Error('connection refused');
    });
    const rates = new BlockFeeRates(logger, 'SHA256', rpc as any);

    await expect(rates.get()).resolves.toBeUndefined();
    await expect(rates.get()).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});
