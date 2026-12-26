// The WebSocket connection: request/reply, keep-alive and automatic reconnection.

const CLOSE_LEAVE = 4000;
const REPLY_MS = 20_000;
const PING_MS = 20_000;

export class NetError extends Error {
  constructor(code, retryMs) {
    super(code);
    this.code = code;
    this.retryMs = retryMs;
  }
}

/** Events: online {resumed, hadSession}, offline, and "message" for everything the server pushes. */
export class Net extends EventTarget {
  #ws = null;
  #token = null; // kept in memory only: closing the tab gives the session up
  #waiting = new Map();
  #rid = 0;
  #tries = 0;
  #retry = null;
  #ping = null;
  online = false;

  connect() {
    clearTimeout(this.#retry);
    const ws = new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`);
    this.#ws = ws;
    const stuck = setTimeout(() => this.#lost(ws), 10_000);
    ws.onopen = () => ws.send(JSON.stringify({ t: 'hello', token: this.#token }));
    ws.onclose = () => {
      clearTimeout(stuck);
      this.#lost(ws);
    };
    ws.onmessage = ({ data }) => {
      if (ws !== this.#ws) return;
      const m = JSON.parse(data);
      if (m.t === 'welcome') {
        clearTimeout(stuck);
        const hadSession = this.#token !== null;
        this.#token = m.token;
        this.#tries = 0;
        this.online = true;
        this.#ping = setInterval(() => this.check(), PING_MS);
        return this.#emit('online', { resumed: m.resumed, hadSession });
      }
      if (m.t === 'ok' || m.t === 'err') {
        const w = this.#waiting.get(m.rid);
        if (!w) return;
        this.#waiting.delete(m.rid);
        clearTimeout(w.timer);
        return m.t === 'ok' ? w.resolve(m) : w.reject(new NetError(m.code, m.retryMs));
      }
      this.#emit('message', m);
    };
  }

  #emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail }));
  }

  #lost(ws) {
    if (ws !== this.#ws) return;
    this.#ws = null;
    ws.onclose = null;
    ws.close();
    clearInterval(this.#ping);
    for (const w of this.#waiting.values()) {
      clearTimeout(w.timer);
      w.reject(new NetError('offline'));
    }
    this.#waiting.clear();
    const wasOnline = this.online;
    this.online = false;
    if (wasOnline) this.#emit('offline');
    const delay = Math.min(8000, 400 * 2 ** this.#tries++) * (0.7 + Math.random() * 0.6);
    this.#retry = setTimeout(() => this.connect(), delay);
  }

  /** A dead mobile connection often looks open, so ask the server and give up if it stays silent. */
  check() {
    if (!this.online) {
      if (!this.#ws) this.connect();
      return;
    }
    const ws = this.#ws;
    const timer = setTimeout(() => this.#lost(ws), 8000);
    this.request('ping').catch(() => {}).finally(() => clearTimeout(timer));
  }

  request(t, data = {}) {
    if (!this.online) return Promise.reject(new NetError('offline'));
    const rid = ++this.#rid;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiting.delete(rid);
        reject(new NetError('timeout'));
      }, REPLY_MS);
      this.#waiting.set(rid, { resolve, reject, timer });
      this.#ws.send(JSON.stringify({ ...data, t, rid }));
    });
  }

  /** Solves the anti-bot puzzle, then sends the request with the answer. */
  async guarded(purpose, t, data) {
    const { nonce, bits } = await this.request('challenge', { purpose, code: data.code });
    const worker = new Worker('/js/pow-worker.js', { type: 'module' });
    let answer;
    try {
      answer = await new Promise((resolve, reject) => {
        worker.onmessage = (e) => resolve(e.data);
        worker.onerror = () => reject(new NetError('internal'));
        worker.postMessage({ nonce, bits });
      });
    } finally {
      worker.terminate();
    }
    return this.request(t, { ...data, pow: { nonce, answer } });
  }

  /** Tells the server this tab is leaving on purpose, not just losing its connection. */
  leave() {
    const ws = this.#ws;
    this.#ws = null;
    this.#token = null;
    this.online = false;
    clearInterval(this.#ping);
    clearTimeout(this.#retry);
    for (const w of this.#waiting.values()) {
      clearTimeout(w.timer);
      w.reject(new NetError('offline'));
    }
    this.#waiting.clear();
    ws?.close(CLOSE_LEAVE);
  }
}
