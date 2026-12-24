import fs from 'fs';
import type { MinSwapSizeMultipliersConfig } from '../Config';
import type Logger from '../Logger';
import {
  getPairId,
  getSendingReceivingCurrency,
  minutesToMilliseconds,
  objectMap,
  splitPairId,
  stringify,
} from '../Utils';
import { setPriceGate } from '../blake2b/MainnetLock';
import {
  type MarketRateConfig,
  MarketRateFeed,
  type MarketRateStatus,
  marketRateDefaults,
  readPauseFile,
} from '../blake2b/MarketRate';
import { setOpenLockupCap } from '../blake2b/OpenLockups';
import { parseSocks, torGetJson } from '../blake2b/TorHttp';
import ArkClient from '../chain/ArkClient';
import {
  CurrencyType,
  SwapType,
  SwapVersion,
  stringToSwapType,
  swapTypeToPrettyString,
  swapTypeToString,
} from '../consts/Enums';
import type { PairConfig } from '../consts/Types';
import type Swap from '../db/models/Swap';
import type { ChainSwapInfo } from '../db/repositories/ChainSwapRepository';
import type RoutingFee from '../lightning/RoutingFee';
import type { Currency } from '../wallet/WalletManager';
import type WalletManager from '../wallet/WalletManager';
import { networks } from '../wallet/ethereum/EvmNetworks';
import Errors from './Errors';
import FeeProvider from './FeeProvider';
import RateCalculator from './RateCalculator';
import DataAggregator from './data/DataAggregator';
import type { MinSwapSizeMultipliers } from './providers/RateProviderBase';
import type RateProviderBase from './providers/RateProviderBase';
import RateProviderLegacy from './providers/RateProviderLegacy';
import RateProviderTaproot from './providers/RateProviderTaproot';

class RateProvider {
  private static minLimitMultipliersDefaults: MinSwapSizeMultipliers = {
    [SwapType.Submarine]: 6,
    [SwapType.ReverseSubmarine]: 6,
    [SwapType.Chain]: 6,
  };

  public readonly feeProvider: FeeProvider;

  public readonly providers: {
    [SwapVersion.Taproot]: RateProviderTaproot;
    [SwapVersion.Legacy]: RateProviderLegacy;
  };

  public readonly dataAggregator = new DataAggregator();
  public readonly rateCalculator = new RateCalculator(this.dataAggregator);

  // A list of all pairs that are specified in the config
  private readonly configPairs = new Set<string>();

  // A map of all pairs with hardcoded rates
  private readonly hardcodedPairs = new Set<string>();

  private readonly zeroConfAmounts = new Map<string, number>();
  private readonly swapTypes = new Map<string, SwapType[]>();
  private readonly pairConfigs = new Map<string, PairConfig>();

  private timer!: any;

  // SwapSha D69: the feed of the pair whose rate follows the market
  private marketRate?: MarketRateFeed;

  constructor(
    private readonly logger: Logger,
    private readonly rateUpdateInterval: number,
    minSwapSizeMultipliersConfig: MinSwapSizeMultipliersConfig | undefined,
    private readonly currencies: Map<string, Currency>,
    private readonly walletManager: WalletManager,
    private readonly routingFee: RoutingFee,
    getFeeEstimation: (symbol: string) => Promise<Map<string, number>>,
    private readonly marketRateConfig?: MarketRateConfig,
    // For tests: how the market price is fetched, in place of Tor
    private readonly marketRateFetch?: (url: string) => Promise<unknown>,
  ) {
    this.feeProvider = new FeeProvider(
      this.logger,
      walletManager,
      this.dataAggregator,
      getFeeEstimation,
    );
    this.parseCurrencies(Array.from(currencies.values()));

    const minSwapSizeMultipliers = RateProvider.parseMinSwapSizeMultipliers(
      minSwapSizeMultipliersConfig,
    );
    this.logger.debug(
      `Using minimal swap size limit multipliers: ${stringify(
        objectMap(minSwapSizeMultipliers, (type, val) => [
          swapTypeToPrettyString(Number(type)).toLowerCase(),
          val,
        ]),
      )}`,
    );

    this.providers = {
      [SwapVersion.Taproot]: new RateProviderTaproot(
        this.currencies,
        this.feeProvider,
        minSwapSizeMultipliers,
        this.pairConfigs,
        this.zeroConfAmounts,
        this.routingFee,
      ),
      [SwapVersion.Legacy]: new RateProviderLegacy(
        this.currencies,
        this.feeProvider,
        minSwapSizeMultipliers,
        this.pairConfigs,
        this.zeroConfAmounts,
      ),
    };
  }

  public init = async (pairs: PairConfig[]): Promise<void> => {
    pairs.forEach((pair) => {
      this.pairConfigs.set(getPairId(pair), pair);
      // Review finding G (Dec 23): unclaimed lockups held at once may not
      // pass the operator's largest chain swap
      setOpenLockupCap(
        getPairId(pair),
        pair.chainSwap?.maxSwapAmount || pair.maxSwapAmount,
      );
    });

    let marketPair: PairConfig | undefined;

    await this.updateMinerFees();

    for (const pair of pairs) {
      const id = getPairId(pair);
      this.configPairs.add(id);
      this.swapTypes.set(id, this.parseSwapTypes(pair));

      if (pair.maxSwapAmount === undefined) {
        throw Errors.CONFIGURATION_INCOMPLETE(id, 'maxSwapAmount');
      }

      if (pair.minSwapAmount === undefined) {
        throw Errors.CONFIGURATION_INCOMPLETE(id, 'minSwapAmount');
      }

      // If a pair has a hardcoded rate the rate doesn't have to be queried from the exchanges
      if (pair.rate) {
        this.logger.debug(
          `Setting hardcoded rate for pair ${id}: ${pair.rate}`,
        );

        this.hardcodedPairs.add(id);
        this.forProviders((provider) =>
          provider.setHardcodedPair(pair, this.swapTypes.get(id)!),
        );
      } else if (this.marketRateConfig?.pair === id) {
        // SwapSha D69: the pair is set once the market feed has a rate
        marketPair = pair;
      } else {
        this.dataAggregator.registerPair(pair.base, pair.quote);

        // TODO: find way to get <chain fee asset>/<token> rate without having to hardcode it here
        const checkAndRegisterToken = (symbol: string) => {
          if (this.currencies.get(symbol)!.type !== CurrencyType.ERC20) {
            return;
          }

          const chainFeeSymbol = this.walletManager.ethereumManagers.find(
            (manager) => manager.hasSymbol(symbol),
          )!.networkDetails.symbol;
          this.dataAggregator.registerPair(chainFeeSymbol, symbol);
        };

        checkAndRegisterToken(pair.base);
        checkAndRegisterToken(pair.quote);
      }

      const registerEvmTokenPair = (symbol: string) => {
        if (this.currencies.get(symbol)!.type !== CurrencyType.ERC20) {
          return;
        }

        const manager = this.walletManager.ethereumManagers.find((manager) =>
          manager.hasSymbol(symbol),
        )!;
        if (
          manager.networkDetails.identifier !== networks.Rootstock.identifier
        ) {
          this.dataAggregator.registerPair(
            symbol,
            manager.networkDetails.symbol,
          );
        }
      };

      registerEvmTokenPair(pair.base);
      registerEvmTokenPair(pair.quote);
    }

    if (this.dataAggregator.pairs.size > 0) {
      this.logger.debug(
        `Prepared data for requests to exchanges: \n  - ${Array.from(
          this.dataAggregator.pairs.values(),
        ).join('\n  - ')}`,
      );
    }

    await this.updateRates();

    if (this.marketRateConfig !== undefined) {
      if (marketPair === undefined) {
        // Fails closed: a pair with a fixed rate in the config would
        // silently not follow the market
        throw new Error(
          `rates.market names the pair ${this.marketRateConfig.pair}, which has to be configured without a rate of its own`,
        );
      }

      await this.startMarketRate(this.marketRateConfig, marketPair);
    }

    this.logger.debug(
      `Updating rates every ${this.rateUpdateInterval} minutes`,
    );

    this.timer = setInterval(async () => {
      await this.updateRates();
    }, minutesToMilliseconds(this.rateUpdateInterval));
  };

  public disconnect = (): void => {
    clearInterval(this.timer);

    if (this.marketRate !== undefined) {
      this.marketRate.stop();
      setPriceGate(undefined);
    }
  };

  /**
   * SwapSha D69 to D74: where the rate comes from and whether there is a
   * price to make swaps at; `fixed` for a rate written in the config
   */
  public marketRateStatus = (): MarketRateStatus | { mode: 'fixed' } =>
    this.marketRate?.status() ?? { mode: 'fixed' };

  /** The operator's hand-set rate while it is in force (D73) */
  public operatorRate = (pairId: string): number | undefined =>
    this.marketRateConfig?.pair === pairId
      ? this.marketRate?.operator()?.rate
      : undefined;

  /**
   * SwapSha D69: the pair gets each new rate the same way a rate written in
   * the config is set, the path every mainnet swap so far has taken. The
   * pair hash changes with the rate, so a request built on the old one is
   * turned down and the client asks again.
   */
  private startMarketRate = async (
    config: MarketRateConfig,
    pair: PairConfig,
  ): Promise<void> => {
    const id = getPairId(pair);

    let fetchPrice = this.marketRateFetch;
    if (fetchPrice === undefined) {
      if (config.torSocks === undefined || config.torSocks === '') {
        // D74: through Tor only. Without a proxy there is no price and no
        // new swap, but the backend still starts: swaps already made need it
        this.logger.warn(
          `No Tor proxy is configured, so ${id} gets no market price and new swaps are turned down`,
        );
        fetchPrice = () =>
          Promise.reject(
            new Error('this server has no Tor proxy to ask through'),
          );
      } else {
        const proxy = parseSocks(config.torSocks);
        const timeoutMs =
          (config.timeoutSeconds ?? marketRateDefaults.timeoutSeconds) * 1000;
        fetchPrice = (url) => torGetJson(url, proxy, timeoutMs);
      }
    }

    const pauseFile = config.pauseFile;

    this.marketRate = new MarketRateFeed(
      config,
      fetchPrice,
      (rate) => {
        pair.rate = rate;
        this.hardcodedPairs.add(id);

        const swapTypes = this.swapTypes.get(id)!;
        this.forProviders((provider) =>
          provider.setHardcodedPair(pair, swapTypes),
        );
        this.forProviders((provider) =>
          provider.updateHardcodedPair(id, swapTypes),
        );

        this.logger.silly(`Rate of ${id} is now ${rate}`);
      },
      Date.now,
      (message) => this.logger.info(message),
      () => readPauseFile(pauseFile, (path) => fs.readFileSync(path, 'utf8')),
    );
    setPriceGate(() => this.marketRate?.reason());

    this.logger.info(
      `The rate of ${id} follows ${this.marketRate.url}, asked through Tor every ${this.marketRate.intervalMs / 1000} seconds`,
    );
    await this.marketRate.start();
  };

  /**
   * Returns whether 0-conf should be accepted for a specific amount on a specified chain
   */
  public acceptZeroConf = (chainCurrency: string, amount: number): boolean => {
    // We always accept 0-conf for ARK
    if (chainCurrency === ArkClient.symbol) {
      return true;
    }

    const limits = this.zeroConfAmounts.get(chainCurrency);

    if (limits) {
      return amount <= limits;
    } else {
      return false;
    }
  };

  public isBatchOnly = (swap: Swap | ChainSwapInfo): boolean => {
    if (
      swap.type !== SwapType.Submarine ||
      swap.version === SwapVersion.Legacy
    ) {
      return false;
    }

    const { base, quote } = splitPairId(swap.pair);
    const { sending, receiving } = getSendingReceivingCurrency(
      base,
      quote,
      swap.orderSide,
    );

    const pairConfig = this.providers[SwapVersion.Taproot]
      .getSubmarinePairs()
      .get(receiving)
      ?.get(sending);
    if (pairConfig === undefined) {
      return false;
    }

    return (swap as Swap).invoiceAmount! < pairConfig.limits.minimal;
  };

  public has = (pairId: string) => this.configPairs.has(pairId);

  public setZeroConfAmount = async (symbol: string, amount: number) => {
    this.zeroConfAmounts.set(symbol, amount);
    await this.updateRates();
  };

  private static parseMinSwapSizeMultipliers = (
    config?: MinSwapSizeMultipliersConfig,
  ): MinSwapSizeMultipliers => {
    if (config === undefined) {
      return RateProvider.minLimitMultipliersDefaults;
    }

    return {
      [SwapType.Submarine]:
        config.submarine ||
        RateProvider.minLimitMultipliersDefaults[SwapType.Submarine],
      [SwapType.ReverseSubmarine]:
        config.reverse ||
        RateProvider.minLimitMultipliersDefaults[SwapType.ReverseSubmarine],
      [SwapType.Chain]:
        config.chain ||
        RateProvider.minLimitMultipliersDefaults[SwapType.Chain],
    };
  };

  private updateRates = async () => {
    // The fees for the ERC20 tokens depend on the rates
    // Updating rates and fees at the same time would result in a race condition
    // that could leave the fee estimations for the ERC20 tokens outdated or even
    // "null" on the very first run of this function
    const updatedRates = await this.dataAggregator.fetchPairs();

    await this.updateMinerFees();

    for (const [pairId, rate] of updatedRates) {
      // Filter pairs that are fetched (for example to calculate gas fees for a BTC/<token> pair)
      // but not specified in the config
      if (!this.configPairs.has(pairId)) {
        continue;
      }

      // If the rate returned is "undefined" or "NaN" that means that all requests to the APIs of the exchanges
      // failed and that the pairs and limits don't have to be updated
      if (rate && !isNaN(rate)) {
        this.forProviders((provider) =>
          provider.updatePair(pairId, rate, this.swapTypes.get(pairId)!),
        );
      } else {
        this.logger.warn(`Could not fetch rates of ${pairId}`);
      }
    }

    // Update the miner fees of the pairs with a hardcoded rate
    this.hardcodedPairs.forEach((pairId) =>
      this.forProviders((provider) =>
        provider.updateHardcodedPair(pairId, this.swapTypes.get(pairId)!),
      ),
    );

    this.logger.silly('Updated rates');
  };

  private parseCurrencies = (currencies: Currency[]) => {
    for (const currency of currencies) {
      if (currency.limits.maxZeroConfAmount === undefined) {
        this.logger.warn(
          `Maximal 0-conf amount not set for ${currency.symbol}`,
        );
      }

      // Set the maximal 0-conf amount to 0 if it wasn't set explicitly
      this.zeroConfAmounts.set(
        currency.symbol,
        currency.limits.maxZeroConfAmount || 0,
      );
    }
  };

  private updateMinerFees = async () => {
    await Promise.all(
      Array.from(this.currencies.keys()).map((currency) =>
        this.feeProvider.updateMinerFees(currency),
      ),
    );
  };

  private parseSwapTypes = (config: PairConfig) => {
    if (config.swapTypes === undefined) {
      const allTypes = Object.keys(SwapType)
        .filter((s) => !isNaN(Number(s)))
        .map((s) => Number(s)) as SwapType[];

      this.logger.warn(
        `No swap types configured for ${getPairId(config)}; enabling all: ${allTypes.map(swapTypeToPrettyString).join(', ')}`,
      );
      return allTypes;
    }

    const types = config.swapTypes.map(stringToSwapType);
    this.logger.debug(
      `Enabling swap types for ${getPairId(config)}: ${types.map(swapTypeToString).join(', ')}`,
    );
    return types;
  };

  private forProviders = (fn: (provider: RateProviderBase<any>) => void) =>
    Object.values(this.providers).forEach(fn);
}

export default RateProvider;
