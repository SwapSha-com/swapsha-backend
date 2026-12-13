import { request as httpRequest } from 'node:http';
import { type Socket, isIP, connect as netConnect } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

/**
 * SwapSha D74: one GET through a Tor SOCKS proxy (SOCKS5, the name resolved
 * by Tor), for the market price. There is no direct request here on purpose:
 * the server's own address is never shown to the price source. The same
 * steps the Crossbill server takes for its price.
 */
export type SocksProxy = { host: string; port: number };

export class TorHttpError extends Error {}

export const TOR_MAX_BYTES = 262_144;

/** "host:port", with or without socks5:// or socks5h:// in front */
export const parseSocks = (value: string): SocksProxy => {
  const match = /^\[?([^\]]+?)\]?:(\d{1,5})$/.exec(
    String(value)
      .trim()
      .replace(/^socks5h?:\/\//, ''),
  );
  if (match === null) {
    throw new TorHttpError(`the Tor proxy must be host:port, not "${value}"`);
  }

  const port = Number(match[2]);
  if (port < 1 || port > 65_535) {
    throw new TorHttpError(`the Tor proxy's port ${port} is out of range`);
  }

  return { host: match[1], port };
};

const socksReplies: Record<number, string> = {
  1: 'general failure',
  2: 'not allowed',
  3: 'network unreachable',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported',
};

/** A TCP connection to host:port made by the proxy, which resolves the name */
export const socksConnect = (
  proxy: SocksProxy,
  host: string,
  port: number,
  timeoutMs: number,
): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const sock = netConnect(proxy.port, proxy.host);
    let stage: 'hello' | 'connect' | 'done' = 'hello';
    let buf: Buffer = Buffer.alloc(0);

    const timer = setTimeout(() => {
      sock.destroy();
      reject(new TorHttpError('Tor took too long to connect'));
    }, timeoutMs);
    const fail = (message: string) => {
      clearTimeout(timer);
      sock.destroy();
      reject(new TorHttpError(message));
    };

    sock.on('error', (error) => fail(`cannot reach Tor: ${error.message}`));
    sock.on('close', () => {
      if (stage !== 'done') {
        fail('Tor closed the connection');
      }
    });
    sock.on('connect', () => sock.write(Buffer.from([5, 1, 0])));

    const onData = (chunk: Buffer) => {
      buf = Buffer.concat([buf, chunk]);

      if (stage === 'hello') {
        if (buf.length < 2) {
          return;
        }
        if (buf[0] !== 5 || buf[1] !== 0) {
          return fail('the Tor proxy wants a login');
        }
        buf = buf.subarray(2);

        const name = Buffer.from(host, 'utf8');
        if (name.length > 255) {
          return fail('the address is too long');
        }
        const portBytes = Buffer.alloc(2);
        portBytes.writeUInt16BE(port);
        sock.write(
          Buffer.concat([
            Buffer.from([5, 1, 0, 3, name.length]),
            name,
            portBytes,
          ]),
        );
        stage = 'connect';
      }

      if (stage === 'connect') {
        if (buf.length < 5) {
          return;
        }
        if (buf[0] !== 5) {
          return fail('the Tor proxy answered in an unknown way');
        }
        if (buf[1] !== 0) {
          return fail(
            `Tor could not connect: ${socksReplies[buf[1]] ?? `error ${buf[1]}`}`,
          );
        }

        const type = buf[3];
        const length =
          type === 1 ? 10 : type === 4 ? 22 : type === 3 ? 7 + buf[4] : -1;
        if (length < 0) {
          return fail('the Tor proxy answered in an unknown way');
        }
        if (buf.length < length) {
          return;
        }

        stage = 'done';
        clearTimeout(timer);
        sock.off('data', onData);
        sock.removeAllListeners('error');
        sock.removeAllListeners('close');
        const rest = buf.subarray(length);
        if (rest.length > 0) {
          sock.unshift(rest);
        }
        resolve(sock);
      }
    };
    sock.on('data', onData);
  });

/** TLS over the connection Tor made, checked against the usual roots */
const secure = (
  raw: Socket,
  host: string,
  timeoutMs: number,
): Promise<Socket> =>
  new Promise((resolve, reject) => {
    const tls = tlsConnect({
      socket: raw,
      servername: isIP(host) !== 0 ? undefined : host,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => {
      tls.destroy();
      reject(new TorHttpError('no answer in time'));
    }, timeoutMs);

    tls.once('secureConnect', () => {
      clearTimeout(timer);
      tls.removeAllListeners('error');
      resolve(tls);
    });
    tls.once('error', (error) => {
      clearTimeout(timer);
      raw.destroy();
      reject(new TorHttpError(`no secure connection: ${error.message}`));
    });
  });

const decoded = (body: Buffer, encoding: string | undefined): Buffer => {
  const how = (encoding ?? '').trim().toLowerCase();
  if (how === '' || how === 'identity' || body.length === 0) {
    return body;
  }

  const limit = { maxOutputLength: TOR_MAX_BYTES };
  switch (how) {
    case 'gzip':
    case 'x-gzip':
      return gunzipSync(body, limit);
    case 'deflate':
      return inflateSync(body, limit);
    case 'br':
      return brotliDecompressSync(body, limit);
    default:
      throw new TorHttpError(`the answer is packed as ${how}`);
  }
};

/**
 * GET a JSON document through the Tor proxy. https, or http for an address
 * that has no TLS of its own (tests).
 */
export const torGetJson = async (
  url: string,
  proxy: SocksProxy,
  timeoutMs: number,
): Promise<unknown> => {
  const target = new URL(url);
  if (target.protocol !== 'https:' && target.protocol !== 'http:') {
    throw new TorHttpError(`cannot ask ${target.protocol} addresses`);
  }

  const tls = target.protocol === 'https:';
  const host = target.hostname.replace(/^\[|\]$/g, '');
  const port = Number(target.port || (tls ? 443 : 80));
  const started = Date.now();
  const left = () => Math.max(1, timeoutMs - (Date.now() - started));

  const raw = await socksConnect(proxy, host, port, left());
  const socket = tls ? await secure(raw, host, left()) : raw;

  return new Promise<unknown>((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined = undefined;
    const done = (error?: Error, value?: unknown) => {
      clearTimeout(timer);
      socket.destroy();
      if (error !== undefined) {
        reject(error);
      } else {
        resolve(value);
      }
    };

    // The TLS is already done on the socket, so the request is plain HTTP
    // on top of it
    const request = httpRequest({
      method: 'GET',
      host,
      port,
      path: `${target.pathname}${target.search}`,
      headers: {
        Host: target.host,
        Accept: 'application/json',
        'Accept-Encoding': 'identity',
        'User-Agent': 'swapsha',
        Connection: 'close',
      },
      createConnection: () => socket,
    });
    timer = setTimeout(() => {
      request.destroy();
      done(new TorHttpError('no answer in time'));
    }, left());

    request.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;

      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > TOR_MAX_BYTES) {
          request.destroy();
          done(new TorHttpError('the answer is too large'));
          return;
        }
        chunks.push(chunk);
      });
      res.on('end', () => {
        const status = res.statusCode ?? 0;
        if (status !== 200) {
          done(new TorHttpError(`HTTP ${status}`));
          return;
        }

        try {
          done(
            undefined,
            JSON.parse(
              decoded(
                Buffer.concat(chunks),
                res.headers['content-encoding'],
              ).toString('utf8'),
            ),
          );
        } catch (error) {
          done(
            error instanceof TorHttpError
              ? error
              : new TorHttpError('the answer is not JSON'),
          );
        }
      });
      res.on('error', (error) => done(new TorHttpError(error.message)));
    });
    request.on('error', (error) => done(new TorHttpError(error.message)));
    request.end();
  });
};
