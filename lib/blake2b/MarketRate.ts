/**
 * SwapSha D69, D70, D72, D74: the pair's rate follows a market price.
 *
 * The source is xbt.live's /api/widget, asked through Tor only. Its `price`
 * is US dollars per BLAKE2b coin and `btcUsd` US dollars per SHA-256 coin;
 * their quotient is the pair's rate, SHA-256 per BTC, and has to agree with
 * the site's own `xbtPerBtc`.
 *
 * A price received within `freshSeconds` is fresh. When requests fail or run
 * late the last good price stays in use until it is `fallbackSeconds` old;
 * after that new swaps are turned down until a good answer arrives. Swaps
 * already made carry on at their agreed amounts.
 *
 * Third review, P6 (Dec 20; the operator, Dec 24: 5%): there is one source,
 * and a wrong answer that is well formed became the rate within 30 seconds.
 * A price more than `maxStepPercent` away from the last one accepted is held
 * back: the pair keeps its rate and new swaps wait. Once the new price has
 * held for `stepHoldSeconds`, over at least STEP_HOLD_ANSWERS answers that
 * agree with each other, it is accepted and new swaps go on by themselves.
 * A price back within the limit of the accepted one ends the wait at once.
 * The first price after a start has nothing to be compared with.
 *
 * D73: `operatorRate` is a rate set by hand, in force until its time runs
 * out; the price is asked for all the while, so the market rate is ready
 * the moment it ends. Only the operator's own build of the package sets it.
 *
 * A test of D72 on a running server (Dec 18): while `pauseFile` holds a time
 * that has not passed, no request is made and each one counts as failed, so
 * the price ages and new swaps pause as they would if xbt.live or Tor were
 * down. Only the operator's own build writes that file.
 */
export const XBT_LIVE_NAME = 'xbt.live';
export const XBT_LIVE_URL = 'https://xbt.live/api/widget';

export type OperatorRate = {
  rate: number;
  // unix milliseconds
  until: number;
};

export type MarketRateConfig = {
  // The pair that follows the market, "BTC/SHA256"
  pair: string;
  // The Tor SOCKS proxy, "host:port". There is no direct request: without
  // a proxy every request fails, and new swaps wait
  torSocks?: string;

  url?: string;
  intervalSeconds?: number;
  freshSeconds?: number;
  fallbackSeconds?: number;
  stampSeconds?: number;
  timeoutSeconds?: number;
  maxStepPercent?: number;
  stepHoldSeconds?: number;

  operatorRate?: OperatorRate;

  // A JSON file, { "until": unix milliseconds }: until then no price is
  // asked for (a test of the pause). Missing or unreadable: not paused
  pauseFile?: string;
};

/** The time in `file` until which requests are paused, if it is a time */
export const readPauseFile = (
  file: string | undefined,
  read: (path: string) => string,
): number | undefined => {
  if (file === undefined || file === '') {
    return undefined;
  }
  try {
    const until = (JSON.parse(read(file)) as { until?: unknown }).until;
    return typeof until === 'number' && Number.isFinite(until)
      ? until
      : undefined;
  } catch {
    return undefined;
  }
};

/** A pause may not be asked for longer than this, whatever the file says */
export const PAUSE_MAX_MS = 60 * 60_000;

export const marketRateDefaults = {
  intervalSeconds: 30,
  freshSeconds: 60,
  fallbackSeconds: 300,
  stampSeconds: 120,
  timeoutSeconds: 25,
  maxStepPercent: 5,
  stepHoldSeconds: 150,
};

/** A held price is accepted after at least this many answers that agree */
export const STEP_HOLD_ANSWERS = 5;

/** How far `to` is from `from`, in percent of the smaller of the two */
export const stepPercent = (from: number, to: number): number =>
  (Math.max(from, to) / Math.min(from, to) - 1) * 100;

export type MarketPrice = {
  // Quote coin per base coin: SHA-256 per BTC
  rate: number;
  // US dollars per base coin (BLAKE2b) and per quote coin (SHA-256)
  baseUsd: number;
  quoteUsd: number;
  // The market the price came from, as the source names it
  market?: string;
  // When the source built its answer, unix milliseconds
  stamp: number;
};

export class MarketRateError extends Error {}

/** How far the source's own quotient may be from ours, as a fraction */
export const RATE_TOLERANCE = 1e-6;

const positive = (value: unknown): number | undefined => {
  const number =
    typeof value === 'string' && /^\d+(\.\d+)?([eE][-+]?\d+)?$/.test(value)
      ? Number(value)
      : value;
  return typeof number === 'number' && Number.isFinite(number) && number > 0
    ? number
    : undefined;
};

/** Reads and checks xbt.live's /api/widget; throws on anything doubtful */
export const parseXbtLive = (
  body: unknown,
  now: number,
  stampMaxAgeMs: number,
): MarketPrice => {
  if (body === null || typeof body !== 'object' || Array.isArray(body)) {
    throw new MarketRateError('the answer is not a price');
  }
  const answer = body as Record<string, unknown>;

  const baseUsd = positive(answer.price);
  if (baseUsd === undefined) {
    throw new MarketRateError('the answer has no price of the BLAKE2b coin');
  }
  const quoteUsd = positive(answer.btcUsd);
  if (quoteUsd === undefined) {
    throw new MarketRateError('the answer has no price of the SHA-256 coin');
  }
  const published = positive(answer.xbtPerBtc);
  if (published === undefined) {
    throw new MarketRateError('the answer has no rate between the coins');
  }
  const stamp = positive(answer.updated);
  if (stamp === undefined) {
    throw new MarketRateError('the answer has no time stamp');
  }

  const rate = baseUsd / quoteUsd;
  if (Math.abs(rate - published) > RATE_TOLERANCE * rate) {
    throw new MarketRateError(
      `the two prices give a rate of ${rate}, the answer's own rate is ${published}`,
    );
  }

  if (Math.abs(now - stamp) > stampMaxAgeMs) {
    throw new MarketRateError(
      `the answer is stamped ${Math.round((now - stamp) / 1000)} seconds from now`,
    );
  }

  return {
    rate,
    baseUsd,
    quoteUsd,
    stamp,
    market: typeof answer.source === 'string' ? answer.source : undefined,
  };
};

export type MarketRateState = 'fresh' | 'fallback' | 'stale' | 'none';

export type MarketRateStatus = {
  mode: 'market' | 'operator';
  pair: string;
  source: string;
  sourceUrl: string;
  state: MarketRateState;
  // Whether new swaps are made, and why not
  newSwaps: boolean;
  reason?: string;
  // The rate in force: the operator's, or the last good market rate
  rate?: number;
  marketRate?: number;
  market?: string;
  baseUsd?: number;
  quoteUsd?: number;
  // Seconds since the last good price was received
  ageSeconds?: number;
  freshSeconds: number;
  fallbackSeconds: number;
  // A price held back because it moved too far in one step (P6)
  held?: {
    rate: number;
    percent: number;
    // How long it has held so far, and has to
    seconds: number;
    holdSeconds: number;
  };
  operatorRate?: number;
  operatorRateUntil?: number;
  requests: {
    total: number;
    failed: number;
    failedInARow: number;
    lastSeconds?: number;
    lastError?: string;
  };
};

const errorText = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

// setTimeout takes at most 2^31 - 1 milliseconds
const TIMER_MAX_MS = 2_147_483_647;

export class MarketRateFeed {
  public readonly url: string;
  public readonly intervalMs: number;
  public readonly freshMs: number;
  public readonly fallbackMs: number;
  public readonly stampMs: number;
  public readonly maxStep: number;
  public readonly stepHoldMs: number;

  private last?: { price: MarketPrice; receivedAt: number };
  // A price too far from the last one, waiting to be accepted (P6)
  private held?: {
    reference: number;
    since: number;
    answers: number;
    rate: number;
  };
  // The rate the pair was last given
  private applied?: number;

  private polling = false;
  private loggedState?: string;
  private requests: MarketRateStatus['requests'] = {
    total: 0,
    failed: 0,
    failedInARow: 0,
  };

  private timer?: NodeJS.Timeout;
  private operatorTimer?: NodeJS.Timeout;

  constructor(
    private readonly config: MarketRateConfig,
    private readonly getJson: (url: string) => Promise<unknown>,
    private readonly onRate: (rate: number) => void,
    private readonly now: () => number = Date.now,
    private readonly log: (message: string) => void = () => {},
    // The time until which no request is made (a test of the pause)
    private readonly pausedUntil: () => number | undefined = () => undefined,
  ) {
    const seconds = (
      key: keyof typeof marketRateDefaults,
      value: number | undefined,
    ): number => {
      const chosen = value ?? marketRateDefaults[key];
      if (!Number.isFinite(chosen) || chosen <= 0) {
        throw new MarketRateError(`rates.market.${key} must be above zero`);
      }
      return chosen * 1000;
    };

    this.url = config.url ?? XBT_LIVE_URL;
    this.intervalMs = seconds('intervalSeconds', config.intervalSeconds);
    this.freshMs = seconds('freshSeconds', config.freshSeconds);
    this.fallbackMs = seconds('fallbackSeconds', config.fallbackSeconds);
    this.stampMs = seconds('stampSeconds', config.stampSeconds);
    this.stepHoldMs = seconds('stepHoldSeconds', config.stepHoldSeconds);
    this.maxStep = config.maxStepPercent ?? marketRateDefaults.maxStepPercent;
    if (!Number.isFinite(this.maxStep) || this.maxStep <= 0) {
      throw new MarketRateError(
        'rates.market.maxStepPercent must be above zero',
      );
    }

    if (this.fallbackMs < this.freshMs) {
      throw new MarketRateError(
        'rates.market.fallbackSeconds must not be below freshSeconds',
      );
    }

    const operator = config.operatorRate;
    if (
      operator !== undefined &&
      (positive(operator.rate) === undefined ||
        positive(operator.until) === undefined)
    ) {
      throw new MarketRateError(
        'rates.market.operatorRate needs a rate above zero and an end time',
      );
    }
  }

  /** Asks once, then asks on every interval */
  public start = async (): Promise<void> => {
    await this.poll();

    this.timer = setInterval(() => {
      void this.poll();
    }, this.intervalMs);

    const operator = this.operator();
    if (operator !== undefined) {
      const wait = operator.until - this.now() + 50;
      if (wait <= TIMER_MAX_MS) {
        this.operatorTimer = setTimeout(() => this.apply(), wait);
      }
    }
  };

  public stop = (): void => {
    clearInterval(this.timer);
    clearTimeout(this.operatorTimer);
  };

  /** One request. Never throws: a failure is counted and shows in the state */
  public poll = async (): Promise<void> => {
    // A slow request is not overtaken by the next one
    if (this.polling) {
      return;
    }
    this.polling = true;

    const started = this.now();
    this.requests.total++;

    try {
      const until = this.pausedUntil();
      // A time further off than a test can ask for is not a pause
      if (
        until !== undefined &&
        until > started &&
        until - started <= PAUSE_MAX_MS
      ) {
        throw new MarketRateError(
          `price requests are paused for a test until ${new Date(until).toISOString().slice(11, 16)} UTC`,
        );
      }

      const price = parseXbtLive(
        await this.getJson(this.url),
        this.now(),
        this.stampMs,
      );
      this.receive(price);
      this.requests.failedInARow = 0;
      this.requests.lastError = undefined;
    } catch (error) {
      this.requests.failed++;
      this.requests.failedInARow++;
      this.requests.lastError = errorText(error);
    } finally {
      this.requests.lastSeconds = (this.now() - started) / 1000;
      this.polling = false;
    }

    this.apply();
  };

  /** Takes a good price, or holds it back when it moved too far (P6) */
  private receive = (price: MarketPrice): void => {
    const receivedAt = this.now();
    const accepted = this.last?.price.rate;

    if (
      accepted === undefined ||
      stepPercent(accepted, price.rate) <= this.maxStep
    ) {
      if (this.held !== undefined) {
        this.log(
          `The market price is back within ${this.maxStep}% of the last one (${price.rate} SHA-256 per BTC); new swaps go on`,
        );
      }
      this.held = undefined;
      this.last = { price, receivedAt };
      return;
    }

    const held = this.held;
    if (
      held === undefined ||
      stepPercent(held.reference, price.rate) > this.maxStep
    ) {
      this.held = {
        reference: price.rate,
        since: receivedAt,
        answers: 1,
        rate: price.rate,
      };
      this.log(
        `The market price moved ${stepPercent(accepted, price.rate).toFixed(1)}% in one step, from ${accepted} to ${price.rate} SHA-256 per BTC (limit ${this.maxStep}%); new swaps wait until it has held for ${this.stepHoldMs / 1000} seconds`,
      );
      return;
    }

    held.answers++;
    held.rate = price.rate;
    if (
      held.answers >= STEP_HOLD_ANSWERS &&
      receivedAt - held.since >= this.stepHoldMs
    ) {
      this.log(
        `The new market price has held for ${Math.round((receivedAt - held.since) / 1000)} seconds and is accepted: ${price.rate} SHA-256 per BTC`,
      );
      this.held = undefined;
      this.last = { price, receivedAt };
    }
  };

  /** Gives the pair the rate in force, when it changed */
  public apply = (): void => {
    const rate = this.rateInForce();
    if (rate !== undefined && rate !== this.applied) {
      this.onRate(rate);
      this.applied = rate;
    }

    this.logState();
  };

  public state = (): MarketRateState => {
    if (this.last === undefined) {
      return 'none';
    }

    const age = this.now() - this.last.receivedAt;
    if (age <= this.freshMs) {
      return 'fresh';
    }
    return age <= this.fallbackMs ? 'fallback' : 'stale';
  };

  /** Why new swaps are turned down, or undefined when they are made */
  public reason = (): string | undefined => {
    const operator = this.operator();
    if (operator !== undefined) {
      return this.applied === operator.rate
        ? undefined
        : 'New swaps wait a moment: the rate is being set';
    }

    const failure =
      this.requests.lastError === undefined
        ? ''
        : ` (${this.requests.lastError})`;

    if (this.held !== undefined) {
      return `New swaps wait: the market price from ${XBT_LIVE_NAME} moved ${this.heldPercent()}% in one step (limit ${this.maxStep}%) and has to hold for ${this.stepHoldMs / 1000} seconds first${failure}; swaps already made carry on`;
    }

    switch (this.state()) {
      case 'none':
        return `New swaps wait for a market price: ${XBT_LIVE_NAME} has not answered yet${failure}`;

      case 'stale':
        return `New swaps are paused: the last market price from ${XBT_LIVE_NAME} is ${this.ageText()} old${failure}; swaps already made carry on`;

      default:
        return this.applied === this.last!.price.rate
          ? undefined
          : 'New swaps wait a moment: the rate is being updated';
    }
  };

  public status = (): MarketRateStatus => {
    const operator = this.operator();
    const reason = this.reason();
    const price = this.last?.price;

    return {
      mode: operator !== undefined ? 'operator' : 'market',
      pair: this.config.pair,
      source: XBT_LIVE_NAME,
      sourceUrl: `https://${XBT_LIVE_NAME}/`,
      state: this.state(),
      newSwaps: reason === undefined,
      reason,
      rate: this.applied,
      marketRate: price?.rate,
      market: price?.market,
      baseUsd: price?.baseUsd,
      quoteUsd: price?.quoteUsd,
      ageSeconds:
        this.last === undefined
          ? undefined
          : Math.max(0, Math.round((this.now() - this.last.receivedAt) / 1000)),
      freshSeconds: this.freshMs / 1000,
      fallbackSeconds: this.fallbackMs / 1000,
      held:
        this.held === undefined
          ? undefined
          : {
              rate: this.held.rate,
              percent: this.heldPercent(),
              seconds: Math.max(
                0,
                Math.round((this.now() - this.held.since) / 1000),
              ),
              holdSeconds: this.stepHoldMs / 1000,
            },
      operatorRate: operator?.rate,
      operatorRateUntil: operator?.until,
      requests: { ...this.requests },
    };
  };

  /** The operator's rate while its time has not run out */
  public operator = (): OperatorRate | undefined => {
    const operator = this.config.operatorRate;
    return operator !== undefined && this.now() < operator.until
      ? operator
      : undefined;
  };

  private rateInForce = (): number | undefined => {
    const operator = this.operator();
    if (operator !== undefined) {
      return operator.rate;
    }

    const state = this.state();
    return state === 'fresh' || state === 'fallback'
      ? this.last!.price.rate
      : undefined;
  };

  private heldPercent = (): number =>
    Math.round(stepPercent(this.last!.price.rate, this.held!.rate) * 10) / 10;

  private ageText = (): string => {
    const seconds = Math.round((this.now() - this.last!.receivedAt) / 1000);
    return seconds < 120
      ? `${seconds} seconds`
      : `${Math.round(seconds / 60)} minutes`;
  };

  // One line when the state changes, not one per request
  private logState = (): void => {
    const operator = this.operator();
    const state = this.state();
    const key = `${operator !== undefined ? 'operator' : 'market'}:${state}`;
    if (key === this.loggedState) {
      return;
    }
    this.loggedState = key;

    const failure =
      this.requests.lastError === undefined
        ? ''
        : `: ${this.requests.lastError}`;
    const market =
      this.last === undefined
        ? ''
        : ` (${this.last.price.rate} SHA-256 per BTC${this.last.price.market !== undefined ? `, ${this.last.price.market}` : ''})`;

    if (operator !== undefined) {
      this.log(
        `Operator rate ${operator.rate} in force until ${new Date(operator.until).toISOString()}; market price ${state}${market}`,
      );
      return;
    }

    switch (state) {
      case 'fresh':
        this.log(`Market rate from ${XBT_LIVE_NAME} is fresh${market}`);
        break;

      case 'fallback':
        this.log(
          `No good answer from ${XBT_LIVE_NAME}${failure}; the last price stays in use until it is ${this.fallbackMs / 1000} seconds old${market}`,
        );
        break;

      default:
        this.log(this.reason() ?? `Market price ${state}`);
        break;
    }
  };
}
