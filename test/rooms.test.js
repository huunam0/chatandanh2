import test from 'node:test';
import assert from 'node:assert/strict';
import { openIntro } from '../public/js/crypto.js';
import { Client, INTRO, admit, boot, fails, pair, sleep } from './helpers.js';

const using = (limits, fn) => async () => {
  const app = await boot({ limits });
  try {
    await fn(app);
  } finally {
    await app.close();
  }
};

test('request by private code creates a locked two-person room and messages are encrypted', using({}, async (app) => {
  const owner = await Client.open(app);
  await owner.register('vietnam');
  const guest = await Client.open(app);
  await guest.ask('vietnam');
  const q = await owner.type('request');
  assert.equal(await openIntro(owner.identity, q.pub, 'vietnam', q.intro), INTRO);
  await owner.call('decide', { id: q.id, accept: true });
  const { room } = await guest.note('created');
  assert.equal(room.open, false);
  assert.equal(room.code, null);
  assert.equal(room.members.length, 2);
  await owner.note('created');
  await guest.say(room.id, 'plaintext-marker');
  assert.equal((await owner.type('text')).text, 'plaintext-marker');
  await owner.say(room.id, 'reply');
  assert.equal((await guest.type('text')).text, 'reply');
  assert.ok(!guest.sent.some((x) => x.includes('plaintext-marker') || x.includes(INTRO)));
}));

test('decline, cancel and an offline or unknown owner', using({}, async (app) => {
  const owner = await Client.open(app);
  await owner.register('vietnam');
  const guest = await Client.open(app);
  const { id } = await guest.ask('vietnam');
  await owner.type('request');
  await owner.call('decide', { id, accept: false });
  assert.equal((await guest.type('request_ended')).reason, 'declined');
  const second = await guest.ask('vietnam');
  await guest.call('cancel', { id: second.id });
  await owner.next((m) => m.t === 'request_gone' && m.id === second.id);
  await fails(owner.call('decide', { id: second.id, accept: true }), 'request_gone');
  await fails(owner.ask('vietnam'), 'own_code');
  await fails(guest.ask('nobody'), 'unreachable');
  await owner.quit();
  await fails(guest.ask('vietnam'), 'unreachable');
}));

test('room code: hidden while locked, same refusal for wrong and locked', using({ backoffFree: { login: 3, loginIp: 10, room: 100 } }, async (app) => {
  const { owner, guest, id } = await pair(app);
  await fails(guest.call('open', { room: id }), 'not_owner');
  await owner.call('open', { room: id });
  const { room } = await guest.note('opened');
  assert.match(room.code, /^room-[2-9a-hjkmnp-z]{8}$/);

  const third = await Client.open(app);
  await admit(owner, third, room.code);
  await guest.note('joined');
  await third.say(id, 'hi all');
  assert.equal((await owner.type('text')).text, 'hi all');
  assert.equal((await guest.type('text')).text, 'hi all');

  await owner.call('renew', { room: id });
  const renewed = (await guest.note('renewed')).room.code;
  assert.notEqual(renewed, room.code);
  const late = await Client.open(app);
  const wrong = await fails(late.ask(room.code), 'room_unavailable');
  await late.ask(renewed);
  await owner.next((m) => m.t === 'request' && m.target === renewed);
  await owner.call('lock', { room: id });
  assert.equal((await late.type('request_ended')).reason, 'unavailable');
  assert.equal((await guest.note('locked')).room.code, null);
  const locked = await fails(late.ask(renewed), 'room_unavailable');
  delete wrong.rid; delete locked.rid;
  assert.deepEqual({ ...wrong }, { ...locked });
}));

test('kick allows a new request, ban does not, leave and close work', using({}, async (app) => {
  const { owner, guest, id } = await pair(app);
  await owner.call('open', { room: id });
  const { room } = await guest.note('opened');
  const member = (c) => c.room(id).me;
  await owner.call('kick', { room: id, member: member(guest) });
  assert.equal((await guest.type('room_closed')).reason, 'kicked');
  await fails(guest.call('msg', { room: id, epoch: 1, body: {} }), 'not_member');
  guest.rooms.delete(id);
  await admit(owner, guest, room.code);
  await owner.call('kick', { room: id, member: member(guest), ban: true });
  assert.equal((await guest.type('room_closed')).reason, 'banned');
  await fails(guest.ask(room.code), 'room_unavailable');

  const p = await pair(app, 'second');
  await p.guest.call('leave', { room: p.id });
  assert.equal((await p.owner.note('left')).room.members.length, 1);
  await fails(p.guest.call('close', { room: p.id }), 'not_member');
  await p.owner.call('close', { room: p.id });
  assert.equal((await p.owner.type('room_closed')).reason, 'closed');
}));

test('member limit and stale epochs', using({ maxMembers: 3 }, async (app) => {
  const { owner, guest, id } = await pair(app);
  await owner.call('open', { room: id });
  const { code } = (await guest.note('opened')).room;
  const stale = guest.room(id).snap.epoch;
  const [x, y] = [await Client.open(app), await Client.open(app)];
  await x.ask(code);
  await y.ask(code);
  const [q1, q2] = [await owner.type('request'), await owner.type('request')];
  await owner.call('decide', { id: q1.id, accept: true });
  await fails(owner.call('decide', { id: q2.id, accept: true }), 'room_full');
  await fails(guest.call('msg', { room: id, epoch: stale, body: { seq: 1, iv: 'a', ct: 'a', sig: 'a' } }), 'stale_epoch');
}));

test('guest network drop: resumes with new keys, without approval', using({}, async (app) => {
  const { owner, guest, id } = await pair(app);
  await guest.cut();
  await owner.note('away');
  await owner.say(id, 'lost while away');
  const before = owner.room(id).snap.epoch;
  await guest.connect(guest.token);
  assert.equal(guest.resumed, true);
  assert.ok((await owner.note('back')).room.epoch > before);
  await guest.note('back');
  await owner.say(id, 'after');
  assert.equal((await guest.type('text')).text, 'after');
  assert.deepEqual(guest.room(id).texts, ['after']);
}));

test('guest leaves by closing the tab, or by staying away too long', using({ resumeMs: 150 }, async (app) => {
  const { owner, guest } = await pair(app);
  await guest.quit();
  await owner.note('left');
  const p = await pair(app, 'second');
  await p.guest.cut();
  await p.owner.note('left');
  await p.guest.connect(p.guest.token);
  assert.equal(p.guest.resumed, false);
}));

test('owner returns from a new tab and gets the room back', using({}, async (app) => {
  const { owner, guest, id } = await pair(app);
  await owner.call('open', { room: id });
  const { code } = (await guest.note('opened')).room;
  await owner.quit();
  const away = await guest.note('owner_away');
  assert.ok(away.room.ownerAwayMs > 0);
  await fails((await Client.open(app)).ask(code), 'room_unavailable');

  const back = await Client.open(app);
  await back.login('vietnam');
  const { room } = await back.note('owner_back');
  assert.equal(room.id, id);
  assert.equal(room.ownerAwayMs, null);
  await guest.note('owner_back');
  await back.say(id, 'I am back');
  assert.equal((await guest.type('text')).text, 'I am back');
  assert.equal(guest.room(id).changed.length, 1); // the new key is noticed
}));

test('room closes when the owner stays away', using({ ownerHoldMs: 200, resumeMs: 50 }, async (app) => {
  const { owner, guest } = await pair(app);
  await owner.cut();
  assert.equal((await guest.type('room_closed')).reason, 'owner_gone');
}));

test('signing in elsewhere ends the old session and moves the rooms', using({}, async (app) => {
  const { owner, guest, id } = await pair(app);
  const other = await Client.open(app);
  await other.login('vietnam');
  await owner.type('replaced');
  const [closeCode] = await owner.closed;
  assert.equal(closeCode, 4001);
  await other.note('owner_back');
  await guest.say(id, 'hello again');
  assert.equal((await other.type('text')).text, 'hello again');
  await owner.connect(owner.token);
  assert.equal(owner.resumed, false);
}));

test('one owner can run several rooms at once', using({}, async (app) => {
  const { owner, guest, id } = await pair(app);
  const second = await Client.open(app);
  const other = await admit(owner, second, 'vietnam');
  assert.notEqual(other.id, id);
  await second.say(other.id, 'only room two');
  assert.equal((await owner.type('text')).text, 'only room two');
  await sleep(50);
  assert.deepEqual(guest.room(id).texts, []);
  await fails(guest.call('msg', { room: other.id, epoch: 1, body: {} }), 'not_member');
}));
