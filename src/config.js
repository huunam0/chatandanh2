import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const MIN = 60_000;
const HOUR = 60 * MIN;

/** Every tunable number of the service. Tests override some of them. */
export const DEFAULT_LIMITS = {
  // Lifetimes
  resumeMs: 2 * MIN, // a dropped tab may reconnect without approval
  ownerHoldMs: 10 * MIN, // rooms wait this long for their owner
  codeIdleMs: 9 * HOUR, // private codes expire after this much disuse
  requestMs: 5 * MIN, // unanswered chat requests
  challengeMs: 3 * MIN,
  helloMs: 10_000,
  pingMs: 25_000,
  sweepMs: MIN,
  reportKeepMs: 30 * 24 * HOUR,

  // Sizes
  maxMembers: 20,
  maxRoomsPerSession: 30,
  maxPendingPerOwner: 20,
  maxPendingPerGuest: 3,
  maxFrame: 64 * 1024,
  maxBody: 12 * 1024, // one encrypted message
  maxIntro: 2048,
  maxReport: 48 * 1024,
  maxBuffered: 1024 * 1024,

  // Rates. [burst, refill per second]
  connsPerIp: 30,
  connectRate: [40, 0.5],
  frameRate: [120, 15],
  msgRateSession: [10, 1.5],
  msgRateIp: [60, 10],
  registerRateIp: [5, 5 / 3600],
  requestRateIp: [12, 12 / 600],
  requestRateSession: [6, 6 / 600],
  probeRateIp: [30, 30 / 600],
  reportRateIp: [5, 5 / 3600],

  // Growing delay after wrong passwords / room codes
  backoffFree: { login: 3, loginIp: 10, room: 5 },
  backoffBaseMs: 2000,
  backoffMaxMs: 15 * MIN,

  // Proof of work: leading zero bits per purpose
  powBits: { register: 18, request: 17, login: 14, report: 17 },
  powMaxBits: 21,
};

export function loadConfig(env = process.env) {
  const num = (name, fallback) => {
    if (env[name] === undefined || env[name] === '') return fallback;
    const n = Number(env[name]);
    if (!Number.isInteger(n) || n < 0) throw new Error(`${name} must be a non-negative integer`);
    return n;
  };
  const tls = env.TLS_CERT || env.TLS_KEY ? { cert: env.TLS_CERT, key: env.TLS_KEY } : null;
  if (tls && !(tls.cert && tls.key)) throw new Error('Set both TLS_CERT and TLS_KEY');
  const trustProxy = num('TRUST_PROXY', 0);
  const loopback = ['127.0.0.1', '::1', 'localhost'];
  const host = env.HOST || (tls ? '0.0.0.0' : '127.0.0.1');
  if (!tls && !trustProxy && !loopback.includes(host)) {
    throw new Error('HTTPS is required: set TLS_CERT/TLS_KEY, or TRUST_PROXY behind an HTTPS proxy. Plain HTTP is only served on 127.0.0.1.');
  }
  return {
    host,
    port: num('PORT', 3000),
    tls,
    redirectPort: num('HTTP_REDIRECT_PORT', 0),
    trustProxy,
    dataDir: path.resolve(ROOT, env.DATA_DIR || 'data'),
    reservedFile: path.resolve(ROOT, env.RESERVED_FILE || 'config/reserved-codes.json'),
    limits: DEFAULT_LIMITS,
  };
}
