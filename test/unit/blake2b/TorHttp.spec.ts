import {
  type Server as HttpServer,
  createServer as createHttp,
} from 'node:http';
import {
  type AddressInfo,
  type Server,
  type Socket,
  connect,
  createServer,
} from 'node:net';
import {
  TorHttpError,
  parseSocks,
  torGetJson,
} from '../../../lib/blake2b/TorHttp';

// D74: the market price is asked through a Tor SOCKS proxy. A small SOCKS5
// proxy stands in for Tor here and a local web server for the price source
type Mode = 'connect' | 'refuse' | 'login' | 'silent' | 'hangup';

const listen = (server: Server | HttpServer): Promise<number> =>
  new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve((server.address() as AddressInfo).port),
    );
  });

describe('TorHttp', () => {
  let web: HttpServer;
  let webPort: number;
  let proxy: Server;
  let proxyPort: number;
  let mode: Mode;
  const asked: { host: string; port: number }[] = [];
  const requests: { url?: string; headers: Record<string, unknown> }[] = [];
  const open = new Set<Socket>();

  beforeAll(async () => {
    web = createHttp((req, res) => {
      requests.push({ url: req.url, headers: req.headers });

      switch (req.url) {
        case '/api/widget?x=1':
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ price: 132.18, btcUsd: 48408.925 }));
          break;
        case '/blocked':
          res.statusCode = 403;
          res.end('<html>blocked</html>');
          break;
        case '/html':
          res.end('<html>hello</html>');
          break;
        case '/large':
          res.end('x'.repeat(300_000));
          break;
        default:
          // Never answers
          break;
      }
    });
    webPort = await listen(web);

    proxy = createServer((client) => {
      open.add(client);
      client.on('close', () => open.delete(client));
      client.on('error', () => {});

      let stage = 0;
      client.on('data', (chunk: Buffer) => {
        if (stage === 0) {
          stage = 1;
          if (mode === 'silent') {
            return;
          }
          if (mode === 'hangup') {
            client.destroy();
            return;
          }
          // Version 5, and either "no login" or "no method I accept"
          client.write(Buffer.from([5, mode === 'login' ? 0xff : 0]));
          return;
        }

        if (stage === 1) {
          stage = 2;
          // 5, connect, reserved, a name: length, name, port
          const length = chunk[4];
          const host = chunk.subarray(5, 5 + length).toString('utf8');
          const port = chunk.readUInt16BE(5 + length);
          asked.push({ host, port });

          if (mode === 'refuse') {
            client.write(Buffer.from([5, 5, 0, 1, 0, 0, 0, 0, 0, 0]));
            return;
          }

          const upstream = connect(webPort, '127.0.0.1', () => {
            client.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            client.pipe(upstream);
            upstream.pipe(client);
          });
          open.add(upstream);
          upstream.on('close', () => open.delete(upstream));
          upstream.on('error', () => client.destroy());
          client.on('close', () => upstream.destroy());
        }
      });
    });
    proxyPort = await listen(proxy);
  });

  beforeEach(() => {
    mode = 'connect';
    asked.length = 0;
    requests.length = 0;
  });

  afterAll(async () => {
    open.forEach((socket) => socket.destroy());
    await new Promise((resolve) => proxy.close(resolve));
    web.closeAllConnections();
    await new Promise((resolve) => web.close(resolve));
  });

  const ask = (path: string, timeoutMs = 2_000, host = 'price.example') =>
    torGetJson(
      `http://${host}:${webPort}${path}`,
      { host: '127.0.0.1', port: proxyPort },
      timeoutMs,
    );

  test('reads the proxy address', () => {
    expect(parseSocks('10.0.3.1:9050')).toEqual({
      host: '10.0.3.1',
      port: 9050,
    });
    expect(parseSocks(' socks5h://tor.startos:9050 ')).toEqual({
      host: 'tor.startos',
      port: 9050,
    });
    expect(parseSocks('[::1]:9050')).toEqual({ host: '::1', port: 9050 });
    expect(() => parseSocks('10.0.3.1')).toThrow(TorHttpError);
    expect(() => parseSocks('10.0.3.1:0')).toThrow(/out of range/);
    expect(() => parseSocks('10.0.3.1:70000')).toThrow(/out of range/);
    expect(() => parseSocks('')).toThrow(TorHttpError);
  });

  test('asks through the proxy, which is given the name to resolve', async () => {
    await expect(ask('/api/widget?x=1')).resolves.toEqual({
      price: 132.18,
      btcUsd: 48408.925,
    });

    // The name went to the proxy as a name: this side never looked it up
    expect(asked).toEqual([{ host: 'price.example', port: webPort }]);
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toEqual('/api/widget?x=1');
    expect(requests[0].headers).toMatchObject({
      host: `price.example:${webPort}`,
      accept: 'application/json',
      'accept-encoding': 'identity',
    });
  });

  test('says what went wrong at the source', async () => {
    await expect(ask('/blocked')).rejects.toThrow('HTTP 403');
    await expect(ask('/html')).rejects.toThrow('the answer is not JSON');
    await expect(ask('/large')).rejects.toThrow('the answer is too large');
    await expect(ask('/never', 150)).rejects.toThrow('no answer in time');
  });

  test('says what went wrong at the proxy', async () => {
    mode = 'refuse';
    await expect(ask('/api/widget?x=1')).rejects.toThrow(
      'Tor could not connect: connection refused',
    );

    mode = 'login';
    await expect(ask('/api/widget?x=1')).rejects.toThrow(
      'the Tor proxy wants a login',
    );

    mode = 'hangup';
    await expect(ask('/api/widget?x=1')).rejects.toThrow(
      'Tor closed the connection',
    );

    mode = 'silent';
    await expect(ask('/api/widget?x=1', 150)).rejects.toThrow(
      'Tor took too long to connect',
    );

    expect(requests).toHaveLength(0);
  });

  test('makes no request when the proxy cannot be reached', async () => {
    const closed = createServer();
    const port = await listen(closed);
    await new Promise((resolve) => closed.close(resolve));

    await expect(
      torGetJson(
        `http://price.example:${webPort}/api/widget?x=1`,
        { host: '127.0.0.1', port },
        2_000,
      ),
    ).rejects.toThrow(/cannot reach Tor/);
    expect(requests).toHaveLength(0);
  });

  test('an https address gets a checked TLS connection, or none', async () => {
    // The stand-in source speaks no TLS, so the handshake has to fail and
    // nothing may be read from it
    await expect(
      torGetJson(
        `https://price.example:${webPort}/api/widget?x=1`,
        { host: '127.0.0.1', port: proxyPort },
        2_000,
      ),
    ).rejects.toThrow(/no secure connection|no answer in time/);
    expect(asked).toEqual([{ host: 'price.example', port: webPort }]);
    expect(requests).toHaveLength(0);
  });

  test('refuses addresses that are not web addresses', async () => {
    await expect(
      torGetJson('ftp://price.example/x', { host: '127.0.0.1', port: 1 }, 100),
    ).rejects.toThrow(TorHttpError);
  });
});
