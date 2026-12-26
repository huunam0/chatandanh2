// Masks profanity after decryption, in the reader's browser. Vietnamese and English.
//
// Vietnamese typed without accents is ambiguous: "cac" is usually "các", "buoi" is "buổi", "lon" is a can.
// PLAIN therefore holds only spellings that are vulgar in practice, and a few phrases that settle the meaning.

const ACCENTED = [
  'địt', 'đụ', 'đéo', 'đếch', 'lồn', 'cặc', 'buồi', 'dái', 'đĩ', 'con phò', 'chịch', 'nứng', 'cứt', 'đù má',
  'đù mẹ', 'đm', 'đmm', 'đcm', 'đkm', 'đ m', 'vãi l', 'vãi đái', 'khốn nạn', 'mất dạy', 'thằng chó',
  'chó đẻ', 'đồ chó', 'thằng óc chó', 'đồ óc chó', 'thằng ngu', 'con ngu', 'đồ ngu', 'mẹ mày', 'má mày',
  'bố mày', 'tổ sư mày', 'súc vật',
];

const PLAIN = [
  'dit me', 'dit con me', 'dit bo', 'dit nhau', 'djt', 'djt me', 'du ma', 'du me may', 'deo me', 'dech', 'cai lon me',
  'vai lon', 'vai ca lon', 'con cac', 'dau buoi', 'thang ngu', 'khon nan', 'dcm', 'dcmm', 'dkm', 'dmm', 'vcl', 'vkl', 'vcc', 'vl', 'clgt', 'cmm', 'loz', 'lozz', 'cak',
];

// Endings such as -ing and -ed are matched too.
const ENGLISH = [
  'fuck', 'motherfuck', 'shit', 'bullshit', 'bitch', 'cunt', 'asshole', 'bastard', 'dickhead', 'dick', 'pussy', 'whore',
  'slut', 'fag', 'faggot', 'nigger', 'nigga', 'retard', 'wank', 'wanker', 'twat', 'blowjob', 'jerk off', 'wtf', 'stfu',
];

const LEET = {
  a: 'a@4', e: 'e3', i: 'i1!', o: 'o0', s: 's$5', u: 'u', t: 't7', g: 'g9',
};
const ENDING = '(?:s|es|z|ed|er|ers|in|ing|ings|y|ty|able|head|heads)?';
const GAP = '[.\\-_*~|]{0,2}'; // d.i.t, f-u-c-k
const escape = (c) => c.replace(/[\\\]^$.*+?()[{}|/-]/g, '\\$&');

function pattern(term, { leet, hidden }) {
  const letters = term.match(/(.)\1*/gu); // runs of the same letter: "ass" needs at least two s
  return letters
    .map((run) => {
      const [c] = run;
      if (c === ' ') return '[\\s.,\\-_]*';
      const n = [...run].length;
      const chars = (leet && LEET[c]) || c;
      const symbol = `[${escape(chars)}]{${n},}`;
      // "f*ck", "sh#t": a masked vowel still counts
      return hidden && 'aeiou'.includes(c) ? `(?:${symbol}|[*#]{1,2})` : symbol;
    })
    .join(GAP)
    .replaceAll(`${GAP}[\\s`, '[\\s')
    .replaceAll(`*${GAP}`, '*');
}

const word = (body) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${body})(?![\\p{L}\\p{N}])`, 'giu');
const longestFirst = (list) => [...list].sort((a, b) => b.length - a.length);

const RULES = [
  word(longestFirst(ACCENTED).map((t) => pattern(t.normalize('NFC'), {})).join('|')),
  word(longestFirst(PLAIN).map((t) => pattern(t, { leet: true })).join('|')),
  word(`(?:${longestFirst(ENGLISH).map((t) => pattern(t, { leet: true, hidden: true })).join('|')})${ENDING}`),
];

/** Letters drawn from other sets to dodge the filter: full-width forms, zero-width characters. */
const clean = (text) => text.replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, '').replace(/[\uff01-\uff5e]/g, (c) => c.normalize('NFKC')).normalize('NFC');

export function filterText(text) {
  let out = clean(text);
  for (const rule of RULES) out = out.replace(rule, (hit) => hit.replace(/\S/gu, '*'));
  return out;
}
