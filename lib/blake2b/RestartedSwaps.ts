import type ChainClient from '../chain/ChainClient';
import type { IChainClient } from '../chain/ChainClient';
import { SwapUpdateEvent } from '../consts/Enums';
import { ChainIdentityError } from './ChainIdentity';

/**
 * D65 (Dec 11): a chain swap cut off by a restart is refused, so the user
 * refunds at once; SwapSha never locks late.
 *
 * Seen Dec 10 (w5LY5C19tnps): the server went down during the D18 check.
 * After the restart the swap sat at transaction.confirmed, unchecked and
 * unlocked, until it expired hours later, and only then could the user
 * refund. The startup rescan begins at the last block it saw, so a payment
 * confirmed in an earlier block is not found again.
 *
 * At start SwapSha notes the chain swaps that are in that state. After the
 * rescan, and a short wait for the checks the rescan itself started, each
 * one still in it is settled:
 *
 * 1. If SwapSha's wallet already paid the swap's lockup address
 *    (findWalletPayment), the payment is recorded and the swap carries on.
 *    That is the crash window between the wallet send and the database
 *    write: without this, a refund signed for the user could sit next to a
 *    lockup the user can still claim.
 * 2. Otherwise the swap is refused (RESTARTED_REASON) and the page offers
 *    the refund right away.
 * 3. A wallet that cannot be read leaves the swap as it is.
 */

/** Stored as the swap's failure reason; the page shows the refund */
export const RESTARTED_REASON =
  'RESTARTED: SwapSha restarted after this payment confirmed and before it locked. It does not lock late: refund the payment.';

/** Wait after the startup rescan before the swaps cut off are settled */
export const RESTART_GRACE_MS = 30_000;

/** Wallet transactions read per request, and the most requests made */
export const WALLET_PAGE = 1_000;
export const WALLET_PAGES_MAX = 20;

type SwapAtStart = {
  status: string;
  createdRefundSignature?: boolean;
  receivingData?: { transactionId?: string | null };
  sendingData?: { transactionId?: string | null };
};

/**
 * True for a chain swap whose payment is confirmed and processed while
 * SwapSha has neither locked nor refused: at start, one cut off by the
 * restart.
 */
export const cutOffByRestart = (swap: SwapAtStart): boolean =>
  swap.status === SwapUpdateEvent.TransactionConfirmed &&
  typeof swap.receivingData?.transactionId === 'string' &&
  (swap.sendingData?.transactionId === null ||
    swap.sendingData?.transactionId === undefined) &&
  swap.createdRefundSignature !== true;

type WalletEntry = {
  address?: string;
  category?: string;
  amount?: number;
  txid?: string;
  confirmations?: number;
  abandoned?: boolean;
  time?: number;
};

export type WalletPayment = {
  transactionId: string;
  /** In sats */
  amount: number;
};

/**
 * A payment `client`'s wallet has made to `address`, or undefined when it
 * made none since `since`. A swap's lockup address is its own, so one
 * payment to it is SwapSha's lockup for that swap. Throws when the wallet
 * cannot be read: the caller must then not conclude that nothing was sent.
 */
export const findWalletPayment = async (
  client: IChainClient,
  address: string,
  since: Date,
): Promise<WalletPayment | undefined> => {
  const walletRpc = (client as Partial<ChainClient>).walletRpc;
  if (walletRpc === undefined) {
    throw new ChainIdentityError(
      `${client.symbol} wallet: cannot list its transactions`,
    );
  }
  const sinceSeconds = Math.floor(since.getTime() / 1000);

  for (let page = 0; page < WALLET_PAGES_MAX; page++) {
    // Newest first by page, oldest first inside a page
    const entries = await walletRpc.call(client, 'listtransactions', [
      '*',
      WALLET_PAGE,
      page * WALLET_PAGE,
    ]);
    if (!Array.isArray(entries)) {
      throw new ChainIdentityError(
        `${client.symbol} wallet: listtransactions gave no list`,
      );
    }

    const sent = (entries as WalletEntry[]).find(
      (entry) =>
        entry.category === 'send' &&
        entry.address === address &&
        typeof entry.txid === 'string' &&
        entry.abandoned !== true &&
        // Below zero: conflicted, it can never confirm
        (entry.confirmations ?? 0) >= 0,
    );
    if (sent !== undefined) {
      return {
        transactionId: sent.txid!,
        amount: Math.round(Math.abs(sent.amount ?? 0) * 100_000_000),
      };
    }

    const oldest = (entries as WalletEntry[])[0]?.time;
    if (
      entries.length < WALLET_PAGE ||
      (oldest !== undefined && oldest < sinceSeconds)
    ) {
      return undefined;
    }
  }

  throw new ChainIdentityError(
    `${client.symbol} wallet: more than ${WALLET_PAGE * WALLET_PAGES_MAX} transactions since ${since.toISOString()}; cannot tell whether ${address} was paid`,
  );
};
