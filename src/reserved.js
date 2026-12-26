import fs from 'node:fs';
import { isCode } from './validate.js';

/** Loads the administrator's reserved codes. A broken file stops the server instead of freeing the codes. */
export function loadReserved(file) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if (e.code === 'ENOENT') return new Map();
    throw e;
  }
  const map = new Map();
  let entries;
  try {
    entries = JSON.parse(text.replace(/^\uFEFF/, '')).codes;
  } catch (e) {
    throw new Error(`${file}: invalid JSON (${e.message})`);
  }
  if (!Array.isArray(entries)) throw new Error(`${file}: "codes" must be a list`);
  for (const { code, hash } of entries) {
    if (!isCode(code)) throw new Error(`${file}: invalid code ${JSON.stringify(code)}`);
    if (map.has(code)) throw new Error(`${file}: duplicate code "${code}"`);
    if (!/^\$argon2id\$v=\d+\$[^$]+\$[^$]+\$[^$]+$/.test(hash ?? '')) {
      throw new Error(`${file}: "${code}" needs an Argon2id hash; create it with: npm run reserve -- ${code}`);
    }
    map.set(code, hash);
  }
  return map;
}
