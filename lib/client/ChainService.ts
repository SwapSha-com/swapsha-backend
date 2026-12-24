import { NodeUnreachable, type Rpc, RpcError } from './NodeRpc';

/**
 * B4 (D36 item 2, D51, D67): the client service. The swap page asks it, not
 * the provider, what is true on the chains: it answers from the install's
 * own two nodes, whose logins a browser cannot hold. Routes follow the
 * Esplora API where the page already speaks it, one prefix per chain:
 *
 *   GET  /{chain}/status                      height, headers, in sync or why not
 *   GET  /{chain}/blocks/tip/height           the height, as text
 *   GET  /{chain}/tx/{txid}/out/{vout}        an unspent output: amount, script, confirmations
 *   GET  /{chain}/tx/{txid}/hex[?height=N]    the raw transaction
 *   GET  /{chain}/tx/{txid}/outspend/{vout}   whether an output is spent
 *   GET  /{chain}/address/{address}/utxo      the address's unspent outputs (a UTXO set scan)
 *   GET  /{chain}/fee-estimates               sat/vB by target; without one, `minimum`
 *   POST /{chain}/tx                          broadcast, the body is the hex
 *
 * The operator's choice (Dec 12, D67): a node that is not in sync answers
 * nothing that reads the chain (503), so the page stops and waits.
 * Broadcasting is not held back: sending a transaction asks nobody to trust
 * anything.
 *
 * The SHA-256 node is pruned and has no transaction index, so it cannot
 * look a transaction up by its ID. What it can always say is whether a named
 * output is unspent, with its amount, script and confirmations (gettxout):
 * that is what the page asks before it claims. Finding an address's outputs
 * with nothing to go on takes a scan of the UTXO set, minutes on mainnet,
 * one at a time per node: the route starts it and answers 202 until done.
 *
 * Third review, K3 (Dec 20): the page is open to anyone, so the nodes are
 * kept free here. A node rests after a scan for as long as the scan took
 * (SCAN_REST_MAX_MS at most), so others that use it get their turn; an
 * address nobody asks about any more loses its place; and at most
 * RPC_AT_ONCE other requests are with a node at a time. There is no limit
 * per caller on purpose: through Tor every caller has the same address, and
 * a limit they share would let one script stop everyone's claims.
 *
 * Nothing is logged per request (D36): no addresses, no transaction IDs.
 */

export type Reply = { status: number; body: string; json: boolean };

type Logger = {
  info: (message: string) => void;
  warn: (message: string) => void;
};

export type ChainServiceOptions = {
  /** A tip older than this means the node has lost the network (D30: 120) */
  maxTipAgeMinutes?: number;
  now?: () => number;
  wait?: (ms: number) => Promise<void>;
  logger?: Logger;
};

export const MAX_TIP_AGE_MINUTES = 120;
export const STATUS_CACHE_MS = 3_000;
export const SCAN_TIMEOUT_MS = 20 * 60_000;
/** Scans waiting behind the running one, per chain; more are turned away */
export const SCANS_WAITING_MAX = 20;
/**
 * A waiting scan not asked about for this long loses its place (K3). A page
 * in the background may ask only once a minute.
 */
export const SCAN_ABANDONED_MS = 3 * 60_000;
/** The longest a node rests after a scan (K3) */
export const SCAN_REST_MAX_MS = 5 * 60_000;
/** Requests with a node at a time, the scan aside, and behind them (K3) */
export const RPC_AT_ONCE = 4;
export const RPC_WAITING_MAX = 200;
/** A finished scan answers polls this long after a new block */
export const SCAN_FRESH_MS = 60_000;
export const SCANS_KEPT = 50;
export const BROADCAST_MAX_HEX = 200_000;
/** D60: the median over these blocks of each block's 25th percentile rate */
export const FEE_BLOCKS = 3;
export const FEE_RPC_TIMEOUT_MS = 5_000;

const TXID = /^[0-9a-fA-F]{64}$/;
const NUMBER = /^\d{1,9}$/;
// Goes into a descriptor, addr(...): letters and digits only
const ADDRESS = /^[a-zA-Z0-9]{14,100}$/;
const HEX = /^([0-9a-fA-F]{2})+$/;

type ChainInfo = {
  blocks: number;
  headers: number;
  bestblockhash: string;
  initialblockdownload: boolean;
  time: number;
  pruned?: boolean;
};

export type ChainStatus = {
  height: number;
  headers: number;
  tip: string;
  tipTime: number;
  pruned: boolean;
  synced: boolean;
  /** Why not in sync, in plain words */
  problem?: string;
};

/** Why a node's answers cannot be relied on yet, or undefined */
export const syncProblem = (
  info: ChainInfo,
  nowMs: number,
  maxTipAgeMinutes: number,
): string | undefined => {
  if (info.initialblockdownload) {
    return 'it is still downloading the chain';
  }
  if (info.headers - info.blocks > 1) {
    return `it is ${info.headers - info.blocks} blocks behind`;
  }
  const ageMinutes = Math.floor((nowMs - info.time * 1_000) / 60_000);
  if (ageMinutes > maxTipAgeMinutes) {
    return `its newest block is ${ageMinutes} minutes old`;
  }
  return undefined;
};

export const toSats = (coins: number): number => Math.round(coins * 1e8);

const median = (values: number[]): number => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

type Utxo = {
  txid: string;
  vout: number;
  value: number;
  status: { confirmed: true; block_height: number };
};

/** Too many requests are waiting for the node */
export class NodeBusy extends Error {}

/** At most `atOnce` calls run at a time, the others in the order they came */
export const limited = (
  rpc: Rpc,
  atOnce = RPC_AT_ONCE,
  waitingMax = RPC_WAITING_MAX,
): Rpc => {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (method, params, timeoutMs) => {
    if (running >= atOnce) {
      if (waiting.length >= waitingMax) {
        throw new NodeBusy();
      }
      // The call that ends hands its place over, so `running` stays
      await new Promise<void>((resolve) => waiting.push(resolve));
    } else {
      running++;
    }
    try {
      return await rpc(method, params, timeoutMs);
    } finally {
      const next = waiting.shift();
      if (next !== undefined) {
        next();
      } else {
        running--;
      }
    }
  };
};

type Scan = {
  address: string;
  /** When somebody last asked about it */
  asked: number;
  done?:
    | { at: number; tip: string; utxos: Utxo[] }
    | { at: number; error: string };
};

class Chain {
  private status?: { at: number; value: ChainStatus };
  private fee?: { tip: string; rate: number };
  private readonly scans = new Map<string, Scan>();
  private readonly waiting: Scan[] = [];
  private running?: Scan;
  private progress?: { at: number; value: number | null };
  private scansRun = false;
  private restUntil = 0;
  private readonly rpc: Rpc;

  constructor(
    public readonly symbol: string,
    private readonly node: Rpc,
    private readonly maxTipAgeMinutes: number,
    private readonly now: () => number,
    private readonly wait: (ms: number) => Promise<void>,
    private readonly logger: Logger,
  ) {
    this.rpc = limited(node);
  }

  public getStatus = async (): Promise<ChainStatus> => {
    if (this.status && this.now() - this.status.at < STATUS_CACHE_MS) {
      return this.status.value;
    }
    const info = await this.rpc<ChainInfo>('getblockchaininfo');
    const problem = syncProblem(info, this.now(), this.maxTipAgeMinutes);
    const value: ChainStatus = {
      height: info.blocks,
      headers: info.headers,
      tip: info.bestblockhash,
      tipTime: info.time,
      pruned: info.pruned === true,
      synced: problem === undefined,
      ...(problem === undefined ? {} : { problem }),
    };
    this.status = { at: this.now(), value };
    return value;
  };

  /** An unspent output, or undefined when the node has none by that name */
  public getOutput = async (txid: string, vout: number, mempool: boolean) => {
    const out = await this.rpc<{
      bestblock: string;
      confirmations: number;
      value: number;
      scriptPubKey: { hex: string };
      coinbase: boolean;
    } | null>('gettxout', [txid, vout, mempool]);
    if (out === null) {
      return undefined;
    }

    let height: number | null = null;
    if (out.confirmations > 0) {
      const best = await this.rpc<{ height: number }>('getblockheader', [
        out.bestblock,
      ]);
      height = best.height - out.confirmations + 1;
    }
    return {
      txid,
      vout,
      value: toSats(out.value),
      scriptPubKey: out.scriptPubKey.hex,
      confirmations: out.confirmations,
      height,
      coinbase: out.coinbase,
    };
  };

  /**
   * By its ID where the node can (mempool, or a transaction index); else
   * from the block at `height`, which a pruned node still has when recent
   */
  public getRawTransaction = async (
    txid: string,
    height?: number,
  ): Promise<string | undefined> => {
    try {
      return await this.rpc<string>('getrawtransaction', [txid, false]);
    } catch (error) {
      if (!(error instanceof RpcError)) {
        throw error;
      }
    }
    if (height === undefined) {
      return undefined;
    }
    try {
      const hash = await this.rpc<string>('getblockhash', [height]);
      return await this.rpc<string>('getrawtransaction', [txid, false, hash]);
    } catch (error) {
      if (!(error instanceof RpcError)) {
        throw error;
      }
      return undefined;
    }
  };

  /**
   * Esplora's outspend, as far as a node without a spending index can say:
   * unspent for sure, or spent with the spender when it is in the mempool.
   * A missing output counts as spent, also one the node never saw: the page
   * asks only after the node itself refused a spend of it as missing.
   */
  public getOutspend = async (
    txid: string,
    vout: number,
  ): Promise<{ spent: boolean; txid?: string }> => {
    const out = await this.rpc<object | null>('gettxout', [txid, vout, true]);
    if (out !== null) {
      return { spent: false };
    }
    try {
      const [spender] = await this.rpc<{ spendingtxid?: string }[]>(
        'gettxspendingprevout',
        [[{ txid, vout }]],
      );
      if (spender?.spendingtxid) {
        return { spent: true, txid: spender.spendingtxid };
      }
    } catch (error) {
      if (!(error instanceof RpcError)) {
        throw error;
      }
    }
    return { spent: true };
  };

  public broadcast = (hex: string): Promise<string> =>
    this.rpc<string>('sendrawtransaction', [hex]);

  /**
   * sat/vB: the node's estimate or what the last blocks took, whichever is
   * higher (D60: on Dec 8 and 9 the estimate sat at 1.1 while blocks took 2
   * to 3 and up). Undefined when the node gives neither.
   */
  public getFeeRate = async (tip: string): Promise<number | undefined> => {
    if (this.fee?.tip === tip) {
      return this.fee.rate;
    }

    const rates: number[] = [];
    try {
      const estimate = await this.rpc<{ feerate?: number }>(
        'estimatesmartfee',
        [2],
        FEE_RPC_TIMEOUT_MS,
      );
      if (typeof estimate.feerate === 'number') {
        // BTC per 1,000 vB
        rates.push(estimate.feerate * 1e5);
      }
    } catch {
      // the blocks may still say
    }
    try {
      const { height } = await this.rpc<{ height: number }>(
        'getblockheader',
        [tip],
        FEE_RPC_TIMEOUT_MS,
      );
      const blocks: number[] = [];
      for (let i = 0; i < FEE_BLOCKS && height - i >= 0; i++) {
        const stats = await this.rpc<{ feerate_percentiles: number[] }>(
          'getblockstats',
          [height - i, ['feerate_percentiles']],
          FEE_RPC_TIMEOUT_MS,
        );
        // 10th, 25th, 50th, 75th, 90th
        blocks.push(stats.feerate_percentiles[1]);
      }
      rates.push(median(blocks));
    } catch {
      // the estimate stands alone
    }

    if (rates.length === 0) {
      return undefined;
    }
    const rate = Math.max(1, Math.ceil(Math.max(...rates) * 100) / 100);
    this.fee = { tip, rate };
    return rate;
  };

  /**
   * The least the node takes a transaction at, in sat/vB. Third review, P4
   * (Dec 20): given when there is no fee rate, so the page can still claim
   * at what the swap set aside instead of waiting for a rate.
   */
  public getMinimumFeeRate = async (): Promise<number | undefined> => {
    try {
      const { mempoolminfee, minrelaytxfee } = await this.rpc<{
        mempoolminfee?: number;
        minrelaytxfee?: number;
      }>('getmempoolinfo', [], FEE_RPC_TIMEOUT_MS);
      const rate = Math.max(mempoolminfee ?? 0, minrelaytxfee ?? 0) * 1e5;
      return rate > 0 ? Math.ceil(rate * 100) / 100 : undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * The address's unspent outputs, from a scan of the UTXO set. Returns the
   * list once a scan made at this tip (or finished a moment ago) is there;
   * else starts or joins one and says it is running.
   */
  public getUtxos = async (
    address: string,
    tip: string,
  ): Promise<
    | { utxos: Utxo[] }
    | { scanning: true; progress: number | null; waiting: number }
    | { error: string }
    | { full: true }
  > => {
    const known = this.scans.get(address);
    if (known?.done !== undefined) {
      if ('error' in known.done) {
        // Told once; the next request starts over
        this.scans.delete(address);
        return { error: known.done.error };
      }
      if (
        known.done.tip === tip ||
        this.now() - known.done.at < SCAN_FRESH_MS
      ) {
        return { utxos: known.done.utxos };
      }
      this.scans.delete(address);
    } else if (known !== undefined) {
      known.asked = this.now();
      return this.scanState(known);
    }

    this.dropAbandoned();
    if (this.waiting.length >= SCANS_WAITING_MAX) {
      return { full: true };
    }
    const scan: Scan = { address, asked: this.now() };
    this.scans.set(address, scan);
    while (this.scans.size > SCANS_KEPT) {
      const oldest = [...this.scans.entries()].find(
        ([, s]) => s.done !== undefined,
      );
      if (oldest === undefined) {
        break;
      }
      this.scans.delete(oldest[0]);
    }
    this.waiting.push(scan);
    void this.runScans();
    return this.scanState(scan);
  };

  /** Scans still waiting that nobody asked about for a while (K3) */
  private dropAbandoned = () => {
    const since = this.now() - SCAN_ABANDONED_MS;
    for (let i = this.waiting.length - 1; i >= 0; i--) {
      if (this.waiting[i].asked < since) {
        const [scan] = this.waiting.splice(i, 1);
        this.scans.delete(scan.address);
      }
    }
  };

  private scanState = async (scan: Scan) => {
    let progress: number | null = null;
    if (
      this.running === scan &&
      this.progress !== undefined &&
      this.now() - this.progress.at < STATUS_CACHE_MS
    ) {
      progress = this.progress.value;
    } else if (this.running === scan) {
      try {
        const state = await this.rpc<{ progress: number } | null>(
          'scantxoutset',
          ['status'],
          FEE_RPC_TIMEOUT_MS,
        );
        progress = state?.progress ?? null;
        this.progress = { at: this.now(), value: progress };
      } catch {
        // only the number is missing
      }
    }
    return {
      scanning: true as const,
      progress,
      waiting: Math.max(this.waiting.indexOf(scan) + 1, 0),
    };
  };

  private runScans = async () => {
    if (this.scansRun) {
      return;
    }
    this.scansRun = true;
    try {
      while (this.waiting.length > 0) {
        const rest = this.restUntil - this.now();
        if (rest > 0) {
          await this.wait(rest);
        }
        this.dropAbandoned();
        const scan = this.waiting.shift();
        if (scan !== undefined) {
          await this.runScan(scan);
        }
      }
    } finally {
      this.scansRun = false;
    }
  };

  private runScan = async (scan: Scan) => {
    this.running = scan;
    this.progress = undefined;
    const started = this.now();
    try {
      // Not through the limit: it takes minutes, and runs one at a time
      const result = await this.node<{
        success: boolean;
        bestblock: string;
        unspents: {
          txid: string;
          vout: number;
          amount: number;
          height: number;
        }[];
      }>('scantxoutset', ['start', [`addr(${scan.address})`]], SCAN_TIMEOUT_MS);
      if (!result.success) {
        throw new Error('the node did not finish the scan');
      }
      scan.done = {
        at: this.now(),
        tip: result.bestblock,
        utxos: result.unspents.map((u) => ({
          txid: u.txid,
          vout: u.vout,
          value: toSats(u.amount),
          status: { confirmed: true, block_height: u.height },
        })),
      };
      this.logger.info(
        `${this.symbol}: scanned the UTXO set in ${Math.round((this.now() - started) / 1_000)}s`,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      scan.done = { at: this.now(), error: message };
      this.logger.warn(`${this.symbol}: a UTXO set scan failed: ${message}`);
    }
    this.running = undefined;
    this.restUntil =
      this.now() + Math.min(this.now() - started, SCAN_REST_MAX_MS);
  };
}

const json = (status: number, value: unknown): Reply => ({
  status,
  body: JSON.stringify(value),
  json: true,
});
const text = (status: number, value: string): Reply => ({
  status,
  body: value,
  json: false,
});
const fail = (status: number, error: string, more: object = {}): Reply =>
  json(status, { error, ...more });

export const chainLabel = (symbol: string): string =>
  symbol === 'BTC' ? 'BTC (BLAKE2b)' : symbol === 'SHA256' ? 'SHA-256' : symbol;

class ChainService {
  private readonly chains = new Map<string, Chain>();

  constructor(rpcs: Record<string, Rpc>, options: ChainServiceOptions = {}) {
    const logger = options.logger ?? { info: () => {}, warn: () => {} };
    for (const [symbol, rpc] of Object.entries(rpcs)) {
      this.chains.set(
        symbol,
        new Chain(
          symbol,
          rpc,
          options.maxTipAgeMinutes ?? MAX_TIP_AGE_MINUTES,
          options.now ?? Date.now,
          options.wait ??
            ((ms) => new Promise((resolve) => setTimeout(resolve, ms))),
          logger,
        ),
      );
    }
  }

  public handle = async (
    method: string,
    url: string,
    body = '',
  ): Promise<Reply> => {
    const [path, query = ''] = url.split('?');
    const parts = path.split('/').filter((part) => part !== '');
    const chain = this.chains.get(parts[0] ?? '');
    if (chain === undefined) {
      return fail(404, 'no such chain');
    }

    try {
      return await this.route(
        chain,
        method,
        parts.slice(1),
        new URLSearchParams(query),
        body,
      );
    } catch (error) {
      if (error instanceof NodeUnreachable) {
        return fail(
          502,
          `Your ${chainLabel(chain.symbol)} node is not answering.`,
          { node: chain.symbol },
        );
      }
      if (error instanceof NodeBusy) {
        return fail(
          503,
          `Your ${chainLabel(chain.symbol)} node has too many requests waiting. Try again in a moment.`,
          { node: chain.symbol },
        );
      }
      const message = error instanceof Error ? error.message : String(error);
      return fail(error instanceof RpcError ? 400 : 500, message);
    }
  };

  private route = async (
    chain: Chain,
    method: string,
    parts: string[],
    query: URLSearchParams,
    body: string,
  ): Promise<Reply> => {
    const is = (...shape: (string | RegExp)[]) =>
      parts.length === shape.length &&
      shape.every((want, i) =>
        typeof want === 'string' ? parts[i] === want : want.test(parts[i]),
      );

    if (method === 'POST') {
      if (!is('tx')) {
        return fail(404, 'not found');
      }
      const hex = body.trim();
      if (hex.length > BROADCAST_MAX_HEX || !HEX.test(hex)) {
        return fail(400, 'not a transaction in hex');
      }
      // Not held back by sync: the node relays what it accepts
      return text(200, await chain.broadcast(hex));
    }
    if (method !== 'GET') {
      return fail(405, 'GET or POST only');
    }

    if (is('status')) {
      return json(200, await chain.getStatus());
    }

    if (is('tx', TXID, 'hex')) {
      const height = query.get('height');
      if (height !== null && !NUMBER.test(height)) {
        return fail(400, 'height is not a number');
      }
      // Not held back by sync: the bytes prove themselves against the ID
      const hex = await chain.getRawTransaction(
        parts[1].toLowerCase(),
        height === null ? undefined : Number(height),
      );
      return hex === undefined
        ? fail(404, 'The node cannot look this transaction up.')
        : text(200, hex);
    }

    const known =
      is('blocks', 'tip', 'height') ||
      is('tx', TXID, 'out', NUMBER) ||
      is('tx', TXID, 'outspend', NUMBER) ||
      is('address', ADDRESS, 'utxo') ||
      is('fee-estimates');
    if (!known) {
      return fail(404, 'not found');
    }

    // Everything below reads the chain: only from a node in sync (D67)
    const status = await chain.getStatus();
    if (!status.synced) {
      return fail(
        503,
        `Your ${chainLabel(chain.symbol)} node is not in sync: ${status.problem}.`,
        { node: chain.symbol },
      );
    }

    if (is('blocks', 'tip', 'height')) {
      return text(200, String(status.height));
    }

    if (is('tx', TXID, 'out', NUMBER)) {
      const out = await chain.getOutput(
        parts[1].toLowerCase(),
        Number(parts[3]),
        query.get('mempool') === '1',
      );
      return out === undefined
        ? fail(404, 'The node has no unspent output by that name.')
        : json(200, out);
    }

    if (is('tx', TXID, 'outspend', NUMBER)) {
      return json(
        200,
        await chain.getOutspend(parts[1].toLowerCase(), Number(parts[3])),
      );
    }

    if (is('fee-estimates')) {
      const rate = await chain.getFeeRate(status.tip);
      if (rate === undefined) {
        return fail(
          502,
          `Your ${chainLabel(chain.symbol)} node gave no fee rate.`,
          { node: chain.symbol, minimum: await chain.getMinimumFeeRate() },
        );
      }
      return json(
        200,
        Object.fromEntries([1, 2, 3, 4, 5, 6].map((target) => [target, rate])),
      );
    }

    const scan = await chain.getUtxos(parts[1], status.tip);
    if ('utxos' in scan) {
      return json(200, scan.utxos);
    }
    if ('error' in scan) {
      return fail(502, `The scan of your node failed: ${scan.error}`, {
        node: chain.symbol,
      });
    }
    if ('full' in scan) {
      return fail(429, 'Too many scans are waiting. Try again in a minute.');
    }
    return json(202, scan);
  };
}

export default ChainService;
