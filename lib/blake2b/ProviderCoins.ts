import { ripemd160 } from '@noble/hashes/legacy.js';
import { sha256 } from '@noble/hashes/sha2.js';
import fs from 'node:fs';
import type ChainClient from '../chain/ChainClient';
import type { IChainClient } from '../chain/ChainClient';
import type { BlockVerbose, RawTransaction } from '../consts/Types';
import { ChainIdentityError } from './ChainIdentity';
import {
  type FetchHints,
  UnprovableError,
  type WalkBudget,
  type WalkStop,
  WalkStopped,
  fetchTransaction,
  isNotHere,
} from './PrunedHistory';

/**
 * Blueprint 4.4 / D26: every coin in a provider wallet must exist on its own
 * chain only. A coin that also exists on the other chain can be spent there by
 * replaying our transaction, because the SHA-256 chain has no SIGHASH_UNIFIED
 * and the Knots wallet does not opt in on Taproot key-path spends.
 *
 * Checking the coin's own height is not enough. A coin received after the fork
 * is still shared if the transaction that created it spent shared coins and
 * did not opt in: that transaction is valid on both chains, so anyone can
 * replay it and create the same coin on the other side. So we walk each coin's
 * ancestry until the answer is certain:
 *
 *   - confirmed before the fork          -> shared (common history)
 *   - coinbase after the fork            -> unique to this chain
 *   - on the BLAKE2b chain, any input
 *     proven signed with SIGHASH_UNIFIED -> unique (invalid on SHA-256);
 *                                            proven means the spent output fixes
 *                                            which item is the signature (finding E)
 *   - any input unique                   -> unique (missing on the other chain)
 *   - an input the other chain already
 *     spent in a different transaction  -> unique (a conflicting spend: the
 *                                            other chain can never accept it)
 *   - otherwise                          -> shared (replayable)
 *
 * Before the walk, each coin is looked up on the other chain directly: if it is
 * already there, it is shared no matter what the walk would say.
 *
 * Fails closed: a transaction we cannot fetch or a walk longer than
 * `maxVisits` refuses startup. On a node without txindex (D38, the pruned
 * SHA-256 Companion), transactions are found through PrunedHistory, and
 * anything the other chain has is read from there: it is shared history.
 */

export type Uniqueness = 'unique' | 'shared';

type Verdict = { verdict: Uniqueness; reason: string };

type Options = {
  /** True when `client` is the BLAKE2b chain, where opted-in signatures count */
  isBlake2b: boolean;
  maxVisits?: number;
  /**
   * The other chain's client. When given, a post-fork transaction whose input
   * the other chain has already spent in a different, confirmed transaction
   * counts as unique: it conflicts with that chain's history, so it can never
   * be valid there. This is how a coin from before the fork is split.
   */
  other?: IChainClient;
  /**
   * How many blocks deep that conflicting spend must be before the split is
   * trusted. A reorg on the other chain that drops the spend would undo the
   * split, so a shallower spend counts as shared for now (retry later).
   * Defaults to the value set with setConflictDepth.
   */
  minConflictDepth?: number;
  /**
   * Patch 0068: asked at every transaction and between block filter
   * batches; a reason stops the walk with a WalkStopped, which the caller
   * treats as "cannot prove"
   */
  stop?: WalkStop;
  /** Patch 0068: told of every transaction the walk visits (progress log) */
  onVisit?: (txid: string, count: number) => void;
  /**
   * D63: the limits of a D18 check (classifyNearestFirst). classifyCoin,
   * the walk of the D26 wallet guard, has no limits and does not use it.
   */
  budget?: WalkBudget;
  /**
   * D59: awaited each time the walk is about to read a transaction's
   * parents, which is where a check stops being quick. The caller uses it
   * to make history walks take turns; a rejection ends the walk.
   */
  beforeWalk?: () => Promise<void>;
};

/** Testnet default; Boltz raises it on mainnet at startup. */
export const DEFAULT_CONFLICT_DEPTH = 6;
export const MAINNET_CONFLICT_DEPTH = 100;
let conflictDepth = DEFAULT_CONFLICT_DEPTH;

/** Set once at startup from the configured network. */
export const setConflictDepth = (depth: number) => {
  if (!Number.isInteger(depth) || depth < 1) {
    throw new ChainIdentityError(
      `conflict depth must be a positive integer, got ${depth}`,
    );
  }
  conflictDepth = depth;
};

const SIGHASH_UNIFIED = 0x20;

/** True when a witness element is a signature carrying the SIGHASH_UNIFIED bit. */
export const isUnifiedSignature = (element: string): boolean => {
  if (element.length < 2) return false;
  const bytes = element.length / 2;
  const hashType = parseInt(element.slice(-2), 16);
  if ((hashType & SIGHASH_UNIFIED) === 0) return false;
  // Schnorr with an explicit hash type
  if (bytes === 65) return true;
  // DER: 0x30, length of the rest minus the hash type byte
  return (
    element.startsWith('30') &&
    parseInt(element.slice(2, 4), 16) === bytes - 3 &&
    bytes >= 9 &&
    bytes <= 73
  );
};

const hexOf = (bytes: Uint8Array) => Buffer.from(bytes).toString('hex');
const hash160Hex = (hex: string) =>
  hexOf(ripemd160(sha256(Buffer.from(hex, 'hex'))));

/** The data pushes of a script made of data pushes only, else undefined. */
export const dataPushes = (hex: string): string[] | undefined => {
  const bytes = Buffer.from(hex, 'hex');
  const pushes: string[] = [];
  let i = 0;
  while (i < bytes.length) {
    const op = bytes[i++];
    let length: number;
    if (op >= 0x01 && op <= 0x4b) {
      length = op;
    } else if (op === 0x4c && i + 1 <= bytes.length) {
      length = bytes[i++];
    } else if (op === 0x4d && i + 2 <= bytes.length) {
      length = bytes.readUInt16LE(i);
      i += 2;
    } else {
      return undefined;
    }
    if (i + length > bytes.length) return undefined;
    pushes.push(bytes.subarray(i, i + length).toString('hex'));
    i += length;
  }
  return pushes;
};

/**
 * The second reviewer's finding E (Dec 21): the signature of `input` that
 * the output it spends
 * proves is checked, or undefined when the output's type does not prove any.
 * What a witness item looks like proves nothing: in a P2WSH or tapscript
 * spend the spender chooses the items and the script decides which one is
 * checked, so a junk item ending in 0x21 can sit beside a real legacy
 * signature. Only these cases fix the position of the signature, each tied to
 * the spent output by its hash or key:
 *
 *   P2WPKH         witness [signature, key], hash160(key) is the program
 *   P2PKH          scriptSig <signature> <key>, hash160(key) is the hash
 *   P2SH-P2WPKH    scriptSig <0014 hash160(key)>, witness [signature, key]
 *   P2TR key path  witness [signature], the only item
 *
 * Everything else (P2WSH, P2SH, tapscript, bare scripts) is not proven.
 */
export const provenSignature = (
  input: RawTransaction['vin'][number],
  spentScript: string,
): string | undefined => {
  const witness = input.txinwitness ?? [];
  const scriptSig = input.scriptSig?.hex ?? '';
  const spent = spentScript.toLowerCase();

  const witnessKeyHash = /^0014([0-9a-f]{40})$/.exec(spent)?.[1];
  if (witnessKeyHash !== undefined) {
    return scriptSig === '' &&
      witness.length === 2 &&
      /^0[23][0-9a-f]{64}$/.test(witness[1]) &&
      hash160Hex(witness[1]) === witnessKeyHash
      ? witness[0]
      : undefined;
  }

  if (/^5120[0-9a-f]{64}$/.test(spent)) {
    return scriptSig === '' && witness.length === 1 ? witness[0] : undefined;
  }

  const keyHash = /^76a914([0-9a-f]{40})88ac$/.exec(spent)?.[1];
  if (keyHash !== undefined) {
    const pushes = dataPushes(scriptSig);
    return witness.length === 0 &&
      pushes?.length === 2 &&
      hash160Hex(pushes[1]) === keyHash
      ? pushes[0]
      : undefined;
  }

  const scriptHash = /^a914([0-9a-f]{40})87$/.exec(spent)?.[1];
  if (scriptHash !== undefined) {
    const pushes = dataPushes(scriptSig);
    const redeem = pushes?.length === 1 ? pushes[0] : undefined;
    return redeem !== undefined &&
      /^0014[0-9a-f]{40}$/.test(redeem) &&
      hash160Hex(redeem) === scriptHash &&
      witness.length === 2 &&
      hash160Hex(witness[1]) === redeem.slice(4)
      ? witness[0]
      : undefined;
  }

  return undefined;
};

/** Cheap filter: could this input be a SIGHASH_UNIFIED signed spend? */
const mayBeUnified = (input: RawTransaction['vin'][number]): boolean =>
  (input.txinwitness ?? []).some(isUnifiedSignature) ||
  (dataPushes(input.scriptSig?.hex ?? '') ?? []).some(isUnifiedSignature);

/**
 * True when an input of the transaction is proven to carry a signature made
 * with SIGHASH_UNIFIED: the output it spends fixes which item is the
 * signature (provenSignature), and that item has the unified bit. The
 * transaction is valid on the BLAKE2b chain, so the signature verified
 * there, and it cannot verify on the SHA-256 chain. `spentScript` reads the
 * scriptPubKey of an output being spent; undefined when it cannot be read,
 * which counts as not proven.
 */
export const optsIn = async (
  tx: RawTransaction,
  spentScript: (
    input: RawTransaction['vin'][number],
  ) => Promise<string | undefined>,
): Promise<boolean> => {
  for (const input of tx.vin) {
    if (!mayBeUnified(input)) continue;
    const script = await spentScript(input);
    if (script === undefined) continue;
    const signature = provenSignature(input, script);
    if (signature !== undefined && isUnifiedSignature(signature)) return true;
  }
  return false;
};

const isCoinbase = (tx: RawTransaction) =>
  tx.vin.length === 1 &&
  (tx.vin[0] as unknown as { coinbase?: string }).coinbase !== undefined;

// RpcClient rejects a null result with this string; gettxout answers null
// for "no such unspent output".
const NO_RESULT_RPC = 'no result in RPC response';

/**
 * The height a coinbase carries itself (BIP34: the first push of its
 * scriptSig, a little-endian number). Third review, P1 (Dec 20): worked out
 * from its confirmations and a tip read earlier, the height is one too low
 * when a block arrives in between, and the wrong block of the other chain
 * is then asked for. Undefined when the script does not start with a height.
 */
export const coinbaseHeight = (tx: RawTransaction): number | undefined => {
  const script = (tx.vin[0] as unknown as { coinbase?: string } | undefined)
    ?.coinbase;
  const bytes = Buffer.from(script ?? '', 'hex');
  const length = bytes[0];
  if (length === undefined) return undefined;
  // OP_1 to OP_16, the first blocks of a test chain
  if (length >= 0x51 && length <= 0x60) return length - 0x50;
  if (length < 1 || length > 5 || bytes.length < 1 + length) return undefined;
  // The top bit is the sign, and no height is negative
  if ((bytes[length] & 0x80) !== 0) return undefined;
  return bytes.readUIntLE(1, length);
};

/** The height of a confirmed transaction's block, from its confirmations */
const heightOf = (tx: RawTransaction, tip: number): number | undefined =>
  tx.confirmations !== undefined && tx.confirmations > 0
    ? tip - tx.confirmations + 1
    : undefined;
const NOT_FOUND = /No such mempool or blockchain transaction/i;

const errorText = (error: unknown) =>
  typeof error === 'string' ? error : ((error as Error)?.message ?? `${error}`);

/**
 * D38: the other chain's node has no txindex (the pruned SHA-256 Companion),
 * so "not found" there does not mean "not on that chain".
 */
class NoIndexOnOther extends ChainIdentityError {}

/** The other chain's confirmed transaction, or undefined when it has none. */
const fetchOnOther = async (
  other: IChainClient,
  txid: string,
): Promise<RawTransaction | undefined> => {
  try {
    return await other.getRawTransactionVerbose(txid);
  } catch (error) {
    if (NOT_FOUND.test(errorText(error))) return undefined;
    if (isNotHere(error)) {
      throw new NoIndexOnOther(
        `${other.symbol} node has no txindex: cannot tell whether ${txid} is on its chain`,
      );
    }
    throw new ChainIdentityError(
      `${other.symbol} node: cannot look up ${txid} to check for a conflicting spend (is txindex=1 set?): ${errorText(error)}`,
    );
  }
};

// Blocks are immutable by hash, so a scan can be shared across one walk
const blockCache = new Map<string, BlockVerbose>();
const BLOCK_CACHE_MAX = 500;

const cachedBlock = async (
  other: Partial<ChainClient>,
  hash: string,
): Promise<BlockVerbose> => {
  const hit = blockCache.get(hash);
  if (hit !== undefined) return hit;
  const block = await other.getBlockVerbose!(hash);
  if (blockCache.size >= BLOCK_CACHE_MAX) {
    blockCache.delete(blockCache.keys().next().value!);
  }
  blockCache.set(hash, block);
  return block;
};

/**
 * Depth of the confirmed spend of `txid:vout` on the other chain if it lies
 * within the last `window` blocks, or undefined when it is deeper than that.
 * Only called once gettxout has shown the output is spent in a confirmed
 * block, so not finding it near the tip means it is at least `window` deep.
 */
const recentSpendDepth = async (
  other: IChainClient,
  txid: string,
  vout: number,
  window: number,
): Promise<number | undefined> => {
  const client = other as Partial<ChainClient>;
  if (client.getBlockVerbose === undefined) {
    throw new ChainIdentityError(
      `${other.symbol} node: cannot read blocks to check how deep a conflicting spend is`,
    );
  }
  const { blocks: tip } = await other.getBlockchainInfo();
  for (let depth = 1; depth <= window && tip - depth + 1 >= 0; depth++) {
    const block = await cachedBlock(
      client,
      await other.getBlockhash(tip - depth + 1),
    );
    const spends = block.tx.some((t) =>
      t.vin.some((i) => i.txid === txid && i.vout === vout),
    );
    if (spends) return depth;
  }
  return undefined;
};

/**
 * Whether `tx` can never be valid on the other chain: one of its inputs
 * exists in a confirmed block there and is already spent there, `tx` itself
 * is not on that chain, so something else spent it. That spend must be at
 * least `depth` blocks deep, or a reorg could undo it; a shallower one gives
 * 'shallow' (shared for now). Undefined when no input conflicts. Fails
 * closed on any lookup error other than "not found".
 *
 * D38: against a node without txindex this cannot be shown, because absence
 * there proves nothing. Then there is no rescue (undefined) and the coin
 * stays shared, so the caller refuses it with its root cause, not with an
 * error about the other node's lookups.
 */
export const conflictOnOther = async (
  other: IChainClient,
  tx: RawTransaction,
  depth = conflictDepth,
): Promise<{ verdict: Uniqueness; reason: string } | undefined> => {
  try {
    return await findConflictOnOther(other, tx, depth);
  } catch (error) {
    if (error instanceof NoIndexOnOther) return undefined;
    throw error;
  }
};

const findConflictOnOther = async (
  other: IChainClient,
  tx: RawTransaction,
  depth: number,
): Promise<{ verdict: Uniqueness; reason: string } | undefined> => {
  const rpc = (other as Partial<ChainClient>).rpc;
  if (rpc === undefined) return undefined;

  if ((await fetchOnOther(other, tx.txid)) !== undefined) return undefined;

  let shallow: string | undefined;
  for (const input of tx.vin) {
    let unspent: unknown;
    try {
      // Confirmed blocks only: a mempool spend there proves nothing
      unspent = await rpc.call(other, 'gettxout', [
        input.txid,
        input.vout,
        false,
      ]);
    } catch (error) {
      if (errorText(error) !== NO_RESULT_RPC) {
        throw new ChainIdentityError(
          `${other.symbol} node: gettxout ${input.txid}:${input.vout} failed: ${errorText(error)}`,
        );
      }
      unspent = null;
    }
    if (unspent !== null && unspent !== undefined) continue;

    const parent = await fetchOnOther(other, input.txid);
    if (
      parent === undefined ||
      parent.confirmations === undefined ||
      parent.confirmations <= 0
    ) {
      continue;
    }

    const found = await recentSpendDepth(
      other,
      input.txid,
      input.vout,
      depth - 1,
    );
    if (found === undefined) {
      return {
        verdict: 'unique',
        reason: `${tx.txid} spends ${input.txid}:${input.vout}, which the ${other.symbol} chain already spent in a different transaction at least ${depth} blocks deep`,
      };
    }
    shallow ??= `${tx.txid} conflicts with a spend of ${input.txid}:${input.vout} on the ${other.symbol} chain that is only ${found} block(s) deep; needs ${depth} before the split is trusted`;
  }

  return shallow === undefined
    ? undefined
    : { verdict: 'shared', reason: shallow };
};

/**
 * Reads the scriptPubKey of an output an input spends, from the transaction
 * that made it. A transaction that cannot be read is not proven (undefined),
 * except that a stopped walk stays stopped.
 */
const spentScriptReader =
  (client: IChainClient, forkHeight: number, options: Options) =>
  async (input: RawTransaction['vin'][number]): Promise<string | undefined> => {
    try {
      const parent = await fetchTransaction(client, input.txid, {
        oracle: options.other,
        floor: forkHeight,
        stop: options.stop,
        budget: options.budget,
      });
      return parent.vout?.[input.vout]?.scriptPubKey?.hex;
    } catch (error) {
      if (error instanceof WalkStopped) throw error;
      return undefined;
    }
  };

/**
 * What a transaction proves by itself, without its inputs: confirmed before
 * the fork (shared), a post-fork coinbase, or on the BLAKE2b chain an input
 * signed with SIGHASH_UNIFIED (unique). Undefined when its inputs decide.
 */
const directVerdict = async (
  tx: RawTransaction,
  tip: number,
  forkHeight: number,
  isBlake2b: boolean,
  spentScript: (
    input: RawTransaction['vin'][number],
  ) => Promise<string | undefined>,
): Promise<Verdict | undefined> => {
  const height =
    tx.confirmations !== undefined && tx.confirmations > 0
      ? tip - tx.confirmations + 1
      : undefined;
  if (height !== undefined && height < forkHeight) {
    return {
      verdict: 'shared',
      reason: `ancestor ${tx.txid} confirmed at ${height}, before the fork`,
    };
  }
  if (isCoinbase(tx)) {
    return { verdict: 'unique', reason: `post-fork coinbase ${tx.txid}` };
  }
  if (isBlake2b && (await optsIn(tx, spentScript))) {
    return {
      verdict: 'unique',
      reason: `${tx.txid} is signed with SIGHASH_UNIFIED`,
    };
  }
  return undefined;
};

export const classifyCoin = async (
  client: IChainClient,
  forkHeight: number,
  tip: number,
  txid: string,
  options: Options,
  memo = new Map<string, Verdict>(),
  visits = { count: 0 },
  // D38: where to look when the node has no txindex (the spending child, an
  // output that may be unspent); the other chain is always passed as oracle
  hints: FetchHints = {},
): Promise<Verdict> => {
  const known = memo.get(txid);
  if (known !== undefined) return known;

  if (++visits.count > (options.maxVisits ?? 5_000)) {
    throw new ChainIdentityError(
      `${client.symbol} wallet: coin ancestry is longer than ${options.maxVisits ?? 5_000} transactions; cannot prove it exists on this chain only`,
    );
  }
  const stopReason = options.stop?.();
  if (stopReason !== undefined) {
    throw new WalkStopped(
      `${client.symbol}: the ancestry check stopped after ${visits.count - 1} transaction(s), so the coin is not proven to exist on this chain only: ${stopReason}`,
    );
  }
  options.onVisit?.(txid, visits.count);

  let tx: RawTransaction;
  try {
    tx = await fetchTransaction(client, txid, {
      ...hints,
      oracle: options.other,
      // SHA-256-only history starts at the fork; older is shared history
      floor: forkHeight,
      stop: options.stop,
    });
  } catch (error) {
    if (error instanceof WalkStopped) throw error;
    throw cannotFetch(client, txid, error);
  }

  let result: Verdict;
  const direct = await coinbaseAlsoThere(
    await directVerdict(
      tx,
      tip,
      forkHeight,
      options.isBlake2b,
      spentScriptReader(client, forkHeight, options),
    ),
    tx,
    options.other,
    heightOf(tx, tip),
  );
  if (direct !== undefined) {
    result = direct;
  } else {
    result = {
      verdict: 'shared',
      reason: `${txid} spends only shared coins without SIGHASH_UNIFIED, so it can be replayed`,
    };
    // One unique input is enough. An input whose ancestry cannot be found
    // (D38, a node without txindex) is skipped while the others are tried;
    // if none proves the coin unique, the coin is unprovable, not shared.
    let unprovable: UnprovableError | undefined;
    const childHeight =
      tx.confirmations !== undefined && tx.confirmations > 0
        ? tip - tx.confirmations + 1
        : undefined;
    // Patch 0068: an input already known unique (earlier in this walk, or a
    // verdict kept from an earlier check) decides at once, before a deep
    // walk of the inputs ahead of it
    const knownUnique = tx.vin
      .map((input) => memo.get(input.txid))
      .find((parent) => parent?.verdict === 'unique');
    if (knownUnique !== undefined) {
      result = knownUnique;
    } else {
      // D59: from here on the check reads history; the caller may make it
      // wait for its turn
      await options.beforeWalk?.();
    }
    const toWalk = knownUnique === undefined ? tx.vin : [];
    for (const [index, input] of toWalk.entries()) {
      let parent: Verdict;
      try {
        parent = await classifyCoin(
          client,
          forkHeight,
          tip,
          input.txid,
          options,
          memo,
          visits,
          {
            child: {
              txid: tx.txid,
              blockhash: tx.blockhash,
              input: index,
              height: childHeight,
              spends: input,
            },
            vout: input.vout,
          },
        );
      } catch (error) {
        if (!(error instanceof UnprovableError)) throw error;
        unprovable ??= error;
        continue;
      }
      if (parent.verdict === 'unique') {
        result = parent;
        break;
      }
    }
    let shallowSplit = false;
    if (result.verdict === 'shared' && options.other !== undefined) {
      const conflict = await conflictOnOther(
        options.other,
        tx,
        options.minConflictDepth ?? conflictDepth,
      );
      if (conflict !== undefined) {
        result = conflict;
        shallowSplit = conflict.verdict === 'shared';
      }
    }
    if (result.verdict === 'shared' && unprovable !== undefined) {
      throw unprovable;
    }
    if (result.verdict === 'shared' && !shallowSplit) {
      // Name the root cause only: nesting every hop grows without bound
      const first = memo.get(tx.vin[0].txid);
      if (first !== undefined) {
        result = {
          verdict: 'shared',
          reason: first.reason.startsWith('ancestor ')
            ? first.reason
            : `${txid} spends shared coins without SIGHASH_UNIFIED`,
        };
      }
    }
  }

  memo.set(txid, result);
  return result;
};

/** Not found anywhere (D38) is unprovable; anything else is a broken node */
const cannotFetch = (client: IChainClient, txid: string, error: unknown) => {
  const message = `${client.symbol} wallet: cannot fetch ancestor ${txid} to check it against the fork (is txindex=1 set?): ${(error as Error).message ?? error}`;
  return error instanceof UnprovableError
    ? new UnprovableError(message)
    : new ChainIdentityError(message);
};

/**
 * D63 (patch 0073): the walk of a D18 check. Same verdict rules as
 * classifyCoin, but the history is read level by level: the transaction,
 * then all its parents, then all their parents, and so on. The first proof
 * found is therefore the nearest one, and the check's limits (options.budget)
 * are spent on near history before far history.
 *
 * Why (Dec 11, swap kamSb3HUCzy4): the user's wallet had merged four coins,
 * one of them received from SwapSha the night before and provable two steps
 * back, the others withdrawn from an exchange. A walk that goes deep into
 * one input at a time uses up its limits in the exchange's history when
 * that input comes first, and refuses a payment it could have proven.
 *
 * One unique ancestor reached through transactions after the fork is
 * enough: every transaction between it and the coin spends a coin the other
 * chain cannot have. Each transaction is fetched once and counted
 * (options.budget), and onVisit is told of each fetch.
 */
export const classifyNearestFirst = async (
  client: IChainClient,
  forkHeight: number,
  tip: number,
  txid: string,
  options: Options & { budget: WalkBudget },
  memo = new Map<string, Verdict>(),
): Promise<Verdict> => {
  const known = memo.get(txid);
  if (known !== undefined) return known;

  const { budget } = options;
  // The transaction a node was first reached from, back to `txid`
  type Node = { txid: string; child?: Node; hints: FetchHints };

  // A unique ancestor makes every transaction down to the coin unique
  const proven = (node: Node, verdict: Verdict): Verdict => {
    for (let at: Node | undefined = node; at !== undefined; at = at.child) {
      memo.set(at.txid, verdict);
    }
    return verdict;
  };

  const queued = new Set<string>([txid]);
  let level: Node[] = [{ txid, hints: {} }];
  let asked = false;
  let unprovable: UnprovableError | undefined;
  // Why the coin is shared, when it is: a split that is still too shallow
  // says more than the common history every coin goes back to
  let shallow: Verdict | undefined;
  let beforeFork: Verdict | undefined;
  const walked: string[] = [];

  while (level.length > 0) {
    const next: Node[] = [];
    for (const node of level) {
      const stopReason = options.stop?.();
      if (stopReason !== undefined) {
        throw new WalkStopped(
          `${client.symbol}: the ancestry check stopped after ${budget.used.transactions} transaction(s), so the coin is not proven to exist on this chain only: ${stopReason}`,
        );
      }

      budget.spend('transactions', client.symbol);
      options.onVisit?.(node.txid, budget.used.transactions);
      let tx: RawTransaction;
      try {
        tx = await fetchTransaction(client, node.txid, {
          ...node.hints,
          oracle: options.other,
          // SHA-256-only history starts at the fork; older is shared history
          floor: forkHeight,
          stop: options.stop,
          budget,
        });
      } catch (error) {
        if (error instanceof WalkStopped) throw error;
        const wrapped = cannotFetch(client, node.txid, error);
        if (!(wrapped instanceof UnprovableError)) throw wrapped;
        // D38: not found on a node without txindex. The other branches may
        // still prove the coin; if none does, it is unprovable, not shared.
        unprovable ??= wrapped;
        continue;
      }

      let direct: Verdict | undefined;
      try {
        direct = await coinbaseAlsoThere(
          await directVerdict(
            tx,
            tip,
            forkHeight,
            options.isBlake2b,
            spentScriptReader(client, forkHeight, options),
          ),
          tx,
          options.other,
          heightOf(tx, tip),
        );
      } catch (error) {
        if (!(error instanceof UnprovableError)) throw error;
        // N2: the other chain could not be asked about this coinbase. The
        // other branches may still prove the coin.
        unprovable ??= error;
        continue;
      }
      if (direct?.verdict === 'unique') return proven(node, direct);
      if (direct !== undefined) {
        // Confirmed before the fork: shared, and so is all behind it
        memo.set(node.txid, direct);
        beforeFork ??= direct;
        continue;
      }
      walked.push(node.txid);

      if (options.other !== undefined) {
        const conflict = await conflictOnOther(
          options.other,
          tx,
          options.minConflictDepth ?? conflictDepth,
        );
        if (conflict?.verdict === 'unique') return proven(node, conflict);
        if (conflict !== undefined) shallow ??= conflict;
      }

      const height =
        tx.confirmations !== undefined && tx.confirmations > 0
          ? tip - tx.confirmations + 1
          : undefined;
      for (const [index, input] of tx.vin.entries()) {
        const parent = memo.get(input.txid);
        // Known from an earlier check, or from SwapSha's own coins
        if (parent?.verdict === 'unique') return proven(node, parent);
        if (parent !== undefined) {
          if (parent.reason.startsWith('ancestor ')) beforeFork ??= parent;
          continue;
        }
        if (queued.has(input.txid)) continue;
        queued.add(input.txid);
        next.push({
          txid: input.txid,
          child: node,
          hints: {
            child: {
              txid: tx.txid,
              blockhash: tx.blockhash,
              input: index,
              height,
              spends: input,
            },
            vout: input.vout,
          },
        });
      }
    }

    // D59: from here on the check reads history; the caller may make it
    // wait for its turn
    if (next.length > 0 && !asked) {
      asked = true;
      await options.beforeWalk?.();
    }
    level = next;
  }

  if (unprovable !== undefined) throw unprovable;

  // Every branch ends in common history and nothing splits it
  const result: Verdict = shallow ??
    beforeFork ?? {
      verdict: 'shared',
      reason: `${txid} spends only shared coins without SIGHASH_UNIFIED, so it can be replayed`,
    };
  for (const id of walked) {
    memo.set(id, result);
  }
  return result;
};

// RpcClient rejects a null result with this string; gettxout answers null
// for "no such unspent output", which is the answer we hope for.
const NO_RESULT = 'no result in RPC response';

const gettxout = async (
  rpc: NonNullable<Partial<ChainClient>['rpc']>,
  other: IChainClient,
  txid: string,
  vout: number,
): Promise<unknown> => {
  try {
    return await rpc.call(other, 'gettxout', [txid, vout, true]);
  } catch (error) {
    if (error === NO_RESULT || (error as Error)?.message === NO_RESULT) {
      return null;
    }
    throw error;
  }
};

/**
 * Refuse to start when any confirmed coin in `client`'s wallet could also
 * exist on `other`'s chain. Unconfirmed coins are checked too: an incoming
 * deposit is unconfirmed at first, and skipping it would let the guard pass
 * an empty-looking wallet whose coins then confirm unchecked. The walk
 * handles them (no height yet, so it goes straight to the inputs).
 */
export const verifyProviderCoins = async (
  client: IChainClient,
  other: IChainClient,
  forkHeight: number,
  options: Options,
): Promise<string> => {
  const [utxos, info] = await Promise.all([
    client.listUnspent(0),
    client.getBlockchainInfo(),
  ]);
  const tip = info.blocks;
  const memo = seededMemo(client.symbol);
  const visits = { count: 0 };

  // Every Core-backed client has rpc(); a mock in a unit test may not
  const rpc = (other as Partial<ChainClient>).rpc;
  const unprovable: Quarantined[] = [];

  for (const utxo of utxos) {
    const outpoint = `${utxo.txid}:${utxo.vout}`;

    if (rpc !== undefined) {
      const there = await gettxout(rpc, other, utxo.txid, utxo.vout);
      if (there !== null && there !== undefined) {
        throw new ChainIdentityError(
          `${client.symbol} wallet coin ${outpoint} (${utxo.amount}) also exists on the ${other.symbol} chain. Move it out or fund a fresh wallet with coins unique to this chain.`,
        );
      }
    }

    let verdict: Verdict;
    try {
      verdict = await classifyCoin(
        client,
        forkHeight,
        tip,
        utxo.txid,
        options,
        memo,
        visits,
        { vout: utxo.vout },
      );
    } catch (error) {
      if (!(error instanceof UnprovableError)) throw error;
      unprovable.push({ outpoint, amount: utxo.amount, reason: error.message });
      continue;
    }
    if (verdict.verdict === 'shared') {
      throw new ChainIdentityError(
        `${client.symbol} wallet coin ${outpoint} (${utxo.amount}) can exist on the ${other.symbol} chain too: ${verdict.reason}. Move it out or fund a fresh wallet with coins unique to this chain.`,
      );
    }
  }

  rememberUnique(client.symbol, memo);

  if (unprovable.length === 0) {
    return `${client.symbol} wallet: ${utxos.length} coin(s), all unique to this chain (fork at ${forkHeight}, ${visits.count} transaction(s) checked)`;
  }
  // D38 S3: a coin SwapSha cannot prove unique is locked, not spent. The
  // lock is in memory only, so the next start (or a node restart) checks it
  // again, by which time it may be provable.
  await lockCoins(client, unprovable, false);
  return `${client.symbol} wallet: ${utxos.length - unprovable.length} of ${utxos.length} coin(s) unique to this chain (fork at ${forkHeight}, ${visits.count} transaction(s) checked); ${unprovable.length} could not be proven on a node without txindex and are locked until the next start: ${unprovable
    .slice(0, 5)
    .map((q) => `${q.outpoint} (${q.amount})`)
    .join(', ')}${unprovable.length > 5 ? ', ...' : ''}`;
};

/** lockunspent through the wallet path; persistent or in memory only */
const lockCoins = async (
  client: IChainClient,
  coins: Quarantined[],
  persistent: boolean,
) => {
  // lockunspent is a wallet method: it must go to /wallet/<name>, because
  // a node with several wallets loaded refuses it on the node path
  const walletRpc = (client as Partial<ChainClient>).walletRpc;
  if (walletRpc === undefined) {
    throw new ChainIdentityError(
      `${client.symbol} wallet: cannot lock ${coins.length} coin(s): ${coins
        .map((q) => q.reason)
        .join('; ')}`,
    );
  }
  const outpoints = coins.map((q) => {
    const [txid, vout] = q.outpoint.split(':');
    return { txid, vout: Number(vout) };
  });
  try {
    await lockOutpoints(client, walletRpc, outpoints, persistent);
  } catch (error) {
    // D59: checks of different swaps no longer run one after the other, so
    // another check may have locked one of these coins a moment ago. The
    // node then refuses the whole call. Lock them one by one; a coin that
    // is already locked is where it should be.
    if (!ALREADY_LOCKED.test(errorText(error))) throw error;
    for (const outpoint of outpoints) {
      try {
        await lockOutpoints(client, walletRpc, [outpoint], persistent);
      } catch (single) {
        if (!ALREADY_LOCKED.test(errorText(single))) throw single;
      }
    }
  }
};

const ALREADY_LOCKED = /already locked/i;

const lockOutpoints = async (
  client: IChainClient,
  walletRpc: NonNullable<Partial<ChainClient>['walletRpc']>,
  outpoints: { txid: string; vout: number }[],
  persistent: boolean,
) => {
  if (!persistent) {
    await walletRpc.call(client, 'lockunspent', [false, outpoints]);
    return;
  }
  try {
    await walletRpc.call(client, 'lockunspent', [false, outpoints, true]);
  } catch (persistentError) {
    if (ALREADY_LOCKED.test(errorText(persistentError))) throw persistentError;
    // Older nodes have no persistent flag; an in-memory lock still covers
    // this lockup, and the next check locks the coin again
    try {
      await walletRpc.call(client, 'lockunspent', [false, outpoints]);
    } catch (error) {
      throw new ChainIdentityError(
        `${client.symbol} wallet: lockunspent failed: ${errorText(persistentError)}; without the persistent flag: ${errorText(error)}`,
      );
    }
  }
};

/**
 * Review finding L6 (Dec 18): "a coinbase after the fork is unique" takes
 * for granted that the two chains' coinbases have different txids. Two
 * empty-block coinbases at the same height with the same outputs would not.
 * So a coinbase the other chain has too is shared.
 *
 * Follow-up review N2 (Dec 19): only an answer counts as "not there".
 * - The other node finds the transaction: shared.
 * - It says the transaction does not exist: unique.
 * - It has no transaction index and so cannot say: its block at the
 *   coinbase's height is asked for (a coinbase carries its height, so it can
 *   only be in that block). The same coinbase there: shared. Another one,
 *   or a chain not yet that high: unique. A block the node has pruned
 *   leaves the rule as it was before L6 (open, see REVIEW.md).
 * - Anything else (a timeout, a node restarting): the coin is not proven.
 *
 * Third review, P2 (Dec 20): "not there" from a node that is still catching
 * up only means "not there yet". It counts once the node is past its first
 * download and has the coinbase's block, or its chain does not go that far.
 */
const TX_ABSENT =
  /No such mempool or blockchain transaction|No such transaction|Transaction not found/i;
const TX_NO_INDEX = /No such mempool transaction|Use -txindex/i;
const HEIGHT_ABSENT = /Block height out of range/i;
const BLOCK_PRUNED = /pruned data|Block not available|Block not found on disk/i;

/** Why "not there" from `other` says nothing yet, or undefined if it counts */
const notCaughtUp = async (
  other: IChainClient,
  height: number | undefined,
): Promise<string | undefined> => {
  const info = await other.getBlockchainInfo();
  if (info.initialblockdownload) {
    return `the ${other.symbol} node is still downloading its chain`;
  }
  const headers = info.headers ?? info.blocks;
  const missing =
    height === undefined
      ? info.blocks < headers
      : height > info.blocks && height <= headers;
  return missing
    ? `the ${other.symbol} node is at block ${info.blocks} of ${headers}`
    : undefined;
};

const coinbaseAlsoThere = async (
  verdict: Verdict | undefined,
  tx: RawTransaction,
  other: IChainClient | undefined,
  confirmedAt?: number,
): Promise<Verdict | undefined> => {
  if (verdict?.verdict !== 'unique' || other === undefined || !isCoinbase(tx)) {
    return verdict;
  }
  const height = coinbaseHeight(tx) ?? confirmedAt;
  const shared: Verdict = {
    verdict: 'shared',
    reason: `coinbase ${tx.txid} exists on the ${other.symbol} chain too`,
  };
  const notAsked = (error: unknown) =>
    new UnprovableError(
      `whether coinbase ${tx.txid} exists on the ${other.symbol} chain too could not be asked (${errorText(error)})`,
    );

  const absent = async (): Promise<Verdict> => {
    let reason: string | undefined;
    try {
      reason = await notCaughtUp(other, height);
    } catch (error) {
      throw notAsked(error);
    }
    if (reason !== undefined) throw notAsked(reason);
    return verdict;
  };

  try {
    await other.getRawTransactionVerbose(tx.txid);
    return shared;
  } catch (error) {
    const text = errorText(error);
    if (TX_NO_INDEX.test(text)) {
      if (height === undefined) return verdict;
      try {
        const block = await other.getBlock(await other.getBlockhash(height));
        return block.tx[0] === tx.txid ? shared : verdict;
      } catch (blockError) {
        const blockText = errorText(blockError);
        if (HEIGHT_ABSENT.test(blockText)) return await absent();
        if (BLOCK_PRUNED.test(blockText)) return verdict;
        throw notAsked(blockError);
      }
    }
    if (TX_ABSENT.test(text) || text === NO_RESULT_RPC) return await absent();
    throw notAsked(error);
  }
};

/**
 * 'unique' verdicts per chain, kept between checks. They do not change once
 * reached (a post-fork coinbase, a SIGHASH_UNIFIED signature, or a
 * conflicting spend already buried past the reorg depth), so each lockup only
 * walks coins it has not seen. 'shared' verdicts are never kept: a shallow
 * split can become unique later.
 */
const uniqueByChain = new Map<string, Map<string, Verdict>>();

/**
 * D38 S3: the unique verdicts are also kept in a file in the data dir, so a
 * restart does not have to walk history again. That matters on a pruned
 * node: a verdict reached while a coin's blocks were recent may not be
 * reachable again once they are pruned.
 */
let verdictFile: string | undefined;

/**
 * The second reviewer's finding E (Dec 21): version of the rules the saved
 * verdicts were reached
 * under. A file without it (or with an older one) was written while the
 * opt-in rule took the first witness item for a signature, so a verdict that
 * came from that rule ("is signed with SIGHASH_UNIFIED", and every coin
 * below it, which carry its reason) is dropped when the file is read; the
 * others (coinbase, conflicting spend) stand. Dropped coins are walked again
 * under the real check the next time they are met; on a pruned node whose
 * blocks are gone that may refuse them, which is the safe side.
 */
export const VERDICT_RULES = 2;
const FROM_OPT_IN_RULE = /is signed with SIGHASH_UNIFIED$/;

export const setVerdictFile = (path: string | undefined) => {
  verdictFile = path;
  if (path === undefined || !fs.existsSync(path)) return;
  const { _rules, ...stored } = JSON.parse(fs.readFileSync(path, 'utf8')) as {
    _rules?: number;
  } & Record<string, Record<string, string>>;
  const current = _rules === VERDICT_RULES;
  for (const [symbol, verdicts] of Object.entries(stored)) {
    const known = uniqueByChain.get(symbol) ?? new Map<string, Verdict>();
    for (const [txid, reason] of Object.entries(verdicts)) {
      if (!current && FROM_OPT_IN_RULE.test(reason)) continue;
      known.set(txid, { verdict: 'unique', reason });
    }
    uniqueByChain.set(symbol, known);
  }
};

/**
 * Review finding L7 (Dec 18): the store had no size limit, the public coin
 * check (D78) could add to it, and every addition rewrote the whole file.
 *
 * - At most MAX_VERDICTS_PER_CHAIN verdicts are kept per chain; the oldest
 *   go first. A dropped verdict only costs a walk the next time.
 * - Verdicts that come from the public coin check are kept in memory only
 *   (`passing`): they still let the lockup that follows pass at once, but
 *   nothing a stranger asks for is written to disk.
 * - The file is written at most once per VERDICT_SAVE_MS.
 */
export const MAX_VERDICTS_PER_CHAIN = 20_000;
export const VERDICT_SAVE_MS = 2_000;

const passing = new Map<string, Set<string>>();
let saveTimer: NodeJS.Timeout | undefined;
let flushesAtExit = false;

const writeVerdicts = () => {
  saveTimer = undefined;
  if (verdictFile === undefined) return;
  const out: { _rules: number } & Record<string, any> = {
    _rules: VERDICT_RULES,
  };
  for (const [symbol, known] of uniqueByChain) {
    const skip = passing.get(symbol);
    out[symbol] = Object.fromEntries(
      [...known]
        .filter(([txid]) => skip?.has(txid) !== true)
        .map(([txid, v]) => [txid, v.reason]),
    );
  }
  const tmp = `${verdictFile}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out));
  fs.renameSync(tmp, verdictFile);
};

const saveVerdicts = () => {
  if (verdictFile === undefined || saveTimer !== undefined) return;
  if (!flushesAtExit) {
    // What is waiting when the backend stops is still written
    flushesAtExit = true;
    process.once('exit', () => flushVerdicts());
  }
  saveTimer = setTimeout(writeVerdicts, VERDICT_SAVE_MS);
  saveTimer.unref?.();
};

/** Writes what is waiting to be written, now (shutdown, tests) */
export const flushVerdicts = () => {
  if (saveTimer !== undefined) {
    clearTimeout(saveTimer);
    writeVerdicts();
  }
};

export const seededMemo = (symbol: string) =>
  new Map<string, Verdict>(uniqueByChain.get(symbol) ?? []);

/**
 * Keeps the memo's unique verdicts. `persist: false` (the public coin
 * check) keeps them in memory only.
 */
export const rememberUnique = (
  symbol: string,
  memo: Map<string, Verdict>,
  { persist = true }: { persist?: boolean } = {},
) => {
  let known = uniqueByChain.get(symbol);
  if (known === undefined) {
    known = new Map();
    uniqueByChain.set(symbol, known);
  }
  let skip = passing.get(symbol);
  let added = false;
  for (const [txid, verdict] of memo) {
    if (verdict.verdict !== 'unique') continue;
    if (!known.has(txid)) {
      known.set(txid, verdict);
      if (persist) {
        added = true;
      } else {
        skip ??= new Set();
        passing.set(symbol, skip);
        skip.add(txid);
      }
    } else if (persist && skip?.delete(txid) === true) {
      // A swap's own check reached it too: worth keeping after all
      added = true;
    }
  }
  while (known.size > MAX_VERDICTS_PER_CHAIN) {
    const oldest = known.keys().next().value as string;
    known.delete(oldest);
    skip?.delete(oldest);
    added = true;
  }
  if (added) saveVerdicts();
};

/** Test hook: forget every remembered verdict. */
export const resetUniqueCache = () => {
  uniqueByChain.clear();
  passing.clear();
  if (saveTimer !== undefined) clearTimeout(saveTimer);
  saveTimer = undefined;
};

export type Quarantined = { outpoint: string; amount: number; reason: string };

/**
 * D26 at lockup time. The startup guard only sees the wallet as it was at
 * startup: a deposit, or a coin unlocked, while the backend runs would be
 * spent unchecked. Run this right before every server lockup. Any coin that
 * can also exist on the other chain is locked in the wallet (persistently),
 * so the lockup that follows cannot select it; the caller logs it for the
 * operator. Lookup failures throw (fail closed), and the caller then refuses
 * the lockup.
 */
export const quarantineSharedCoins = async (
  client: IChainClient,
  other: IChainClient,
  forkHeight: number,
  options: Options,
): Promise<{ checked: number; quarantined: Quarantined[] }> => {
  const [utxos, info] = await Promise.all([
    client.listUnspent(0),
    client.getBlockchainInfo(),
  ]);
  const memo = seededMemo(client.symbol);
  const visits = { count: 0 };
  const rpcOther = (other as Partial<ChainClient>).rpc;
  const quarantined: Quarantined[] = [];
  const unprovable: Quarantined[] = [];

  for (const utxo of utxos) {
    const outpoint = `${utxo.txid}:${utxo.vout}`;
    if (rpcOther !== undefined) {
      const there = await gettxout(rpcOther, other, utxo.txid, utxo.vout);
      if (there !== null && there !== undefined) {
        quarantined.push({
          outpoint,
          amount: utxo.amount,
          reason: `also exists on the ${other.symbol} chain`,
        });
        continue;
      }
    }
    let verdict: Verdict;
    try {
      verdict = await classifyCoin(
        client,
        forkHeight,
        info.blocks,
        utxo.txid,
        options,
        memo,
        visits,
        { vout: utxo.vout },
      );
    } catch (error) {
      if (!(error instanceof UnprovableError)) throw error;
      unprovable.push({ outpoint, amount: utxo.amount, reason: error.message });
      continue;
    }
    if (verdict.verdict === 'shared') {
      quarantined.push({
        outpoint,
        amount: utxo.amount,
        reason: verdict.reason,
      });
    }
  }
  rememberUnique(client.symbol, memo);

  if (quarantined.length > 0) {
    await lockCoins(client, quarantined, true);
  }
  // D38 S3: unprovable is not shared, so the lock is in memory only and the
  // coin is checked again later; it is still never spent unproven
  if (unprovable.length > 0) {
    await lockCoins(client, unprovable, false);
  }

  return {
    checked: visits.count,
    quarantined: [...quarantined, ...unprovable],
  };
};
