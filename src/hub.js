import { createHash, randomBytes, randomInt } from 'node:crypto';
import { Backoff, Buckets } from './limits.js';
import { hashPassword, verifyPassword } from './passwords.js';
import { ROOM_ALPHABET, isB64, isCode, isPassword, isPub, isRoomCode } from './validate.js';

/** Close codes shared with public/js/net.js */
const CLOSE_LEAVE = 4000;
const CLOSE_REPLACED = 4001;
const CLOSE_ABUSE = 4008;

const id = (bytes = 12) => randomBytes(bytes).toString('base64url');

class Refusal extends Error {
  constructor(code, extra) {
    super(code);
    this.code = code;
    this.extra = extra;
  }
}
const refuse = (code, extra) => {
  throw new Refusal(code, extra);
};

export function leadingZeroBits(buf) {
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) bits += 8;
    else return bits + Math.clz32(byte) - 24;
  }
  return bits;
}

/**
 * All live state: sessions (one per tab), rooms and chat requests. It exists only in memory,
 * so a restart destroys every room. Message bodies, introductions and room keys pass through
 * as opaque ciphertext and are never stored.
 */
export class Hub {
  constructor({ db, reserved, limits }) {
    this.db = db;
    this.reserved = reserved;
    this.limits = limits;
    this.sessions = new Map(); // token -> session
    this.owners = new Map(); // private code -> session
    this.rooms = new Map(); // room id -> room
    this.roomCodes = new Map(); // room code -> room
    this.requests = new Map(); // request id -> pending request
    this.sockets = new Set();
    this.connections = new Map(); // ip -> open sockets

    const l = limits;
    this.rate = {
      connect: new Buckets(l.connectRate),
      frame: new Buckets(l.frameRate),
      msgSession: new Buckets(l.msgRateSession),
      msgIp: new Buckets(l.msgRateIp),
      registerIp: new Buckets(l.registerRateIp),
      requestIp: new Buckets(l.requestRateIp),
      requestSession: new Buckets(l.requestRateSession),
      probeIp: new Buckets(l.probeRateIp),
      reportIp: new Buckets(l.reportRateIp),
    };
    const backoff = (free) => new Backoff(free, l.backoffBaseMs, l.backoffMaxMs);
    this.backoff = {
      login: backoff(l.backoffFree.login), // address + code
      loginIp: backoff(l.backoffFree.loginIp), // address
      loginCode: backoff(Infinity), // code: only counts, see #challengeBits
      room: backoff(l.backoffFree.room), // address
    };

    // A code that has since been reserved by the administrator no longer belongs to its user.
    for (const code of reserved.keys()) db.deleteCode(code);

    this.sweep();
    this.timers = [
      setInterval(() => this.sweep(), l.sweepMs),
      setInterval(() => this.#pingAll(), l.pingMs),
    ];
  }

  close() {
    this.timers.forEach(clearInterval);
    const now = Date.now();
    for (const code of this.owners.keys()) this.#touch(code, now);
    for (const s of this.sessions.values()) clearTimeout(s.dropTimer);
    for (const r of this.rooms.values()) clearTimeout(r.ownerTimer);
    for (const q of this.requests.values()) clearTimeout(q.timer);
    for (const ws of this.sockets) {
      ws.removeAllListeners('close');
      ws.terminate();
    }
    this.sessions.clear();
    this.rooms.clear();
  }

  sweep() {
    const now = Date.now();
    // Being online counts as using the code.
    for (const [code, s] of this.owners) if (s.ws) this.#touch(code, now);
    for (const code of this.db.staleCodes(now - this.limits.codeIdleMs)) this.db.deleteCode(code);
    this.db.purgeReports(now - this.limits.reportKeepMs);
    for (const b of Object.values(this.rate)) b.sweep(now);
    for (const b of Object.values(this.backoff)) b.sweep(now);
  }

  #touch(code, now = Date.now()) {
    if (!this.reserved.has(code)) this.db.touchCode(code, now);
  }

  #pingAll() {
    for (const ws of this.sockets) {
      if (!ws.alive) ws.terminate();
      else {
        ws.alive = false;
        ws.ping();
      }
    }
  }

  // ---------------------------------------------------------------- connections

  admits(ip) {
    return (this.connections.get(ip) ?? 0) < this.limits.connsPerIp && this.rate.connect.take(ip);
  }

  connect(ws, ip) {
    ws.alive = true;
    ws.ip = ip;
    ws.key = id();
    this.sockets.add(ws);
    this.connections.set(ip, (this.connections.get(ip) ?? 0) + 1);
    const hello = setTimeout(() => ws.terminate(), this.limits.helloMs).unref();

    ws.on('pong', () => (ws.alive = true));
    ws.on('error', () => {});
    ws.on('close', (code) => {
      clearTimeout(hello);
      this.sockets.delete(ws);
      const left = this.connections.get(ip) - 1;
      if (left > 0) this.connections.set(ip, left);
      else this.connections.delete(ip);
      // A session that moved to a newer socket is not affected by the old one closing.
      if (ws.session?.ws === ws) this.#dropped(ws.session, code === CLOSE_LEAVE);
    });
    ws.on('message', (data, isBinary) => {
      if (!this.rate.frame.take(ws.key)) return ws.close(CLOSE_ABUSE, 'too many messages');
      let m;
      try {
        m = isBinary ? null : JSON.parse(data);
      } catch {
        m = null;
      }
      if (m === null || typeof m !== 'object' || typeof m.t !== 'string') return ws.close(CLOSE_ABUSE, 'bad message');
      if (!ws.session) {
        if (m.t !== 'hello') return ws.close(CLOSE_ABUSE, 'bad message');
        clearTimeout(hello);
        return this.#hello(ws, m);
      }
      if (ws.session.ws === ws) this.#dispatch(ws.session, m);
    });
  }

  #send(session, m) {
    const ws = session?.ws;
    if (!ws || ws.readyState !== ws.OPEN) return;
    if (ws.bufferedAmount > this.limits.maxBuffered) return ws.terminate();
    ws.send(JSON.stringify(m));
  }

  #hello(ws, m) {
    const old = typeof m.token === 'string' ? this.sessions.get(m.token) : undefined;
    const s = old ?? {
      token: id(32),
      code: null,
      pub: null,
      rooms: new Map(), // room id -> member
      requests: new Set(),
      challenges: new Map(),
      dropTimer: null,
    };
    if (old) {
      clearTimeout(old.dropTimer);
      old.ws?.terminate();
    } else this.sessions.set(s.token, s);
    s.ws = ws;
    s.ip = ws.ip;
    ws.session = s;
    this.#send(s, { t: 'welcome', token: s.token, resumed: Boolean(old), code: s.code });
    if (old) {
      if (s.code) this.#touch(s.code);
      // Keys sent while the tab was away are gone, so every room starts a new key epoch.
      for (const [roomId, member] of s.rooms) this.#returned(this.rooms.get(roomId), member);
    }
  }

  #returned(room, member) {
    if (member.owner) {
      clearTimeout(room.ownerTimer);
      room.ownerTimer = null;
    }
    room.epoch++;
    this.#broadcast(room, { kind: member.owner ? 'owner_back' : 'back', who: member.id });
  }

  #dropped(s, leaving) {
    s.ws = null;
    if (s.code) {
      this.#touch(s.code);
      this.#rejectAll((q) => q.ownerCode === s.code);
    }
    for (const q of [...s.requests]) this.#endRequest(q, 'cancelled');
    s.challenges.clear();
    for (const [roomId, member] of s.rooms) if (member.owner) this.#ownerAway(this.rooms.get(roomId));

    if (leaving || (!s.code && !s.rooms.size)) return this.#endSession(s);
    for (const [roomId, member] of s.rooms) {
      if (!member.owner) this.#broadcast(this.rooms.get(roomId), { kind: 'away', who: member.id });
    }
    s.dropTimer = setTimeout(() => this.#endSession(s), this.limits.resumeMs);
  }

  #ownerAway(room) {
    if (room.ownerTimer) return;
    room.ownerDeadline = Date.now() + this.limits.ownerHoldMs;
    room.ownerTimer = setTimeout(() => this.#closeRoom(room, 'owner_gone'), this.limits.ownerHoldMs);
    this.#broadcast(room, { kind: 'owner_away' });
  }

  /** The tab is gone for good: guests leave their rooms, owned rooms wait for the owner. */
  #endSession(s) {
    clearTimeout(s.dropTimer);
    this.sessions.delete(s.token);
    if (s.code && this.owners.get(s.code) === s) this.owners.delete(s.code);
    for (const [roomId, member] of [...s.rooms]) {
      const room = this.rooms.get(roomId);
      if (member.owner) {
        member.session = null;
        this.#ownerAway(room);
      } else this.#removeMember(room, member, 'left');
    }
    s.rooms.clear();
  }

  // ---------------------------------------------------------------- requests from clients

  async #dispatch(s, m) {
    const ws = s.ws;
    try {
      const handler = Object.hasOwn(HANDLERS, m.t) ? HANDLERS[m.t] : refuse('bad_request');
      const result = await handler.call(this, s, m);
      if (m.rid !== undefined && s.ws === ws) this.#send(s, { t: 'ok', rid: m.rid, ...result });
    } catch (e) {
      const known = e instanceof Refusal || e.code === 'busy';
      if (!known) console.error('Internal error while handling a request:', e);
      if (s.ws === ws) this.#send(s, { t: 'err', rid: m.rid, code: known ? e.code : 'internal', ...e.extra });
    }
  }

  static handlers = {
    ping() {},

    challenge(s, m) {
      const base = this.limits.powBits;
      if (typeof m.purpose !== 'string' || !Object.hasOwn(base, m.purpose)) refuse('bad_request');
      if (s.challenges.size >= 8) s.challenges.delete(s.challenges.keys().next().value);
      const nonce = id(16);
      const target = m.purpose === 'login' && isCode(m.code) ? m.code : null;
      const bits = this.#challengeBits(s, m.purpose, target);
      s.challenges.set(nonce, { purpose: m.purpose, target, bits, expires: Date.now() + this.limits.challengeMs });
      return { nonce, bits };
    },

    async register(s, m) {
      if (s.code) refuse('already_signed_in');
      if (!isCode(m.code)) refuse('bad_code');
      if (!isPassword(m.password)) refuse('bad_password');
      if (!isPub(m.pub)) refuse('bad_request');
      this.#checkPow(s, m, 'register');
      if (this.#codeTaken(m.code)) refuse('code_taken');
      if (!this.rate.registerIp.take(s.ip)) refuse('rate_limited');
      const ws = s.ws;
      const hash = await hashPassword(m.password);
      if (s.ws !== ws) refuse('offline');
      if (s.code) refuse('already_signed_in');
      if (this.#codeTaken(m.code) || !this.db.addCode(m.code, hash, Date.now())) refuse('code_taken');
      this.#signIn(s, m.code, m.pub);
      return { code: m.code };
    },

    async login(s, m) {
      if (s.code) refuse('already_signed_in');
      if (!isCode(m.code) || typeof m.password !== 'string' || m.password.length > 128) refuse('bad_login');
      if (!isPub(m.pub)) refuse('bad_request');
      const { login, loginIp, loginCode } = this.backoff;
      const pair = `${s.ip} ${m.code}`;
      const wait = Math.max(login.wait(pair), loginIp.wait(s.ip));
      if (wait) refuse('wait', { retryMs: wait });
      this.#checkPow(s, m, 'login', m.code);

      // Charged before the slow check, so parallel guesses cannot slip under the limit.
      login.fail(pair);
      loginIp.fail(s.ip);
      loginCode.fail(m.code);
      const ws = s.ws;
      this.#codeTaken(m.code); // drops the code first if it has expired
      const hash = this.reserved.get(m.code) ?? this.db.getCode(m.code)?.hash;
      let ok;
      try {
        ok = await verifyPassword(hash, m.password);
      } catch (e) {
        login.refund(pair);
        loginIp.refund(s.ip);
        loginCode.refund(m.code);
        throw e;
      }
      if (!ok) refuse('bad_login', { retryMs: Math.max(login.wait(pair), loginIp.wait(s.ip)) });
      login.clear(pair);
      loginIp.refund(s.ip);
      loginCode.clear(m.code);
      if (s.ws !== ws) refuse('offline');
      if (s.code) refuse('already_signed_in');
      // The code may have expired and changed hands while the password was being checked.
      if ((this.reserved.get(m.code) ?? this.db.getCode(m.code)?.hash) !== hash) refuse('bad_login');
      this.#signIn(s, m.code, m.pub);
      return { code: m.code, reserved: this.reserved.has(m.code) };
    },

    /** Step one of a request: returns the key the introduction must be encrypted to. */
    probe(s, m) {
      if (isRoomCode(m.target)) {
        const wait = this.backoff.room.wait(s.ip);
        if (wait) refuse('wait', { retryMs: wait });
        const room = this.#joinableRoom(s, m.target);
        if (!room) {
          this.backoff.room.fail(s.ip);
          refuse('room_unavailable');
        }
        return { pub: this.owners.get(room.ownerCode).pub };
      }
      if (!isCode(m.target)) refuse('bad_target');
      if (m.target === s.code) refuse('own_code');
      if (!this.rate.probeIp.take(s.ip)) refuse('rate_limited');
      const owner = this.owners.get(m.target);
      if (!owner?.ws) refuse('unreachable');
      return { pub: owner.pub };
    },

    request(s, m) {
      if (!isPub(m.pub) || !isB64(m.intro, this.limits.maxIntro)) refuse('bad_request');
      const byRoom = isRoomCode(m.target);
      if (!byRoom && !isCode(m.target)) refuse('bad_target');
      if (byRoom) {
        const wait = this.backoff.room.wait(s.ip);
        if (wait) refuse('wait', { retryMs: wait });
      }
      this.#checkPow(s, m, 'request');
      if (!this.rate.requestIp.take(s.ip) || !this.rate.requestSession.take(s.token)) refuse('rate_limited');

      const room = byRoom ? this.#joinableRoom(s, m.target) : null;
      if (byRoom && !room) {
        this.backoff.room.fail(s.ip);
        refuse('room_unavailable');
      }
      if (m.target === s.code) refuse('own_code');
      const ownerCode = room?.ownerCode ?? m.target;
      const owner = this.owners.get(ownerCode);
      if (!owner?.ws) refuse('unreachable');
      if (s.requests.size >= this.limits.maxPendingPerGuest) refuse('too_many_requests');
      if ([...s.requests].some((q) => q.target === m.target)) refuse('already_requested');
      if (s.rooms.size >= this.limits.maxRoomsPerSession) refuse('too_many_rooms');
      const waiting = [...this.requests.values()].filter((q) => q.ownerCode === ownerCode).length;
      if (waiting >= this.limits.maxPendingPerOwner) refuse('owner_busy');

      const q = { id: id(), target: m.target, guest: s, ownerCode, room, pub: { dh: m.pub.dh, sig: m.pub.sig } };
      q.timer = setTimeout(() => this.#endRequest(q, 'expired'), this.limits.requestMs);
      this.requests.set(q.id, q);
      s.requests.add(q);
      this.#send(owner, { t: 'request', id: q.id, target: q.target, room: room?.id ?? null, pub: q.pub, intro: m.intro });
      return { id: q.id };
    },

    cancel(s, m) {
      const q = this.requests.get(m.id);
      if (q?.guest === s) this.#endRequest(q, 'cancelled');
    },

    decide(s, m) {
      const q = this.requests.get(m.id);
      if (!q || q.ownerCode !== s.code) refuse('request_gone');
      if (m.accept !== true) return this.#endRequest(q, 'declined');
      let room = q.room;
      if (room && room.members.size >= this.limits.maxMembers) refuse('room_full');
      if (!room && s.rooms.size >= this.limits.maxRoomsPerSession) refuse('too_many_rooms');
      this.#endRequest(q, null);
      const created = !room;
      room ??= this.#createRoom(s);
      const member = this.#addMember(room, { session: q.guest, pub: q.pub, label: `Guest ${++room.guests}`, owner: false });
      room.epoch++;
      this.#broadcast(room, { kind: created ? 'created' : 'joined', who: member.id, requestId: q.id });
    },

    open(s, m) {
      const room = this.#ownRoom(s, m.room);
      if (room.open) return;
      room.open = true;
      this.#broadcast(room, { kind: 'opened' });
    },

    lock(s, m) {
      const room = this.#ownRoom(s, m.room);
      if (!room.open) return;
      room.open = false;
      this.#rejectAll((q) => q.room === room);
      this.#broadcast(room, { kind: 'locked' });
    },

    renew(s, m) {
      const room = this.#ownRoom(s, m.room);
      if (!room.open) refuse('room_locked');
      this.roomCodes.delete(room.code);
      this.#assignRoomCode(room);
      this.#broadcast(room, { kind: 'renewed' });
    },

    kick(s, m) {
      const room = this.#ownRoom(s, m.room);
      const member = room.members.get(m.member);
      if (!member || member.owner) refuse('bad_request');
      if (m.ban === true) {
        // There are no accounts to ban, so the tab and its address are kept out of this room.
        room.banned.add(member.session.token).add(member.session.ip);
        this.#rejectAll((q) => q.room === room && this.#isBanned(room, q.guest));
      }
      const reason = m.ban === true ? 'banned' : 'kicked';
      this.#send(member.session, { t: 'room_closed', id: room.id, reason });
      this.#removeMember(room, member, reason);
    },

    leave(s, m) {
      const member = s.rooms.get(m.room);
      if (!member || member.owner) refuse('bad_request');
      this.#removeMember(this.rooms.get(m.room), member, 'left');
    },

    close(s, m) {
      this.#closeRoom(this.#ownRoom(s, m.room), 'closed');
    },

    /** Relays this member's new sending key, wrapped separately for each other member. */
    keys(s, m) {
      const { room, member } = this.#membership(s, m.room);
      if (m.epoch !== room.epoch) return; // the sender will react to the newer roster
      if (m.wraps === null || typeof m.wraps !== 'object') refuse('bad_request');
      for (const other of room.members.values()) {
        const wrap = Object.hasOwn(m.wraps, other.id) ? m.wraps[other.id] : null;
        if (other !== member && isB64(wrap, 200)) {
          this.#send(other.session, { t: 'keys', room: room.id, from: member.id, epoch: room.epoch, wrap });
        }
      }
    },

    msg(s, m) {
      const { room, member } = this.#membership(s, m.room);
      if (m.epoch !== room.epoch) refuse('stale_epoch');
      const b = m.body;
      if (!Number.isSafeInteger(b?.seq) || !isB64(b.iv, 16) || !isB64(b.ct, this.limits.maxBody) || !isB64(b.sig, 86)) {
        refuse('bad_request');
      }
      if (!this.rate.msgSession.take(s.token) || !this.rate.msgIp.take(s.ip)) refuse('slow_down');
      const body = { seq: b.seq, iv: b.iv, ct: b.ct, sig: b.sig };
      for (const other of room.members.values()) {
        if (other !== member) this.#send(other.session, { t: 'msg', room: room.id, from: member.id, epoch: room.epoch, body });
      }
    },

    /** The only place where chat text reaches the server: the user chose to hand it over. */
    report(s, m) {
      const text = (v, max) => typeof v === 'string' && v.length <= max;
      const ok =
        text(m.reason, 1000) &&
        Array.isArray(m.messages) &&
        m.messages.length >= 1 &&
        m.messages.length <= 50 &&
        m.messages.every((x) => x && text(x.from, 40) && text(x.text, 2000) && Number.isSafeInteger(x.at));
      if (!ok) refuse('bad_request');
      const messages = m.messages.map(({ from, text, at }) => ({ from, text, at }));
      if (Buffer.byteLength(JSON.stringify(messages)) > this.limits.maxReport) refuse('report_too_big');
      this.#checkPow(s, m, 'report');
      if (!this.rate.reportIp.take(s.ip)) refuse('rate_limited');
      this.db.addReport(Date.now(), m.reason, messages);
    },
  };

  // ---------------------------------------------------------------- proof of work

  /** Busy addresses and codes under attack get harder puzzles, instead of a lockout that would also hit the owner. */
  #challengeBits(s, purpose, code) {
    const busy = {
      register: this.rate.registerIp.used(s.ip),
      request: this.rate.requestIp.used(s.ip) / 3,
      login: code ? this.backoff.loginCode.count(code) / 5 : 0,
      report: this.rate.reportIp.used(s.ip),
    }[purpose];
    const base = this.limits.powBits[purpose];
    return Math.max(base, Math.min(this.limits.powMaxBits, base + Math.floor(busy)));
  }

  #checkPow(s, m, purpose, target = null) {
    const c = s.challenges.get(m.pow?.nonce);
    if (!c) refuse('bad_pow');
    s.challenges.delete(m.pow.nonce); // each puzzle works once
    if (c.purpose !== purpose || c.target !== target || c.expires < Date.now()) refuse('bad_pow');
    if (!Number.isSafeInteger(m.pow.answer)) refuse('bad_pow');
    const digest = createHash('sha256').update(`${m.pow.nonce}:${m.pow.answer}`).digest();
    if (leadingZeroBits(digest) < c.bits) refuse('bad_pow');
  }

  // ---------------------------------------------------------------- private codes

  #codeTaken(code) {
    if (this.reserved.has(code)) return true;
    const row = this.db.getCode(code);
    if (!row) return false;
    const inUse = this.owners.get(code)?.ws || row.last_used > Date.now() - this.limits.codeIdleMs;
    if (inUse) return true;
    this.db.deleteCode(code);
    return false;
  }

  #signIn(s, code, pub) {
    const old = this.owners.get(code);
    if (old) {
      this.#send(old, { t: 'replaced' });
      const ws = old.ws;
      if (ws) {
        old.ws = null;
        ws.close(CLOSE_REPLACED, 'signed in elsewhere');
      }
      this.#rejectAll((q) => q.ownerCode === code);
      for (const q of [...old.requests]) this.#endRequest(q, 'cancelled');
      this.#endSession(old);
    }
    s.code = code;
    s.pub = { dh: pub.dh, sig: pub.sig };
    this.owners.set(code, s);
    this.#touch(code);
    for (const room of this.rooms.values()) {
      if (room.ownerCode !== code) continue;
      const member = [...room.members.values()].find((x) => x.owner);
      member.session = s;
      member.pub = s.pub;
      s.rooms.set(room.id, member);
      this.#returned(room, member);
    }
  }

  // ---------------------------------------------------------------- chat requests

  /** Wrong, locked, full and banned all look the same from outside. */
  #joinableRoom(s, code) {
    const room = this.roomCodes.get(code);
    if (!room?.open || !this.owners.get(room.ownerCode)?.ws) return null;
    if (room.members.size >= this.limits.maxMembers || s.rooms.has(room.id) || this.#isBanned(room, s)) return null;
    return room;
  }

  #isBanned(room, s) {
    return room.banned.has(s.token) || room.banned.has(s.ip);
  }

  /** @param outcome what to tell both sides, or null when the request was accepted */
  #endRequest(q, outcome) {
    if (!this.requests.delete(q.id)) return;
    clearTimeout(q.timer);
    q.guest.requests.delete(q);
    if (!outcome) return;
    if (outcome !== 'cancelled') this.#send(q.guest, { t: 'request_ended', id: q.id, reason: outcome });
    if (outcome !== 'declined') this.#send(this.owners.get(q.ownerCode), { t: 'request_gone', id: q.id });
  }

  #rejectAll(match) {
    for (const q of [...this.requests.values()]) if (match(q)) this.#endRequest(q, 'unavailable');
  }

  // ---------------------------------------------------------------- rooms

  #createRoom(owner) {
    const room = {
      id: id(),
      code: null,
      open: false,
      ownerCode: owner.code,
      members: new Map(),
      guests: 0,
      epoch: 0,
      banned: new Set(),
      ownerTimer: null,
      ownerDeadline: 0,
    };
    this.rooms.set(room.id, room);
    this.#assignRoomCode(room);
    this.#addMember(room, { session: owner, pub: owner.pub, label: 'Owner', owner: true });
    return room;
  }

  #assignRoomCode(room) {
    do {
      room.code = 'room-' + Array.from({ length: 8 }, () => ROOM_ALPHABET[randomInt(ROOM_ALPHABET.length)]).join('');
    } while (this.roomCodes.has(room.code));
    this.roomCodes.set(room.code, room);
  }

  #addMember(room, member) {
    member.id = id(6);
    room.members.set(member.id, member);
    member.session.rooms.set(room.id, member);
    return member;
  }

  #removeMember(room, member, reason) {
    room.members.delete(member.id);
    member.session?.rooms.delete(room.id);
    room.epoch++;
    this.#broadcast(room, { kind: reason, label: member.label });
  }

  #closeRoom(room, reason) {
    clearTimeout(room.ownerTimer);
    this.#rejectAll((q) => q.room === room);
    this.rooms.delete(room.id);
    this.roomCodes.delete(room.code);
    for (const member of room.members.values()) {
      this.#send(member.session, { t: 'room_closed', id: room.id, reason });
      member.session?.rooms.delete(room.id);
    }
  }

  #membership(s, roomId) {
    const member = s.rooms.get(roomId);
    if (!member) refuse('not_member');
    return { room: this.rooms.get(roomId), member };
  }

  #ownRoom(s, roomId) {
    const { room, member } = this.#membership(s, roomId);
    if (!member.owner) refuse('not_owner');
    return room;
  }

  /** Every change is announced as a full snapshot, so clients never have to merge partial updates. */
  #broadcast(room, note) {
    const snapshot = {
      id: room.id,
      open: room.open,
      code: room.open ? room.code : null,
      epoch: room.epoch,
      ownerAwayMs: room.ownerTimer ? Math.max(0, room.ownerDeadline - Date.now()) : null,
      members: [...room.members.values()].map((x) => ({
        id: x.id,
        label: x.label,
        owner: x.owner,
        pub: x.pub,
        online: Boolean(x.session?.ws),
      })),
    };
    for (const x of room.members.values()) this.#send(x.session, { t: 'room', me: x.id, room: snapshot, note });
  }
}

const HANDLERS = Hub.handlers;
