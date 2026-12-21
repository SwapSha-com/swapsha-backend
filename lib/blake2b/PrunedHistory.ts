import { sha256 } from '@noble/hashes/sha2.js';
import fs from 'node:fs';
import type ChainClient from '../chain/ChainClient';
import type { IChainClient } from '../chain/ChainClient';
import type { RawTransaction, Transaction } from '../consts/Types';
import { filterMatchesAny, spentScripts } from './BlockFilter';
import { ChainIdentityError } from './ChainIdentity';

/**
 * No source has the transaction, so a verdict cannot be proven. Callers that
 * walk several inputs can still prove a coin unique through another input; a
 * wallet coin left unprovable is locked, not spent (D38 S3).
 */
export class UnprovableError extends ChainIdentityError {}

/**
 * SwapSha (patch 0068): an ancestry walk was told to stop, for the D18
 * check because the swap could no longer be locked in time. The caller
 * refuses, as for any coin it cannot prove. Not an UnprovableError: the
 * walk must end, not skip to the next input.
 */
export class WalkStopped extends ChainIdentityError {}

/**
 * Patch 0068: asked between the steps of a walk. A reason means stop now;
 * undefined means go on.
 */
export type WalkStop = () => string | undefined;

/**
 * D63 (Dec 10): what one check may cost the server. On Dec 10 a D18 check of
 * a lockup paid from an exchange's hot wallet walked 745 transactions in 47
 * minutes, reading block filters and asking peers for old blocks the whole
 * time; the SHA-256 Companion, Lightning and the database fell behind and
 * the server went down. Any user can pay from such a wallet, so a check now
 * stops at these limits and refuses the lockup as not proven; the user then
 * refunds it with SwapSha's help.
 */
export type WalkLimits = {
  /** Transactions fetched on the walk's own chain */
  transactions: number;
  /** Block filters read from the node (getblockfilter) */
  filters: number;
  /** Old blocks asked for from peers (getblockfrompeer) */
  peerBlocks: number;
  /** Pause between batches of block filter reads, so other work gets a turn */
  filterPauseMs: number;
};

/** D63: the limits of one D18 check (moderate, chosen Dec 10) */
export const D18_LIMITS: WalkLimits = {
  transactions: 200,
  filters: 10_000,
  peerBlocks: 10,
  filterPauseMs: 50,
};

type Spendable = 'transactions' | 'filters' | 'peerBlocks';

const NOUNS: Record<Spendable, string> = {
  transactions: 'transactions',
  filters: 'block filters',
  peerBlocks: 'old blocks from peers',
};

/** D63: one check's use of its limits. One per check. */
export class WalkBudget {
  public readonly used: Record<Spendable, number> = {
    transactions: 0,
    filters: 0,
    peerBlocks: 0,
  };
  constructor(public readonly limits: WalkLimits = D18_LIMITS) {}

  /** Counts one; throws a WalkStopped when the limit is already reached */
  public spend = (kind: Spendable, symbol: string) => {
    if (this.used[kind] >= this.limits[kind]) {
      throw new WalkStopped(
        `${symbol}: history too long to check here (D63 limit: ${this.limits[kind]} ${NOUNS[kind]}); the coin is not proven to exist on this chain only`,
      );
    }
    this.used[kind] += 1;
  };

  public describe = (): string =>
    (Object.keys(NOUNS) as Spendable[])
      .map(
        (kind) =>
          `${this.used[kind]} of ${this.limits[kind].toLocaleString('en-US')} ${NOUNS[kind]}`,
      )
      .join(', ');
}

/** What a fetch passes down to the block reads: when to stop, what to count */
type WalkHints = { stop?: WalkStop; budget?: WalkBudget };

/**
 * D38: finding transactions on a node that has no txindex.
 *
 * The SHA-256 Companion on StartOS is pruned and cannot run txindex, so
 * `getrawtransaction <txid>` only answers for the mempool. Its RPC proxy does
 * serve any block, pruned or not, once it is asked by hash (V1, Nov 5). So the
 * missing piece is which block a transaction is in. This module finds that
 * out from sources a pruned node still has, and only then fetches by hash:
 *
 *   - the wallet (`gettransaction`): SwapSha's own transactions
 *   - transactions SwapSha has already seen (the sidecar's relevant
 *     transactions and every broadcast), kept with their block, in memory
 *     and in the data dir so a restart does not forget them
 *   - an output that is still unspent (`gettxout` gives its height)
 *   - the block of a transaction that spends it: that block's undo data
 *     (`getblock <hash> 3`) gives the height every input was created at
 *   - for the replay guards only: the other chain, which shares this chain's
 *     history before the fork and runs txindex (the archival BLAKE2b node)
 *   - last, BIP158 block filters: the script the spender's input spent
 *     narrows the search to the few blocks whose filter matches it
 *
 * Nothing found is taken on trust: a transaction fetched by block hash must
 * hash to the txid that was asked for. When no source answers, the caller
 * fails closed, as it did with txindex missing before.
 */

const errorText = (error: unknown) =>
  typeof error === 'string' ? error : ((error as Error)?.message ?? `${error}`);

/**
 * Errors that mean "this node does not have it", as opposed to a node that is
 * broken or unreachable. Only these move on to the next source.
 */
const NOT_HERE =
  /No such mempool or blockchain transaction|No such mempool transaction|No such transaction found|Use -txindex|Invalid or non-wallet transaction id|Block not available|pruned data|Block not found|Transaction not found|no result in RPC response/i;

export const isNotHere = (error: unknown): boolean =>
  NOT_HERE.test(errorText(error));

/* ---------- txid of a raw transaction ---------- */

const varint = (b: Uint8Array, i: number): [number, number] => {
  const n = b[i];
  if (n < 0xfd) return [n, i + 1];
  const view = new DataView(b.buffer, b.byteOffset + i + 1);
  if (n === 0xfd) return [view.getUint16(0, true), i + 3];
  if (n === 0xfe) return [view.getUint32(0, true), i + 5];
  return [Number(view.getBigUint64(0, true)), i + 9];
};

const toHex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/**
 * The txid of a raw transaction: double SHA-256 of its serialization without
 * witness data, byte-reversed. Throws on a malformed transaction.
 */
export const txidOfHex = (hex: string): string => {
  const b = Uint8Array.from(Buffer.from(hex, 'hex'));
  let i = 4;
  const segwit = b[i] === 0 && b[i + 1] !== 0;
  if (segwit) i += 2;
  const bodyStart = i;
  let n: number;
  [n, i] = varint(b, i);
  const inputs = n;
  for (let k = 0; k < inputs; k++) {
    i += 36;
    let len: number;
    [len, i] = varint(b, i);
    i += len + 4;
  }
  [n, i] = varint(b, i);
  for (let k = 0; k < n; k++) {
    i += 8;
    let len: number;
    [len, i] = varint(b, i);
    i += len;
  }
  const bodyEnd = i;
  if (segwit) {
    for (let k = 0; k < inputs; k++) {
      let items: number;
      [items, i] = varint(b, i);
      for (let m = 0; m < items; m++) {
        let len: number;
        [len, i] = varint(b, i);
        i += len;
      }
    }
  }
  if (i + 4 !== b.length) {
    throw new Error(
      `malformed transaction: parsed ${i + 4} of ${b.length} bytes`,
    );
  }
  const stripped = new Uint8Array(4 + (bodyEnd - bodyStart) + 4);
  stripped.set(b.subarray(0, 4), 0);
  stripped.set(b.subarray(bodyStart, bodyEnd), 4);
  stripped.set(b.subarray(i, i + 4), 4 + (bodyEnd - bodyStart));
  return toHex(sha256(sha256(stripped)).reverse());
};

/* ---------- transactions SwapSha has seen ---------- */

type Known = { hex: string; blockhash?: string };

const MAX_KNOWN_PER_CHAIN = 50_000;
const known = new Map<string, Map<string, Known>>();

/** Keep one transaction in memory; true when that changed what is kept */
const keep = (
  symbol: string,
  txid: string,
  hex: string,
  blockhash?: string,
): boolean => {
  let chain = known.get(symbol);
  if (chain === undefined) {
    chain = new Map();
    known.set(symbol, chain);
  }
  const before = chain.get(txid);
  const kept = { hex, blockhash: blockhash ?? before?.blockhash };
  chain.delete(txid);
  chain.set(txid, kept);
  if (chain.size > MAX_KNOWN_PER_CHAIN) {
    chain.delete(chain.keys().next().value!);
  }
  return before?.hex !== kept.hex || before?.blockhash !== kept.blockhash;
};

/*
 * On disk: `<datadir>/blake2b-seen.jsonl`, one line per change, appended
 * synchronously so a crash right after a lockup was seen does not lose it.
 * A later line for the same txid wins. The file is rewritten from memory
 * once it holds many more lines than memory keeps.
 */
let seenFile: string | undefined;
let seenLines = 0;

const lineOf = (symbol: string, entry: Known) =>
  `${JSON.stringify(
    entry.blockhash === undefined
      ? { s: symbol, h: entry.hex }
      : { s: symbol, h: entry.hex, b: entry.blockhash },
  )}\n`;

const keptCount = () =>
  [...known.values()].reduce((sum, chain) => sum + chain.size, 0);

const compactSeenFile = () => {
  if (seenFile === undefined) return;
  const tmp = `${seenFile}.tmp`;
  const lines: string[] = [];
  for (const [symbol, chain] of known) {
    for (const entry of chain.values()) lines.push(lineOf(symbol, entry));
  }
  fs.writeFileSync(tmp, lines.join(''), { mode: 0o600 });
  fs.renameSync(tmp, seenFile);
  seenLines = lines.length;
};

const persist = (symbol: string, entry: Known) => {
  if (seenFile === undefined) return;
  try {
    fs.appendFileSync(seenFile, lineOf(symbol, entry), { mode: 0o600 });
    seenLines++;
    if (seenLines > 2 * keptCount() + 1_000) compactSeenFile();
  } catch {
    // Best effort, like the memory copy: a lookup that later finds nothing
    // fails closed, as without txindex before
  }
};

/**
 * Keep the seen transactions in `file` (undefined: memory only). Loads what
 * an earlier run kept. Every entry is checked again on load: its txid is
 * computed from its bytes, so the file cannot attach bytes to another txid.
 * A torn last line (a crash mid-write) is skipped.
 */
export const setSeenFile = (file: string | undefined) => {
  seenFile = undefined;
  seenLines = 0;
  if (file === undefined) return;
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    seenLines++;
    try {
      const { s, h, b } = JSON.parse(line) as {
        s?: unknown;
        h?: unknown;
        b?: unknown;
      };
      if (typeof s !== 'string' || typeof h !== 'string') continue;
      keep(s, txidOfHex(h), h, typeof b === 'string' ? b : undefined);
    } catch {
      // Torn or malformed line: skip it
    }
  }
  // A torn last line has no newline; end it, or the next append joins it
  if (text.length > 0 && !text.endsWith('\n')) {
    fs.appendFileSync(file, '\n');
  }
  seenFile = file;
};

/**
 * Keep a transaction SwapSha has seen (a relevant transaction from the
 * sidecar, or one it broadcast), so a later lookup on a node without txindex
 * can still find it, also after a restart. Returns its txid.
 */
export const rememberTransaction = (
  symbol: string,
  hex: string,
  blockhash?: string,
): string => {
  const txid = txidOfHex(hex);
  if (keep(symbol, txid, hex, blockhash)) {
    persist(symbol, known.get(symbol)!.get(txid)!);
  }
  return txid;
};

export const knownTransaction = (
  symbol: string,
  txid: string,
): Known | undefined => known.get(symbol)?.get(txid);

/** Test hook */
export const resetKnownTransactions = () => known.clear();

/* ---------- node helpers ---------- */

type Rpc = <T>(method: string, params?: unknown[]) => Promise<T>;

const rpcOf = (client: IChainClient): Rpc | undefined => {
  const rpc = (client as Partial<ChainClient>).rpc;
  return rpc === undefined
    ? undefined
    : <T>(method: string, params?: unknown[]) => rpc<T>(method, params);
};

/** getrawtransaction <txid> 1 <blockhash>; on a pruned node without a proxy,
 * ask a peer for the block first (getblockfrompeer) and try again. */
const inBlock = async (
  client: IChainClient,
  txid: string,
  blockhash: string,
  walk: WalkHints = {},
): Promise<RawTransaction | undefined> => {
  const rpc = rpcOf(client);
  if (rpc === undefined) return undefined;

  const read = () =>
    rpc<RawTransaction & { in_active_chain?: boolean }>('getrawtransaction', [
      txid,
      1,
      blockhash,
    ]);

  let tx: (RawTransaction & { in_active_chain?: boolean }) | undefined;
  try {
    tx = await read();
  } catch (error) {
    if (!/Block not available|pruned/i.test(errorText(error))) {
      if (isNotHere(error)) return undefined;
      throw error;
    }
    if (!(await fetchBlockFromPeer(client.symbol, rpc, blockhash, walk))) {
      return undefined;
    }
    try {
      tx = await read();
    } catch (retry) {
      if (isNotHere(retry)) return undefined;
      throw retry;
    }
  }

  if (tx.in_active_chain === false) return undefined;
  // Fetched from a peer or through a proxy: check it is what was asked for
  if (txidOfHex(tx.hex) !== txid) {
    throw new ChainIdentityError(
      `${client.symbol} node returned a transaction for ${txid} in block ${blockhash} that does not hash to it`,
    );
  }
  return tx;
};

const PEER_FETCH_WAIT_MS = 15_000;

/**
 * True once the block is on disk again. Needs a peer that has it. Stops
 * asking further peers once `stop` gives a reason. D63: each block asked
 * for counts against the check's limit.
 */
const fetchBlockFromPeer = async (
  symbol: string,
  rpc: Rpc,
  blockhash: string,
  { stop, budget }: WalkHints = {},
) => {
  budget?.spend('peerBlocks', symbol);
  let peers: { id: number; servicesnames?: string[] }[];
  try {
    peers = await rpc('getpeerinfo');
  } catch {
    return false;
  }
  const full = peers.filter((p) => p.servicesnames?.includes('NETWORK'));
  for (const peer of full.length > 0 ? full : peers) {
    if (stop?.() !== undefined) return false;
    try {
      await rpc('getblockfrompeer', [blockhash, peer.id]);
    } catch {
      continue;
    }
    for (let waited = 0; waited < PEER_FETCH_WAIT_MS; waited += 250) {
      try {
        await rpc('getblock', [blockhash, 0]);
        return true;
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }
  }
  return false;
};

const heightToHash = async (client: IChainClient, height: number) => {
  try {
    return await client.getBlockhash(height);
  } catch {
    return undefined;
  }
};

/** Height of an output that is still unspent in the confirmed UTXO set. */
const unspentHeight = async (
  client: IChainClient,
  txid: string,
  vout: number,
): Promise<number | undefined> => {
  const rpc = rpcOf(client);
  if (rpc === undefined) return undefined;
  try {
    const [coin, info] = await Promise.all([
      // false: ignore mempool spends, so a coin a pending tx spends still shows
      rpc<{ confirmations: number } | null>('gettxout', [txid, vout, false]),
      client.getBlockchainInfo(),
    ]);
    if (coin === null || coin === undefined || !(coin.confirmations > 0)) {
      return undefined;
    }
    return info.blocks - coin.confirmations + 1;
  } catch {
    return undefined;
  }
};

/** A transaction as the node gives it with undo data (the prevout of each input) */
type UndoTx = { txid?: string; vin?: { prevout?: { height?: number } }[] };

/** By input: the height its coin was created at, where the node said */
type InputHeights = (number | undefined)[];

const heightsOf = (tx: UndoTx): InputHeights =>
  (tx.vin ?? []).map((input) =>
    typeof input.prevout?.height === 'number'
      ? input.prevout.height
      : undefined,
  );

/**
 * What has been learnt of a block's undo data: per transaction, the heights
 * its inputs were created at. Heights only: the node's answer itself is not
 * kept (see prevoutHeight).
 */
type UndoHeights = { whole: boolean; txs: Map<string, InputHeights> };

const undoCache = new Map<string, UndoHeights>();
const UNDO_CACHE_MAX = 32;

/** After this many times in a row, a chain is no longer asked by transaction */
const TX_UNDO_MISSES_MAX = 3;
const txUndoMisses = new Map<string, number>();

const undoLookups = { byTransaction: 0, byBlock: 0 };

/** How often undo data was read by one transaction and by a whole block */
export const undoLookupCounts = () => ({ ...undoLookups });

/** What a check adds to its closing log line about its undo lookups */
export const describeUndoLookups = (
  before: ReturnType<typeof undoLookupCounts>,
): string => {
  const now = undoLookupCounts();
  return `undo data read ${now.byTransaction - before.byTransaction} time(s) by transaction, ${now.byBlock - before.byBlock} by whole block`;
};

export const resetUndoLookups = () => {
  undoCache.clear();
  txUndoMisses.clear();
  undoLookups.byTransaction = 0;
  undoLookups.byBlock = 0;
};

/**
 * Height input `input` of `childTxid` spends from, from the undo data of the
 * child's block.
 *
 * Dec 20: asked for the one transaction first (`getrawtransaction <txid> 2
 * <blockhash>`, which carries each input's prevout), not for the whole block.
 * Until then every step of a history walk read its child's whole block with
 * all prevouts (`getblock <hash> 3`): for a full block that is tens of
 * megabytes of JSON, made by the node and parsed here, and the last eight
 * were kept. On Dec 20 a walk of 200 transactions in 150 s did that about
 * 200 times: the server stalled, a StartOS health check timed out twice and
 * this process's own timers ran five seconds late.
 *
 * The whole block is still asked for where the node does not answer by
 * transaction (an older node, or a proxy that does not pass verbosity 2 on).
 * Only the heights are kept from it.
 */
export const prevoutHeight = async (
  client: IChainClient,
  child: { txid: string; blockhash?: string; input: number },
): Promise<number | undefined> => {
  if (child.blockhash === undefined) return undefined;
  const rpc = rpcOf(client);
  if (rpc === undefined) return undefined;

  let block = undoCache.get(child.blockhash);
  const kept = block?.txs.get(child.txid);
  if (kept !== undefined) return kept[child.input];
  if (block?.whole === true) return undefined;

  if (block === undefined) {
    block = { whole: false, txs: new Map() };
    if (undoCache.size >= UNDO_CACHE_MAX) {
      undoCache.delete(undoCache.keys().next().value!);
    }
    undoCache.set(child.blockhash, block);
  }

  const askByTransaction =
    (txUndoMisses.get(client.symbol) ?? 0) < TX_UNDO_MISSES_MAX;
  if (askByTransaction) {
    try {
      undoLookups.byTransaction += 1;
      const heights = heightsOf(
        await rpc<UndoTx>('getrawtransaction', [
          child.txid,
          2,
          child.blockhash,
        ]),
      );
      if (heights[child.input] !== undefined) {
        block.txs.set(child.txid, heights);
        txUndoMisses.set(client.symbol, 0);
        return heights[child.input];
      }
    } catch {
      // The whole block is asked for below, as before Dec 20
    }
  }

  let whole: { tx?: UndoTx[] };
  try {
    undoLookups.byBlock += 1;
    whole = await rpc<{ tx?: UndoTx[] }>('getblock', [child.blockhash, 3]);
  } catch {
    // Undo data is pruned with the block, and a proxy-fetched block has none
    return undefined;
  }
  block.whole = true;
  for (const tx of whole.tx ?? []) {
    if (tx.txid !== undefined) block.txs.set(tx.txid, heightsOf(tx));
  }

  const found = block.txs.get(child.txid)?.[child.input];
  if (found !== undefined && askByTransaction) {
    // The block had what the one transaction did not give: after a few of
    // these in a row, this chain's node is asked by block only
    txUndoMisses.set(client.symbol, (txUndoMisses.get(client.symbol) ?? 0) + 1);
  }
  return found;
};

/** A wallet transaction, in the shape getrawtransaction would give. */
const fromWallet = async (
  client: IChainClient,
  txid: string,
  walk: WalkHints = {},
): Promise<RawTransaction | undefined> => {
  const rpc = rpcOf(client);
  if (rpc === undefined || typeof client.getWalletTransaction !== 'function') {
    return undefined;
  }
  let w: { hex: string; blockhash?: string; confirmations?: number };
  try {
    w = (await client.getWalletTransaction(txid)) as typeof w;
  } catch {
    return undefined;
  }
  if (w?.hex === undefined || txidOfHex(w.hex) !== txid) return undefined;
  if (w.blockhash !== undefined && (w.confirmations ?? 0) > 0) {
    const confirmed = await inBlock(client, txid, w.blockhash, walk);
    if (confirmed !== undefined) return confirmed;
  }
  return await decoded(client, w.hex, w.confirmations);
};

const decoded = async (
  client: IChainClient,
  hex: string,
  confirmations?: number,
): Promise<RawTransaction | undefined> => {
  const rpc = rpcOf(client);
  if (rpc === undefined) return undefined;
  try {
    const tx = await rpc<Transaction>('decoderawtransaction', [hex]);
    return {
      ...tx,
      hex,
      confirmations:
        confirmations !== undefined && confirmations > 0
          ? confirmations
          : undefined,
      time: 0,
      blocktime: 0,
    };
  } catch {
    return undefined;
  }
};

/* ---------- the lookups ---------- */

export type FetchHints = {
  /**
   * Replay guards only: the other chain. It shares this chain's history
   * before the fork and runs txindex, so a transaction it has is shared
   * history and its copy answers just as well.
   */
  oracle?: IChainClient;
  /** The transaction that spends this one, and which of its inputs does */
  child?: {
    txid: string;
    blockhash?: string;
    input: number;
    /** Height of the child's block: this transaction is at or below it */
    height?: number;
    /** That input, for the script it spent (block filter search) */
    spends?: { scriptSig?: { hex?: string }; txinwitness?: string[] };
  };
  /** An output of this transaction that may still be unspent */
  vout?: number;
  /** Lowest height worth searching (the fork, for SHA-256-only history) */
  floor?: number;
  /**
   * Patch 0068: asked between block filter batches; a reason ends the
   * search with a WalkStopped
   */
  stop?: WalkStop;
  /** D63: counts the block filters and peer blocks read for this check */
  budget?: WalkBudget;
};

/** Blocks to try around a height worked out from a tip that may have moved */
const nearby = (height: number) => [height, height - 1, height + 1];

/**
 * A copy of `txid` from this chain's own sources, without txindex: the
 * wallet, transactions already seen, and block heights from unspent outputs
 * or the spender's undo data. Undefined when none has it.
 */
export const localCopy = async (
  client: IChainClient,
  txid: string,
  hints: FetchHints = {},
): Promise<RawTransaction | undefined> => {
  const wallet = await fromWallet(client, txid, hints);
  if (wallet?.confirmations !== undefined) return wallet;

  const seen = knownTransaction(client.symbol, txid);
  if (seen?.blockhash !== undefined) {
    const tx = await inBlock(client, txid, seen.blockhash, hints);
    if (tx !== undefined) return tx;
  }

  const heights: number[] = [];
  if (hints.vout !== undefined) {
    const h = await unspentHeight(client, txid, hints.vout);
    if (h !== undefined) heights.push(h);
  }
  if (heights.length === 0 && seen !== undefined) {
    // Any output of a transaction we have seen that is still unspent
    const tx = await decoded(client, seen.hex);
    for (const output of tx?.vout ?? []) {
      const h = await unspentHeight(client, txid, output.n);
      if (h !== undefined) {
        heights.push(h);
        break;
      }
    }
  }
  if (heights.length === 0 && hints.child !== undefined) {
    const h = await prevoutHeight(client, hints.child);
    if (h !== undefined) heights.push(h);
  }

  for (const height of heights.flatMap(nearby)) {
    const hash = await heightToHash(client, height);
    if (hash === undefined) continue;
    const tx = await inBlock(client, txid, hash, hints);
    if (tx !== undefined) {
      rememberTransaction(client.symbol, tx.hex, hash);
      return tx;
    }
  }

  // Seen, or in the wallet, but not confirmed (or its block not found)
  return wallet ?? (seen === undefined ? undefined : decoded(client, seen.hex));
};

/** Filters per block hash; a filter never changes for a given block */
const filterCache = new Map<string, string>();
const FILTER_CACHE_MAX = 4_000;
/** At most this many blocks are searched for one transaction */
export const MAX_FILTER_SCAN = 50_000;
// Patch 0068: was 25. Each height takes two requests (block hash, filter),
// so 25 at once sent 50 and could overrun the node's RPC work queue
// ("Work queue depth exceeded"), which ended the search as "not found".
export const FILTER_BATCH = 8;

/**
 * Search the BIP158 filters from the spender's block down to `floor` for the
 * block that created the output the spender's input spent, then read the
 * transaction from it by hash. Needs `blockfilterindex` on the node;
 * undefined when it is off or nothing matches. Costly, so it runs last.
 */
export const scanFilters = async (
  client: IChainClient,
  txid: string,
  hints: FetchHints,
): Promise<RawTransaction | undefined> => {
  const spends = hints.child?.spends;
  const rpc = rpcOf(client);
  if (spends === undefined || rpc === undefined) return undefined;
  const scripts = spentScripts(spends);
  if (scripts.length === 0) return undefined;

  let top: number;
  try {
    top = hints.child?.height ?? (await client.getBlockchainInfo()).blocks;
  } catch {
    return undefined;
  }
  const floor = Math.max(hints.floor ?? 0, top - MAX_FILTER_SCAN);

  const filterAt = async (height: number) => {
    const hash = await heightToHash(client, height);
    if (hash === undefined) return undefined;
    let filter = filterCache.get(hash);
    if (filter === undefined) {
      hints.budget?.spend('filters', client.symbol);
      // Throws when the node has no block filter index: the search stops
      filter = (
        await rpc<{ filter: string }>('getblockfilter', [hash, 'basic'])
      ).filter;
      if (filterCache.size >= FILTER_CACHE_MAX) {
        filterCache.delete(filterCache.keys().next().value!);
      }
      filterCache.set(hash, filter);
    }
    return filterMatchesAny(filter, hash, scripts) ? hash : undefined;
  };

  try {
    for (let high = top; high >= floor; high -= FILTER_BATCH) {
      const stopReason = hints.stop?.();
      if (stopReason !== undefined) {
        throw new WalkStopped(
          `${client.symbol}: the ancestry check stopped while searching block filters for ${txid} at height ${high}: ${stopReason}`,
        );
      }
      if (hints.budget !== undefined && high !== top) {
        // D63: let the node serve other work between batches
        await new Promise((resolve) =>
          setTimeout(resolve, hints.budget!.limits.filterPauseMs),
        );
      }
      const heights: number[] = [];
      for (let h = high; h > high - FILTER_BATCH && h >= floor; h--) {
        heights.push(h);
      }
      const matches = await Promise.all(heights.map(filterAt));
      for (const hash of matches) {
        if (hash === undefined) continue;
        const tx = await inBlock(client, txid, hash, hints);
        if (tx !== undefined) {
          rememberTransaction(client.symbol, tx.hex, hash);
          return tx;
        }
      }
    }
  } catch (error) {
    if (error instanceof ChainIdentityError) throw error;
    return undefined;
  }
  return undefined;
};

/** Confirmations of the oracle's copy, restated against `client`'s tip. */
const restate = async (
  client: IChainClient,
  oracle: IChainClient,
  tx: RawTransaction,
): Promise<RawTransaction> => {
  if (tx.confirmations === undefined || tx.confirmations <= 0) {
    return { ...tx, blockhash: undefined };
  }
  const [own, theirs] = await Promise.all([
    client.getBlockchainInfo(),
    oracle.getBlockchainInfo(),
  ]);
  const height = theirs.blocks - tx.confirmations + 1;
  return {
    ...tx,
    // The other chain's block: not a block of this chain after the fork
    blockhash: undefined,
    confirmations: own.blocks - height + 1,
  };
};

/**
 * `txid` for the replay guards' ancestry walk on `client`'s chain. Tries the
 * node first (mempool, or txindex where there is one), then, only when the
 * node says it does not have it: this chain's own sources (localCopy), then
 * the oracle. Throws when nothing has it, so the guard fails closed.
 */
export const fetchTransaction = async (
  client: IChainClient,
  txid: string,
  hints: FetchHints = {},
): Promise<RawTransaction> => {
  let nodeError: unknown;
  try {
    return await client.getRawTransactionVerbose(txid);
  } catch (error) {
    if (!isNotHere(error)) throw error;
    nodeError = error;
  }

  const local = await localCopy(client, txid, hints);
  if (local?.confirmations !== undefined) return local;

  if (hints.oracle !== undefined) {
    try {
      const shared = await hints.oracle.getRawTransactionVerbose(txid);
      return await restate(client, hints.oracle, shared);
    } catch (error) {
      if (!isNotHere(error)) throw error;
    }
  }

  const found = await scanFilters(client, txid, hints);
  if (found !== undefined) return found;

  if (local !== undefined) return local;

  throw new UnprovableError(
    `${client.symbol} node has no txindex and SwapSha found no copy of ${txid} (D38: not in the wallet, not seen before, no block hint${hints.oracle === undefined ? '' : `, not on the ${hints.oracle.symbol} chain`}, no block filter match): ${errorText(nodeError)}`,
  );
};
