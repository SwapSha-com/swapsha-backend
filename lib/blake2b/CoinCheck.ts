import type { IChainClient } from '../chain/ChainClient';
import type { WalkTurns } from './LockupChecks';
import {
  classifyNearestFirst,
  rememberUnique,
  seededMemo,
} from './ProviderCoins';
import {
  D18_LIMITS,
  UnprovableError,
  WalkBudget,
  type WalkLimits,
  WalkStopped,
  describeUndoLookups,
  fetchTransaction,
  isNotHere,
  rememberTransaction,
  undoLookupCounts,
} from './PrunedHistory';
import { getReplayForkHeight } from './ReplayGuard';
import { isBlake2bCurrency } from './SighashMode';

/**
 * D78 (Dec 17): the check of a coin before a swap is made.
 *
 * D18 refuses a lockup that is not proven to exist on its own chain only,
 * and D63 ends that check at a budget. A user finds that out after paying,
 * and then waits for a refund. Most Spamcoin that has passed through an
 * exchange fails this way. So the swap page can ask about a coin first: the
 * transaction that made it goes through the same walk, with the same
 * verdict rules and the same budget, as a lockup that spends it would.
 *
 * Why the answer carries over to the swap: a transaction that spends a
 * coin of a unique transaction is unique itself, whatever else it spends.
 * The unique verdicts found here are kept (rememberUnique), so the D18
 * check of the later lockup meets the proof one step back.
 *
 * That is also the remedy the page gives (option A): a payment that merges
 * an unproven coin with a proven one is proven, and so is its change.
 *
 * What it must not cost: a check reads history from the node like a D18
 * walk does (Dec 10: such walks took the server down, D63), and anyone who
 * reaches the page can ask for one. So checks run one at a time, behind the
 * swaps' own walks (they take a turn from the same WalkTurns), give way as
 * soon as a swap's check waits for the node, end after COIN_CHECK_MAX_MS,
 * and at most COIN_CHECKS_WAITING_MAX wait; more are turned away.
 *
 * Nothing is logged per coin (D36): no transaction IDs, no addresses.
 */

/** A check ends after this long, whatever it has found */
export const COIN_CHECK_MAX_MS = 5 * 60_000;
/** Checks waiting behind the running one; more are turned away */
export const COIN_CHECKS_WAITING_MAX = 3;
/** A check that did not prove the coin answers this long, then runs anew */
export const COIN_CHECK_RETRY_MS = 30_000;
export const COIN_CHECKS_KEPT = 200;

export type CoinCheckWhy =
  /** The history shows the coin can exist on the other chain too */
  | 'shared'
  /** D63: the history is longer than a check may read */
  | 'too-long'
  /** The check gave way to a swap, or ran out of time */
  | 'busy'
  /** The node could not find the coin's transaction */
  | 'not-found'
  | 'error';

export type CoinCheckState =
  | { state: 'checking'; transactions: number; waiting: number }
  | { state: 'proven'; reason: string }
  | { state: 'unproven'; why: CoinCheckWhy; reason: string };

type Entry = {
  key: string;
  transactions: number;
  done?: { at: number; state: CoinCheckState };
  run: () => Promise<CoinCheckState>;
};

type Logger = { info: (message: string) => void };

export type CoinChecksOptions = {
  now?: () => number;
  limits?: WalkLimits;
  maxMs?: number;
  logger?: Logger;
};

const whyOf = (error: unknown): CoinCheckWhy => {
  if (error instanceof WalkStopped) {
    return /history too long/.test(error.message) ? 'too-long' : 'busy';
  }
  return error instanceof UnprovableError || isNotHere(error)
    ? 'not-found'
    : 'error';
};

export class CoinChecks {
  private readonly entries = new Map<string, Entry>();
  private readonly waiting: Entry[] = [];
  private running?: Entry;
  /** True while the running check holds the turn to read history */
  private holdsTurn = false;

  private readonly now: () => number;
  private readonly limits: WalkLimits;
  private readonly maxMs: number;
  private readonly logger: Logger;

  constructor(
    private readonly turns: WalkTurns,
    options: CoinChecksOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    this.limits = options.limits ?? D18_LIMITS;
    this.maxMs = options.maxMs ?? COIN_CHECK_MAX_MS;
    this.logger = options.logger ?? { info: () => {} };
  }

  /**
   * The state of the check of the transaction `txid` on `own`: starts one
   * when none is there. `vout` names an output of it that is unspent, which
   * is how a node without a transaction index finds it. Undefined: too many
   * checks are waiting.
   */
  public ask = (
    own: IChainClient,
    other: IChainClient,
    txid: string,
    vout?: number,
  ): CoinCheckState | undefined => {
    const key = `${own.symbol}:${txid}`;
    const known = this.entries.get(key);
    if (known !== undefined) {
      if (known.done === undefined) {
        return this.checking(known);
      }
      const { at, state } = known.done;
      // A proof stays one; anything else may have changed
      if (state.state === 'proven' || this.now() - at < COIN_CHECK_RETRY_MS) {
        return state;
      }
      this.entries.delete(key);
    }

    if (this.waiting.length >= COIN_CHECKS_WAITING_MAX) {
      return undefined;
    }

    const entry: Entry = {
      key,
      transactions: 0,
      run: () => this.check(entry, own, other, txid, vout),
    };
    this.entries.set(key, entry);
    for (const [oldKey, old] of this.entries) {
      if (this.entries.size <= COIN_CHECKS_KEPT) break;
      if (old.done !== undefined) this.entries.delete(oldKey);
    }
    this.waiting.push(entry);
    void this.runAll();
    return this.checking(entry);
  };

  private checking = (entry: Entry): CoinCheckState => ({
    state: 'checking',
    transactions: entry.transactions,
    waiting: Math.max(this.waiting.indexOf(entry) + 1, 0),
  });

  private runAll = async () => {
    if (this.running !== undefined) return;
    let entry: Entry | undefined;
    while ((entry = this.waiting.shift()) !== undefined) {
      this.running = entry;
      const started = this.now();
      const undoBefore = undoLookupCounts();
      let state: CoinCheckState;
      try {
        state = await entry.run();
      } catch (error) {
        state = {
          state: 'unproven',
          why: whyOf(error),
          reason: (error as Error).message ?? String(error),
        };
      }
      entry.done = { at: this.now(), state };
      this.logger.info(
        `D78: a coin check ended ${state.state === 'proven' ? 'proven' : `unproven (${state.state === 'unproven' ? state.why : ''})`} after ${entry.transactions} transaction(s) in ${Math.round((this.now() - started) / 1000)}s (${describeUndoLookups(undoBefore)})`,
      );
    }
    this.running = undefined;
  };

  private check = async (
    entry: Entry,
    own: IChainClient,
    other: IChainClient,
    txid: string,
    vout: number | undefined,
  ): Promise<CoinCheckState> => {
    const forkHeight = getReplayForkHeight();
    if (forkHeight === undefined) {
      return {
        state: 'unproven',
        why: 'error',
        reason: 'the fork height is not known',
      };
    }

    const until = this.now() + this.maxMs;
    const stop = () => {
      if (this.now() > until) {
        return `a check before a swap may take ${Math.round(this.maxMs / 60_000)} minute(s) at most`;
      }
      // Checks here run one at a time, so whoever waits for the turn while
      // this one holds it is a swap: its lock window is running
      if (this.holdsTurn && this.turns.queued > 0) {
        return "a swap's own check needs the node now";
      }
      return undefined;
    };

    const budget = new WalkBudget(this.limits);
    const end = await this.turns.take(own.symbol, stop);
    this.holdsTurn = true;
    try {
      const tx = await fetchTransaction(own, txid, {
        vout,
        oracle: other,
        floor: forkHeight,
        stop,
        budget,
      });
      // The walk starts at this transaction: on a node without a
      // transaction index it finds it through these bytes
      try {
        rememberTransaction(own.symbol, tx.hex, tx.blockhash);
      } catch {
        // The walk fetches it again, and fails closed
      }

      const { blocks } = await own.getBlockchainInfo();
      const memo = seededMemo(own.symbol);
      const { verdict, reason } = await classifyNearestFirst(
        own,
        forkHeight,
        blocks,
        txid,
        {
          isBlake2b: isBlake2bCurrency(own.symbol),
          other,
          stop,
          onVisit: (_, count) => {
            entry.transactions = count;
          },
          budget,
        },
        memo,
      );
      // Kept, so the D18 check of a lockup that spends this coin finds the
      // proof one step back
      // In memory only (review finding L7): nothing a stranger asks about
      // is written to the verdict file
      rememberUnique(own.symbol, memo, { persist: false });
      return verdict === 'unique'
        ? { state: 'proven', reason }
        : { state: 'unproven', why: 'shared', reason };
    } finally {
      this.holdsTurn = false;
      end();
    }
  };
}
