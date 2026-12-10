import type { Transaction } from '@scure/btc-signer';
import type { Transaction as LiquidTransaction } from 'liquidjs-lib';
import BaseClient from '../BaseClient';
import type { ChainConfig } from '../Config';
import type Logger from '../Logger';
import { formatError } from '../Utils';
import {
  isNotHere,
  localCopy,
  rememberTransaction,
} from '../blake2b/PrunedHistory';
import { ClientStatus, CurrencyType } from '../consts/Enums';
import type TypedEventEmitter from '../consts/TypedEventEmitter';
import type {
  AddressInfo,
  Block,
  BlockVerbose,
  BlockchainInfo,
  MempoolAcceptResult,
  NetworkInfo,
  RawTransaction,
  UnspentUtxo,
  WalletTransaction,
} from '../consts/Types';
import type Sidecar from '../sidecar/Sidecar';
import BlockFeeRates from './BlockFeeRates';
import Rebroadcaster from './Rebroadcaster';
import RpcClient from './RpcClient';

type SomeTransaction = Transaction | LiquidTransaction;

enum AddressType {
  Legacy = 'legacy',
  P2shegwit = 'p2sh-segwit',
  Bech32 = 'bech32',
  Taproot = 'bech32m',
}

type ChainClientEvents = {
  'status.changed': ClientStatus;
};

interface IChainClient extends TypedEventEmitter<ChainClientEvents> {
  get isRegtest(): boolean;
  get symbol(): string;
  get currencyType(): CurrencyType;

  getBlockchainInfo(): Promise<BlockchainInfo>;
  getNetworkInfo(): Promise<NetworkInfo>;

  getBlock(hash: string): Promise<Block>;
  getBlockhash(height: number): Promise<string>;

  sendRawTransaction(transactionHex: string): Promise<string>;
  getRawTransaction(
    transactionId: string,
    hints?: TransactionHints,
  ): Promise<string>;
  getRawTransactionVerbose(transactionId: string): Promise<RawTransaction>;
  getWalletTransaction(transactionId: string): Promise<WalletTransaction>;
  saveRebroadcast(rawTransaction: string): Promise<void>;
  testMempoolAccept(transactionsHex: string[]): Promise<MempoolAcceptResult[]>;

  estimateFee(): Promise<number>;

  listUnspent(minimalConfirmations?: number): Promise<UnspentUtxo[]>;
  getNewAddress(label: string, type: AddressType): Promise<string>;
  sendToAddress(
    address: string,
    amount: number,
    satPerVbyte: number | undefined,
    subtractFeeFromAmount: boolean | undefined,
    label: string,
  ): Promise<string>;
}

/**
 * D38: what the caller already knows about a transaction it asks for. Only
 * used when the node has no txindex and does not have it: an output that is
 * still unspent gives the height of its block (`gettxout`).
 */
export type TransactionHints = { vout?: number | null };

class ChainClient extends BaseClient implements IChainClient {
  public static readonly serviceName = 'Core';
  public static readonly decimals = 100_000_000;

  public currencyType: CurrencyType = CurrencyType.BitcoinLike;
  public isRegtest = false;

  protected client: RpcClient;

  private readonly rebroadcaster: Rebroadcaster;
  private readonly blockFeeRates: BlockFeeRates;
  private raisedFeeLoggedAt?: string;

  constructor(
    logger: Logger,
    protected readonly sidecar: Sidecar,
    network: string,
    private readonly config: ChainConfig,
    symbol: string,
  ) {
    super(logger, symbol);

    this.client = new RpcClient(logger, symbol, this.config);
    this.isRegtest = network.toLowerCase().includes('regtest');
    this.rebroadcaster = new Rebroadcaster(this.logger, sidecar, this);
    this.blockFeeRates = new BlockFeeRates(
      this.logger,
      symbol,
      (method, params) => this.client.request(method, params as any[]),
    );
  }

  public serviceName = (): string => {
    return ChainClient.serviceName;
  };

  public disconnect = (): void => {
    this.clearReconnectTimer();
    this.setClientStatus(ClientStatus.Disconnected);
  };

  public getNetworkInfo = (): Promise<NetworkInfo> => {
    return this.client.request<NetworkInfo>('getnetworkinfo');
  };

  public getBlockchainInfo = async () => {
    return await this.client.request<BlockchainInfo>('getblockchaininfo');
  };

  public getBlock = (hash: string): Promise<Block> => {
    return this.client.request<Block>('getblock', [hash]);
  };

  public getBlockVerbose = (hash: string): Promise<BlockVerbose> => {
    return this.client.request<BlockVerbose>('getblock', [hash, 2]);
  };

  /** Raw RPC call, used for checks the typed methods do not cover. */
  public rpc = <T>(method: string, params?: unknown[]): Promise<T> =>
    this.client.request<T>(method, params as any[]);

  /**
   * Raw wallet RPC call, sent to /wallet/<name>. Needed for wallet methods
   * such as lockunspent: a node with several wallets loaded refuses them on
   * the node path.
   */
  public walletRpc = <T>(method: string, params?: unknown[]): Promise<T> =>
    this.client.request<T>(method, params as any[], true);

  public getBlockhash = (height: number): Promise<string> => {
    return this.client.request<string>('getblockhash', [height]);
  };

  public sendRawTransaction = async (
    rawTransaction: string,
  ): Promise<string> => {
    try {
      const id = await this.client.request<string>('sendrawtransaction', [
        rawTransaction,
      ]);
      this.remember(rawTransaction);
      return id;
    } catch (e) {
      if (Rebroadcaster.isReasonToRebroadcast(formatError(e))) {
        await this.rebroadcaster.save(rawTransaction);
      }

      throw e;
    }
  };

  // SwapSha D38: a node without txindex (the pruned SHA-256 Companion) only
  // answers these for the mempool. When it says it does not have a
  // transaction, look in the wallet and in transactions already seen, and
  // fetch the block by hash (PrunedHistory). With txindex nothing changes.
  public getRawTransaction = async (
    id: string,
    hints: TransactionHints = {},
  ): Promise<string> => {
    try {
      return await this.client.request<string>('getrawtransaction', [id]);
    } catch (error) {
      if (isNotHere(error)) {
        const copy = await localCopy(this, id, {
          vout: hints.vout ?? undefined,
        });
        if (copy !== undefined) return copy.hex;
      }
      throw this.formatGetTransactionError(id, error);
    }
  };

  public getRawTransactionVerbose = async (
    id: string,
  ): Promise<RawTransaction> => {
    try {
      return await this.client.request<RawTransaction>('getrawtransaction', [
        id,
        1,
      ]);
    } catch (error) {
      if (isNotHere(error)) {
        // Only a copy placed in a block: one the mempool does not have and
        // no block holds would read as unconfirmed, which is not true
        const copy = await localCopy(this, id);
        if (copy?.confirmations !== undefined) return copy;
      }
      throw this.formatGetTransactionError(id, error);
    }
  };

  /** D38: keep a transaction SwapSha has seen or sent; never throws */
  public remember = (rawTransaction: string, blockhash?: string) => {
    try {
      rememberTransaction(this.symbol, rawTransaction, blockhash);
    } catch (error) {
      this.logger.debug(
        `Could not keep ${this.symbol} transaction for lookups without txindex: ${formatError(error)}`,
      );
    }
  };

  public testMempoolAccept = (
    transactionsHex: string[],
  ): Promise<MempoolAcceptResult[]> => {
    return this.client.request('testmempoolaccept', [transactionsHex]);
  };

  public getWalletTransaction = (id: string): Promise<WalletTransaction> => {
    return this.client.request<WalletTransaction>('gettransaction', [id], true);
  };

  public saveRebroadcast = (rawTransaction: string): Promise<void> => {
    return this.rebroadcaster.save(rawTransaction);
  };

  public getRawMempool = async () => {
    return this.client.request<string[]>('getrawmempool');
  };

  /**
   * D60: the sidecar's estimate (the node's estimatesmartfee for 2 blocks,
   * or the floor when the node has none), raised to what the last blocks
   * took when the blocks show more. Every fee SwapSha picks on this chain
   * comes from here: its claims, lockups and refunds, the quotes, and the
   * fee the swap page reads from /v2/chain/fees.
   */
  public estimateFee = async (): Promise<number> => {
    const estimate = await this.sidecar.estimateFee(this.symbol);
    if (this.currencyType !== CurrencyType.BitcoinLike) {
      return estimate;
    }

    const blocks = await this.blockFeeRates.get();
    if (blocks === undefined || blocks.rate <= estimate) {
      return estimate;
    }

    if (this.raisedFeeLoggedAt !== blocks.tip) {
      this.raisedFeeLoggedAt = blocks.tip;
      this.logger.info(
        `D60: ${this.symbol} fee estimate ${estimate} sat/vB is below what the last blocks took up to ${blocks.height} (${blocks.blocks.join(', ')} sat/vB); using ${blocks.rate} sat/vB`,
      );
    }
    return Math.ceil(blocks.rate * 10) / 10;
  };

  public sendToAddress = (
    address: string,
    amount: number,
    satPerVbyte: number | undefined,
    subtractFeeFromAmount = false,
    label: string,
  ): Promise<string> => {
    return this.client.request<string>(
      'sendtoaddress',
      [
        address,
        amount / ChainClient.decimals,
        label,
        undefined,
        subtractFeeFromAmount,
        false,
        undefined,
        undefined,
        undefined,
        satPerVbyte,
      ],
      true,
    );
  };

  public listUnspent = (minimalConfirmations = 0): Promise<UnspentUtxo[]> => {
    return this.client.request<UnspentUtxo[]>(
      'listunspent',
      [minimalConfirmations],
      true,
    );
  };

  public generate = async (blocks: number): Promise<string[]> => {
    return this.client.request<string[]>(
      'generatetoaddress',
      [blocks, await this.getNewAddress('generatetoaddress')],
      true,
    );
  };

  public getNewAddress = (
    label: string,
    type: AddressType = AddressType.Bech32,
  ): Promise<string> => {
    return this.client.request<string>('getnewaddress', [label, type], true);
  };

  public getAddressInfo = (address: string): Promise<AddressInfo> => {
    return this.client.request<AddressInfo>('getaddressinfo', [address], true);
  };

  private formatGetTransactionError = (id: string, error: any): string => {
    const formattedError = formatError(error);
    if (formattedError.includes('No such mempool or blockchain transaction')) {
      return `${formattedError} ID: ${id}`;
    }

    return error;
  };
}

export default ChainClient;
export { AddressType, ChainClientEvents, IChainClient, SomeTransaction };
