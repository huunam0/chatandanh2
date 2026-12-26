import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { filterText } from '../public/js/filter.js';
import { sha256Head } from '../public/js/pow-worker.js';
import { loadConfig } from '../src/config.js';
import { leadingZeroBits } from '../src/hub.js';
import { Backoff, Buckets, clientIp, ipKey } from '../src/limits.js';
import { loadReserved } from '../src/reserved.js';
import { isCode, isPassword, isRoomCode } from '../src/validate.js';

test('filter masks Vietnamese with and without accents, and English', () => {
  for (const bad of ['địt', 'ĐỊT', 'Địt'.normalize('NFD'), 'đ.ị.t', 'địttt', 'dit me', 'lồn', 'vcl', 'cặc', 'fuck', 'f*ck', 'FUUUCKING', 'sh1t', 'fu\u200bck', 'ｆｕｃｋ']) {
    assert.match(filterText(bad), /^[*\s]+$/, bad);
  }
  assert.equal(filterText('hey fuck you'), 'hey **** you');
});
test('filter leaves ordinary text alone', () => {
  for (const ok of ['các bạn có khỏe không', 'cac ban co khoe khong', 'buổi sáng', 'buoi sang', 'lon bia', 'quả bưởi', 'con di hoc', 'cho de hieu', 'du lich', 'call me maybe', 'Scunthorpe class', 'shiitake', 'hạt óc chó', 'đồ ngủ', 'đếm 1 2 3']) {
    assert.equal(filterText(ok), ok);
  }
});
test('filter stays fast on hostile input', () => {
  const start = performance.now();
  for (const s of ['s', 'd*', 'đ ', 'fu', 'me .', 'i1!', 'asshole-', '*']) filterText(s.repeat(Math.floor(2000 / s.length)));
  assert.ok(performance.now() - start < 500);
});

test('code, room code and password rules', () => {
  for (const c of ['vietnam', 'a_1b', 'a'.repeat(20)]) assert.ok(isCode(c), c);
  for (const c of ['abc', 'a'.repeat(21), 'vietnam', 'th nam', 'room-abcd', 'thầy', 5, null]) assert.ok(!isCode(c), String(c));
  assert.ok(isRoomCode('room-ab12cd34'));
  assert.ok(!isRoomCode('room-ab12cd3'));
  assert.ok(isPassword('123456') && !isPassword('12345') && !isPassword('😀😀😀'));
});

test('proof-of-work hash equals SHA-256', () => {
  for (const s of ['', 'abc', 'x'.repeat(55)]) assert.equal(sha256Head(s), createHash('sha256').update(s).digest().readUInt32BE());
  assert.equal(leadingZeroBits(Buffer.from([0, 0, 0x1f])), 19);
});

test('backoff doubles and is capped', () => {
  const b = new Backoff(2, 1000, 5000);
  const waits = [1, 2, 3, 4, 5, 6].map(() => (b.fail('k', 0), b.wait('k', 0)));
  assert.deepEqual(waits, [0, 1000, 2000, 4000, 5000, 5000]);
});
test('bucket refills', () => {
  const b = new Buckets([2, 1]);
  assert.deepEqual([b.take('a', 0), b.take('a', 0), b.take('a', 0), b.take('a', 1000)], [true, true, false, true]);
});
test('client address: proxies and IPv6 networks', () => {
  assert.equal(ipKey('2001:db8:1:2:3:4:5:6'), ipKey('2001:db8:1:2::9'));
  assert.notEqual(ipKey('2001:db8:1:2::1'), ipKey('2001:db8:1:3::1'));
  assert.equal(ipKey('::ffff:10.0.0.1'), '10.0.0.1');
  const req = { headers: { 'x-forwarded-for': '6.6.6.6, 1.2.3.4' }, socket: { remoteAddress: '127.0.0.1' } };
  assert.equal(clientIp(req, 1), '1.2.3.4');
  assert.equal(clientIp(req, 0), '127.0.0.1');
});

test('plain HTTP is refused on public addresses', () => {
  assert.throws(() => loadConfig({ HOST: '0.0.0.0' }), /HTTPS is required/);
  assert.equal(loadConfig({}).host, '127.0.0.1');
  assert.equal(loadConfig({ HOST: '0.0.0.0', TRUST_PROXY: '1' }).trustProxy, 1);
});

test('reserved file: missing is fine, plain-text passwords are refused', () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-')), 'r.json');
  assert.equal(loadReserved(file).size, 0);
  fs.writeFileSync(file, JSON.stringify({ codes: [{ code: 'admin', hash: 'plaintext' }] }));
  assert.throws(() => loadReserved(file), /Argon2id/);
});
