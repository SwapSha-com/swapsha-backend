import { SpanKind, SpanStatusCode, context, trace } from '@opentelemetry/api';
import { existsSync, readFileSync } from 'fs';
import http, { type IncomingMessage } from 'http';
import type { ChainConfig } from '../Config';
import type Logger from '../Logger';
import Tracing from '../Tracing';
import { formatError } from '../Utils';
import Errors from './Errors';

type RpcResponse<T> = {
  error?: unknown;
  result: T | null;
};

/**
 * SwapSha (patch 0068): methods that only read, so sending one again after
 * the connection failed cannot change anything on the node. Only these are
 * retried and get a time limit. A wallet send or a broadcast is never sent
 * twice: the first may have gone through even though no answer came back.
 */
const READ_ONLY_METHODS = new Set([
  'decoderawtransaction',
  'estimatesmartfee',
  'getbestblockhash',
  'getblock',
  'getblockchaininfo',
  'getblockcount',
  'getblockfilter',
  'getblockhash',
  'getblockheader',
  'getblockstats',
  'getdeploymentinfo',
  'getindexinfo',
  'getmempoolentry',
  'getmempoolinfo',
  'getnetworkinfo',
  'getpeerinfo',
  'getrawmempool',
  'getrawtransaction',
  'gettransaction',
  'gettxout',
  'getwalletinfo',
  'listunspent',
  'testmempoolaccept',
]);

/**
 * Failures that say nothing about the request itself: the connection was
 * cut (btc-rpc-proxy on StartOS drops some long requests, seen as "socket
 * hang up" in the D26 walk on Dec 8), the read timed out, or the node's
 * work queue was full.
 */
const TRANSIENT =
  /socket hang up|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|timed out after|Work queue depth exceeded|\((?:502|503|504)\b/i;

export const isTransientRpcError = (error: unknown): boolean => {
  if (error === null || error === undefined) return false;
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && TRANSIENT.test(code)) return true;
  return TRANSIENT.test(
    typeof error === 'string' ? error : ((error as Error).message ?? ''),
  );
};

class RpcClient {
  /** Patch 0068: waits before each retry of a read; one retry per entry */
  public static retryDelaysMs = [1_000, 3_000];
  /** Patch 0068: a read with no answer for this long is cut and retried */
  public static readTimeoutMs = 120_000;

  private readonly auth: string;
  private readonly options = {};
  private readonly walletOptions = {};

  constructor(
    logger: Logger,
    private readonly symbol: string,
    config: ChainConfig,
  ) {
    this.options = {
      host: config.host,
      port: config.port,
      path: '/',
      method: 'POST',
    };
    this.walletOptions = {
      ...this.options,
      path: config.wallet ? `/wallet/${config.wallet}` : '/',
    };

    if (config.wallet) {
      logger.info(`Using wallet "${config.wallet}" for ${this.symbol} RPC`);
    }

    // If a cookie is configured, it will be preferred
    if (config.cookie && config.cookie !== '') {
      if (!existsSync(config.cookie)) {
        throw Errors.INVALID_COOKIE_FILE(config.cookie);
      }

      const cookieFile = readFileSync(config.cookie, 'utf-8').trim();
      this.auth = Buffer.from(cookieFile).toString('base64');
    } else if (config.user && config.password) {
      this.auth = Buffer.from(`${config.user}:${config.password}`).toString(
        'base64',
      );
    } else {
      throw Errors.NO_AUTHENTICATION();
    }
  }

  public request = async <T>(
    method: string,
    params?: any[],
    walletRelated: boolean = false,
  ): Promise<T> => {
    const span = Tracing.tracer.startSpan(`${this.symbol} RPC ${method}`, {
      kind: SpanKind.CLIENT,
      attributes: {
        'rpc.method': method,
        params: params?.map((p) => (p ? p.toString() : 'undefined')),
        walletRelated,
      },
    });
    const ctx = trace.setSpan(context.active(), span);
    const readOnly = READ_ONLY_METHODS.has(method);

    try {
      for (let attempt = 0; ; attempt++) {
        try {
          return await context.with(
            ctx,
            this.sendRequest<T>,
            this,
            method,
            walletRelated,
            params,
          );
        } catch (error) {
          const delay = RpcClient.retryDelaysMs[attempt];
          if (!readOnly || delay === undefined || !isTransientRpcError(error)) {
            throw error;
          }
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    } catch (error) {
      span.setStatus({
        code: SpanStatusCode.ERROR,
        message: formatError(error),
      });
      throw error;
    } finally {
      span.end();
    }
  };

  private formatInvalidResponse = (
    response: IncomingMessage,
    buffer: string,
  ): string => {
    const status = [response.statusCode, response.statusMessage]
      .filter((part) => part !== undefined && part !== '')
      .join(' ');
    const body = buffer.trim().replace(/\s+/g, ' ');

    if (body === '') {
      return `${this.symbol} RPC returned an invalid response${status !== '' ? ` (${status})` : ''}`;
    }

    return `${this.symbol} RPC returned a non-JSON response${status !== '' ? ` (${status})` : ''}: ${body}`;
  };

  private parseResponse = <T>(
    response: IncomingMessage,
    buffer: string,
  ): RpcResponse<T> => {
    try {
      return JSON.parse(buffer) as RpcResponse<T>;
    } catch {
      throw new Error(this.formatInvalidResponse(response, buffer));
    }
  };

  private sendRequest = <T>(
    method: string,
    walletRelated: boolean,
    params?: any[],
  ): Promise<T> => {
    return new Promise<T>((resolve, reject) => {
      const serializedRequest = JSON.stringify({
        method,
        // SwapSha: always sent, [] when there are none. btc-rpc-proxy (the
        // SHA-256 Companion's RPC port on StartOS) refuses a request without
        // params; bitcoind takes both.
        params: params ?? [],
      });

      const readOnly = READ_ONLY_METHODS.has(method);
      const request = http.request(
        readOnly
          ? {
              ...(walletRelated ? this.walletOptions : this.options),
              timeout: RpcClient.readTimeoutMs,
            }
          : walletRelated
            ? this.walletOptions
            : this.options,
        (response) => {
          let buffer = '';

          response.on('data', (chunk) => {
            buffer += chunk.toString();
          });

          response.on('end', () => {
            if (response.statusCode === 401) {
              reject('401 unauthorized');
              return;
            }

            if (response.statusCode === 403) {
              reject('403 forbidden');
              return;
            }

            let parsedResponse: RpcResponse<T>;
            try {
              parsedResponse = this.parseResponse<T>(response, buffer);
            } catch (error) {
              reject(error);
              return;
            }

            if (parsedResponse.error) {
              reject(parsedResponse.error);
              return;
            }

            if (
              parsedResponse.result === null ||
              parsedResponse.result === undefined
            ) {
              reject('no result in RPC response');
              return;
            }

            resolve(parsedResponse.result);
          });
        },
      );

      request.on('error', (error) => {
        reject(error);
      });

      // Patch 0068: only reads have a timeout set (above); a read the node
      // never answers would otherwise hold its caller forever
      request.on('timeout', () => {
        request.destroy(
          new Error(
            `${this.symbol} RPC ${method} timed out after ${RpcClient.readTimeoutMs / 1000}s`,
          ),
        );
      });

      request.setHeader('Content-Length', serializedRequest.length);
      request.setHeader('Authorization', `Basic ${this.auth}`);

      request.write(serializedRequest);
      request.end();
    });
  };
}

export default RpcClient;
