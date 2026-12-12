import http from 'node:http';
import ChainService from './ChainService';
import { type NodeLogin, nodeRpc } from './NodeRpc';

/**
 * B4 (D67): starts the client service. Its settings come in one environment
 * variable, SWAPSHA_CHAIN_SERVICE, as JSON:
 *
 *   { "port": 9008, "maxTipAgeMinutes": 120,
 *     "chains": { "BTC": { "url": "http://host:port/", "user": "...", "password": "..." },
 *                 "SHA256": { ... } } }
 *
 * It listens on 127.0.0.1 only; the package's nginx puts it on the swap
 * page's address under /chain/.
 */
type Settings = {
  port: number;
  maxTipAgeMinutes?: number;
  chains: Record<string, NodeLogin>;
};

const MAX_BODY = 512 * 1_024;

const log = (level: string, message: string) =>
  process.stdout.write(
    `${new Date().toISOString()} ${level}: [chain service] ${message}\n`,
  );

const start = () => {
  const raw = process.env.SWAPSHA_CHAIN_SERVICE;
  if (raw === undefined || raw === '') {
    throw new Error('SWAPSHA_CHAIN_SERVICE is not set');
  }
  const settings = JSON.parse(raw) as Settings;

  const service = new ChainService(
    Object.fromEntries(
      Object.entries(settings.chains).map(([symbol, node]) => [
        symbol,
        nodeRpc(node),
      ]),
    ),
    {
      maxTipAgeMinutes: settings.maxTipAgeMinutes,
      logger: {
        info: (message) => log('info', message),
        warn: (message) => log('warn', message),
      },
    },
  );

  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        res.writeHead(413).end();
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      service
        .handle(
          req.method ?? 'GET',
          req.url ?? '/',
          Buffer.concat(chunks).toString('utf8'),
        )
        .then((reply) => {
          res.writeHead(reply.status, {
            'Content-Type': reply.json
              ? 'application/json'
              : 'text/plain; charset=utf-8',
            'Cache-Control': 'no-store',
          });
          res.end(reply.body);
        })
        .catch(() => {
          res.writeHead(500).end();
        });
    });
  });

  server.listen(settings.port, '127.0.0.1', () => {
    log(
      'info',
      `listening on 127.0.0.1:${settings.port} for ${Object.keys(settings.chains).join(' and ')}`,
    );
  });
};

start();
