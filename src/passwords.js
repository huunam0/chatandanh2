import argon2 from 'argon2';

const OPTIONS = { type: argon2.argon2id, memoryCost: 19456, timeCost: 2, parallelism: 1 };
const PARALLEL = 4;
const MAX_QUEUE = 60;

let running = 0;
const queue = [];

/** Argon2 is deliberately expensive, so only a few run at once and the queue is bounded. */
async function slot(job) {
  if (running >= PARALLEL) {
    if (queue.length >= MAX_QUEUE) throw Object.assign(new Error('busy'), { code: 'busy' });
    await new Promise((resolve) => queue.push(resolve)); // the finishing job hands its slot over
  } else {
    running++;
  }
  try {
    return await job();
  } finally {
    const next = queue.shift();
    if (next) next();
    else running--;
  }
}

export const hashPassword = (password) => slot(() => argon2.hash(password, OPTIONS));

let decoy;
/** Without a hash, spends the same time on a decoy so unknown codes are not faster to reject. */
export async function verifyPassword(hash, password) {
  if (!hash) {
    decoy ??= hashPassword('decoy password, never matches');
    await slot(async () => argon2.verify(await decoy, password));
    return false;
  }
  return slot(() => argon2.verify(hash, password));
}
