import net from 'node:net';

/** Token buckets addressed by key. */
export class Buckets {
  constructor([burst, perSecond]) {
    this.burst = burst;
    this.perMs = perSecond / 1000;
    this.map = new Map();
  }
  #level(b, now) {
    return Math.min(this.burst, b.level + (now - b.at) * this.perMs);
  }
  take(key, now = Date.now()) {
    const b = this.map.get(key) ?? { level: this.burst, at: now };
    const level = this.#level(b, now);
    const ok = level >= 1;
    this.map.set(key, { level: ok ? level - 1 : level, at: now });
    return ok;
  }
  /** How many tokens are currently spent. */
  used(key, now = Date.now()) {
    const b = this.map.get(key);
    return b ? this.burst - this.#level(b, now) : 0;
  }
  sweep(now = Date.now()) {
    for (const [k, b] of this.map) if (this.#level(b, now) >= this.burst) this.map.delete(k);
  }
}

/** Delay that doubles with every failure after a few free ones. */
export class Backoff {
  constructor(free, baseMs, maxMs) {
    Object.assign(this, { free, baseMs, maxMs, map: new Map() });
  }
  wait(key, now = Date.now()) {
    return Math.max(0, (this.map.get(key)?.until ?? 0) - now);
  }
  fail(key, now = Date.now()) {
    const e = this.map.get(key) ?? { n: 0, until: 0 };
    e.n++;
    e.last = now;
    if (e.n >= this.free) e.until = now + Math.min(this.maxMs, this.baseMs * 2 ** Math.min(30, e.n - this.free));
    this.map.set(key, e);
  }
  /** Takes back one failure that was charged in advance. */
  refund(key) {
    const e = this.map.get(key);
    if (!e) return;
    e.n--;
    e.until = 0;
    if (e.n <= 0) this.map.delete(key);
  }
  clear(key) {
    this.map.delete(key);
  }
  count(key) {
    return this.map.get(key)?.n ?? 0;
  }
  sweep(now = Date.now()) {
    for (const [k, e] of this.map) if (now > e.until && now - e.last > 2 * this.maxMs) this.map.delete(k);
  }
}

/** One IPv6 customer usually owns a whole /64, so that is the unit we count. */
export function ipKey(ip) {
  if (!ip) return 'unknown';
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return mapped[1];
  if (!net.isIPv6(ip)) return ip;
  const [head, tail] = ip.split('%')[0].split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups =
    tail === undefined ? left : [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right];
  return groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':') + '::/64';
}

/** With N trusted proxies the client is the Nth address from the right; anything further left can be forged. */
export function clientIp(req, trustProxy) {
  if (trustProxy) {
    const list = String(req.headers['x-forwarded-for'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    const ip = list[Math.max(0, list.length - trustProxy)];
    if (ip && net.isIP(ip)) return ipKey(ip);
  }
  return ipKey(req.socket.remoteAddress);
}
