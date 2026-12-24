import ChainService, {
  BROADCAST_MAX_HEX,
  NodeBusy,
  RPC_AT_ONCE,
  SCANS_WAITING_MAX,
  SCAN_ABANDONED_MS,
  SCAN_FRESH_MS,
  SCAN_REST_MAX_MS,
  STATUS_CACHE_MS,
  limited,
  syncProblem,
  toSats,
} from '../../../lib/client/ChainService';
import {
  NodeUnreachable,
  type Rpc,
  RpcError,
  nodeRpc,
} from '../../../lib/client/NodeRpc';

// B4 (D67): the client service answers the swap page from the install's own
// nodes
const txid = 'ab'.repeat(32);
const tip = '00'.repeat(31) + '01';
const address = 'bc1qexampleaddressexampleaddress00000000';

const flush = async () => {
  for (let i = 0; i < 20; i++) {
    await Promise.resolve();
  }
};

type Answers = Record<string, (params: unknown[]) => unknown>;

const setup = (answers: Answers = {}, { synced = true } = {}) => {
  let now = 1_800_000_000_000;
  const calls: { method: string; params: unknown[] }[] = [];
  const rests: { ms: number; resolve: () => void }[] = [];
  const info = {
    blocks: 1_000,
    headers: synced ? 1_000 : 1_010,
    bestblockhash: tip,
    initialblockdownload: false,
    time: now / 1_000 - 60,
    pruned: true,
  };
  const all: Answers = {
    getblockchaininfo: () => info,
    ...answers,
  };
  const rpc = (async (method: string, params: unknown[] = []) => {
    calls.push({ method, params });
    const answer = all[method];
    if (answer === undefined) {
      throw new RpcError(`Method not found: ${method}`, -32601);
    }
    return answer(params);
  }) as Rpc;

  const service = new ChainService(
    { SHA256: rpc },
    {
      now: () => now,
      maxTipAgeMinutes: 120,
      wait: (ms) =>
        new Promise((resolve) => {
          rests.push({ ms, resolve });
        }),
    },
  );
  return {
    service,
    calls,
    rests,
    info,
    count: (method: string) => calls.filter((c) => c.method === method).length,
    advance: (ms: number) => {
      now += ms;
    },
    get: (path: string) => service.handle('GET', `/SHA256${path}`),
    post: (path: string, body: string) =>
      service.handle('POST', `/SHA256${path}`, body),
  };
};

const body = (reply: { body: string }) => JSON.parse(reply.body);

describe('ChainService', () => {
  test('syncProblem', () => {
    const base = {
      blocks: 100,
      headers: 100,
      bestblockhash: tip,
      initialblockdownload: false,
      time: 1_000_000,
    };
    const now = 1_000_000_000 + 10 * 60_000;
    expect(syncProblem(base, now, 120)).toBeUndefined();
    // one header ahead is a block on its way, not a node behind
    expect(syncProblem({ ...base, headers: 101 }, now, 120)).toBeUndefined();
    expect(syncProblem({ ...base, headers: 105 }, now, 120)).toEqual(
      'it is 5 blocks behind',
    );
    expect(
      syncProblem({ ...base, initialblockdownload: true }, now, 120),
    ).toEqual('it is still downloading the chain');
    expect(syncProblem(base, now + 120 * 60_000, 120)).toEqual(
      'its newest block is 130 minutes old',
    );
  });

  test('toSats rounds what a float cannot hold', () => {
    expect(toSats(0.0005)).toEqual(50_000);
    expect(toSats(0.00049445)).toEqual(49_445);
    expect(toSats(20999999.9769)).toEqual(2_099_999_997_690_000);
  });

  test('status says in sync, and is asked of the node once per moment', async () => {
    const { get, count, advance } = setup();
    const reply = await get('/status');
    expect(reply.status).toEqual(200);
    expect(body(reply)).toEqual({
      height: 1_000,
      headers: 1_000,
      tip,
      tipTime: 1_800_000_000 - 60,
      pruned: true,
      synced: true,
    });
    await get('/status');
    expect(count('getblockchaininfo')).toEqual(1);
    advance(STATUS_CACHE_MS + 1);
    await get('/status');
    expect(count('getblockchaininfo')).toEqual(2);
  });

  test('a node not in sync answers nothing that reads the chain', async () => {
    const { get, post, calls } = setup(
      {
        sendrawtransaction: () => txid,
        getrawtransaction: () => 'beef',
      },
      { synced: false },
    );

    const status = await get('/status');
    expect(status.status).toEqual(200);
    expect(body(status)).toMatchObject({
      synced: false,
      problem: 'it is 10 blocks behind',
    });

    for (const path of [
      '/blocks/tip/height',
      `/tx/${txid}/out/0`,
      `/tx/${txid}/outspend/0`,
      `/address/${address}/utxo`,
      '/fee-estimates',
    ]) {
      const reply = await get(path);
      expect(reply.status).toEqual(503);
      expect(body(reply)).toEqual({
        error: 'Your SHA-256 node is not in sync: it is 10 blocks behind.',
        node: 'SHA256',
      });
    }
    expect(calls.map((c) => c.method)).not.toContain('gettxout');
    expect(calls.map((c) => c.method)).not.toContain('scantxoutset');

    // Sending and raw bytes ask nobody to trust the node's view
    expect((await post('/tx', 'beef')).body).toEqual(txid);
    expect((await get(`/tx/${txid}/hex`)).body).toEqual('beef');
  });

  test('a node that does not answer is named', async () => {
    const service = new ChainService({
      BTC: (async () => {
        throw new NodeUnreachable('connect ECONNREFUSED');
      }) as Rpc,
    });
    for (const [method, path] of [
      ['GET', '/BTC/status'],
      ['GET', '/BTC/blocks/tip/height'],
      ['POST', '/BTC/tx'],
    ]) {
      const reply = await service.handle(method, path, 'beef');
      expect(reply.status).toEqual(502);
      expect(body(reply)).toEqual({
        error: 'Your BTC (BLAKE2b) node is not answering.',
        node: 'BTC',
      });
    }
  });

  test('unknown chains, routes and methods', async () => {
    const { service, get } = setup();
    expect((await service.handle('GET', '/LTC/status')).status).toEqual(404);
    expect((await service.handle('GET', '/')).status).toEqual(404);
    expect((await get('/nothing')).status).toEqual(404);
    expect((await get('/tx/zz/out/0')).status).toEqual(404);
    expect((await get(`/tx/${txid}/out/x`)).status).toEqual(404);
    // nothing but letters and digits reaches the descriptor
    expect((await get('/address/bc1q)%23,addr(x/utxo')).status).toEqual(404);
    expect((await service.handle('DELETE', '/SHA256/status')).status).toEqual(
      405,
    );
    expect(
      (await service.handle('POST', '/SHA256/status', 'beef')).status,
    ).toEqual(404);
  });

  test('tip height as text', async () => {
    const reply = await setup().get('/blocks/tip/height');
    expect(reply).toEqual({ status: 200, body: '1000', json: false });
  });

  test('an unspent output with its amount, script and confirmations', async () => {
    const { get, calls } = setup({
      gettxout: () => ({
        bestblock: tip,
        confirmations: 3,
        value: 0.00049445,
        scriptPubKey: { hex: '5120aa' },
        coinbase: false,
      }),
      getblockheader: () => ({ height: 1_000 }),
    });
    const reply = await get(`/tx/${txid.toUpperCase()}/out/1`);
    expect(reply.status).toEqual(200);
    expect(body(reply)).toEqual({
      txid,
      vout: 1,
      value: 49_445,
      scriptPubKey: '5120aa',
      confirmations: 3,
      height: 998,
      coinbase: false,
    });
    // confirmed outputs only, unless asked
    expect(calls.find((c) => c.method === 'gettxout')!.params).toEqual([
      txid,
      1,
      false,
    ]);
  });

  test('an output in the mempool only when asked for', async () => {
    const { get, calls, count } = setup({
      gettxout: () => ({
        bestblock: tip,
        confirmations: 0,
        value: 0.0005,
        scriptPubKey: { hex: '5120aa' },
        coinbase: false,
      }),
    });
    const reply = await get(`/tx/${txid}/out/0?mempool=1`);
    expect(body(reply)).toMatchObject({ confirmations: 0, height: null });
    expect(calls.find((c) => c.method === 'gettxout')!.params[2]).toEqual(true);
    expect(count('getblockheader')).toEqual(0);
  });

  test('no such output', async () => {
    const reply = await setup({ gettxout: () => null }).get(
      `/tx/${txid}/out/0`,
    );
    expect(reply.status).toEqual(404);
  });

  test('raw transaction by ID, else from the block at the given height', async () => {
    const direct = setup({ getrawtransaction: () => 'beef' });
    expect(await direct.get(`/tx/${txid}/hex`)).toEqual({
      status: 200,
      body: 'beef',
      json: false,
    });

    const pruned = setup({
      getrawtransaction: (params) => {
        if (params.length < 3) {
          throw new RpcError('No such mempool transaction', -5);
        }
        return `from-${String(params[2])}`;
      },
      getblockhash: (params) => `hash-${String(params[0])}`,
    });
    expect((await pruned.get(`/tx/${txid}/hex`)).status).toEqual(404);
    expect((await pruned.get(`/tx/${txid}/hex?height=998`)).body).toEqual(
      'from-hash-998',
    );
    expect((await pruned.get(`/tx/${txid}/hex?height=abc`)).status).toEqual(
      400,
    );

    const gone = setup({
      getrawtransaction: () => {
        throw new RpcError('Block not available (pruned data)', -1);
      },
      getblockhash: () => 'hash',
    });
    expect((await gone.get(`/tx/${txid}/hex?height=5`)).status).toEqual(404);
  });

  test('outspend: unspent, spent in the mempool, spent', async () => {
    const unspent = setup({ gettxout: () => ({}) });
    expect(body(await unspent.get(`/tx/${txid}/outspend/0`))).toEqual({
      spent: false,
    });

    const inMempool = setup({
      gettxout: () => null,
      gettxspendingprevout: (params) => {
        expect(params).toEqual([[{ txid, vout: 2 }]]);
        return [{ txid, vout: 2, spendingtxid: 'cd'.repeat(32) }];
      },
    });
    expect(body(await inMempool.get(`/tx/${txid}/outspend/2`))).toEqual({
      spent: true,
      txid: 'cd'.repeat(32),
    });

    const confirmed = setup({
      gettxout: () => null,
      gettxspendingprevout: () => [{ txid, vout: 0 }],
    });
    expect(body(await confirmed.get(`/tx/${txid}/outspend/0`))).toEqual({
      spent: true,
    });

    // a node without that call
    const old = setup({ gettxout: () => null });
    expect(body(await old.get(`/tx/${txid}/outspend/0`))).toEqual({
      spent: true,
    });
  });

  test('broadcast', async () => {
    const { post, calls } = setup({ sendrawtransaction: () => txid });
    expect(await post('/tx', ' 02000000AB\n')).toEqual({
      status: 200,
      body: txid,
      json: false,
    });
    expect(
      calls.find((c) => c.method === 'sendrawtransaction')!.params,
    ).toEqual(['02000000AB']);

    for (const bad of ['', 'xyz', 'abc', 'ab'.repeat(BROADCAST_MAX_HEX)]) {
      expect((await post('/tx', bad)).status).toEqual(400);
    }

    const refused = setup({
      sendrawtransaction: () => {
        throw new RpcError('bad-txns-inputs-missingorspent', -25);
      },
    });
    const reply = await refused.post('/tx', 'beef');
    expect(reply.status).toEqual(400);
    expect(body(reply)).toEqual({ error: 'bad-txns-inputs-missingorspent' });
  });

  test('fee rate: the higher of the estimate and what the last blocks took', async () => {
    const blocks = setup({
      estimatesmartfee: () => ({ feerate: 0.000011 }), // 1.1 sat/vB
      getblockheader: () => ({ height: 1_000 }),
      getblockstats: (params) => ({
        feerate_percentiles: [
          1,
          { 1000: 3, 999: 2, 998: 9 }[params[0] as number],
          5,
          6,
          7,
        ],
      }),
    });
    const reply = await blocks.get('/fee-estimates');
    expect(reply.status).toEqual(200);
    expect(body(reply)).toEqual({ 1: 3, 2: 3, 3: 3, 4: 3, 5: 3, 6: 3 });
    // once per tip
    await blocks.get('/fee-estimates');
    expect(blocks.count('estimatesmartfee')).toEqual(1);

    const estimate = setup({
      estimatesmartfee: () => ({ feerate: 0.0000456 }),
      getblockheader: () => ({ height: 1_000 }),
      getblockstats: () => ({ feerate_percentiles: [1, 2, 3, 4, 5] }),
    });
    expect(body(await estimate.get('/fee-estimates'))[3]).toEqual(4.56);

    // no estimate yet, blocks unreadable in part: at least 1
    const onlyBlocks = setup({
      estimatesmartfee: () => ({ errors: ['Insufficient data'] }),
      getblockheader: () => ({ height: 1_000 }),
      getblockstats: () => ({ feerate_percentiles: [0, 0, 1, 2, 3] }),
    });
    expect(body(await onlyBlocks.get('/fee-estimates'))[3]).toEqual(1);

    const none = setup({});
    const failed = await none.get('/fee-estimates');
    expect(failed.status).toEqual(502);
    expect(body(failed).node).toEqual('SHA256');
    expect(body(failed).minimum).toBeUndefined();

    // Third review, P4: no rate, but the least the node takes
    const minimum = setup({
      estimatesmartfee: () => ({ errors: ['Insufficient data'] }),
      getmempoolinfo: () => ({ mempoolminfee: 0.0000234, minrelaytxfee: 1e-5 }),
    });
    const withMinimum = await minimum.get('/fee-estimates');
    expect(withMinimum.status).toEqual(502);
    expect(body(withMinimum).minimum).toEqual(2.34);
  });

  // Third review, K3 (Dec 20)
  test('a node gets a few requests at a time, the rest in order', async () => {
    const pending: ((value: string) => void)[] = [];
    const started: string[] = [];
    const rpc = limited(
      ((method: string) => {
        started.push(method);
        return new Promise((resolve) => pending.push(resolve));
      }) as unknown as Rpc,
      2,
      2,
    );
    const calls = ['a', 'b', 'c', 'd'].map((method) => rpc<string>(method));
    await expect(rpc('e')).rejects.toBeInstanceOf(NodeBusy);
    expect(started).toEqual(['a', 'b']);

    pending[1]('b');
    await expect(calls[1]).resolves.toEqual('b');
    await flush();
    expect(started).toEqual(['a', 'b', 'c']);

    pending[0]('a');
    pending[2]('c');
    await flush();
    expect(started).toEqual(['a', 'b', 'c', 'd']);
    pending[3]('d');
    await Promise.all(calls);

    // All places are free again
    void rpc('f');
    void rpc('g');
    expect(started).toEqual(['a', 'b', 'c', 'd', 'f', 'g']);
  });

  test('a failed request gives its place back', async () => {
    const rpc = limited(
      (async () => {
        throw new RpcError('no');
      }) as Rpc,
      1,
    );
    for (let i = 0; i < 3; i++) {
      await expect(rpc('a')).rejects.toThrow('no');
    }
  });

  test('a node with too many requests waiting is named', async () => {
    const s = setup({ gettxout: () => new Promise(() => {}) });
    await s.get('/blocks/tip/height');
    const waiting = Array.from({ length: RPC_AT_ONCE + 200 }, () =>
      s.get(`/tx/${txid}/out/0`),
    );
    await flush();
    const reply = await s.get(`/tx/${txid}/out/0`);
    expect(waiting).toHaveLength(RPC_AT_ONCE + 200);
    expect(reply.status).toEqual(503);
    expect(body(reply).error).toEqual(
      'Your SHA-256 node has too many requests waiting. Try again in a moment.',
    );
  });

  describe('address UTXOs', () => {
    const scanner = () => {
      const pending: {
        address: string;
        resolve: (value: unknown) => void;
        reject: (error: Error) => void;
      }[] = [];
      const s = setup({
        scantxoutset: (params) => {
          if (params[0] === 'status') {
            return { progress: 42 };
          }
          return new Promise((resolve, reject) => {
            pending.push({
              address: (params[1] as string[])[0],
              resolve,
              reject,
            });
          });
        },
      });
      return { ...s, pending };
    };

    const found = {
      success: true,
      bestblock: tip,
      unspents: [{ txid, vout: 1, amount: 0.0005, height: 990 }],
    };

    test('starts a scan, says it is running, then gives the list', async () => {
      const { get, pending, count } = scanner();
      const first = await get(`/address/${address}/utxo`);
      expect(first.status).toEqual(202);
      expect(body(first)).toEqual({
        scanning: true,
        progress: 42,
        waiting: 0,
      });
      expect(pending).toHaveLength(1);
      expect(pending[0].address).toEqual(`addr(${address})`);

      // asking again joins it
      expect((await get(`/address/${address}/utxo`)).status).toEqual(202);
      expect(pending).toHaveLength(1);

      pending[0].resolve(found);
      await flush();
      const done = await get(`/address/${address}/utxo`);
      expect(done.status).toEqual(200);
      expect(body(done)).toEqual([
        {
          txid,
          vout: 1,
          value: 50_000,
          status: { confirmed: true, block_height: 990 },
        },
      ]);
      // and again without another scan, while the tip is the same
      await get(`/address/${address}/utxo`);
      expect(count('scantxoutset')).toEqual(2); // start, one status
    });

    test('a new block makes a finished scan stale after a moment', async () => {
      const { get, pending, info, advance } = scanner();
      await get(`/address/${address}/utxo`);
      pending[0].resolve(found);
      await flush();

      info.bestblockhash = 'ff'.repeat(32);
      advance(STATUS_CACHE_MS + 1);
      expect((await get(`/address/${address}/utxo`)).status).toEqual(200);

      advance(SCAN_FRESH_MS);
      expect((await get(`/address/${address}/utxo`)).status).toEqual(202);
      expect(pending).toHaveLength(2);
    });

    test('one scan at a time, a few waiting, the rest turned away', async () => {
      const { get, pending } = scanner();
      const addresses = Array.from(
        { length: SCANS_WAITING_MAX + 2 },
        (_, i) => `${address}${i}`,
      );
      const replies = [];
      for (const a of addresses) {
        replies.push(await get(`/address/${a}/utxo`));
      }
      expect(replies.map((r) => r.status)).toEqual([
        202,
        ...Array(SCANS_WAITING_MAX).fill(202),
        429,
      ]);
      expect(body(replies[2])).toEqual({
        scanning: true,
        progress: null,
        waiting: 2,
      });
      expect(pending).toHaveLength(1);

      pending[0].resolve(found);
      await flush();
      expect(pending).toHaveLength(2);
      expect(pending[1].address).toEqual(`addr(${addresses[1]})`);
      // a place is free again
      expect(
        (await get(`/address/${addresses[addresses.length - 1]}/utxo`)).status,
      ).toEqual(202);
    });

    // Third review, K3 (Dec 20)
    test('after a scan the node rests as long as the scan took', async () => {
      const { get, pending, rests, advance } = scanner();
      await get(`/address/${address}/utxo`);
      advance(90_000);
      pending[0].resolve(found);
      await flush();

      // The one that is done answers at once, the next one waits
      expect((await get(`/address/${address}/utxo`)).status).toEqual(200);
      advance(20_000);
      const next = await get(`/address/${address}1/utxo`);
      expect(body(next)).toEqual({
        scanning: true,
        progress: null,
        waiting: 1,
      });
      await flush();
      expect(pending).toHaveLength(1);
      expect(rests.map((r) => r.ms)).toEqual([70_000]);

      // Asked for meanwhile: no second rest, no second loop
      await get(`/address/${address}2/utxo`);
      expect(rests).toHaveLength(1);

      advance(50_000);
      await get(`/address/${address}1/utxo`);
      advance(20_000);
      rests[0].resolve();
      await flush();
      expect(pending).toHaveLength(2);
      expect(pending[1].address).toEqual(`addr(${address}1)`);
    });

    test('a very long scan is not followed by a very long rest', async () => {
      const { get, pending, rests, advance } = scanner();
      await get(`/address/${address}/utxo`);
      advance(SCAN_REST_MAX_MS * 3);
      pending[0].resolve(found);
      await flush();
      await get(`/address/${address}1/utxo`);
      await flush();
      expect(rests.map((r) => r.ms)).toEqual([SCAN_REST_MAX_MS]);
    });

    test('an address nobody asks about any more loses its place', async () => {
      const { get, pending, advance } = scanner();
      await get(`/address/${address}/utxo`);
      for (let i = 1; i <= SCANS_WAITING_MAX; i++) {
        await get(`/address/${address}${i}/utxo`);
      }
      expect((await get(`/address/${address}X/utxo`)).status).toEqual(429);

      // Only number 3 keeps asking
      advance(SCAN_ABANDONED_MS);
      await get(`/address/${address}3/utxo`);
      advance(1);
      expect(body(await get(`/address/${address}X/utxo`)).waiting).toEqual(2);

      // The running one has taken no time by the clock of the rest
      pending[0].resolve(found);
      await flush();
      expect(pending).toHaveLength(1);
    });

    test('how far the scan is, is asked of the node once per moment', async () => {
      const { get, count, advance } = scanner();
      for (let i = 0; i < 5; i++) {
        expect(body(await get(`/address/${address}/utxo`)).progress).toEqual(
          42,
        );
      }
      expect(count('scantxoutset')).toEqual(2);
      advance(STATUS_CACHE_MS);
      await get(`/address/${address}/utxo`);
      expect(count('scantxoutset')).toEqual(3);
    });

    test('a failed scan is told once, then starts over', async () => {
      const { get, pending } = scanner();
      await get(`/address/${address}/utxo`);
      pending[0].reject(new RpcError('Scan already in progress', -8));
      await flush();

      const failed = await get(`/address/${address}/utxo`);
      expect(failed.status).toEqual(502);
      expect(body(failed).error).toEqual(
        'The scan of your node failed: Scan already in progress',
      );
      expect((await get(`/address/${address}/utxo`)).status).toEqual(202);
      expect(pending).toHaveLength(2);
    });
  });
});

describe('nodeRpc', () => {
  const node = { url: 'http://10.0.0.1:8332/', user: 'u', password: 'p' };

  test('logs in and returns the result', async () => {
    const fetchFn = jest.fn(async () => ({
      status: 200,
      json: async () => ({ result: 7, error: null }),
    }));
    const rpc = nodeRpc(node, fetchFn as never);
    expect(await rpc('getblockcount')).toEqual(7);

    const [url, init] = fetchFn.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toEqual(node.url);
    expect((init.headers as Record<string, string>).Authorization).toEqual(
      `Basic ${Buffer.from('u:p').toString('base64')}`,
    );
    expect(JSON.parse(init.body as string)).toMatchObject({
      method: 'getblockcount',
      params: [],
    });
  });

  test("the node's own errors keep their message and code", async () => {
    const rpc = nodeRpc(node, (async () => ({
      status: 500,
      json: async () => ({
        result: null,
        error: { code: -5, message: 'No such mempool transaction' },
      }),
    })) as never);
    await expect(rpc('getrawtransaction', ['x'])).rejects.toEqual(
      new RpcError('No such mempool transaction', -5),
    );
    await expect(rpc('getrawtransaction', ['x'])).rejects.toBeInstanceOf(
      RpcError,
    );
  });

  test('no answer, or not a node answering, is unreachable', async () => {
    const down = nodeRpc(node, (async () => {
      throw new Error('fetch failed');
    }) as never);
    await expect(down('getblockcount')).rejects.toBeInstanceOf(NodeUnreachable);

    const wrongLogin = nodeRpc(node, (async () => ({
      status: 401,
      json: async () => {
        throw new SyntaxError('Unexpected end of JSON input');
      },
    })) as never);
    await expect(wrongLogin('getblockcount')).rejects.toEqual(
      new NodeUnreachable('HTTP 401'),
    );
  });
});
