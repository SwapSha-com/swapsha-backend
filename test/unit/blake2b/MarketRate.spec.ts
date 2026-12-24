import {
  type MarketRateConfig,
  MarketRateError,
  MarketRateFeed,
  XBT_LIVE_URL,
  parseXbtLive,
  stepPercent,
} from '../../../lib/blake2b/MarketRate';

// D69, D70, D72, D74: the rate follows xbt.live's price. The answers below
// are the ones the operator read from /api/widget on Dec 13, 2026
const start = 1_797_139_201_319;

const widget = (overrides: Record<string, unknown> = {}, now = start) => ({
  price: 132.18,
  changePct: null,
  high24: 138,
  low24: 130.5,
  btcUsd: 48408.925,
  xbtPerBtc: 0.0027304882312507456,
  height: 985899,
  source: 'NonKYC XBT/USDT',
  updated: now,
  ...overrides,
});

describe('parseXbtLive', () => {
  test('takes the rate from the two dollar prices', () => {
    expect(parseXbtLive(widget(), start + 1_000, 120_000)).toEqual({
      rate: 132.18 / 48408.925,
      baseUsd: 132.18,
      quoteUsd: 48408.925,
      market: 'NonKYC XBT/USDT',
      stamp: start,
    });
    expect(parseXbtLive(widget(), start, 120_000).rate).toEqual(
      0.0027304882312507456,
    );
  });

  test.each([
    [133.6, 48016.075, 0.0027824015186580743],
    [133.71, 47962.415, 0.0027878079116741726],
    [133.84, 47928.795, 0.0027924757966479234],
  ])('agrees with the readings of Dec 13: %d / %d', (price, btcUsd, rate) => {
    expect(
      parseXbtLive(widget({ price, btcUsd, xbtPerBtc: rate }), start, 120_000)
        .rate,
    ).toBeCloseTo(rate, 15);
  });

  test('reads numbers sent as text', () => {
    expect(
      parseXbtLive(
        widget({ price: '132.18', btcUsd: '48408.925' }),
        start,
        120_000,
      ).rate,
    ).toEqual(132.18 / 48408.925);
  });

  test.each([
    ['not an object', 'price'],
    ['a list', []],
    ['nothing', null],
  ])('refuses %s', (_name, body) => {
    expect(() => parseXbtLive(body, start, 120_000)).toThrow(MarketRateError);
  });

  test.each([
    ['price', { price: undefined }, /BLAKE2b/],
    ['price', { price: 0 }, /BLAKE2b/],
    ['price', { price: -1 }, /BLAKE2b/],
    ['price', { price: 'abc' }, /BLAKE2b/],
    ['btcUsd', { btcUsd: null }, /SHA-256/],
    ['btcUsd', { btcUsd: Infinity }, /SHA-256/],
    ['xbtPerBtc', { xbtPerBtc: undefined }, /rate between/],
    ['updated', { updated: undefined }, /time stamp/],
  ])('refuses an answer with a bad %s', (_field, overrides, message) => {
    expect(() => parseXbtLive(widget(overrides), start, 120_000)).toThrow(
      message,
    );
  });

  test('refuses an answer whose own rate disagrees with its prices', () => {
    // The field read the other way round, or a changed meaning
    expect(() =>
      parseXbtLive(widget({ xbtPerBtc: 48408.925 / 132.18 }), start, 120_000),
    ).toThrow(/the answer's own rate/);
    expect(() =>
      parseXbtLive(
        widget({ xbtPerBtc: 0.0027304882312507456 * 1.00001 }),
        start,
        120_000,
      ),
    ).toThrow(MarketRateError);
    // Rounding in the last digits is not a disagreement
    expect(
      parseXbtLive(widget({ xbtPerBtc: 0.00273048823 }), start, 120_000).rate,
    ).toEqual(132.18 / 48408.925);
  });

  test('refuses an answer stamped too long ago, or too far ahead', () => {
    expect(parseXbtLive(widget(), start + 120_000, 120_000).stamp).toEqual(
      start,
    );
    expect(() => parseXbtLive(widget(), start + 120_001, 120_000)).toThrow(
      /stamped/,
    );
    expect(() => parseXbtLive(widget(), start - 120_001, 120_000)).toThrow(
      /stamped/,
    );
  });
});

describe('MarketRateFeed', () => {
  const config: MarketRateConfig = {
    pair: 'BTC/SHA256',
    torSocks: '10.0.3.1:9050',
  };

  const setup = (overrides: Partial<MarketRateConfig> = {}) => {
    const clock = { now: start };
    const rates: number[] = [];
    const lines: string[] = [];
    const answers: Array<() => unknown> = [];
    const asked: string[] = [];

    const feed = new MarketRateFeed(
      { ...config, ...overrides },
      async (url) => {
        asked.push(url);
        const answer = answers.shift();
        if (answer === undefined) {
          throw new Error('no answer in time');
        }
        return answer();
      },
      (rate) => rates.push(rate),
      () => clock.now,
      (line) => lines.push(line),
    );

    const good = (price = 132.18, btcUsd = 48408.925) =>
      answers.push(() =>
        widget({ price, btcUsd, xbtPerBtc: price / btcUsd }, clock.now),
      );
    const bad = (error = 'Tor could not connect: host unreachable') =>
      answers.push(() => {
        throw new Error(error);
      });
    const advance = (seconds: number) => {
      clock.now += seconds * 1000;
    };

    return { feed, clock, rates, lines, asked, good, bad, advance };
  };

  test('uses the numbers the operator set unless the config says otherwise', () => {
    const { feed } = setup();
    expect(feed.url).toEqual(XBT_LIVE_URL);
    expect(feed.intervalMs).toEqual(30_000);
    expect(feed.freshMs).toEqual(60_000);
    expect(feed.fallbackMs).toEqual(300_000);
    expect(feed.stampMs).toEqual(120_000);

    const other = setup({
      url: 'https://example.org/price',
      intervalSeconds: 10,
      freshSeconds: 20,
      fallbackSeconds: 40,
      stampSeconds: 50,
    }).feed;
    expect(other.url).toEqual('https://example.org/price');
    expect(other.intervalMs).toEqual(10_000);
    expect(other.freshMs).toEqual(20_000);
    expect(other.fallbackMs).toEqual(40_000);
    expect(other.stampMs).toEqual(50_000);
  });

  test('refuses numbers that make no sense', () => {
    expect(() => setup({ intervalSeconds: 0 })).toThrow(/intervalSeconds/);
    expect(() => setup({ freshSeconds: -1 })).toThrow(/freshSeconds/);
    expect(() => setup({ freshSeconds: 600 })).toThrow(/fallbackSeconds/);
    expect(() =>
      setup({ operatorRate: { rate: 0, until: start + 1 } }),
    ).toThrow(/operatorRate/);
  });

  test('has no rate and turns swaps down until the first answer', async () => {
    const { feed, rates, bad, good } = setup();

    expect(feed.state()).toEqual('none');
    expect(feed.reason()).toMatch(/has not answered yet/);
    expect(feed.status()).toMatchObject({
      mode: 'market',
      state: 'none',
      newSwaps: false,
      rate: undefined,
      source: 'xbt.live',
      sourceUrl: 'https://xbt.live/',
      pair: 'BTC/SHA256',
    });

    bad();
    await feed.poll();
    expect(feed.state()).toEqual('none');
    expect(feed.reason()).toMatch(
      /has not answered yet \(Tor could not connect: host unreachable\)/,
    );
    expect(rates).toEqual([]);

    good();
    await feed.poll();
    expect(feed.state()).toEqual('fresh');
    expect(feed.reason()).toBeUndefined();
    expect(rates).toEqual([132.18 / 48408.925]);
  });

  test('gives the pair each new rate once', async () => {
    const { feed, rates, asked, good, advance } = setup();

    good();
    await feed.poll();
    advance(30);
    good();
    await feed.poll();
    advance(30);
    good(133.6, 48016.075);
    await feed.poll();

    expect(asked).toEqual([XBT_LIVE_URL, XBT_LIVE_URL, XBT_LIVE_URL]);
    expect(rates).toEqual([132.18 / 48408.925, 133.6 / 48016.075]);
    expect(feed.status()).toMatchObject({
      state: 'fresh',
      newSwaps: true,
      rate: 133.6 / 48016.075,
      marketRate: 133.6 / 48016.075,
      market: 'NonKYC XBT/USDT',
      baseUsd: 133.6,
      quoteUsd: 48016.075,
      ageSeconds: 0,
      freshSeconds: 60,
      fallbackSeconds: 300,
      requests: { total: 3, failed: 0, failedInARow: 0 },
    });
  });

  test('D72 and D74: fresh for a minute, the last price for five, then no new swaps', async () => {
    const { feed, rates, lines, good, bad, advance } = setup();

    good();
    await feed.poll();
    const rate = 132.18 / 48408.925;

    // One missed request: still fresh
    advance(30);
    bad();
    await feed.poll();
    expect(feed.state()).toEqual('fresh');
    expect(feed.reason()).toBeUndefined();

    advance(30);
    expect(feed.state()).toEqual('fresh');

    // Past a minute: the fallback window
    advance(1);
    bad();
    await feed.poll();
    expect(feed.state()).toEqual('fallback');
    expect(feed.reason()).toBeUndefined();
    expect(feed.status()).toMatchObject({
      state: 'fallback',
      newSwaps: true,
      rate,
      ageSeconds: 61,
      requests: { total: 3, failed: 2, failedInARow: 2 },
    });

    // Five minutes exactly is still inside it
    advance(239);
    expect(feed.state()).toEqual('fallback');
    expect(feed.reason()).toBeUndefined();

    // One second more: stale
    advance(1);
    bad('HTTP 403');
    await feed.poll();
    expect(feed.state()).toEqual('stale');
    expect(feed.reason()).toEqual(
      'New swaps are paused: the last market price from xbt.live is 5 minutes old (HTTP 403); swaps already made carry on',
    );
    expect(feed.status()).toMatchObject({
      state: 'stale',
      newSwaps: false,
      // The pair keeps the last rate; the gate is what stops new swaps
      rate,
      ageSeconds: 301,
    });
    expect(rates).toEqual([rate]);

    // A good answer brings swaps back at the new rate
    advance(30);
    good(133.84, 47928.795);
    await feed.poll();
    expect(feed.state()).toEqual('fresh');
    expect(feed.reason()).toBeUndefined();
    expect(rates).toEqual([rate, 133.84 / 47928.795]);
    expect(feed.status().requests).toMatchObject({
      total: 5,
      failed: 3,
      failedInARow: 0,
      lastError: undefined,
    });

    // One log line per change of state, not one per request
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/is fresh/);
    expect(lines[1]).toMatch(/No good answer from xbt.live/);
    expect(lines[2]).toMatch(/New swaps are paused/);
    expect(lines[3]).toMatch(/is fresh/);
  });

  test('counts an answer that fails the checks as no answer', async () => {
    const { feed, clock, rates, good, advance } = setup();
    const answers = feed as unknown as {
      getJson: (url: string) => Promise<unknown>;
    };

    good();
    await feed.poll();
    advance(301);

    answers.getJson = async () =>
      widget({ xbtPerBtc: 48408.925 / 132.18 }, clock.now);
    await feed.poll();

    expect(feed.state()).toEqual('stale');
    expect(feed.reason()).toMatch(/the answer's own rate/);
    expect(rates).toHaveLength(1);
  });

  test('does not send a second request while one is on its way', async () => {
    const { feed, asked } = setup();
    let release: (value: unknown) => void = () => {};
    (
      feed as unknown as { getJson: (url: string) => Promise<unknown> }
    ).getJson = (url) => {
      asked.push(url);
      return new Promise((resolve) => {
        release = resolve;
      });
    };

    const first = feed.poll();
    await feed.poll();
    expect(asked).toHaveLength(1);

    release(widget());
    await first;
    expect(feed.state()).toEqual('fresh');
    expect(feed.status().requests.total).toEqual(1);
  });

  // Third review, P6 (Dec 20; the operator, Dec 24: 5%)
  describe('a price that moves too far in one step is held back', () => {
    const btcUsd = 50_000;
    const step = async (
      s: ReturnType<typeof setup>,
      price: number,
      seconds = 30,
    ) => {
      s.advance(seconds);
      s.good(price, btcUsd);
      await s.feed.poll();
    };

    test('the step is measured the same way up and down', () => {
      expect(stepPercent(100, 105)).toBeCloseTo(5, 10);
      expect(stepPercent(105, 100)).toBeCloseTo(5, 10);
      expect(stepPercent(100, 100)).toEqual(0);
    });

    test('up to 5% it is taken at once', async () => {
      const s = setup();
      await step(s, 100);
      await step(s, 104.9);
      await step(s, 100);
      expect(s.rates).toHaveLength(3);
      expect(s.feed.status().held).toBeUndefined();
      expect(s.feed.reason()).toBeUndefined();
    });

    test('beyond it the old rate stays and new swaps wait, until it has held', async () => {
      const s = setup();
      await step(s, 100);
      await step(s, 110);

      expect(s.rates).toEqual([100 / btcUsd]);
      expect(s.feed.reason()).toEqual(
        'New swaps wait: the market price from xbt.live moved 10% in one step (limit 5%) and has to hold for 150 seconds first; swaps already made carry on',
      );
      expect(s.feed.status()).toMatchObject({
        newSwaps: false,
        rate: 100 / btcUsd,
        held: {
          rate: 110 / btcUsd,
          percent: 10,
          seconds: 0,
          holdSeconds: 150,
        },
      });

      // 30 to 120 seconds, moving a little: not yet
      for (const price of [111, 109, 110, 112]) {
        await step(s, price);
        expect(s.feed.reason()).toMatch(/has to hold/);
      }
      expect(s.feed.status().held?.seconds).toEqual(120);
      expect(s.rates).toHaveLength(1);

      // 150 seconds: taken, and new swaps go on by themselves
      await step(s, 111);
      expect(s.rates).toEqual([100 / btcUsd, 111 / btcUsd]);
      expect(s.feed.reason()).toBeUndefined();
      expect(s.feed.status()).toMatchObject({ state: 'fresh', newSwaps: true });
      expect(s.feed.status().held).toBeUndefined();
    });

    test('back at the old price, new swaps go on at once', async () => {
      const s = setup();
      await step(s, 100);
      await step(s, 50);
      expect(s.feed.reason()).toMatch(/moved 100%/);
      await step(s, 101);
      expect(s.feed.reason()).toBeUndefined();
      expect(s.rates).toEqual([100 / btcUsd, 101 / btcUsd]);
    });

    test('another jump starts the wait over', async () => {
      const s = setup();
      await step(s, 100);
      await step(s, 110);
      await step(s, 110, 120);
      await step(s, 130);
      expect(s.feed.status().held).toMatchObject({ seconds: 0 });
      for (let i = 0; i < 4; i++) {
        await step(s, 130);
      }
      expect(s.rates).toHaveLength(1);
      await step(s, 130);
      expect(s.rates).toEqual([100 / btcUsd, 130 / btcUsd]);
    });

    test('time alone does not do it: enough answers have to agree', async () => {
      const s = setup();
      await step(s, 100);
      await step(s, 110);
      await step(s, 110, 600);
      expect(s.feed.reason()).toMatch(/has to hold/);
      for (let i = 0; i < 3; i++) {
        await step(s, 110);
      }
      expect(s.feed.reason()).toBeUndefined();
    });

    test('an answer that is missing neither ends the wait nor counts', async () => {
      const s = setup();
      await step(s, 100);
      await step(s, 110);
      s.advance(30);
      s.bad('HTTP 503');
      await s.feed.poll();
      expect(s.feed.reason()).toMatch(/first \(HTTP 503\)/);
      expect(s.feed.status().held?.rate).toEqual(110 / btcUsd);
    });

    test("the limit and the wait are the configuration's", async () => {
      const s = setup({ maxStepPercent: 20, stepHoldSeconds: 30 });
      await step(s, 100);
      await step(s, 115);
      expect(s.rates).toHaveLength(2);
      expect(() => setup({ maxStepPercent: 0 })).toThrow(/maxStepPercent/);
      expect(() => setup({ stepHoldSeconds: 0 })).toThrow(/stepHoldSeconds/);
    });

    test('an operator rate is in force meanwhile, and new swaps with it', async () => {
      const s = setup({
        operatorRate: { rate: 0.003, until: start + 3_600_000 },
      });
      await step(s, 100);
      await step(s, 110);
      expect(s.feed.reason()).toBeUndefined();
      expect(s.feed.status()).toMatchObject({ mode: 'operator', rate: 0.003 });
    });
  });

  describe('D73: the operator rate', () => {
    const until = start + 3_600_000;

    test('is in force until its time runs out, whatever the market does', async () => {
      const { feed, rates, lines, bad, good, advance } = setup({
        operatorRate: { rate: 1.25, until },
      });

      // No market price at all: the operator rate still stands
      bad();
      await feed.poll();
      expect(rates).toEqual([1.25]);
      expect(feed.reason()).toBeUndefined();
      expect(feed.operator()).toEqual({ rate: 1.25, until });
      expect(feed.status()).toMatchObject({
        mode: 'operator',
        state: 'none',
        newSwaps: true,
        rate: 1.25,
        operatorRate: 1.25,
        operatorRateUntil: until,
      });
      expect(lines[0]).toMatch(/Operator rate 1.25 in force until/);

      // The market is asked all the while
      advance(30);
      good();
      await feed.poll();
      expect(rates).toEqual([1.25]);
      expect(feed.status()).toMatchObject({
        mode: 'operator',
        state: 'fresh',
        rate: 1.25,
        marketRate: 132.18 / 48408.925,
      });
    });

    test('ends by itself, and no swap is made in between', async () => {
      const { feed, rates, good, advance } = setup({
        operatorRate: { rate: 1.25, until },
      });

      good();
      await feed.poll();
      advance(3_590);
      good();
      await feed.poll();
      expect(feed.reason()).toBeUndefined();

      // The moment it ends: the market rate is not on the pair yet
      advance(10);
      expect(feed.operator()).toBeUndefined();
      expect(feed.status().mode).toEqual('market');
      expect(feed.reason()).toEqual(
        'New swaps wait a moment: the rate is being updated',
      );

      feed.apply();
      expect(rates).toEqual([1.25, 132.18 / 48408.925]);
      expect(feed.reason()).toBeUndefined();
      expect(feed.status()).toMatchObject({
        mode: 'market',
        newSwaps: true,
        rate: 132.18 / 48408.925,
        operatorRate: undefined,
      });
    });

    test('ends into paused swaps when there is no fresh market price', async () => {
      const { feed, rates, advance } = setup({
        operatorRate: { rate: 1.25, until },
      });

      await feed.poll();
      advance(3_601);
      await feed.poll();

      expect(rates).toEqual([1.25]);
      expect(feed.status()).toMatchObject({ mode: 'market', newSwaps: false });
      expect(feed.reason()).toMatch(/has not answered yet/);
    });

    test('one that already ran out is not used', async () => {
      const { feed, rates, good } = setup({
        operatorRate: { rate: 1.25, until: start - 1 },
      });

      good();
      await feed.poll();
      expect(rates).toEqual([132.18 / 48408.925]);
      expect(feed.status().mode).toEqual('market');
    });
  });

  test('start asks at once and then on every interval; stop ends it', async () => {
    const wait = (ms: number) =>
      new Promise((resolve) => setTimeout(resolve, ms));
    const { feed, asked, good } = setup({
      intervalSeconds: 0.05,
      operatorRate: { rate: 1.25, until: start + 45_000 },
    });
    good();
    good();
    good();

    try {
      await feed.start();
      expect(asked).toHaveLength(1);

      await wait(140);
      expect(asked.length).toBeGreaterThanOrEqual(2);
    } finally {
      feed.stop();
    }

    const after = asked.length;
    await wait(140);
    expect(asked).toHaveLength(after);
  });
});
