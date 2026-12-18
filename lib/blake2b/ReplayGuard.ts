import type { IChainClient } from '../chain/ChainClient';
import {
  classifyNearestFirst,
  rememberUnique,
  seededMemo,
} from './ProviderCoins';
import {
  D18_LIMITS,
  WalkBudget,
  type WalkStop,
  rememberTransaction,
} from './PrunedHistory';
import { isBlake2bCurrency } from './SighashMode';

/**
 * D18: before the backend locks its side of a chain swap, make sure the
 * user's lockup cannot also exist on the other chain.
 *
 * A transaction spending coins from before the fork and signed the old way is
 * valid on both chains. If the user's lockup is like that, anyone can replay
 * it onto the other chain, and the backend's view of "the user has paid" no
 * longer matches one chain. So the backend asks the other chain's node:
 *
 * - does that chain already have the transaction? (replayed)
 * - would it accept the transaction now? (replayable)
 *
 * Either answer refuses the swap; the user refunds their lockup after the
 * timeout.
 *
 * A rejection there is not proof of safety. Missing inputs may only mean a
 * replayable parent has not been replayed yet, and non-final only means the
 * other chain has not reached the lockup's nLockTime yet. So on any rejection
 * the backend walks the lockup's ancestry on its own chain (the verdict rules
 * of the D26 wallet guard, read nearest history first: classifyNearestFirst)
 * and refuses unless the lockup provably exists on its own chain only.
 */

/**
 * Patch 0068: blocks that must be left before the swap's timeout on the
 * sending chain when the checks end, or SwapSha does not lock. With fewer,
 * the user has little or no time to claim before SwapSha may refund itself.
 *
 * Review finding M4 (Dec 18): it was 3, which on a chain at three minutes a
 * block can be under ten minutes, and a claim that has not confirmed by the
 * timeout can be answered with SwapSha's refund. Now 8 of the 18 blocks
 * SwapSha's lockup lasts (the package's timeoutDelta.chain, 180 minutes).
 */
export const MIN_BLOCKS_LEFT_TO_LOCK = 8;

/** Patch 0068: how often the lock window's chain height is read */
export const LOCK_WINDOW_POLL_MS = 30_000;

export type ReplayCheckOptions = {
  /**
   * Asked between the walk's steps; a reason stops it and refuses the
   * lockup. SwapSha passes the swap's lock window (watchLockWindow).
   */
  stop?: WalkStop;
  /** Told of every transaction the walk visits (progress log) */
  onVisit?: (txid: string, count: number) => void;
  /** Told why a lockup it passes exists on its own chain only */
  onProof?: (proof: string) => void;
  /**
   * D63: the check's limits and what it used of them. One per check; when
   * none is given the check makes one with D18_LIMITS.
   */
  budget?: WalkBudget;
  /**
   * D59: awaited before the check starts to read the lockup's history
   * from the node. A lockup that is decided before that (already on the
   * other chain, valid there, or proven by the lockup itself) never gets
   * here. A rejection refuses the lockup.
   */
  beforeWalk?: () => Promise<void>;
};

/**
 * Patch 0068: the D18 check may take as long as the swap can still be
 * locked. Seen on mainnet on Dec 8: the walk of a lockup whose history went
 * back through an exchange withdrawal took 1 hour 37 minutes and then proved
 * it, with the swap's window still open, so a fixed time limit would have
 * refused a good swap. Instead the sending chain's height is read every
 * LOCK_WINDOW_POLL_MS, and the walk stops once fewer than
 * MIN_BLOCKS_LEFT_TO_LOCK blocks would be left before the swap's timeout.
 *
 * D59 (Dec 11): the check runs outside the chain swap lock (LockupChecks),
 * so no other swap's claim, expiry or refund waits on it.
 */
export const watchLockWindow = (
  sendingChain: IChainClient,
  timeoutBlockHeight: number,
  intervalMs = LOCK_WINDOW_POLL_MS,
) => {
  let closed: string | undefined;

  const poll = async () => {
    try {
      const { blocks } = await sendingChain.getBlockchainInfo();
      const left = timeoutBlockHeight - blocks;
      if (left < MIN_BLOCKS_LEFT_TO_LOCK) {
        closed = `the swap can no longer be locked in time: ${left} ${sendingChain.symbol} block(s) left before its timeout at ${timeoutBlockHeight}, at least ${MIN_BLOCKS_LEFT_TO_LOCK} needed`;
      }
    } catch {
      // The next poll tries again; the check after the walk reads the
      // height once more before anything is locked
    }
  };

  const timer = setInterval(() => {
    void poll();
  }, intervalMs);
  timer.unref?.();

  return {
    stop: (() => closed) as WalkStop,
    poll,
    close: () => clearInterval(timer),
  };
};

let forkHeight: number | undefined;

/** Set once at startup, from the BLAKE2b node's deployment info. */
export const setReplayForkHeight = (height: number | undefined) => {
  forkHeight = height;
};

export const getReplayForkHeight = (): number | undefined => forkHeight;
export const isReplayPair = (symbolA: string, symbolB: string): boolean =>
  isBlake2bCurrency(symbolA) !== isBlake2bCurrency(symbolB);

export const checkLockupReplay = async (
  lockupTransactionId: string,
  lockupTransactionHex: string,
  otherChain: IChainClient,
  ownChain?: IChainClient,
  options: ReplayCheckOptions = {},
): Promise<string | undefined> => {
  const other = otherChain.symbol;

  try {
    await otherChain.getRawTransaction(lockupTransactionId);
    return `user lockup ${lockupTransactionId} already exists on the ${other} chain (replayed)`;
  } catch {
    // Not known there: the expected case
  }

  const [result] = await otherChain.testMempoolAccept([lockupTransactionHex]);
  if (result?.allowed === true) {
    return `user lockup ${lockupTransactionId} is valid on the ${other} chain too (replayable: pre-fork coins signed without SIGHASH_UNIFIED)`;
  }

  const reason = result?.['reject-reason'] ?? '';
  if (/already|txn-already/i.test(reason)) {
    return `user lockup ${lockupTransactionId} is already in the ${other} mempool (replayed)`;
  }

  if (ownChain === undefined) return undefined;

  if (forkHeight === undefined) {
    return `user lockup ${lockupTransactionId}: fork height unknown, cannot prove it exists on the ${ownChain.symbol} chain only`;
  }

  try {
    // D38: on a node without txindex the walk may not find the confirmed
    // lockup by id; we have its bytes, so it can find it through them.
    // Best effort: bytes that do not parse just leave the walk to the node.
    try {
      rememberTransaction(ownChain.symbol, lockupTransactionHex);
    } catch {
      // The walk still fetches the lockup from the node, and fails closed
    }
    const { blocks } = await ownChain.getBlockchainInfo();
    // D38 S3: start from the unique verdicts already known and keep the new
    // ones, so SwapSha's later claim of this lockup is provable without
    // walking the user's history again
    const memo = seededMemo(ownChain.symbol);
    const { verdict, reason: why } = await classifyNearestFirst(
      ownChain,
      forkHeight,
      blocks,
      lockupTransactionId,
      {
        isBlake2b: isBlake2bCurrency(ownChain.symbol),
        other: otherChain,
        stop: options.stop,
        onVisit: options.onVisit,
        budget: options.budget ?? new WalkBudget(D18_LIMITS),
        beforeWalk: options.beforeWalk,
      },
      memo,
    );
    rememberUnique(ownChain.symbol, memo);
    if (verdict === 'shared') {
      return `user lockup ${lockupTransactionId} is replayable onto the ${other} chain once its ancestry is replayed: ${why}`;
    }
    options.onProof?.(
      `the ${other} node rejected it (${reason === '' ? 'no reason given' : reason}), and ${why}`,
    );
  } catch (error) {
    return `user lockup ${lockupTransactionId}: ${(error as Error).message ?? error}`;
  }

  return undefined;
};
