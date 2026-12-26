// Links such as https://example.com/#tinhoc that lead straight to a private code.
// Browsers never send the part after # to a server, so the code stays out of access logs.

/** Returns null when there is nothing after #, '' when it is not a private code, or the code. */
export function codeFromHash(hash) {
  let text = hash.replace(/^#/, '');
  if (!text) return null;
  try {
    text = decodeURIComponent(text);
  } catch {
    return '';
  }
  text = text.trim().toLowerCase();
  // Room codes contain a hyphen, so they never match: a forwarded link must not open a room to strangers.
  return /^[a-z0-9_]{4,20}$/.test(text) ? text : '';
}

export const linkTo = (origin, code) => `${origin}/#${code}`;
