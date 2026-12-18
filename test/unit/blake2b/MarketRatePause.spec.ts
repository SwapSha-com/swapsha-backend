import {
  MarketRateFeed,
  PAUSE_MAX_MS,
  readPauseFile,
} from '../../../lib/blake2b/MarketRate';

// D72 tested on a running server (Dec 18): the operator's build can pause
// the price requests, and SwapSha must then behave as if xbt.live were down.

const answer = (now: number) => ({
  price: 100,
  btcUsd: 40_000,
  xbtPerBtc: 100 / 40_000,
  updated: now,
  source: 'NonKYC XBT/USDT',
});

const feed = (pausedUntil: () => number | undefined) => {
  const clock = { now: 1_800_000_000_000 };
  const rates: number[] = [];
  let asked = 0;
  const made = new MarketRateFeed(
    { pair: 'BTC/SHA256', torSocks: '127.0.0.1:9050' },
    () => {
      asked += 1;
      return Promise.resolve(answer(clock.now));
    },
    (rate) => rates.push(rate),
    () => clock.now,
    () => {},
    pausedUntil,
  );
  return { made, clock, rates, asked: () => asked };
};

describe('MarketRate pause (a test of D72)', () => {
  test('while paused nothing is asked, the price ages, and new swaps stop', async () => {
    const pause: { until?: number } = {};
    const { made, clock, asked } = feed(() => pause.until);

    await made.poll();
    expect(made.status()).toMatchObject({ state: 'fresh', newSwaps: true });
    expect(asked()).toEqual(1);

    // Paused for ten minutes
    pause.until = clock.now + 10 * 60_000;
    clock.now += 30_000;
    await made.poll();
    expect(asked()).toEqual(1);
    expect(made.status()).toMatchObject({ state: 'fresh', newSwaps: true });
    // The time as a person reads it, not a machine's stamp
    expect(made.status().requests.lastError).toMatch(
      /^price requests are paused for a test until \d\d:\d\d UTC$/,
    );

    // Past one minute the last price is still used; past five it is not
    clock.now += 60_000;
    await made.poll();
    expect(made.status()).toMatchObject({ state: 'fallback', newSwaps: true });

    clock.now += 4 * 60_000;
    await made.poll();
    const paused = made.status();
    expect(paused).toMatchObject({ state: 'stale', newSwaps: false });
    expect(paused.reason).toContain('New swaps are paused');
    expect(paused.reason).toContain('swaps already made carry on');
    expect(asked()).toEqual(1);

    // The pause runs out: the next request brings swaps back
    clock.now = pause.until + 1_000;
    await made.poll();
    expect(asked()).toEqual(2);
    expect(made.status()).toMatchObject({ state: 'fresh', newSwaps: true });
    expect(made.status().requests.lastError).toBeUndefined();
  });

  test('a time that has passed, or none, pauses nothing', async () => {
    const past = feed(() => 1_000);
    await past.made.poll();
    expect(past.asked()).toEqual(1);

    const none = feed(() => undefined);
    await none.made.poll();
    expect(none.asked()).toEqual(1);
  });

  test('a file cannot pause for longer than an hour', async () => {
    const { made, clock, asked } = feed(() => clock.now + PAUSE_MAX_MS + 1);
    await made.poll();
    expect(asked()).toEqual(1);
    expect(made.status().newSwaps).toEqual(true);
  });

  test('reads the time from the file, and takes anything else as no pause', () => {
    const files: Record<string, string> = {
      good: '{"until": 1800000000000}',
      text: '{"until": "soon"}',
      broken: '{',
    };
    const read = (path: string) => {
      if (files[path] === undefined) throw new Error('ENOENT');
      return files[path];
    };

    expect(readPauseFile('good', read)).toEqual(1_800_000_000_000);
    expect(readPauseFile('text', read)).toBeUndefined();
    expect(readPauseFile('broken', read)).toBeUndefined();
    expect(readPauseFile('missing', read)).toBeUndefined();
    expect(readPauseFile(undefined, read)).toBeUndefined();
    expect(readPauseFile('', read)).toBeUndefined();
  });
});
