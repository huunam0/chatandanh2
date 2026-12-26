import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomCrypto, createIdentity, openIntro, sealIntro } from '../public/js/crypto.js';

async function group(n) {
  const ids = await Promise.all(Array.from({ length: n }, createIdentity));
  const members = ids.map((x, i) => ({ id: `m${i}`, pub: x.pub }));
  const rooms = ids.map((x) => new RoomCrypto('r', x));
  await sync(rooms, members, 1);
  return { ids, members, rooms };
}
async function sync(rooms, members, epoch) {
  const wraps = await Promise.all(rooms.map((r, i) => r.setRoster(members[i].id, epoch, members)));
  for (const [i, w] of wraps.entries())
    for (const [j, r] of rooms.entries()) if (i !== j) await r.receiveKey(members[i].id, epoch, w.wraps[members[j].id]);
}

test('members read each other; replay, tampering and impersonation fail', async () => {
  const { rooms: [a, b, c] } = await group(3);
  const { epoch, body } = await a.encrypt('Xin chào 👋');
  assert.equal(await b.decrypt('m0', epoch, body), 'Xin chào 👋');
  await assert.rejects(b.decrypt('m0', epoch, body), /replayed/);
  const flipped = { ...body, ct: (body.ct[0] === 'A' ? 'B' : 'A') + body.ct.slice(1) };
  await assert.rejects(c.decrypt('m0', epoch, flipped), /signature/);
  await assert.rejects(c.decrypt('m1', epoch, body), /signature/);
});

test('a removed member cannot read the next epoch, a newcomer cannot read the last one', async () => {
  const { members, rooms: [a, b, c] } = await group(3);
  const old = await a.encrypt('before');
  await sync([a, b], members.slice(0, 2), 2);
  const now = await a.encrypt('after');
  assert.equal(await b.decrypt('m0', 2, now.body), 'after');
  await assert.rejects(c.decrypt('m0', 2, now.body), /no key/);
  const d = new RoomCrypto('r', await createIdentity());
  const withD = [...members.slice(0, 2), { id: 'm3', pub: d.me.pub }];
  await sync([a, b, d], withD, 3);
  await assert.rejects(d.decrypt('m0', 1, old.body), /no key/);
});

test('swapped keys change the safety code and are flagged', async () => {
  const { members, rooms: [a, b] } = await group(2);
  assert.deepEqual(await a.safetyCode(), await b.safetyCode());
  assert.match((await a.safetyCode()).join(' '), /^(\d{5} ){11}\d{5}$/);
  const mallory = await createIdentity();
  const { changed } = await a.setRoster('m0', 2, [members[0], { id: 'm1', pub: mallory.pub }]);
  assert.deepEqual(changed, ['m1']);
  assert.notDeepEqual(await a.safetyCode(), await b.safetyCode());
  await assert.rejects(b.setRoster('m1', 2, [members[0], { id: 'm1', pub: mallory.pub }]), /our own key/);
});

test('ciphertext length hides short message lengths', async () => {
  const { rooms: [a] } = await group(2);
  assert.equal((await a.encrypt('a')).body.ct.length, (await a.encrypt('a'.repeat(250))).body.ct.length);
});

test('only the owner opens an introduction', async () => {
  const [owner, guest, other] = await Promise.all([createIdentity(), createIdentity(), createIdentity()]);
  const text = 'ắ'.repeat(200);
  const sealed = await sealIntro(guest, owner.pub, 'vietnam', text);
  assert.ok(sealed.length <= 2048);
  assert.equal(await openIntro(owner, guest.pub, 'vietnam', sealed), text);
  await assert.rejects(openIntro(other, guest.pub, 'vietnam', sealed));
  await assert.rejects(openIntro(owner, other.pub, 'vietnam', sealed));
});
