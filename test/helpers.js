import { after } from 'node:test';
import { once } from 'node:events';
import WebSocket from 'ws';
import { startServer } from '../src/server.js';
import { RoomCrypto, createIdentity, sealIntro } from '../public/js/crypto.js';
import { solve } from '../public/js/pow-worker.js';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const INTRO = 'Hello, I am a friend from class.';

const wide = [1000, 1000];
// A failed test must not leave a server behind, or the test process would never exit.
const running = new Set();
after(() => Promise.all([...running].map((app) => app.close())));

export async function boot({ limits, ...config } = {}) {
  const app = await startServer({
    host: '127.0.0.1',
    port: 0,
    trustProxy: 0,
    dataDir: null,
    reserved: new Map(),
    ...config,
    limits: {
      powBits: { register: 4, request: 4, login: 4, report: 4 },
      connectRate: wide, registerRateIp: wide, requestRateIp: wide, requestRateSession: wide, probeRateIp: wide,
      connsPerIp: 1000,
      ...limits,
    },
  });
  const close = app.close;
  app.close = () => (running.delete(app) ? close() : undefined);
  running.add(app);
  return app;
}

/** A headless client that uses the same encryption code as the browser. */
export class Client {
  constructor(app, headers = {}) {
    Object.assign(this, { app, headers, events: [], waiters: [], rooms: new Map(), rid: 0, replies: new Map(), sent: [] });
  }
  static async open(app, { token, headers } = {}) {
    const c = new Client(app, headers);
    c.identity = await createIdentity();
    await c.connect(token);
    return c;
  }
  async connect(token) {
    const host = `127.0.0.1:${this.app.port}`;
    this.ws = new WebSocket(`ws://${host}/ws`, { headers: { origin: `http://${host}`, ...this.headers } });
    this.ws.on('message', (d) => this.#receive(JSON.parse(d)));
    this.ws.on('error', () => {});
    this.closed = once(this.ws, 'close');
    this.closed.catch(() => {});
    await once(this.ws, 'open');
    this.raw({ t: 'hello', token });
    const w = await this.next((m) => m.t === 'welcome');
    this.token = w.token;
    this.resumed = w.resumed;
  }
  raw(m) {
    const text = JSON.stringify(m);
    this.sent.push(text);
    this.ws.send(text);
  }
  #receive(m) {
    if (m.t === 'ok' || m.t === 'err') {
      const r = this.replies.get(m.rid);
      this.replies.delete(m.rid);
      return m.t === 'ok' ? r?.resolve(m) : r?.reject(Object.assign(new Error(m.code), m));
    }
    if (m.t === 'room') {
      let r = this.rooms.get(m.room.id);
      if (!r) this.rooms.set(m.room.id, (r = { crypto: new RoomCrypto(m.room.id, this.identity), chain: Promise.resolve(), texts: [], changed: [] }));
      r.snap = m.room;
      r.me = m.me;
      r.chain = r.chain.then(async () => {
        const { changed, wraps } = await r.crypto.setRoster(m.me, m.room.epoch, m.room.members);
        r.changed.push(...changed);
        if (wraps) this.raw({ t: 'keys', room: m.room.id, epoch: m.room.epoch, wraps });
      });
    }
    const r = this.rooms.get(m.room);
    if (m.t === 'keys') r.chain = r.chain.then(() => r.crypto.receiveKey(m.from, m.epoch, m.wrap));
    if (m.t === 'msg') {
      r.chain = r.chain.then(async () => {
        const text = await r.crypto.decrypt(m.from, m.epoch, m.body).catch((e) => `ERROR ${e.message}`);
        r.texts.push(text);
        this.#deliver({ t: 'text', text, from: m.from });
      });
    }
    this.#deliver(m);
  }
  #deliver(m) {
    const i = this.waiters.findIndex((w) => w.match(m));
    if (i >= 0) this.waiters.splice(i, 1)[0].resolve(m);
    else this.events.push(m);
  }
  /** Next event that matches, including ones already received. */
  next(match, ms = 4000) {
    const i = this.events.findIndex(match);
    if (i >= 0) return Promise.resolve(this.events.splice(i, 1)[0]);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${match}`)), ms);
      this.waiters.push({ match, resolve: (m) => (clearTimeout(timer), resolve(m)) });
    });
  }
  type(t) {
    return this.next((m) => m.t === t);
  }
  note(kind) {
    return this.next((m) => m.t === 'room' && m.note.kind === kind);
  }
  call(t, data = {}) {
    const rid = ++this.rid;
    return new Promise((resolve, reject) => {
      this.replies.set(rid, { resolve, reject });
      this.raw({ ...data, t, rid });
    });
  }
  async guarded(purpose, t, data) {
    const { nonce, bits } = await this.call('challenge', { purpose, code: data.code });
    return this.call(t, { ...data, pow: { nonce, answer: solve(nonce, bits) } });
  }
  register(code, password = 'secret1') {
    return this.guarded('register', 'register', { code, password, pub: this.identity.pub });
  }
  login(code, password = 'secret1') {
    return this.guarded('login', 'login', { code, password, pub: this.identity.pub });
  }
  async ask(target, text = INTRO) {
    const { pub } = await this.call('probe', { target });
    const intro = await sealIntro(this.identity, pub, target, text);
    return this.guarded('request', 'request', { target, pub: this.identity.pub, intro });
  }
  async say(room, text) {
    const r = this.rooms.get(room);
    let reply;
    await (r.chain = r.chain.then(async () => {
      const sealed = await r.crypto.encrypt(text);
      reply = this.call('msg', { room, ...sealed });
    }));
    return reply;
  }
  room(id) {
    return this.rooms.get(id);
  }
  /** The network fails: no close frame. */
  async cut() {
    this.ws.terminate();
    await this.closed;
    await sleep(20);
  }
  /** The tab is closed. */
  async quit() {
    this.ws.close(4000);
    await this.closed;
    await sleep(20);
  }
}

/** An owner with a private code and one accepted guest. */
export async function pair(app, code = 'vietnam', opts = {}) {
  const owner = await Client.open(app);
  await owner.register(code);
  const guest = await Client.open(app, opts);
  const { id } = await admit(owner, guest, code);
  return { owner, guest, id };
}
export async function admit(owner, guest, target) {
  const { id: request } = await guest.ask(target);
  await owner.next((m) => m.t === 'request' && m.id === request);
  await owner.call('decide', { id: request, accept: true });
  const joined = await guest.next((m) => m.t === 'room' && m.note.requestId === request);
  await owner.next((m) => m.t === 'room' && m.note.requestId === request);
  return joined.room;
}
export const fails = (promise, code) =>
  promise.then(() => Promise.reject(new Error(`expected refusal "${code}"`)), (e) => {
    if (e.code !== code) throw e.code ? new Error(`expected "${code}", got "${e.code}"`) : e;
    return e;
  });
