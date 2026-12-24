import Tracing from './Tracing';
import { Networks as LiquidNetworks } from 'boltz-core/liquid';
import fs from 'node:fs';
import path from 'node:path';
import type { Arguments } from 'yargs';
import type { ConfigType, TokenConfig } from './Config';
import Config from './Config';
import { setup } from './Core';
import { registerExitHandler } from './ExitHandler';
import Logger from './Logger';
import Profiling from './Profiling';
import Prometheus from './Prometheus';
import { formatError, getVersion } from './Utils';
import VersionCheck from './VersionCheck';
import Api from './api/Api';
import {
  advanceKeyIndexes,
  findLostLockups as findLostRestoreLockups,
} from './blake2b/BackupRestore';
import {
  blake2bForkHeight,
  networkKind,
  verifyChainIdentity,
} from './blake2b/ChainIdentity';
import { setPaceBounds } from './blake2b/ChainPace';
import { verifyLightningIdentity } from './blake2b/LightningIdentity';
import {
  setMainnetLock,
  setOperatorPause,
  swapsTurnedDownReason,
} from './blake2b/MainnetLock';
import type { WalletRecovery } from './blake2b/NodeWallets';
import {
  bip32VersionsFor,
  describeRecovery,
  directSeedWalletNode,
  ensureSeedWallet,
  recoverSeedWallet,
} from './blake2b/NodeWallets';
import {
  DEFAULT_CONFLICT_DEPTH,
  MAINNET_CONFLICT_DEPTH,
  setConflictDepth,
  setVerdictFile,
  verifyProviderCoins,
} from './blake2b/ProviderCoins';
import { setSeenFile } from './blake2b/PrunedHistory';
import { isReplayPair, setReplayForkHeight } from './blake2b/ReplayGuard';
import { adoptRescues } from './blake2b/RescueRecords';
import { RESTART_GRACE_MS } from './blake2b/RestartedSwaps';
import { setSighashMode } from './blake2b/SighashMode';
import { watchWalk } from './blake2b/WalkProgress';
import ArkClient from './chain/ArkClient';
import ChainClient, { type IChainClient } from './chain/ChainClient';
import ElementsClient from './chain/ElementsClient';
import { resolveBitcoinNetwork } from './consts/BitcoinNetworks';
import { CurrencyType } from './consts/Enums';
import type { BlockchainInfo, NetworkInfo } from './consts/Types';
import Database from './db/Database';
import Redis from './db/Redis';
import type ChainTip from './db/models/ChainTip';
import ChainTipRepository from './db/repositories/ChainTipRepository';
import KeyRepository from './db/repositories/KeyRepository';
import KnownTransactionRepository from './db/repositories/KnownTransactionRepository';
import ReferralRepository from './db/repositories/ReferralRepository';
import GrpcServer from './grpc/GrpcServer';
import GrpcService from './grpc/GrpcService';
import JwtSigner from './grpc/JwtSigner';
import type { LightningClient } from './lightning/LightningClient';
import LndClient from './lightning/LndClient';
import RoutingFee from './lightning/RoutingFee';
import ClnClient from './lightning/cln/ClnClient';
import EmailNotifier from './notifications/EmailNotifier';
import NotificationClient from './notifications/NotificationClient';
import NotificationProvider from './notifications/NotificationProvider';
import Service from './service/Service';
import TimeoutDeltaProvider from './service/TimeoutDeltaProvider';
import Sidecar from './sidecar/Sidecar';
import NodeSwitch from './swap/NodeSwitch';
import OverpaymentProtector from './swap/OverpaymentProtector';
import type { Currency } from './wallet/WalletManager';
import WalletManager from './wallet/WalletManager';
import EthereumManager from './wallet/ethereum/EthereumManager';
import type { NetworkDetails } from './wallet/ethereum/EvmNetworks';
import { networks } from './wallet/ethereum/EvmNetworks';

class Boltz {
  private readonly logger: Logger;
  private readonly config: ConfigType;

  private readonly service!: Service;
  private readonly walletManager: WalletManager;

  private readonly currencies: Map<string, Currency>;

  private readonly db: Database;
  private readonly redis?: Redis;

  private readonly notifications?: NotificationProvider;
  private readonly emailNotifier?: EmailNotifier;

  private readonly api!: Api;
  private readonly grpcServer!: GrpcServer;
  private readonly prometheus: Prometheus;

  private readonly ethereumManagers: EthereumManager[];

  private readonly sidecar: Sidecar;
  private readonly routingFee: RoutingFee;

  constructor(config: Arguments<any>) {
    this.config = new Config().load(config);
    ReferralRepository.setConfiguredReferrals(this.config.referrals);
    this.logger = new Logger(
      this.config.loglevel,
      this.config.logpath,
      this.config.lokiEndpoint,
      this.config.network,
    );
    if (this.config.otlpEndpoint && this.config.network) {
      this.logger.debug('Enabling OpenTelemetry');
      Tracing.init(this.config.otlpEndpoint, this.config.network);
    } else {
      this.logger.warn(
        'Not enabling OpenTelemetry because it was not configured',
      );
    }

    if (this.config.profilingEndpoint && this.config.network) {
      this.logger.debug('Enabling profiling');
      Profiling.init(this.config.profilingEndpoint, this.config.network);
    } else {
      this.logger.warn('Not enabling profiling because it was not configured');
    }

    this.logger.info(
      `Starting Boltz ${getVersion()} (Node.js ${process.version}; NODE_ENV=${process.env.NODE_ENV})`,
    );

    this.db = new Database(
      this.logger,
      this.config.dbpath,
      this.config.postgres,
      false,
    );

    if (this.config.cache !== undefined) {
      this.redis = new Redis(this.logger, this.config.cache);
    } else {
      this.logger.warn('Redis is not configured');
    }

    registerExitHandler(async () => {
      const t = (label: string, start: number) =>
        this.logger.debug(`Shutdown ${label}: ${Date.now() - start}ms`);
      let t0 = Date.now();

      await Promise.all(
        this.ethereumManagers.map((manager) => manager.destroy()),
      );
      t('evm', t0);
      t0 = Date.now();

      await this.grpcServer.close();
      t('grpc', t0);
      t0 = Date.now();

      await this.db.close();
      t('db', t0);
      t0 = Date.now();

      this.redis?.disconnect();
      t('redis', t0);
      t0 = Date.now();

      await Profiling.stop();
      t('profiling', t0);
      t0 = Date.now();

      await Tracing.stop();
      t('tracing', t0);
      t0 = Date.now();

      await this.logger.close();
    });

    process.on('unhandledRejection', (reason, promise) => {
      console.log(promise);
      this.logger.error(`Unhandled rejection: ${formatError(reason)}`);
    });

    process.on('uncaughtException', (error) => {
      this.logger.error(`Uncaught exception: ${formatError(error)}`);
    });

    process.on('exit', (code) => {
      Sidecar.stop().then();
      (code === 0 ? this.logger.debug : this.logger.error)(
        `Application shutting down with code: ${code}`,
      );
    });

    const overpaymentProtector = new OverpaymentProtector(
      this.logger,
      this.config.swap.overpayment,
    );

    this.ethereumManagers = [
      { network: networks.Ethereum, config: this.config.ethereum },
      { network: networks.Rootstock, config: this.config.rsk },
      { network: networks.Arbitrum, config: this.config.arbitrum },
    ]
      .map(({ network, config }) => {
        try {
          return new EthereumManager(
            this.logger,
            network,
            config!,
            overpaymentProtector,
          );
        } catch (error) {
          this.logger.warn(
            `Disabled ${network.name} integration because: ${formatError(error)}`,
          );
        }

        return undefined;
      })
      .filter((manager): manager is EthereumManager => manager !== undefined);

    this.sidecar = new Sidecar(
      this.logger,
      this.config.sidecar,
      this.config.datadir,
    );
    this.routingFee = new RoutingFee(this.logger, this.config.routing);

    this.currencies = this.parseCurrencies();

    // SwapSha D7, D37: on mainnet the startup checks run, new swaps do not
    const mainnetLock = setMainnetLock(this.config.currencies);
    if (mainnetLock !== undefined) {
      this.logger.warn(
        `${mainnetLock}. The startup checks still run against the nodes.`,
      );
    }

    // SwapSha A3c: the operator's pause turns down new swaps only
    const operatorPause = setOperatorPause(this.config.pauseNewSwaps === true);
    if (operatorPause !== undefined) {
      this.logger.warn(operatorPause);
    }

    const walletCurrencies = Array.from(this.currencies.values());

    const notificationClient = new NotificationClient(
      this.logger,
      this.sidecar,
    );

    this.walletManager = new WalletManager(
      this.logger,
      notificationClient,
      this.config.mnemonicpath,
      this.config.mnemonicpathEvm,
      walletCurrencies,
      this.ethereumManagers,
    );

    try {
      this.service = new Service(
        this.logger,
        notificationClient,
        this.config,
        this.walletManager,
        new NodeSwitch(this.logger, this.config.nodeSwitch),
        this.currencies,
        this.sidecar,
        this.config.swap,
        this.routingFee,
        overpaymentProtector,
      );

      if (notificationClient !== undefined) {
        this.notifications = new NotificationProvider(
          this.logger,
          this.sidecar,
          this.service,
          this.walletManager,
          this.config.notification,
          notificationClient,
          [this.config.liquid].concat(this.config.currencies),
          [
            ...(this.config.ethereum?.tokens ?? []),
            ...(this.config.arbitrum?.tokens ?? []),
            ...(this.config.rsk?.tokens ?? []),
          ],
        );
      } else {
        this.logger.warn(
          'Not enabling notifications because no client is available',
        );
      }

      this.api = new Api(
        this.logger,
        this.config.api,
        this.service,
        this.redis,
      );

      const jwtSigner = new JwtSigner(this.logger, this.config.grpc);
      this.grpcServer = new GrpcServer(
        this.logger,
        this.config.grpc,
        new GrpcService(this.logger, this.service, this.api, jwtSigner),
        jwtSigner,
      );

      this.prometheus = new Prometheus(
        this.logger,
        this.service,
        this.api,
        this.config.prometheus,
        this.config.pairs,
      );

      if (this.config.email?.enabled) {
        this.emailNotifier = new EmailNotifier(
          this.config.email,
          this.logger,
          this.service,
          this.walletManager,
          this.sidecar,
        );
      } else {
        this.logger.info('Email notifications disabled');
      }
    } catch (error) {
      this.logger.error(`Could not start Boltz: ${formatError(error)}`);
      Sidecar.stop().then();

      // eslint-disable-next-line n/no-process-exit
      process.exit(1);
    }
  }

  public start = async (): Promise<void> => {
    await setup();

    try {
      await this.db.migrate(this.currencies);
      await this.db.init();
      await this.redis?.connect();

      // The second reviewer's finding B: after a restore, before any key is used
      await advanceKeyIndexes(
        this.logger,
        this.config.datadir,
        this.config.restoredFromBackup,
        this.config.restoreKeyIndexMargin,
        KeyRepository.advanceHighestUsedIndex,
      );

      // SwapSha D40: the provider wallets on the nodes come from seed.dat.
      // Before the wallet manager, which reads their balances.
      await this.ensureSeedWallets();

      // The second reviewer's finding B: the wallets' sends the database lost
      await this.findLostLockups();

      // To initialize the key provider before starting the sidecar
      await this.walletManager.init(this.config.currencies);

      // D38 S1: transactions seen before a restart, loaded before the sidecar
      // reports new ones (a pruned node cannot look up a confirmed lockup)
      if (this.config.currencies.some((c) => c.blake2b === true)) {
        setSeenFile(path.join(this.config.datadir, 'blake2b-seen.jsonl'));
      }

      Sidecar.start(this.logger, this.config);
      await this.sidecar.connect(this.service.eventHandler, this.api.swapInfos);
      await this.sidecar.validateVersion();
      await this.sidecar.start();
      this.logger.info('Connected to sidecar');

      await this.prometheus.start();

      // Query the chain tips now to avoid them being updated after the chain clients are initialized
      const chainTips = await ChainTipRepository.getChainTips();

      // Connect chain clients, CLN, and ARK in parallel
      await Promise.all(
        Array.from(this.currencies.values()).flatMap((currency) => {
          const prms: Promise<void>[] = [];

          if (currency.chainClient) {
            prms.push(this.connectChainClient(currency.chainClient));
          }

          if (currency.clnClient) {
            prms.push(this.connectLightningClient(currency.clnClient));
          }

          if (currency.arkNode) {
            const chainClient = this.currencies.get('BTC')?.chainClient;
            if (chainClient === undefined) {
              throw new Error(
                'BTC chain client is required for ARK node connection',
              );
            }

            prms.push(this.connectArkNode(currency.arkNode, chainClient));
          }

          return prms;
        }),
      );

      // SwapSha (Blueprint 4.4, D26): provider wallets may only hold post-fork coins
      const blake2bCurrency = this.config.currencies.find(
        (c) => c.blake2b === true,
      );
      if (blake2bCurrency !== undefined) {
        const forkHeight = await blake2bForkHeight(
          this.currencies.get(blake2bCurrency.symbol)!
            .chainClient as ChainClient,
        );
        setReplayForkHeight(forkHeight);
        // D38 S3: unique verdicts survive restarts (pruned nodes)
        setVerdictFile(path.join(this.config.datadir, 'blake2b-verdicts.json'));
        // A split coin is trusted once its conflicting spend is this deep
        setConflictDepth(
          networkKind(blake2bCurrency.network) === 'mainnet'
            ? MAINNET_CONFLICT_DEPTH
            : DEFAULT_CONFLICT_DEPTH,
        );
        // Both sides: a coin that also exists on the other chain can be
        // spent there by replaying our transaction (D26).
        const symbols = this.config.currencies.map((c) => c.symbol);
        for (const currencyConfig of this.config.currencies) {
          if (forkHeight === undefined) {
            continue;
          }
          const client = this.currencies.get(
            currencyConfig.symbol,
          )?.chainClient;
          // Review finding L10: the other chain of the pair, not just any
          // other symbol
          const otherSymbol = symbols.find(
            (s) =>
              s !== currencyConfig.symbol &&
              isReplayPair(currencyConfig.symbol, s),
          );
          const other =
            otherSymbol === undefined
              ? undefined
              : this.currencies.get(otherSymbol)?.chainClient;
          if (client !== undefined && other !== undefined) {
            // Patch 0068: a progress line every 30 seconds while it walks
            const progress = watchWalk(
              (line) => this.logger.info(line),
              `D26 startup check of the ${currencyConfig.symbol} wallet`,
            );
            try {
              this.logger.info(
                await verifyProviderCoins(client, other, forkHeight, {
                  isBlake2b: currencyConfig.blake2b === true,
                  other,
                  onVisit: progress.onVisit,
                }),
              );
            } finally {
              progress.stop();
            }
          }
        }
      }

      // Create and connect LND clients in parallel
      const configuredLnds = this.config.currencies.flatMap(
        (currencyConfig) => {
          const currency = this.currencies.get(currencyConfig.symbol);
          if (!currency) {
            return [];
          }

          return (currencyConfig.lnds || []).map((lndConfig) => ({
            currency,
            symbol: currencyConfig.symbol,
            client: new LndClient(
              this.logger,
              currencyConfig.symbol,
              lndConfig,
              this.sidecar,
              this.routingFee,
            ),
          }));
        },
      );

      await Promise.all(
        configuredLnds.map(({ client }) => this.connectLightningClient(client)),
      );

      // Register in config order so "primary LND" selection stays deterministic.
      for (const { currency, symbol, client } of configuredLnds) {
        if (!client.isConnected()) {
          this.logger.warn(`Skipping LND for ${symbol} - connection failed`);
          client.disconnect();
          continue;
        }

        // SwapSha D23/D29/D32: an LND on the wrong chain, or one that can open
        // simple taproot channels, stops startup (fail closed)
        const isBlake2b =
          this.config.currencies.find((c) => c.symbol === symbol)?.blake2b ===
          true;
        this.logger.info(
          verifyLightningIdentity(
            symbol,
            isBlake2b,
            await client.getFeatureBits(),
          ),
        );

        currency.lndClients.set(client.id, client);
      }

      await this.db.backFillMigrations(this.currencies, this.walletManager);

      await this.service.init(this.config.pairs);

      await this.service.swapManager.init(
        Array.from(this.currencies.values()),
        this.config.pairs,
      );

      await this.notifications?.init();
      this.emailNotifier?.init();

      // After the notification service: a rescue adopted before it had
      // decided whether the sidecar sends notifications made an unhandled
      // rejection (Nov 10)
      await this.watchRescues();

      await this.grpcServer.listen();
      await this.api.init();

      const turnedDown = swapsTurnedDownReason();
      if (turnedDown !== undefined) {
        this.logger.warn(`Startup checks passed. ${turnedDown}`);
      }

      // Rescan chains after everything else was initialized to avoid race conditions
      if (chainTips.length === 0) {
        return;
      }

      this.logger.verbose(
        `Starting rescan of chains: ${chainTips
          .map((chainTip) => chainTip.symbol)
          .join(', ')}`,
      );

      const logRescan = (chainTip: ChainTip) => {
        this.logger.debug(
          `Rescanning ${chainTip.symbol} from height: ${chainTip.height}`,
        );
      };

      const rescanPromises: Promise<unknown>[] = [];

      for (const chainTip of chainTips) {
        const ethereumManager = this.ethereumManagers.find(
          (manager) => manager.networkDetails.symbol === chainTip.symbol,
        );

        if (ethereumManager !== undefined) {
          logRescan(chainTip);
          rescanPromises.push(
            ethereumManager.contractEventHandler.rescan(chainTip.height),
          );
        }
      }

      rescanPromises.push(
        this.sidecar.rescanChains().catch((error) => {
          this.logger.warn(`Chain rescan failed: ${formatError(error)}`);
        }),
      );

      Array.from(this.currencies.values()).forEach((currency) => {
        if (currency.arkNode) {
          this.logger.debug(
            `Reconciling ${currency.symbol} node subscriptions`,
          );
          rescanPromises.push(
            this.reconcileStartupArkSubscriptions(currency.arkNode),
          );
        }
      });

      await Promise.all(rescanPromises);
      this.logger.info('Finished rescanning');

      // SwapSha D65: swaps cut off by the restart are refused so their users
      // can refund now. After a short wait, so that a swap the rescan found
      // again is in its normal check by then and is left to it.
      const settle = setTimeout(() => {
        void this.service.swapManager.nursery.settleSwapsCutOffByRestart();
      }, RESTART_GRACE_MS);
      settle.unref?.();
    } catch (error) {
      this.logger.error(`Could not initialize Boltz: ${formatError(error)}`);
      console.log(error);
      Sidecar.stop().then();

      // eslint-disable-next-line n/no-process-exit
      process.exit(1);
    }
  };

  /**
   * SwapSha D44 (third amendment): rescues the operator made with the
   * package's Rescue Swap action while the backend was stopped. Checked
   * once at startup, before the rescan, and again at every block while one
   * waits to confirm.
   */
  private watchRescues = async () => {
    const reported = new Set<string>();
    const nursery = this.service.swapManager.nursery;
    const run = () =>
      adoptRescues(
        this.logger,
        this.config.datadir,
        this.currencies,
        nursery,
        reported,
      );

    await run();
    let running = false;
    this.sidecar.on('block', async () => {
      if (running) return;
      running = true;
      try {
        await run();
      } finally {
        running = false;
      }
    });
  };

  private reconcileStartupArkSubscriptions = async (arkNode: ArkClient) => {
    try {
      const vhtlcs = await arkNode.subscription.getSubscribedVhtlcState();
      const addressesToUnsubscribe =
        await this.service.swapManager.nursery.arkNursery.reconcileStartupVhtlcs(
          arkNode,
          vhtlcs,
        );

      await arkNode.subscription.unsubscribeAddresses(
        Array.from(addressesToUnsubscribe),
      );
    } catch (error) {
      this.logger.error(
        `Error reconciling ${arkNode.serviceName()} ${arkNode.symbol} startup subscriptions: ${formatError(error)}`,
      );
    }
  };

  /**
   * SwapSha D40: creates, loads or checks each provider wallet that has a
   * seedAccount. The chain identity check runs first, so no wallet is made
   * on the wrong chain's node; connectChainClient runs it again later.
   */
  private ensureSeedWallets = async () => {
    // D40, second amendment: a recovery the operator asked for and that has
    // not been done yet
    const recovery = this.config.recoverNodeWallets;
    const recoveryFile = path.join(this.config.datadir, 'wallet-recovery.json');
    let lastRecovery: string | undefined;
    try {
      lastRecovery = (
        JSON.parse(fs.readFileSync(recoveryFile, 'utf-8')) as {
          request?: string;
        }
      ).request;
    } catch {
      lastRecovery = undefined;
    }
    const recover =
      recovery !== undefined && recovery !== '' && recovery !== lastRecovery;
    const recovered: (WalletRecovery & { symbol: string })[] = [];
    let fromHeight: number | undefined;
    if (recover) {
      const blake2b = this.config.currencies.find((c) => c.blake2b === true);
      const client =
        blake2b === undefined
          ? undefined
          : this.currencies.get(blake2b.symbol)?.chainClient;
      if (!(client instanceof ChainClient)) {
        throw new Error('recovering the node wallets needs the BLAKE2b node');
      }
      fromHeight = await blake2bForkHeight(client);
      if (fromHeight === undefined) {
        throw new Error(
          'recovering the node wallets needs the BLAKE2b fork height, which the node does not report',
        );
      }
    }

    for (const currencyConfig of this.config.currencies) {
      const account = currencyConfig.chain?.seedAccount;
      const client = this.currencies.get(currencyConfig.symbol)?.chainClient;
      if (account === undefined || !(client instanceof ChainClient)) {
        continue;
      }

      this.logger.info(
        await verifyChainIdentity(
          client,
          currencyConfig.blake2b === true,
          currencyConfig.network,
        ),
      );

      // The Companion's RPC proxy logs failed requests with their
      // parameters, so the import goes to bitcoind directly when configured
      const { seedWalletRpc } = currencyConfig.chain;
      const node =
        seedWalletRpc === undefined
          ? client
          : directSeedWalletNode(this.logger, currencyConfig.symbol, {
              ...currencyConfig.chain,
              seedWalletRpc,
            });

      this.logger.info(
        await ensureSeedWallet(node, {
          wallet: currencyConfig.chain.wallet,
          account,
          network: currencyConfig.network,
          master: this.walletManager.nodeWalletMaster(
            bip32VersionsFor(currencyConfig.network),
          ),
        }),
      );

      if (recover) {
        this.logger.info(
          `Recovering ${currencyConfig.symbol} node wallet "${currencyConfig.chain.wallet}" from block ${fromHeight} (D40); on a pruned node this fetches blocks back from peers and can take a while`,
        );
        const result = await recoverSeedWallet(node, {
          wallet: currencyConfig.chain.wallet!,
          fromHeight: fromHeight!,
        });
        this.logger.info(describeRecovery(currencyConfig.symbol, result));
        recovered.push({ symbol: currencyConfig.symbol, ...result });
      }
    }

    if (recover) {
      fs.writeFileSync(
        recoveryFile,
        `${JSON.stringify(
          {
            request: recovery,
            finished: new Date().toISOString(),
            wallets: recovered,
          },
          null,
          2,
        )}\n`,
      );
    }
  };

  private findLostLockups = async () => {
    const nodes = new Map<string, ChainClient>();
    for (const [symbol, currency] of this.currencies) {
      if (currency.chainClient instanceof ChainClient) {
        nodes.set(symbol, currency.chainClient);
      }
    }

    await findLostRestoreLockups(
      this.logger,
      this.config.datadir,
      this.config.restoredFromBackup,
      nodes,
      KnownTransactionRepository.getIds,
    );
  };

  private connectChainClient = async (client: IChainClient) => {
    const formatChainInfo = (
      networkInfo: NetworkInfo | undefined,
      blockchainInfo: BlockchainInfo | undefined,
    ) => {
      if (networkInfo === undefined || blockchainInfo === undefined) {
        return undefined;
      }

      return {
        version: networkInfo.version,
        protocolversion: networkInfo.protocolversion,
        connections: networkInfo.connections,
        blocks: blockchainInfo.blocks,
        bestblockhash: blockchainInfo.bestblockhash,
        verificationprogress: blockchainInfo.verificationprogress,
      };
    };

    const service = `${client.symbol} chain`;

    // SwapSha: fail closed if a currency's node is on the other chain. Runs
    // outside the try below so a mismatch stops startup instead of logging.
    if (client instanceof ChainClient) {
      const currencyConfig = this.config.currencies.find(
        (c) => c.symbol === client.symbol,
      );
      if (currencyConfig !== undefined) {
        this.logger.info(
          await verifyChainIdentity(
            client,
            currencyConfig.blake2b === true,
            currencyConfig.network,
          ),
        );
      }
    }

    try {
      const blockchainInfo = await client.getBlockchainInfo();
      const networkInfo = await client.getNetworkInfo();

      VersionCheck.checkChainClientVersion(client.symbol, networkInfo.version);

      this.logStatus(service, formatChainInfo(networkInfo, blockchainInfo));
    } catch (error) {
      this.logCouldNotConnect(service, error);
    }
  };

  private connectLightningClient = async (client: LightningClient) => {
    const service = `${client.symbol} ${client.serviceName()}`;

    try {
      await client.connect();

      const info = await client.getInfo();
      VersionCheck.checkLightningVersion(
        client.serviceName(),
        client.symbol,
        info.version,
      );

      if (client instanceof ClnClient) {
        const holdInfo = await client.getHoldInfo();
        this.logger.verbose(
          `${client.symbol} ${ClnClient.serviceNameHold} version: ${holdInfo.version}`,
        );
        VersionCheck.checkLightningVersion(
          ClnClient.serviceNameHold,
          client.symbol,
          holdInfo.version,
        );
      }

      this.logStatus(service, info);
    } catch (error) {
      this.logCouldNotConnect(service, error);
    }
  };

  private connectArkNode = async (
    client: ArkClient,
    chainClient: IChainClient,
  ) => {
    const service = `${client.symbol} ${client.serviceName()}`;

    try {
      await client.connect(chainClient);
      this.logStatus(service, await client.getInfo());
    } catch (error) {
      this.logCouldNotConnect(service, error);
    }
  };

  private parseCurrencies = (): Map<string, Currency> => {
    const result = new Map<string, Currency>();

    this.config.currencies.forEach((currency) => {
      if (currency.blake2b === true) {
        // SwapSha D23 (amended Nov 4): only the Knots wallet is known to sign
        // BLAKE2b transactions with SIGHASH_UNIFIED, so on-chain funds stay in
        // Knots. Lightning legs use Lightning Fork's LND; CLN is not supported.
        // Each LND is checked against the chain at startup (D29, D32).
        if (currency.preferredWallet !== 'core' || currency.cln !== undefined) {
          throw new Error(
            `${currency.symbol}: blake2b currencies need preferredWallet = "core" and no cln`,
          );
        }
      }
      setSighashMode(
        currency.symbol,
        currency.blake2b === true ? 'unified' : 'legacy',
      );
      // SwapSha D30: measured pace bounds and the stall guard
      if (currency.pace !== undefined) {
        setPaceBounds(currency.symbol, currency.pace);
        this.logger.info(
          `${currency.symbol} pace: ${currency.pace.fastMinutesPerBlock} to ${currency.pace.slowMinutesPerBlock} minutes per block${currency.pace.maxTipAgeMinutes !== undefined ? `, Lightning swaps paused when the tip is older than ${currency.pace.maxTipAgeMinutes} minutes` : ''}`,
        );
      }
      if (!TimeoutDeltaProvider.blockTimes.has(currency.symbol)) {
        // Both Bitcoin chains target 10 minute blocks, whatever symbol the
        // config gives them (BLAKE2b "BTC", SHA-256 "SHA256", Blueprint D27)
        TimeoutDeltaProvider.blockTimes.set(currency.symbol, 10);
      }

      try {
        const network = resolveBitcoinNetwork(currency.network);
        if (network === undefined) {
          this.logger.error(
            `Unknown network "${currency.network}" for currency ${currency.symbol}; skipping`,
          );
          return;
        }

        const chainClient = new ChainClient(
          this.logger,
          this.sidecar,
          currency.network,
          currency.chain,
          currency.symbol,
        );

        result.set(currency.symbol, {
          chainClient,
          network,
          symbol: currency.symbol,
          type: CurrencyType.BitcoinLike,
          lndClients: new Map(), // Populated in start()
          clnClient:
            currency.cln !== undefined
              ? new ClnClient(
                  this.logger,
                  currency.symbol,
                  currency.cln,
                  this.sidecar,
                  this.routingFee,
                )
              : undefined,
          limits: {
            ...currency,
          },
        });
      } catch (error) {
        this.logger.error(
          `Could not initialize currency ${currency.symbol}: ${
            (error as any).message
          }`,
        );
      }
    });

    [
      {
        network: networks.Ethereum,
        config: this.config.ethereum?.tokens,
        requiredConfirmations: this.config.ethereum?.requiredConfirmations,
      },
      {
        network: networks.Rootstock,
        config: this.config.rsk?.tokens,
        requiredConfirmations: this.config.rsk?.requiredConfirmations,
      },
      {
        network: networks.Arbitrum,
        config: this.config.arbitrum?.tokens,
        requiredConfirmations: this.config.arbitrum?.requiredConfirmations,
      },
    ]
      .map((tokens) => {
        const manager = this.ethereumManagers.find(
          (manager) => manager.networkDetails === tokens.network,
        );

        if (manager === undefined) {
          return undefined;
        }

        return {
          ...tokens,
          manager,
        };
      })
      .filter(
        (
          tokens,
        ): tokens is {
          network: NetworkDetails;
          manager: EthereumManager;
          config: TokenConfig[];
          requiredConfirmations: number | undefined;
        } => tokens !== undefined && tokens.config !== undefined,
      )
      .forEach(({ config, manager, network, requiredConfirmations }) => {
        config.forEach((token) => {
          result.set(token.symbol, {
            symbol: token.symbol,
            provider: manager.provider,
            requiredConfirmations,
            type:
              token.symbol === network.symbol
                ? CurrencyType.Ether
                : CurrencyType.ERC20,
            lndClients: new Map(),
            limits: {
              ...token,
            },
          });
        });
      });

    if (this.config.liquid) {
      const { symbol, chain, network } = this.config.liquid;
      result.set(symbol, {
        type: CurrencyType.Liquid,
        symbol: symbol,
        network: LiquidNetworks[network],
        chainClient: new ElementsClient(
          this.logger,
          this.sidecar,
          network,
          chain,
        ),
        lndClients: new Map(),
        limits: {
          ...this.config.liquid,
        },
      });
    }

    if (this.config.ark) {
      result.set(ArkClient.symbol, {
        type: CurrencyType.Ark,
        symbol: ArkClient.symbol,
        arkNode: new ArkClient(this.logger, this.config.ark, this.sidecar),
        lndClients: new Map(),
        limits: {
          ...this.config.ark,
          minWalletBalance: this.config.ark.minWalletBalance ?? 0,
        },
      });
    }

    return result;
  };

  private logStatus = (service: string, status: unknown) => {
    this.logger.verbose(
      `${service} status: ${JSON.stringify(status, undefined, 2)}`,
    );
  };

  private logCouldNotConnect = (service: string, error: any) => {
    this.logger.error(`Could not connect to ${service}: ${formatError(error)}`);
  };
}

export default Boltz;
