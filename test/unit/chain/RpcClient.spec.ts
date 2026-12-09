import EventEmitter from 'events';
import http from 'http';
import Logger from '../../../lib/Logger';
import RpcClient, { isTransientRpcError } from '../../../lib/chain/RpcClient';

type MockRequest = EventEmitter & {
  end: jest.Mock;
  setHeader: jest.Mock;
  write: jest.Mock;
};

describe('RpcClient', () => {
  const baseConfig = {
    host: '127.0.0.1',
    password: 'password',
    port: 18443,
    user: 'backend',
  };

  const mockHttpResponse = (
    statusCode: number,
    body: string,
    statusMessage?: string,
    emitAsync: boolean = false,
  ) => {
    jest.spyOn(http, 'request').mockImplementation(((_options, callback) => {
      const response = new EventEmitter() as EventEmitter & {
        statusCode?: number;
        statusMessage?: string;
      };
      response.statusCode = statusCode;
      response.statusMessage = statusMessage;

      const request = new EventEmitter() as MockRequest;
      request.setHeader = jest.fn();
      request.write = jest.fn();
      request.end = jest.fn(() => {
        callback(response as any);
        const emitResponse = () => {
          response.emit('data', Buffer.from(body));
          response.emit('end');
        };

        if (emitAsync) {
          setImmediate(emitResponse);
          return;
        }

        emitResponse();
      });

      return request as any;
    }) as typeof http.request);
  };

  beforeEach(() => {
    jest.restoreAllMocks();
    // Patch 0068: reads are retried; no waiting between tries in tests
    RpcClient.retryDelaysMs = [0, 0];
  });

  test('should reject plain text RPC errors without JSON parse exceptions', async () => {
    mockHttpResponse(500, 'Work queue depth exceeded', 'Internal Server Error');

    const client = new RpcClient(
      Logger.disabledLogger,
      'BTC',
      baseConfig as any,
    );

    await expect(client.request('getblockcount')).rejects.toThrow(
      'BTC RPC returned a non-JSON response (500 Internal Server Error): Work queue depth exceeded',
    );
  });

  test('should reject plain text RPC errors emitted asynchronously', async () => {
    mockHttpResponse(
      500,
      'Work queue depth exceeded',
      'Internal Server Error',
      true,
    );

    const client = new RpcClient(
      Logger.disabledLogger,
      'BTC',
      baseConfig as any,
    );

    await expect(client.request('getblockcount')).rejects.toThrow(
      'BTC RPC returned a non-JSON response (500 Internal Server Error): Work queue depth exceeded',
    );
  });

  test('should reject JSON-RPC errors', async () => {
    mockHttpResponse(
      500,
      JSON.stringify({
        error: {
          code: -32603,
          message: 'Work queue depth exceeded',
        },
        result: null,
      }),
      'Internal Server Error',
    );

    const client = new RpcClient(
      Logger.disabledLogger,
      'BTC',
      baseConfig as any,
    );

    await expect(client.request('getblockcount')).rejects.toEqual({
      code: -32603,
      message: 'Work queue depth exceeded',
    });
  });

  test.each([
    ['getblockchaininfo', undefined, []],
    ['getblockhash', [1], [1]],
  ])(
    'sends params for %s, [] when there are none (btc-rpc-proxy needs them)',
    async (method, params, sent) => {
      mockHttpResponse(200, JSON.stringify({ result: 1 }));

      const client = new RpcClient(
        Logger.disabledLogger,
        'BTC',
        baseConfig as any,
      );
      await expect(client.request(method, params)).resolves.toEqual(1);

      const request = jest.mocked(http.request).mock.results[0].value;
      expect(JSON.parse(request.write.mock.calls[0][0])).toEqual({
        method,
        params: sent,
      });
    },
  );

  test('should reject responses without a result field', async () => {
    mockHttpResponse(200, JSON.stringify({}));

    const client = new RpcClient(
      Logger.disabledLogger,
      'BTC',
      baseConfig as any,
    );

    await expect(client.request('getblockcount')).rejects.toBe(
      'no result in RPC response',
    );
  });

  describe('patch 0068: retries and time limits for reads', () => {
    type Step =
      | { error: Error }
      | { timeout: true }
      | { status: number; body: string };

    const hangUp = () =>
      Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' });

    /** One step per request, the last one repeating */
    const mockSequence = (steps: Step[]) => {
      const options: any[] = [];
      jest.spyOn(http, 'request').mockImplementation(((
        requestOptions: any,
        callback: any,
      ) => {
        const step = steps[Math.min(options.length, steps.length - 1)];
        options.push(requestOptions);

        const request = new EventEmitter() as MockRequest & {
          destroy: jest.Mock;
        };
        request.setHeader = jest.fn();
        request.write = jest.fn();
        request.destroy = jest.fn((error: Error) => {
          request.emit('error', error);
        });
        request.end = jest.fn(() => {
          setImmediate(() => {
            if ('error' in step) {
              request.emit('error', step.error);
              return;
            }
            if ('timeout' in step) {
              request.emit('timeout');
              return;
            }
            const response = new EventEmitter() as any;
            response.statusCode = step.status;
            callback(response);
            response.emit('data', Buffer.from(step.body));
            response.emit('end');
          });
        });

        return request as any;
      }) as typeof http.request);
      return options;
    };

    const ok = (result: unknown): Step => ({
      status: 200,
      body: JSON.stringify({ result, error: null }),
    });

    const client = () =>
      new RpcClient(Logger.disabledLogger, 'SHA256', baseConfig as any);

    test('retries a read after a cut connection', async () => {
      const sent = mockSequence([{ error: hangUp() }, ok(979_300)]);

      await expect(client().request('getblockcount')).resolves.toBe(979_300);
      expect(sent).toHaveLength(2);
    });

    test('retries a read the node was too busy to take', async () => {
      const sent = mockSequence([
        { status: 500, body: 'Work queue depth exceeded' },
        ok({ filter: '00' }),
      ]);

      await expect(
        client().request('getblockfilter', ['00', 'basic']),
      ).resolves.toEqual({ filter: '00' });
      expect(sent).toHaveLength(2);
    });

    test('gives up after the last retry', async () => {
      const sent = mockSequence([{ error: hangUp() }]);

      await expect(client().request('getblockcount')).rejects.toThrow(
        'socket hang up',
      );
      expect(sent).toHaveLength(RpcClient.retryDelaysMs.length + 1);
    });

    test('never sends a broadcast or a wallet send twice', async () => {
      for (const method of ['sendrawtransaction', 'sendtoaddress']) {
        jest.restoreAllMocks();
        const sent = mockSequence([{ error: hangUp() }, ok('id')]);

        await expect(client().request(method, ['00'])).rejects.toThrow(
          'socket hang up',
        );
        expect(sent).toHaveLength(1);
      }
    });

    test('does not retry an answer from the node', async () => {
      const sent = mockSequence([
        {
          status: 200,
          body: JSON.stringify({
            result: null,
            error: {
              code: -5,
              message: 'No such mempool or blockchain transaction',
            },
          }),
        },
      ]);

      await expect(
        client().request('getrawtransaction', ['aa']),
      ).rejects.toEqual({
        code: -5,
        message: 'No such mempool or blockchain transaction',
      });
      expect(sent).toHaveLength(1);
    });

    test('sets a time limit on reads only', async () => {
      const sent = mockSequence([ok('id')]);

      await client().request('getblockhash', [1]);
      await client().request('sendrawtransaction', ['00']);

      expect(sent[0].timeout).toBe(RpcClient.readTimeoutMs);
      expect(sent[1].timeout).toBeUndefined();
    });

    test('cuts a read that timed out and tries again', async () => {
      const sent = mockSequence([{ timeout: true }, ok(5)]);

      await expect(client().request('getblockcount')).resolves.toBe(5);
      expect(sent).toHaveLength(2);
    });

    test.each([
      ['socket hang up', true],
      ['connect ECONNREFUSED 10.0.3.1:8332', true],
      ['SHA256 RPC getblock timed out after 120s', true],
      [
        'SHA256 RPC returned a non-JSON response (500 Internal Server Error): Work queue depth exceeded',
        true,
      ],
      ['SHA256 RPC returned an invalid response (502 Bad Gateway)', true],
      ['No such mempool or blockchain transaction', false],
      ['no result in RPC response', false],
      ['401 unauthorized', false],
    ])('isTransientRpcError(%s) is %s', (text, expected) => {
      expect(isTransientRpcError(new Error(text))).toBe(expected);
      expect(isTransientRpcError(text)).toBe(expected);
    });

    test('an error code alone is enough', () => {
      expect(
        isTransientRpcError(Object.assign(new Error('x'), { code: 'EPIPE' })),
      ).toBe(true);
      expect(isTransientRpcError({ code: -28, message: 'Loading' })).toBe(
        false,
      );
      expect(isTransientRpcError(undefined)).toBe(false);
    });
  });
});
