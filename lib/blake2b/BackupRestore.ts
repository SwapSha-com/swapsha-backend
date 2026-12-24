import fs from 'fs';
import path from 'path';
import type Logger from '../Logger';
import { formatError } from '../Utils';

/**
 * The second reviewer's finding B (Dec 21), backend side: restoring a backup that is older
 * than the latest swap.
 *
 * What an old backup loses:
 *
 * - `keys.highestUsedIndex` goes back, so new swaps would reuse key indexes
 *   that swaps made after the backup already used.
 * - The swaps made after the backup, and with them SwapSha's own lockups for
 *   them. Those lockups are still in the node wallets, which are not part of
 *   the backup.
 *
 * The interface is one config key, set by the package right after a restore
 * and then the backend restarted, the way `recoverNodeWallets` works:
 *
 *   restoredFromBackup = "<any text that is new for this restore>"
 *   restoreKeyIndexMargin = 10000        (optional, this is the default)
 *
 * Once per value of `restoredFromBackup`, at the next start:
 *
 *  1. every key provider's highestUsedIndex is moved forward by the margin,
 *     before any key is handed out (advanceKeyIndexes);
 *  2. each node wallet's sends are listed and the ones the database does not
 *     know are written to `backup-restore.json` in the data directory
 *     (listUnknownSends), one list per currency, with the node's own label
 *     (for a lockup it names the swap: "Lockup for Chain Swap <id>").
 *
 * The backend does not start while step 2 cannot finish (node down, wallet
 * not loaded), so no swap is taken before the check has run. The state file
 * records what was done; a step already done for the current value is not
 * done again, so a retry of step 2 never moves the indexes twice.
 */

export const DEFAULT_KEY_INDEX_MARGIN = 10_000;
export const restoreFileName = 'backup-restore.json';

export type UnknownSend = {
  txid: string;
  vout?: number;
  address?: string;
  /** Satoshis sent to that output */
  amount: number;
  confirmations: number;
  time?: number;
  /** The text the node's wallet holds for it (comment, else label) */
  label: string;
  /** The swap id, when the label names one */
  swapId?: string;
};

export type RestoreState = {
  request: string;
  advanced?: { symbol: string; from: number; to: number }[];
  finished?: string;
  unknownSends?: Record<string, UnknownSend[]>;
};

type ListedTransaction = {
  txid: string;
  category: string;
  vout?: number;
  address?: string;
  amount: number;
  confirmations?: number;
  time?: number;
  label?: string;
  // The node keeps the text the send was made with here, not in label
  comment?: string;
  abandoned?: boolean;
};

export type WalletNode = {
  walletRpc<T>(method: string, params?: unknown[]): Promise<T>;
};

const PAGE = 500;
const SATS = 100_000_000;
// A wallet that never ends its listing is a broken node, not a big wallet
const MAX_PAGES = 2_000;

/** The swap id a label names, if it does ("Lockup for Chain Swap abc123") */
export const swapIdFromLabel = (label: string): string | undefined =>
  /\bSwaps? ([A-Za-z0-9]+)/.exec(label)?.[1];

/**
 * The sends of a node wallet whose transaction id `known` does not hold.
 * One entry per output sent, oldest first. Abandoned sends are skipped: they
 * never happened on the chain.
 */
export const listUnknownSends = async (
  node: WalletNode,
  known: Set<string>,
): Promise<UnknownSend[]> => {
  const result: UnknownSend[] = [];

  for (let page = 0; page < MAX_PAGES; page++) {
    const batch = await node.walletRpc<ListedTransaction[]>(
      'listtransactions',
      ['*', PAGE, page * PAGE],
    );

    for (const tx of batch) {
      if (
        tx.category !== 'send' ||
        tx.abandoned === true ||
        known.has(tx.txid)
      ) {
        continue;
      }
      // listtransactions: the text given to the send is `comment`, `label`
      // is only set for an address label. Either may carry the swap id.
      const label = tx.comment || tx.label || '';
      result.push({
        txid: tx.txid,
        vout: tx.vout,
        address: tx.address,
        amount: Math.round(Math.abs(tx.amount) * SATS),
        confirmations: tx.confirmations ?? 0,
        time: tx.time,
        label,
        swapId: swapIdFromLabel(label),
      });
    }

    if (batch.length < PAGE) {
      return result;
    }
  }

  throw new Error(
    `the wallet listed more than ${MAX_PAGES * PAGE} transactions; stopping`,
  );
};

const readState = (file: string): RestoreState | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf-8')) as RestoreState;
  } catch {
    return undefined;
  }
};

const writeState = (file: string, state: RestoreState) => {
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  fs.renameSync(tmp, file);
};

/** A request that is set and not the one already handled */
const pending = (
  request: string | undefined,
  state: RestoreState | undefined,
): request is string =>
  request !== undefined && request !== '' && state?.request !== request;

export type KeyAdvance = (
  margin: number,
) => Promise<{ symbol: string; from: number; to: number }[]>;

/**
 * Step 1. Moves every key index forward by the margin, once per request.
 * Returns whether it did.
 */
export const advanceKeyIndexes = async (
  logger: Logger,
  datadir: string,
  request: string | undefined,
  margin: number | undefined,
  advance: KeyAdvance,
): Promise<boolean> => {
  const file = path.join(datadir, restoreFileName);
  if (!pending(request, readState(file))) {
    return false;
  }

  const by = margin ?? DEFAULT_KEY_INDEX_MARGIN;
  if (!Number.isInteger(by) || by < 1) {
    throw new Error(
      `restoreKeyIndexMargin must be a whole number of at least 1 (got ${by})`,
    );
  }

  const advanced = await advance(by);
  writeState(file, { request, advanced });
  for (const key of advanced) {
    logger.warn(
      `Restored from a backup: ${key.symbol} key index moved from ${key.from} to ${key.to}, so no key of a swap made after the backup is used again`,
    );
  }
  return true;
};

/**
 * Step 2. Lists each wallet's sends the database does not know, once per
 * request, and records them. Throws when a wallet cannot be listed, leaving
 * the request open for the next start.
 */
export const findLostLockups = async (
  logger: Logger,
  datadir: string,
  request: string | undefined,
  nodes: Map<string, WalletNode>,
  knownIds: (symbol: string) => Promise<Set<string>>,
): Promise<RestoreState | undefined> => {
  const file = path.join(datadir, restoreFileName);
  const state = readState(file);
  if (
    request === undefined ||
    request === '' ||
    state === undefined ||
    state.request !== request ||
    state.finished !== undefined
  ) {
    return undefined;
  }

  const unknownSends: Record<string, UnknownSend[]> = {};
  for (const [symbol, node] of nodes) {
    try {
      unknownSends[symbol] = await listUnknownSends(
        node,
        await knownIds(symbol),
      );
    } catch (error) {
      throw new Error(
        `restore check: could not list the ${symbol} wallet's sends: ${formatError(error)}`,
      );
    }

    const lost = unknownSends[symbol];
    if (lost.length === 0) {
      logger.info(`Restore check: every ${symbol} send is in the database`);
    } else {
      logger.error(
        `Restore check: ${lost.length} ${symbol} send(s) the database does not know, listed in ${restoreFileName}: ${lost
          .map(
            (s) =>
              `${s.txid}:${s.vout ?? '?'} (${s.amount} sat${s.swapId === undefined ? '' : `, swap ${s.swapId}`})`,
          )
          .join(', ')}`,
      );
    }
  }

  const done: RestoreState = {
    ...state,
    finished: new Date().toISOString(),
    unknownSends,
  };
  writeState(file, done);
  return done;
};
