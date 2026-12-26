// End-to-end encryption, built only on the browser's WebCrypto. No DOM here: the tests run it in Node.
//
// Identity  Each participant has two P-256 key pairs, for key agreement (ECDH) and for signing (ECDSA).
//           They are non-extractable and live in memory only.
// Sending   In every key epoch each member makes a fresh random AES-256-GCM key and sends it to every other
//           member, encrypted under their pairwise ECDH key. The server starts a new epoch whenever
//           someone joins, leaves, is removed or reconnects.
// Messages  Encrypted with the sender's key and signed, so members cannot impersonate each other.

const subtle = globalThis.crypto.subtle;
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder('utf-8', { fatal: true });
const random = (n) => crypto.getRandomValues(new Uint8Array(n));

const EC_DH = { name: 'ECDH', namedCurve: 'P-256' };
const EC_SIG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

export function b64(bytes) {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '');
}
export function unb64(text) {
  return Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), (c) => c.charCodeAt(0));
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}
/** JSON gives every field an unambiguous boundary. */
const context = (...fields) => utf8.encode(JSON.stringify(['anon-chat-v1', ...fields]));

/** Length prefix plus zero padding, so that ciphertext size reveals little about the text. */
function pad(text, block) {
  const data = utf8.encode(text);
  const out = new Uint8Array(Math.ceil((data.length + 4) / block) * block);
  new DataView(out.buffer).setUint32(0, data.length);
  out.set(data, 4);
  return out;
}
function unpad(bytes) {
  const n = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  if (n > bytes.length - 4) throw new Error('bad padding');
  return fromUtf8.decode(bytes.subarray(4, 4 + n));
}

export async function createIdentity() {
  const [dh, sig] = await Promise.all([
    subtle.generateKey(EC_DH, false, ['deriveBits']),
    subtle.generateKey(EC_SIG, false, ['sign', 'verify']),
  ]);
  const raw = async (k) => b64(new Uint8Array(await subtle.exportKey('raw', k.publicKey)));
  return { dh: dh.privateKey, sig: sig.privateKey, pub: { dh: await raw(dh), sig: await raw(sig) } };
}

export const samePub = (a, b) => a.dh === b.dh && a.sig === b.sig;
const fp = (pub) => `${pub.dh}.${pub.sig}`;

async function pairKey(mine, theirs, ...purpose) {
  const theirKey = await subtle.importKey('raw', unb64(theirs.dh), EC_DH, false, []);
  const secret = await subtle.deriveBits({ name: 'ECDH', public: theirKey }, mine.dh, 256);
  const base = await subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);
  const info = context(...purpose, ...[fp(mine.pub), fp(theirs)].sort());
  return subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function seal(key, plain, aad) {
  const iv = random(12);
  const ct = await subtle.encrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, plain);
  return concat(iv, new Uint8Array(ct));
}
async function unseal(key, sealed, aad) {
  const iv = sealed.subarray(0, 12);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-GCM', iv, additionalData: aad }, key, sealed.subarray(12)));
}

/** The introduction is readable by the owner only. `target` is the code the guest typed. */
export async function sealIntro(me, ownerPub, target, text) {
  const key = await pairKey(me, ownerPub, 'intro', target);
  return b64(await seal(key, pad(text, 1024), context('intro', target, fp(me.pub), fp(ownerPub))));
}
export async function openIntro(me, guestPub, target, sealed) {
  const key = await pairKey(me, guestPub, 'intro', target);
  return unpad(await unseal(key, unb64(sealed), context('intro', target, fp(guestPub), fp(me.pub))));
}

export class RoomCrypto {
  constructor(roomId, identity) {
    this.roomId = roomId;
    this.me = identity;
    this.myId = null;
    this.epoch = null;
    this.members = new Map(); // id -> { pub, wrapKey, verifyKey }
    this.receiving = new Map(); // id -> { key, seq }, for the current epoch only
  }

  /**
   * Adopts the server's member list. For a new epoch, makes a new sending key.
   * @returns {{changed: string[], wraps: object|null}} members whose keys were swapped, and the wrapped keys to send
   */
  async setRoster(myId, epoch, members) {
    const mine = members.find((m) => m.id === myId);
    if (!mine || !samePub(mine.pub, this.me.pub)) throw new Error('The server replaced our own key');
    const changed = [];
    const next = new Map();
    for (const { id, pub } of members) {
      if (id === myId) continue;
      const known = this.members.get(id);
      if (known && samePub(known.pub, pub)) {
        next.set(id, known);
        continue;
      }
      if (known) changed.push(id);
      const [wrapKey, verifyKey] = await Promise.all([
        pairKey(this.me, pub, 'wrap', this.roomId),
        subtle.importKey('raw', unb64(pub.sig), EC_SIG, false, ['verify']),
      ]);
      next.set(id, { pub, wrapKey, verifyKey });
    }
    this.members = next;
    this.myId = myId;
    if (epoch === this.epoch) return { changed, wraps: null };

    this.epoch = epoch;
    this.receiving.clear();
    this.seq = 0;
    const raw = random(32);
    this.sending = await subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt']);
    const wraps = {};
    for (const [id, m] of next) wraps[id] = b64(await seal(m.wrapKey, raw, this.#wrapContext(epoch, myId, id)));
    raw.fill(0);
    return { changed, wraps };
  }

  #wrapContext(epoch, from, to) {
    return context('wrap', this.roomId, epoch, from, to);
  }

  async receiveKey(from, epoch, wrap) {
    const m = this.members.get(from);
    if (!m || epoch !== this.epoch || this.receiving.has(from)) return;
    const raw = await unseal(m.wrapKey, unb64(wrap), this.#wrapContext(epoch, from, this.myId));
    const key = await subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
    raw.fill(0);
    this.receiving.set(from, { key, seq: 0 });
  }

  async encrypt(text) {
    const seq = ++this.seq;
    const aad = context('msg', this.roomId, this.epoch, this.myId, seq);
    const sealed = await seal(this.sending, pad(text, 256), aad);
    const sig = new Uint8Array(await subtle.sign(SIGN, this.me.sig, concat(aad, sealed)));
    return { epoch: this.epoch, body: { seq, iv: b64(sealed.subarray(0, 12)), ct: b64(sealed.subarray(12)), sig: b64(sig) } };
  }

  async decrypt(from, epoch, { seq, iv, ct, sig }) {
    const m = this.members.get(from);
    const r = this.receiving.get(from);
    if (!m || !r || epoch !== this.epoch) throw new Error('no key');
    if (!Number.isSafeInteger(seq) || seq <= r.seq) throw new Error('replayed message');
    const aad = context('msg', this.roomId, epoch, from, seq);
    const sealed = concat(unb64(iv), unb64(ct));
    if (!(await subtle.verify(SIGN, m.verifyKey, unb64(sig), concat(aad, sealed)))) throw new Error('bad signature');
    const text = unpad(await unseal(r.key, sealed, aad));
    r.seq = seq;
    return text;
  }

  /**
   * 60 digits derived from everybody's public keys. Equal numbers mean the server swapped nobody's keys.
   * An attacker would need two key sets that collide, about 2^99 work.
   */
  async safetyCode() {
    const all = [fp(this.me.pub), ...[...this.members.values()].map((m) => fp(m.pub))].sort();
    const hash = new Uint8Array(await subtle.digest('SHA-512', context('safety', this.roomId, ...all)));
    return Array.from({ length: 12 }, (_, i) => {
      const n = hash.subarray(i * 5, i * 5 + 5).reduce((v, b) => v * 256 + b, 0);
      return String(n % 100000).padStart(5, '0');
    });
  }
}
