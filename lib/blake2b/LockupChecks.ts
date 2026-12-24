import type Logger from '../Logger';
import { formatError } from '../Utils';
import type ChainClient from '../chain/ChainClient';
import type { IChainClient } from '../chain/ChainClient';
import { type Quarantined, quarantineSharedCoins } from './ProviderCoins';
import {
  D18_LIMITS,
  WalkBudget,
  type WalkStop,
  WalkStopped,
  describeUndoLookups,
  undoLookupCounts,
} from './PrunedHistory';
import {
  MIN_BLOCKS_LEFT_TO_LOCK,
  checkLockupReplay,
  getReplayForkHeight,
  watchLockWindow,
} from './ReplayGuard';
import { isBlake2bCurrency } from './SighashMode';
import { watchWalk } from './WalkProgress';

/**
 * D59 (locked Dec 8, amended Dec 11): no swap's claim, expiry or refund
 * waits on another swap's checks.
 *
 * Until patch 0072 the D18 check of a user's lockup and the D26 check of
 * SwapSha's own coins ran while the backend held its one chain swap lock.
 * On Dec 8 that was 1 hour 37 minutes during which no other chain swap
 * could lock, claim, expire or be refunded. Now:
 *
 * - The checks run outside the lock (checkLockupOutsideLock). Inside the
 *   lock the backend reads the swap again, takes the finished check
 *   (LockupChecks.take), runs a short D26 pass over coins that arrived
 *   meanwhile (guardProviderCoins with lockDeadline), reads the height once
 *   more and locks.
 * - One check per swap: a second trigger for the same lockup joins the
 *   check that is already running (LockupChecks.run).
 * - History walks take turns, WALKS_AT_ONCE at a time across swaps
 *   (WalkTurns). Dec 10 (D63) showed that walks load the node, and walks
 *   side by side multiply that. A lockup decided before its history must be
 *   read (already on the other chain, valid there, or proven by the lockup
 *   itself, such as a SIGHASH_UNIFIED signature) never waits. The wait
 *   counts against the swap's own lock window; if the window closes first
 *   the lockup is refused and the user refunds.
 */

/** History walks that may run at once across swaps (the operator, Dec 11) */
export const WALKS_AT_ONCE = 1;
/** How often a waiting check asks whether it must stop */
export const TURN_POLL_MS = 1_000;
/**
 * The D26 pass that runs inside the chain swap lock, right before the
 * lockup, may take this long. The pass outside the lock has already walked
 * what there was to walk, so this one only meets coins that arrived in
 * between; if one of those takes longer to prove, the lockup is refused
 * (fail closed) instead of holding every other swap up.
 */
export const LOCKED_GUARD_MS = 10_000;

/** failureReason is VARCHAR(255); the full reason is in the log */
export const storedReason = (reason: string): string =>
  reason.length <= 255 ? reason : `${reason.slice(0, 252)}...`;

/** A WalkStop that gives a reason once `ms` have passed */
export const lockDeadline = (ms = LOCKED_GUARD_MS): WalkStop => {
  const until = Date.now() + ms;
  return () =>
    Date.now() > until
      ? `the check right before the lockup may take ${Math.round(ms / 1000)}s at most, so that no other swap waits on it (D59)`
      : undefined;
};

/** Turns for history walks: at most `atOnce` run, the rest wait in order. */
export class WalkTurns {
  private running = 0;
  private readonly waiting: { start: () => void }[] = [];

  constructor(
    private readonly atOnce = WALKS_AT_ONCE,
    private readonly pollMs = TURN_POLL_MS,
  ) {}

  public get walking(): number {
    return this.running;
  }

  public get queued(): number {
    return this.waiting.length;
  }

  /** True when a walk that asks now has to wait */
  public get full(): boolean {
    return this.running >= this.atOnce;
  }

  /**
   * Resolves when it is this walk's turn, with the function that ends the
   * turn (call it exactly when the walk is over, however it ended).
   * Rejects with a WalkStopped when `stop` gives a reason during the wait.
   */
  public take = async (
    symbol: string,
    stop?: WalkStop,
  ): Promise<() => void> => {
    if (this.running < this.atOnce) {
      this.running += 1;
      return this.ender();
    }

    await new Promise<void>((resolve, reject) => {
      const waiter = {
        start: () => {
          clearInterval(timer);
          resolve();
        },
      };
      const timer = setInterval(() => {
        const reason = stop?.();
        if (reason === undefined) return;
        clearInterval(timer);
        const at = this.waiting.indexOf(waiter);
        if (at !== -1) this.waiting.splice(at, 1);
        reject(
          new WalkStopped(
            `${symbol}: the check stopped while it waited for its turn to read history (D59: ${this.atOnce} walk(s) at a time), so the coin is not proven to exist on this chain only: ${reason}`,
          ),
        );
      }, this.pollMs);
      timer.unref?.();
      this.waiting.push(waiter);
    });
    return this.ender();
  };

  private ender = () => {
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      const next = this.waiting.shift();
      if (next === undefined) {
        this.running -= 1;
      } else {
        // The turn goes straight to the walk that waited longest
        next.start();
      }
    };
  };
}

export type LockupCheckResult = {
  lockupId: string;
  /** Why SwapSha must not lock, as stored on the swap; undefined: passed */
  refusal?: string;
};

type Entry = {
  lockupId: string;
  done: Promise<void>;
  settled: boolean;
  result?: LockupCheckResult;
};

/** The checks of each swap's lockup: one at a time per swap, kept until used */
export class LockupChecks {
  public static readonly maxKept = 500;

  private readonly entries = new Map<string, Entry>();

  /**
   * Runs `check` for this swap's lockup, unless one is running or has
   * finished for the same lockup: then it waits for that one. Never throws:
   * a check that throws leaves no result, and the caller inside the lock
   * then runs it again.
   */
  public run = async (
    swapId: string,
    lockupId: string,
    check: () => Promise<LockupCheckResult>,
  ): Promise<void> => {
    const existing = this.entries.get(swapId);
    if (
      existing !== undefined &&
      existing.lockupId === lockupId &&
      (!existing.settled || existing.result !== undefined)
    ) {
      await existing.done;
      return;
    }

    const entry: Entry = {
      lockupId,
      settled: false,
      done: Promise.resolve(),
    };
    entry.done = (async () => {
      try {
        entry.result = await check();
      } catch {
        // The check logs its own errors
      } finally {
        entry.settled = true;
      }
    })();

    this.entries.delete(swapId);
    this.entries.set(swapId, entry);
    // Swaps that stopped being eligible during their check never take it
    while (this.entries.size > LockupChecks.maxKept) {
      this.entries.delete(this.entries.keys().next().value!);
    }

    await entry.done;
  };

  /** True while a check of this swap is running or kept (D65) */
  public has = (swapId: string): boolean => this.entries.has(swapId);

  /** The finished check of this lockup, once; undefined when there is none */
  public take = (
    swapId: string,
    lockupId: string,
  ): LockupCheckResult | undefined => {
    const entry = this.entries.get(swapId);
    if (
      entry === undefined ||
      entry.lockupId !== lockupId ||
      entry.result === undefined
    ) {
      return undefined;
    }
    this.entries.delete(swapId);
    return entry.result;
  };
}

/**
 * D26 at lockup time (see quarantineSharedCoins): locks every provider coin
 * on `sending` that could also exist on the other chain, and logs them.
 * Gives the reason the lockup must be refused when the coins cannot be
 * proven, undefined otherwise. Never throws.
 */
export const guardProviderCoins = async (
  logger: Logger,
  swapId: string,
  sending: IChainClient,
  receiving: IChainClient,
  options: {
    stop?: WalkStop;
    beforeWalk?: () => Promise<void>;
    /** What the check is run before, for the log (a lockup by default) */
    before?: string;
    /** Told of the coins this pass locked in the wallet */
    onQuarantine?: (coins: Quarantined[]) => void;
  } = {},
): Promise<string | undefined> => {
  const fork = getReplayForkHeight();
  const before = options.before ?? `lockup of Chain Swap ${swapId}`;
  try {
    if (fork === undefined) {
      throw new Error('fork height unknown');
    }
    const { checked, quarantined } = await quarantineSharedCoins(
      sending,
      receiving,
      fork,
      {
        isBlake2b: isBlake2bCurrency(sending.symbol),
        other: receiving,
        stop: options.stop,
        beforeWalk: options.beforeWalk,
      },
    );
    if (quarantined.length > 0) {
      options.onQuarantine?.(quarantined);
    }
    for (const coin of quarantined) {
      logger.error(
        `Quarantined ${sending.symbol} provider coin ${coin.outpoint} (${coin.amount}) before ${before}: ${coin.reason}. It is locked in the wallet; move it out.`,
      );
    }
    if (checked > 0) {
      logger.debug(
        `${sending.symbol} provider coins re-checked before ${before}: ${checked} new transaction(s) walked`,
      );
    }
    return undefined;
  } catch (error) {
    return `PROVIDER_GUARD: cannot prove ${sending.symbol} provider coins are unique: ${formatError(error)}`;
  }
};

/**
 * Review finding M4, the part left open (the operator, Dec 19): SwapSha locks
 * its own coins only once the user's lockup has this many confirmations. The
 * BLAKE2b chain has little hashrate, so a block there is easier to replace
 * than one on the SHA-256 chain; a lockup that a reorg takes away after the
 * user has claimed is SwapSha's loss.
 *
 * The second reviewer's finding H (Dec 21): one confirmation on the SHA-256
 * chain was still final, so a reorg of that one block and a double spend of
 * the lockup's input let the user claim SwapSha's coins and keep the
 * payment. The operator's choice (Dec 22): two confirmations on both chains.
 */
export const BLAKE2B_LOCKUP_CONFIRMATIONS = 2;
export const SHA256_LOCKUP_CONFIRMATIONS = 2;
export const lockupConfirmationsNeeded = (symbol: string): number =>
  isBlake2bCurrency(symbol)
    ? BLAKE2B_LOCKUP_CONFIRMATIONS
    : SHA256_LOCKUP_CONFIRMATIONS;

/** How often the lockup's confirmations are read while waiting for them */
export const CONFIRMATION_POLL_MS = 30_000;

/**
 * Confirmations of a transaction by its own node; 0 when it cannot say.
 *
 * With the lockup's output known, the node is asked for that unspent output
 * first (gettxout): the pruned SHA-256 node keeps no transaction index, and
 * the output stays unspent while SwapSha waits to lock. Then the
 * transaction itself, as before.
 */
export const lockupConfirmationCount = async (
  chain: IChainClient,
  transactionId: string,
  vout?: number | null,
): Promise<number> => {
  const rpc = (chain as { rpc?: ChainClient['rpc'] }).rpc;
  if (vout !== undefined && vout !== null && rpc !== undefined) {
    try {
      const output = await rpc<{ confirmations?: number } | null>('gettxout', [
        transactionId,
        vout,
        true,
      ]);
      if (typeof output?.confirmations === 'number') {
        return output.confirmations;
      }
    } catch {
      // A null answer (no such unspent output) or an error: ask for the
      // transaction instead
    }
  }
  try {
    const tx = await chain.getRawTransactionVerbose(transactionId);
    return tx.confirmations ?? 0;
  } catch {
    return 0;
  }
};

/**
 * Waits until the lockup has the confirmations its chain asks for. Gives a
 * refusal when the swap can no longer be locked in time first (the same
 * window as the checks, patch 0068), and nothing when they are there.
 */
export const waitForLockupConfirmations = async (options: {
  logger: Pick<Logger, 'info'>;
  swapId: string;
  lockupId: string;
  receiving: IChainClient;
  /** The lockup's output, so a node without txindex can count (gettxout) */
  lockupVout?: number | null;
  stop: () => string | undefined;
  pollMs?: number;
}): Promise<string | undefined> => {
  const { logger, swapId, lockupId, receiving } = options;
  const needed = lockupConfirmationsNeeded(receiving.symbol);
  if (needed <= 1) return undefined;

  let said = false;
  for (;;) {
    const have = await lockupConfirmationCount(
      receiving,
      lockupId,
      options.lockupVout,
    );
    if (have >= needed) {
      if (said) {
        logger.info(
          `${receiving.symbol} lockup ${lockupId} of Chain Swap ${swapId} has ${have} confirmations; going on`,
        );
      }
      return undefined;
    }
    const closed = options.stop();
    if (closed !== undefined) {
      return `LOCKUP_UNCONFIRMED: ${receiving.symbol} lockup ${lockupId} has ${have} of the ${needed} confirmations needed, and ${closed}`;
    }
    if (!said) {
      said = true;
      logger.info(
        `Waiting for ${needed} confirmations of ${receiving.symbol} lockup ${lockupId} of Chain Swap ${swapId} before locking (it has ${have})`,
      );
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, options.pollMs ?? CONFIRMATION_POLL_MS);
    });
  }
};

export type OutsideCheck = {
  logger: Logger;
  swapId: string;
  lockupId: string;
  lockupVout?: number | null;
  /** The chain of the user's lockup */
  receiving: IChainClient;
  /** The chain SwapSha locks on */
  sending: IChainClient;
  /** SwapSha's timeout on the sending chain */
  timeoutBlockHeight: number;
  turns: WalkTurns;
  /** Runs one D26 pass per wallet at a time (not the chain swap lock) */
  oneGuardAtATime: <T>(symbol: string, pass: () => Promise<T>) => Promise<T>;
  /** How often the lock window's height is read (tests) */
  windowPollMs?: number;
};

/**
 * The checks before SwapSha locks, run outside the chain swap lock: D18 on
 * the user's lockup, then the D26 pass over SwapSha's coins on the sending
 * chain. Both stop once the swap can no longer be locked in time (patch
 * 0068) and at the D63 limits. Throws only when the lockup cannot be read
 * from its node.
 */
export const checkLockupOutsideLock = async ({
  logger,
  swapId,
  lockupId,
  lockupVout,
  receiving,
  sending,
  timeoutBlockHeight,
  turns,
  oneGuardAtATime,
  windowPollMs,
}: OutsideCheck): Promise<LockupCheckResult> => {
  const lockupHex = await receiving.getRawTransaction(lockupId, {
    vout: lockupVout,
  });
  // Patch 0068: the checks may run as long as the swap can still be locked
  // with MIN_BLOCKS_LEFT_TO_LOCK blocks to spare, and no longer
  const lockWindow = watchLockWindow(sending, timeoutBlockHeight, windowPollMs);
  try {
    await lockWindow.poll();

    // One turn per walk, taken when the walk first reads history
    const turn = (label: string, symbol: string) => {
      let end: (() => void) | undefined;
      let asked = false;
      return {
        beforeWalk: async () => {
          if (asked) return;
          asked = true;
          const since = Date.now();
          const mustWait = turns.full;
          if (mustWait) {
            logger.info(
              `${label} of Chain Swap ${swapId} must read history from the ${symbol} node and waits for its turn (D59: ${turns.walking} walk(s) running, ${turns.queued} waiting ahead)`,
            );
          }
          end = await turns.take(symbol, lockWindow.stop);
          if (mustWait) {
            logger.info(
              `${label} of Chain Swap ${swapId} starts to read history after waiting ${Math.round((Date.now() - since) / 1000)}s for its turn (D59)`,
            );
          }
        },
        end: () => end?.(),
      };
    };

    // Patch 0068: the check can take long on a pruned node, so it says when
    // it starts, how it is getting on, how it ended and, when it passes, why
    logger.info(
      `D18: checking that ${receiving.symbol} lockup ${lockupId} of Chain Swap ${swapId} exists on its own chain only, for as long as at least ${MIN_BLOCKS_LEFT_TO_LOCK} ${sending.symbol} blocks would be left before its timeout at ${timeoutBlockHeight}`,
    );
    const progress = watchWalk(
      (line) => logger.info(line),
      `D18 check of Chain Swap ${swapId}`,
    );
    // D63: the check stops at these limits so it cannot take the server down
    const budget = new WalkBudget(D18_LIMITS);
    const d18Turn = turn('D18 check', receiving.symbol);
    let replay: string | undefined;
    let proof: string | undefined;
    let outcome = 'stopped by an error';
    const undoBefore = undoLookupCounts();
    try {
      replay = await checkLockupReplay(
        lockupId,
        lockupHex,
        sending,
        receiving,
        {
          stop: lockWindow.stop,
          onVisit: progress.onVisit,
          onProof: (found) => {
            proof = found;
          },
          budget,
          beforeWalk: d18Turn.beforeWalk,
        },
      );
      outcome = replay === undefined ? 'passed' : 'refused the lockup';
    } finally {
      d18Turn.end();
      const { visits, elapsedMs } = progress.stop();
      logger.info(
        `D18 check of Chain Swap ${swapId} ${outcome} after ${visits} transaction(s) in ${Math.round(elapsedMs / 1000)}s (D63: used ${budget.describe()}; ${describeUndoLookups(undoBefore)})${proof === undefined ? '' : `: ${proof}`}`,
      );
    }
    if (replay !== undefined) {
      logger.error(`Refusing to lock for Chain Swap ${swapId}: ${replay}`);
      return { lockupId, refusal: storedReason(`REPLAY_FLAGGED: ${replay}`) };
    }

    // SwapSha D26 at lockup time: the startup guard cannot see deposits made
    // while running. This pass does the walking; the short pass inside the
    // lock, right before the wallet picks coins, decides.
    const guardTurn = turn('D26 check', sending.symbol);
    try {
      const early = await oneGuardAtATime(sending.symbol, () =>
        guardProviderCoins(logger, swapId, sending, receiving, {
          stop: lockWindow.stop,
          beforeWalk: guardTurn.beforeWalk,
        }),
      );
      if (early !== undefined) {
        logger.warn(
          `Before the lockup of Chain Swap ${swapId} (checked again right before it): ${early}`,
        );
      }
    } finally {
      guardTurn.end();
    }

    // The checks above often take longer than a block; what is still
    // missing of the lockup's confirmations is waited for here
    const unconfirmed = await waitForLockupConfirmations({
      logger,
      swapId,
      lockupId,
      receiving,
      lockupVout,
      stop: lockWindow.stop,
      pollMs: windowPollMs,
    });
    if (unconfirmed !== undefined) {
      logger.error(`Refusing to lock for Chain Swap ${swapId}: ${unconfirmed}`);
      return { lockupId, refusal: storedReason(unconfirmed) };
    }

    return { lockupId };
  } finally {
    lockWindow.close();
  }
};
