export const MIN_PASSWORD = 6;
export const MIN_RESERVED_PASSWORD = 12;
export const MAX_PASSWORD = 128;

// 31 symbols, without the look-alikes 0/o, 1/l/i.
export const ROOM_ALPHABET = '23456789abcdefghjkmnpqrstuvwxyz';

export const isCode = (v) => typeof v === 'string' && /^[a-z0-9_]{4,20}$/.test(v) && !v.startsWith('room-');
export const isRoomCode = (v) => typeof v === 'string' && /^room-[a-z0-9]{8}$/.test(v);
export const isPassword = (v) =>
  typeof v === 'string' && [...v].length >= MIN_PASSWORD && v.length <= MAX_PASSWORD;
export const isB64 = (v, max) => typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9_-]+$/.test(v);

/** Public identity: two uncompressed P-256 points (65 bytes, so 87 base64url characters). */
export const isPub = (v) =>
  v !== null && typeof v === 'object' && isB64(v.dh, 87) && v.dh.length === 87 && isB64(v.sig, 87) && v.sig.length === 87;
