import type { Transaction } from '@scure/btc-signer';
import {
  type ClaimDetails,
  constructClaimDetails,
  constructClaimTransaction,
  parseTransaction,
} from '../Core';
import InstrumentedLock from '../InstrumentedLock';
import type Logger from '../Logger';
import { TxView } from '../TxView';
import { formatError, getHexBuffer } from '../Utils';
import type { IChainClient } from '../chain/ChainClient';
import {
  CurrencyType,
  SwapType,
  swapTypeToPrettyString,
} from '../consts/Enums';
import type ServerClaim from '../db/models/ServerClaim';
import type Swap from '../db/models/Swap';
import ChainSwapRepository, {
  type ChainSwapInfo,
} from '../db/repositories/ChainSwapRepository';
import ServerClaimRepository from '../db/repositories/ServerClaimRepository';
import SwapRepository from '../db/repositories/SwapRepository';
import TransactionLabelRepository from '../db/repositories/TransactionLabelRepository';
import type Sidecar from '../sidecar/Sidecar';
import type { Currency } from '../wallet/WalletManager';
import type WalletManager from '../wallet/WalletManager';
import type SwapOutputType from './SwapOutputType';

/**
 * D60: every claim SwapSha broadcasts of a user's lockup is watched until it
 * confirms. Once the lockup's timeout passes, the user's refund path opens,
 * and a refund paying more could replace a claim still in the mempool: the
 * user would keep what they claimed from SwapSha and get their lockup back.
 *
 * A claim that falls behind is replaced (all claims signal RBF) by a
 * script-path claim with SwapSha's key and the preimage, at a higher fee:
 * - when the fee estimate (the node's, raised to what the last blocks took)
 *   is at least MIN_INCREMENT above the claim's rate;
 * - after WAIT_BLOCKS blocks unconfirmed, by WAIT_FACTOR at least, since an
 *   estimate that let it wait that long is not to be trusted;
 * - within URGENT_BLOCKS of the timeout, by URGENT_FACTOR at least, at every
 *   block it stays unconfirmed.
 * A claim never pays more than MAX_FEE_SHARE of the lockup in fees.
 */
export const MIN_INCREMENT = 1;
export const WAIT_BLOCKS = 3;
export const WAIT_FACTOR = 1.5;
export const URGENT_BLOCKS = 12;
export const URGENT_FACTOR = 2;
export const MAX_FEE_SHARE = 0.5;

export type BumpDecision = { rate: number; reason: string };

const roundUp = (rate: number) => Math.ceil(rate * 10) / 10;

export const decideBump = ({
  currentRate,
  target,
  blocksWaited,
  blocksLeft,
}: {
  currentRate: number;
  target: number;
  blocksWaited: number;
  blocksLeft: number;
}): BumpDecision | undefined => {
  let rate = target;
  let reason = `the fee estimate is now ${target} sat/vB`;

  const urgent = blocksLeft <= URGENT_BLOCKS && blocksWaited >= 1;
  const waited = blocksWaited >= WAIT_BLOCKS;

  if (urgent || waited) {
    const raised = Math.max(
      currentRate * (urgent ? URGENT_FACTOR : WAIT_FACTOR),
      currentRate + MIN_INCREMENT,
    );
    if (raised > rate) {
      rate = raised;
      reason = urgent
        ? `${blocksLeft} blocks before the user's refund opens`
        : `unconfirmed for ${blocksWaited} blocks`;
    }
  }

  if (rate < currentRate + MIN_INCREMENT) {
    return undefined;
  }

  return { rate: roundUp(rate), reason };
};

const describe = (claim: { swapType: string; swapId: string }) =>
  `${swapTypeToPrettyString(claim.swapType === 'submarine' ? SwapType.Submarine : SwapType.Chain)} Swap ${claim.swapId}`;

const outputSum = (transaction: Transaction) => {
  let sum = 0n;
  for (let i = 0; i < transaction.outputsLength; i++) {
    sum += transaction.getOutput(i).amount ?? 0n;
  }
  return sum;
};

class ClaimWatcher {
  private static readonly lockKey = 'claims';

  private readonly lock = new InstrumentedLock('claimWatcher');
  private currencies = new Map<string, Currency>();

  constructor(
    private readonly logger: Logger,
    private readonly sidecar: Sidecar,
    private readonly walletManager: WalletManager,
    private readonly swapOutputType: SwapOutputType,
  ) {}

  /**
   * Records a claim SwapSha just broadcast; never throws, so a failure here
   * cannot undo the claim itself
   */
  public static record = async (
    logger: Logger,
    chainClient: IChainClient,
    swap: Swap | ChainSwapInfo,
    transaction: Transaction,
    fee: number,
  ) => {
    if (chainClient.currencyType !== CurrencyType.BitcoinLike) {
      return;
    }

    try {
      const isSubmarine = swap.type === SwapType.Submarine;
      const lockupTransactionId = isSubmarine
        ? (swap as Swap).lockupTransactionId
        : (swap as ChainSwapInfo).receivingData.transactionId;
      const lockupVout = isSubmarine
        ? (swap as Swap).lockupTransactionVout
        : (swap as ChainSwapInfo).receivingData.transactionVout;
      const timeoutBlockHeight = isSubmarine
        ? (swap as Swap).timeoutBlockHeight
        : (swap as ChainSwapInfo).receivingData.timeoutBlockHeight;

      let broadcastHeight: number | null = null;
      try {
        broadcastHeight = (await chainClient.getBlockchainInfo()).blocks;
      } catch (error) {
        logger.debug(
          `D60: could not read the ${chainClient.symbol} tip when recording a claim: ${formatError(error)}`,
        );
      }

      const view = TxView.of(transaction);
      const feeRate = Math.round((fee / view.vsize()) * 100) / 100;
      const claim = {
        swapId: swap.id,
        swapType: isSubmarine ? 'submarine' : 'chain',
        symbol: chainClient.symbol,
        transactionId: view.id,
        transactionHex: view.hex,
        lockupTransactionId: lockupTransactionId!,
        lockupVout: lockupVout!,
        timeoutBlockHeight,
        feeRate,
        broadcastHeight,
      };
      await ServerClaimRepository.add(claim);

      logger.info(
        `D60: watching SwapSha's ${chainClient.symbol} claim of ${describe(claim)} (${view.id}, ${feeRate} sat/vB) until it confirms; the user's refund opens at block ${timeoutBlockHeight}${broadcastHeight === null ? '' : `, ${timeoutBlockHeight - broadcastHeight} blocks from now`}`,
      );
    } catch (error) {
      logger.error(
        `D60: could not record SwapSha's ${chainClient.symbol} claim of ${swapTypeToPrettyString(swap.type)} Swap ${swap.id}, so it is not watched: ${formatError(error)}`,
      );
    }
  };

  public init = (currencies: Map<string, Currency>) => {
    this.currencies = currencies;

    this.sidecar.on('block', async ({ symbol, height }) => {
      await this.check(symbol, height);
    });

    // Claims still pending from before a restart, without waiting a block
    for (const currency of this.currencies.values()) {
      const chainClient = currency.chainClient;
      if (
        currency.type !== CurrencyType.BitcoinLike ||
        chainClient === undefined
      ) {
        continue;
      }

      Promise.resolve()
        .then(() => chainClient.getBlockchainInfo())
        .then(({ blocks }) => this.check(currency.symbol, blocks))
        .catch((error) =>
          this.logger.debug(
            `D60: first check of ${currency.symbol} claims waits for a block: ${formatError(error)}`,
          ),
        );
    }
  };

  public check = async (symbol: string, height: number) => {
    const currency = this.currencies.get(symbol);
    if (
      currency === undefined ||
      currency.type !== CurrencyType.BitcoinLike ||
      currency.chainClient === undefined
    ) {
      return;
    }

    await this.lock.acquire(
      `${ClaimWatcher.lockKey}:${symbol}`,
      'check',
      async () => {
        let pending: ServerClaim[];
        try {
          pending = await ServerClaimRepository.getPending(symbol);
        } catch (error) {
          this.logger.error(
            `D60: could not read SwapSha's pending ${symbol} claims: ${formatError(error)}`,
          );
          return;
        }

        for (const claim of pending) {
          try {
            await this.checkClaim(currency, claim, height);
          } catch (error) {
            this.logger.error(
              `D60: checking SwapSha's ${symbol} claim of ${describe(claim)} failed: ${formatError(error)}`,
            );
          }
        }
      },
    );
  };

  private checkClaim = async (
    currency: Currency,
    claim: ServerClaim,
    height: number,
  ) => {
    const chainClient = currency.chainClient!;
    if (claim.broadcastHeight === null) {
      await ServerClaimRepository.setBroadcastHeight(claim, height);
    }

    let confirmations: number | undefined;
    let blockheight: number | undefined;
    try {
      const walletTx = await chainClient.getWalletTransaction(
        claim.transactionId,
      );
      confirmations = walletTx.confirmations;
      blockheight = walletTx.blockheight;
    } catch (error) {
      this.logger.debug(
        `D60: ${chainClient.symbol} wallet does not know claim ${claim.transactionId}: ${formatError(error)}`,
      );
    }

    if (confirmations !== undefined && confirmations > 0) {
      const at = blockheight ?? height - confirmations + 1;
      await ServerClaimRepository.setConfirmed(claim, at);
      this.logger.info(
        `D60: SwapSha's ${chainClient.symbol} claim of ${describe(claim)} confirmed in block ${at}, ${claim.timeoutBlockHeight - at} blocks before the user's refund opens (${claim.transactionId}, ${claim.feeRate} sat/vB${claim.bumps > 0 ? `, after ${claim.bumps} fee raise(s)` : ''})`,
      );
      return;
    }

    if (confirmations !== undefined && confirmations < 0) {
      await ServerClaimRepository.setReplaced(claim);
      this.logger.error(
        `D60: SwapSha's ${chainClient.symbol} claim of ${describe(claim)} lost: another spend of the user's lockup ${claim.lockupTransactionId}:${claim.lockupVout} is in a block instead of ${claim.transactionId}`,
      );
      return;
    }

    // Unconfirmed: keep it in the mempool, in case it was dropped
    try {
      await chainClient.sendRawTransaction(claim.transactionHex);
    } catch (error) {
      const message = formatError(error);
      if (!/already|known/i.test(message)) {
        this.logger.warn(
          `D60: SwapSha's ${chainClient.symbol} claim of ${describe(claim)} (${claim.transactionId}) was refused when sent again: ${message}`,
        );
      }
    }

    const blocksLeft = claim.timeoutBlockHeight - height;
    const blocksWaited = height - (claim.broadcastHeight ?? height);
    if (blocksLeft <= URGENT_BLOCKS) {
      this.logger.warn(
        `D60: SwapSha's ${chainClient.symbol} claim of ${describe(claim)} is still unconfirmed at ${claim.feeRate} sat/vB, ${blocksLeft} blocks before the user's refund opens at block ${claim.timeoutBlockHeight}`,
      );
    }

    const target = await chainClient.estimateFee();
    const decision = decideBump({
      currentRate: claim.feeRate,
      target,
      blocksWaited,
      blocksLeft,
    });
    if (decision === undefined) {
      this.logger.debug(
        `D60: SwapSha's ${chainClient.symbol} claim of ${describe(claim)} unconfirmed for ${blocksWaited} blocks at ${claim.feeRate} sat/vB; estimate ${target} sat/vB, no raise yet`,
      );
      return;
    }

    await this.raiseFee(currency, claim, decision, height);
  };

  private raiseFee = async (
    currency: Currency,
    claim: ServerClaim,
    decision: BumpDecision,
    height: number,
  ) => {
    const chainClient = currency.chainClient!;
    const wallet = this.walletManager.wallets.get(currency.symbol)!;

    const swap =
      claim.swapType === 'submarine'
        ? await SwapRepository.getSwap({ id: claim.swapId })
        : await ChainSwapRepository.getChainSwap({ id: claim.swapId });
    if (swap === null || swap === undefined) {
      throw new Error('swap not found');
    }
    if (swap.preimage === undefined || swap.preimage === null) {
      throw new Error(
        'no preimage stored, so no script-path claim can be built',
      );
    }

    const lockup = parseTransaction(
      wallet.type,
      await chainClient.getRawTransaction(claim.lockupTransactionId, {
        vout: claim.lockupVout,
      }),
    );
    const details = constructClaimDetails(
      this.swapOutputType,
      wallet,
      claim.swapType === 'submarine'
        ? (swap as Swap)
        : (swap as ChainSwapInfo).receivingData,
      lockup,
      getHexBuffer(swap.preimage),
    ) as ClaimDetails;
    const address = await wallet.getAddress(
      TransactionLabelRepository.claimLabel(swap),
    );

    const amount = details.amount;
    const build = (rate: number) => {
      const transaction = constructClaimTransaction(
        wallet,
        [details],
        address,
        rate,
      ) as Transaction;
      return { transaction, fee: Number(amount - outputSum(transaction)) };
    };

    let rate = decision.rate;
    let { transaction, fee } = build(rate);
    const maxFee = Number(amount) * MAX_FEE_SHARE;
    if (fee > maxFee) {
      rate = Math.floor((maxFee / TxView.of(transaction).vsize()) * 10) / 10;
      if (rate < claim.feeRate + MIN_INCREMENT) {
        this.logger.error(
          `D60: cannot raise the fee of SwapSha's ${chainClient.symbol} claim of ${describe(claim)} past ${claim.feeRate} sat/vB without paying more than ${MAX_FEE_SHARE * 100} % of the lockup in fees`,
        );
        return;
      }
      ({ transaction, fee } = build(rate));
    }

    const view = TxView.of(transaction);
    const feeRate = Math.round((fee / view.vsize()) * 100) / 100;
    const previous = {
      transactionId: claim.transactionId,
      transactionHex: claim.transactionHex,
      feeRate: claim.feeRate,
      broadcastHeight: claim.broadcastHeight,
      bumps: claim.bumps,
    };

    // Recorded before it is sent, so a restart in between still watches the
    // version that may be in the mempool
    await ServerClaimRepository.setReplacement(claim, {
      transactionId: view.id,
      transactionHex: view.hex,
      feeRate,
      broadcastHeight: height,
    });

    try {
      await chainClient.sendRawTransaction(view.hex);
    } catch (error) {
      await ServerClaimRepository.restore(claim, previous);
      this.logger.warn(
        `D60: raising the fee of SwapSha's ${chainClient.symbol} claim of ${describe(claim)} to ${feeRate} sat/vB was refused: ${formatError(error)}`,
      );
      return;
    }

    this.logger.info(
      `D60: raised the fee of SwapSha's ${chainClient.symbol} claim of ${describe(claim)} from ${previous.feeRate} to ${feeRate} sat/vB (${decision.reason}): ${view.id} replaces ${previous.transactionId}`,
    );
  };
}

export default ClaimWatcher;
