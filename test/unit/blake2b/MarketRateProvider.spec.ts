import Logger from '../../../lib/Logger';
import {
  checkSwapsAllowed,
  setPriceGate,
  swapsTurnedDownReason,
} from '../../../lib/blake2b/MainnetLock';
import type { MarketRateConfig } from '../../../lib/blake2b/MarketRate';
import { CurrencyType, SwapVersion } from '../../../lib/consts/Enums';
import type { PairConfig } from '../../../lib/consts/Types';
import RoutingFee from '../../../lib/lightning/RoutingFee';
import RateProvider from '../../../lib/rates/RateProvider';
import type WalletManager from '../../../lib/wallet/WalletManager';

// D69 to D74: the provider's pair follows the market feed
describe('RateProvider with a market rate', () => {
  const market: MarketRateConfig = {
    pair: 'BTC/SHA256',
    torSocks: '10.0.3.1:9050',
  };

  const pairConfig = (overrides: Partial<PairConfig> = {}): PairConfig =>
    ({
      base: 'BTC',
      quote: 'SHA256',
      fee: 0.5,
      swapInFee: 0.5,
      minSwapAmount: 50_000,
      maxSwapAmount: 1_500_000,
      swapTypes: ['chain'],
      ...overrides,
    }) as PairConfig;

  const widget = (price = 132.18, btcUsd = 48408.925) => ({
    price,
    btcUsd,
    xbtPerBtc: price / btcUsd,
    source: 'NonKYC XBT/USDT',
    updated: Date.now(),
  });

  const providers: RateProvider[] = [];

  // The fee provider and the per-version providers are stand-ins: this is
  // about what the market feed tells them, not about what they do with it
  const create = (
    fetchPrice?: (url: string) => Promise<unknown>,
    // null: no market feed at all
    config: MarketRateConfig | null = market,
  ) => {
    const provider = new RateProvider(
      Logger.disabledLogger,
      60,
      undefined,
      new Map<string, any>([
        ['BTC', { symbol: 'BTC', type: CurrencyType.BitcoinLike, limits: {} }],
        [
          'SHA256',
          { symbol: 'SHA256', type: CurrencyType.BitcoinLike, limits: {} },
        ],
      ]),
      {} as WalletManager,
      new RoutingFee(Logger.disabledLogger),
      jest.fn(),
      config ?? undefined,
      fetchPrice,
    );

    const standIn = () => ({
      setHardcodedPair: jest.fn(),
      updateHardcodedPair: jest.fn(),
    });
    const open = provider as unknown as {
      providers: Record<number, ReturnType<typeof standIn>>;
      feeProvider: { updateMinerFees: jest.Mock };
    };
    open.providers = {
      [SwapVersion.Taproot]: standIn(),
      [SwapVersion.Legacy]: standIn(),
    };
    open.feeProvider.updateMinerFees = jest.fn();

    providers.push(provider);
    return provider;
  };

  afterEach(() => {
    providers.forEach((provider) => provider.disconnect());
    providers.length = 0;
    setPriceGate(undefined);
  });

  test('gives the pair the market rate the way a configured rate is set', async () => {
    const asked: string[] = [];
    const provider = create(async (url) => {
      asked.push(url);
      return widget();
    });
    const pair = pairConfig();

    await provider.init([pair]);

    expect(asked).toEqual(['https://xbt.live/api/widget']);
    expect(pair.rate).toEqual(132.18 / 48408.925);

    for (const version of [SwapVersion.Taproot, SwapVersion.Legacy]) {
      const versioned = provider.providers[version];
      expect(versioned.setHardcodedPair).toHaveBeenCalledTimes(1);
      expect(versioned.setHardcodedPair).toHaveBeenCalledWith(
        expect.objectContaining({
          base: 'BTC',
          quote: 'SHA256',
          rate: 132.18 / 48408.925,
        }),
        expect.anything(),
      );
      expect(versioned.updateHardcodedPair).toHaveBeenCalledWith(
        'BTC/SHA256',
        expect.anything(),
      );
    }

    expect(swapsTurnedDownReason()).toBeUndefined();
    expect(() => checkSwapsAllowed()).not.toThrow();
    expect(provider.marketRateStatus()).toMatchObject({
      mode: 'market',
      pair: 'BTC/SHA256',
      state: 'fresh',
      newSwaps: true,
      rate: 132.18 / 48408.925,
      market: 'NonKYC XBT/USDT',
    });
    expect(provider.operatorRate('BTC/SHA256')).toBeUndefined();
  });

  test('sets no pair and turns swaps down while there is no price', async () => {
    const provider = create(async () => {
      throw new Error('Tor could not connect: host unreachable');
    });
    const pair = pairConfig();

    await provider.init([pair]);

    expect(pair.rate).toBeUndefined();
    expect(
      provider.providers[SwapVersion.Taproot].setHardcodedPair,
    ).not.toHaveBeenCalled();
    expect(swapsTurnedDownReason()).toMatch(
      /New swaps wait for a market price: xbt.live has not answered yet \(Tor could not connect: host unreachable\)/,
    );
    expect(() => checkSwapsAllowed()).toThrow(/has not answered yet/);
    expect(provider.marketRateStatus()).toMatchObject({
      mode: 'market',
      state: 'none',
      newSwaps: false,
    });
  });

  test('D74: without a Tor proxy it starts, asks nobody and makes no swap', async () => {
    // No stand-in for the request here: the real one is chosen
    const provider = create(undefined, { pair: 'BTC/SHA256' });
    const pair = pairConfig();

    await provider.init([pair]);

    expect(pair.rate).toBeUndefined();
    expect(swapsTurnedDownReason()).toMatch(
      /xbt.live has not answered yet \(this server has no Tor proxy to ask through\)/,
    );
    expect(() => checkSwapsAllowed()).toThrow(/no Tor proxy/);
  });

  test('D73: the operator rate is on the pair while it lasts', async () => {
    const provider = create(async () => widget(), {
      ...market,
      operatorRate: { rate: 1.25, until: Date.now() + 3_600_000 },
    });
    const pair = pairConfig();

    await provider.init([pair]);

    expect(pair.rate).toEqual(1.25);
    expect(provider.operatorRate('BTC/SHA256')).toEqual(1.25);
    expect(provider.operatorRate('BTC/BTC')).toBeUndefined();
    expect(provider.marketRateStatus()).toMatchObject({
      mode: 'operator',
      rate: 1.25,
      marketRate: 132.18 / 48408.925,
      newSwaps: true,
    });
    expect(swapsTurnedDownReason()).toBeUndefined();
  });

  test('refuses to start when the pair also has a rate of its own', async () => {
    const provider = create(async () => widget());

    await expect(provider.init([pairConfig({ rate: 1 })])).rejects.toThrow(
      'rates.market names the pair BTC/SHA256, which has to be configured without a rate of its own',
    );
  });

  test('refuses to start when the pair is not configured', async () => {
    const provider = create(async () => widget(), {
      ...market,
      pair: 'BTC/OTHER',
    });

    await expect(provider.init([pairConfig({ rate: 1 })])).rejects.toThrow(
      /rates.market names the pair BTC\/OTHER/,
    );
  });

  test('a configured rate without a market feed stays as it was', async () => {
    const provider = create(undefined, null);
    const pair = pairConfig({ rate: 1.25 });

    await provider.init([pair]);

    expect(pair.rate).toEqual(1.25);
    expect(
      provider.providers[SwapVersion.Taproot].setHardcodedPair,
    ).toHaveBeenCalledTimes(1);
    expect(provider.marketRateStatus()).toEqual({ mode: 'fixed' });
    expect(swapsTurnedDownReason()).toBeUndefined();
  });
});
