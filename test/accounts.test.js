import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import WebSocket from 'ws';
import { hashPassword } from '../src/passwords.js';
import { ROOT } from '../src/config.js';
import { Client, boot, fails, sleep } from './helpers.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'chat-'));

test('codes survive a restart, rooms and sessions do not', async () => {
  const dataDir = tmp();
  let app = await boot({ dataDir });
  const a = await Client.open(app);
  await a.register('vietnam');
  await fails((await Client.open(app)).register('vietnam'), 'code_taken');
  await app.close();

  app = a.app = await boot({ dataDir });
  await a.connect(a.token);
  assert.equal(a.resumed, false);
  await fails(a.register('vietnam'), 'code_taken');
  await fails(a.login('vietnam', 'wrong-password'), 'bad_login');
  await a.login('vietnam');
  assert.match(app.db.getCode('vietnam').hash, /^\$argon2id\$/);
  await app.close();
  assert.ok(!fs.readFileSync(path.join(dataDir, 'chat.db')).includes('secret1'));
});

test('an idle code is released, an online one is not', async () => {
  const app = await boot({ limits: { codeIdleMs: 250, sweepMs: 40, resumeMs: 30 } });
  const owner = await Client.open(app);
  await owner.register('vietnam');
  const other = await Client.open(app);
  await sleep(500);
  await fails(other.register('vietnam'), 'code_taken');
  await owner.quit();
  await fails(other.register('vietnam'), 'code_taken');
  await sleep(400);
  assert.equal(app.db.getCode('vietnam'), undefined);
  await other.register('vietnam', 'another1');
  await app.close();
});

test('reserved codes: not registrable, never expire, take precedence', async () => {
  const dataDir = tmp();
  let app = await boot({ dataDir });
  await (await Client.open(app)).register('admin', 'squatter');
  await app.close();

  const reserved = new Map([['admin', await hashPassword('a long password')]]);
  app = await boot({ dataDir, reserved, limits: { codeIdleMs: 50, sweepMs: 20 } });
  const c = await Client.open(app);
  await sleep(120);
  await fails(c.register('admin'), 'code_taken');
  await fails(c.login('admin', 'squatter'), 'bad_login');
  await c.login('admin', 'a long password');
  assert.equal(app.db.getCode('admin'), undefined);
  await app.close();
});

test('reserve script stores only a hash and enforces 12 characters', async () => {
  const file = path.join(tmp(), 'reserved.json');
  const run = (input) =>
    spawnSync(process.execPath, ['scripts/reserve.js', 'lienhe'], { cwd: ROOT, input, encoding: 'utf8', env: { ...process.env, RESERVED_FILE: file } });
  assert.equal(run('too-short\n').status, 1);
  assert.ok(!fs.existsSync(file));
  const ok = run('long enough password\n');
  assert.equal(ok.status, 0, ok.stderr);
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(text.includes('$argon2id$') && !text.includes('long enough'));
  const app = await boot({ reserved: undefined, reservedFile: file });
  await (await Client.open(app)).login('lienhe', 'long enough password');
  await app.close();
});

test('wrong passwords bring growing delays, also for parallel guesses', async () => {
  const app = await boot({ limits: { backoffBaseMs: 60_000 } });
  await (await Client.open(app)).register('vietnam');
  const c = await Client.open(app);
  const guesses = await Promise.allSettled(Array.from({ length: 6 }, () => c.login('vietnam', 'guess-guess')));
  const codes = guesses.map((g) => g.reason.code);
  assert.equal(codes.filter((x) => x === 'bad_login').length, 3);
  assert.equal(codes.filter((x) => x === 'wait').length, 3);
  assert.ok((await fails(c.login('vietnam'), 'wait')).retryMs > 1000);
  await app.close();
});

test('guessing room codes brings growing delays', async () => {
  const app = await boot({ limits: { backoffBaseMs: 60_000 } });
  const c = await Client.open(app);
  for (let i = 0; i < 5; i++) await fails(c.call('probe', { target: 'room-aaaaaaa' + (i + 2) }), 'room_unavailable');
  await fails(c.call('probe', { target: 'room-bbbbbbbb' }), 'wait');
  await app.close();
});

test('anti-bot puzzles are required, single-use and tied to their purpose', async () => {
  const app = await boot({ limits: { powBits: { register: 10, request: 4, login: 4, report: 4 } } });
  const c = await Client.open(app);
  const data = { code: 'vietnam', password: 'secret1', pub: c.identity.pub };
  await fails(c.call('register', data), 'bad_pow');
  await fails(c.guarded('login', 'register', data), 'bad_pow');
  const { nonce } = await c.call('challenge', { purpose: 'register' });
  await fails(c.call('register', { ...data, pow: { nonce, answer: -1 } }), 'bad_pow');
  await c.register('vietnam');
  await app.close();
});

test('rate limits, size limits and malformed input', async () => {
  const app = await boot({ limits: { registerRateIp: [1, 0.0001], msgRateSession: [2, 0.001] } });
  const a = await Client.open(app);
  await a.register('vietnam');
  const b = await Client.open(app);
  await fails(b.register('other'), 'rate_limited');
  await fails(b.call('constructor'), 'bad_request');
  await fails(b.call('open', { room: '__proto__' }), 'not_member');
  await b.ask('vietnam');
  const q = await a.type('request');
  await a.call('decide', { id: q.id, accept: true });
  const { room } = await b.note('created');
  await b.say(room.id, 'one');
  await b.say(room.id, 'two');
  await fails(b.say(room.id, 'three'), 'slow_down');
  b.ws.send('x'.repeat(70 * 1024));
  assert.equal((await b.closed)[0], 1009);
  const c = await Client.open(app);
  c.ws.send('[1,2');
  assert.equal((await c.closed)[0], 4008);
  await app.close();
});

test('reports are stored only when sent', async () => {
  const app = await boot();
  const c = await Client.open(app);
  await fails(c.guarded('report', 'report', { reason: 'x', messages: [] }), 'bad_request');
  const messages = [{ from: 'Guest 1', text: 'nội dung xấu', at: Date.now(), extra: 1 }];
  await c.guarded('report', 'report', { reason: 'spam', messages });
  const [r] = app.db.listReports();
  assert.equal(r.reason, 'spam');
  assert.deepEqual(r.messages, [{ from: 'Guest 1', text: 'nội dung xấu', at: messages[0].at }]);
  await app.close();
});

test('connections: per-address limit, foreign origins and HTTPS enforcement', async () => {
  const status = async (app, headers) => {
    const ws = new WebSocket(`ws://127.0.0.1:${app.port}/ws`, { headers });
    ws.on('error', () => {});
    const result = await Promise.race([
      once(ws, 'open').then(() => 101),
      once(ws, 'unexpected-response').then(([, res]) => res.statusCode),
    ]);
    return result;
  };
  let app = await boot({ limits: { connsPerIp: 2 } });
  const origin = `http://127.0.0.1:${app.port}`;
  assert.equal(await status(app, { origin: 'https://evil.example' }), 403);
  assert.equal(await status(app, {}), 403);
  assert.equal(await status(app, { origin }), 101);
  assert.equal(await status(app, { origin }), 101);
  assert.equal(await status(app, { origin }), 429);
  const page = await fetch(origin);
  assert.match(page.headers.get('content-security-policy'), /default-src 'none'/);
  assert.equal((await fetch(`${origin}/../package.json`)).status, 404);
  assert.equal((await fetch(`${origin}/%2e%2e/package.json`)).status, 404);
  await app.close();

  app = await boot({ trustProxy: 1 });
  const get = (headers) =>
    new Promise((resolve) => http.get({ port: app.port, host: '127.0.0.1', path: '/', headers }, (res) => (res.resume(), resolve(res))));
  const plain = await get({ host: 'chat.example', 'x-forwarded-proto': 'http' });
  assert.equal(plain.statusCode, 308);
  assert.equal(plain.headers.location, 'https://chat.example/');
  const good = await get({ host: 'chat.example', 'x-forwarded-proto': 'https' });
  assert.equal(good.statusCode, 200);
  assert.ok(good.headers['strict-transport-security']);
  assert.equal(await status(app, { origin: `http://127.0.0.1:${app.port}`, 'x-forwarded-proto': 'http' }), 403);
  await app.close();
});
