import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { WebSocketServer } from 'ws';
import { ROOT, DEFAULT_LIMITS } from './config.js';
import { openDb } from './db.js';
import { Hub } from './hub.js';
import { clientIp } from './limits.js';
import { loadReserved } from './reserved.js';

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.txt': 'text/plain; charset=utf-8',
};

const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self'",
  "connect-src 'self'",
  "worker-src 'self'",
  "base-uri 'none'",
  "form-action 'none'",
  "frame-ancestors 'none'",
].join('; ');

const HEADERS = {
  'Content-Security-Policy': CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  'Cache-Control': 'no-cache',
};

/** Only files present at start-up can ever be served, so paths need no sanitising. */
function readPublic(dir) {
  const files = new Map();
  for (const entry of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath, entry.name);
    const body = fs.readFileSync(full);
    const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
    const type = TYPES[path.extname(entry.name)] ?? 'application/octet-stream';
    files.set('/' + path.relative(dir, full).replaceAll('\\', '/'), { body, etag, type });
  }
  files.set('/', files.get('/index.html'));
  return files;
}

export async function startServer(config) {
  const limits = { ...DEFAULT_LIMITS, ...config.limits };
  const reserved = config.reserved ?? loadReserved(config.reservedFile);
  const files = readPublic(path.join(ROOT, 'public'));
  const db = openDb(config.dataDir);
  const hub = new Hub({ db, reserved, limits });

  const viaHttps = (req) =>
    Boolean(config.tls) || !config.trustProxy || String(req.headers['x-forwarded-proto']).split(',').pop().trim() === 'https';
  const secure = Boolean(config.tls || config.trustProxy);

  const toHttps = (req, res) => {
    const host = /^[A-Za-z0-9.-]+/.exec(req.headers.host ?? '')?.[0];
    if (!host || !req.url.startsWith('/')) return res.writeHead(400).end();
    res.writeHead(308, { Location: `https://${host}${req.url}` }).end();
  };

  const onRequest = (req, res) => {
    if (!viaHttps(req)) return toHttps(req, res);
    for (const [k, v] of Object.entries(HEADERS)) res.setHeader(k, v);
    if (secure) res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.writeHead(405, { Allow: 'GET, HEAD' }).end();
    const url = req.url.split('?')[0];
    if (url === '/healthz') return res.end('ok');
    const file = files.get(url);
    if (!file) return res.writeHead(404, { 'Content-Type': 'text/plain' }).end('Not found');
    res.setHeader('ETag', file.etag);
    if (req.headers['if-none-match'] === file.etag) return res.writeHead(304).end();
    res.writeHead(200, { 'Content-Type': file.type, 'Content-Length': file.body.length });
    res.end(req.method === 'HEAD' ? undefined : file.body);
  };

  const server = config.tls
    ? https.createServer({ cert: fs.readFileSync(config.tls.cert), key: fs.readFileSync(config.tls.key) }, onRequest)
    : http.createServer(onRequest);

  const wss = new WebSocketServer({ noServer: true, maxPayload: limits.maxFrame, perMessageDeflate: false });
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => {});
    const deny = (status) => socket.end(`HTTP/1.1 ${status}\r\nConnection: close\r\n\r\n`);
    if (req.url !== '/ws') return deny('404 Not Found');
    if (!viaHttps(req)) return deny('403 Forbidden');
    // Other websites must not be able to open connections from their visitors' browsers.
    let origin;
    try {
      origin = new URL(req.headers.origin).host;
    } catch {
      return deny('403 Forbidden');
    }
    if (origin !== req.headers.host) return deny('403 Forbidden');
    const ip = clientIp(req, config.trustProxy);
    if (!hub.admits(ip)) return deny('429 Too Many Requests');
    wss.handleUpgrade(req, socket, head, (ws) => hub.connect(ws, ip));
  });

  const listen = (srv, port) =>
    new Promise((resolve, reject) => srv.once('error', reject).listen(port, config.host, resolve));
  let redirect;
  try {
    await listen(server, config.port);
    if (config.tls && config.redirectPort) {
      redirect = http.createServer(toHttps);
      await listen(redirect, config.redirectPort);
    }
  } catch (e) {
    hub.close();
    db.close();
    server.close();
    throw e;
  }

  return {
    port: server.address().port,
    hub,
    db,
    reservedCount: reserved.size,
    async close() {
      hub.close();
      redirect?.close();
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}
