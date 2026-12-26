// Names the user gives to people and rooms. They exist only in this tab and are never sent anywhere.

export const MAX_NAME = 30;

/** Drops control characters and text-direction overrides, which could garble the surrounding line. */
export const cleanName = (text) =>
  text.normalize('NFC').replace(/[\u202a-\u202e\u2066-\u2069]/g, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();

const same = (a, b) => a.localeCompare(b, 'vi', { sensitivity: 'accent' }) === 0;

/** @returns {string|null} what is wrong with a cleaned name */
export function nameProblem(name, taken) {
  const n = [...name].length;
  if (n > MAX_NAME) return `This name has ${n} characters. The limit is ${MAX_NAME}.`;
  if (taken.some((t) => same(t, name))) return 'This name is already in use here. Choose another.';
  return null;
}

/** The people of one room, including those who left, because their messages stay on screen. */
export class Names {
  #original = new Map(); // member id -> label given by the server
  #nick = new Map(); // member id -> name given by the user
  #present = new Set();

  update(members) {
    for (const { id, label } of members) this.#original.set(id, label);
    this.#present = new Set(members.map((m) => m.id));
  }
  original(id) {
    return this.#original.get(id) ?? 'Unknown';
  }
  shown(id) {
    return this.#nick.get(id) ?? this.original(id);
  }
  /** "Lan (Guest 1)": also tells what everybody else calls this person. */
  full(id) {
    return this.#nick.has(id) ? `${this.#nick.get(id)} (${this.original(id)})` : this.original(id);
  }
  /** Labels are never reused within a room, so they identify people who have just left. */
  idOf(label) {
    return [...this.#original].find(([, l]) => l === label)?.[0] ?? null;
  }
  /** An empty name restores the original. @returns {string|null} what is wrong, if anything */
  rename(id, text) {
    const name = cleanName(text);
    if (!name || name === this.original(id)) {
      this.#nick.delete(id);
      return null;
    }
    // Someone who left and came back is a new member, so the nickname of a person who is gone may be reused.
    const nicks = [...this.#nick].filter(([other]) => other !== id && this.#present.has(other)).map(([, n]) => n);
    const problem = nameProblem(name, ['You', ...this.#original.values(), ...nicks]);
    if (!problem) this.#nick.set(id, name);
    return problem;
  }
}
