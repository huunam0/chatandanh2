import test from 'node:test';
import assert from 'node:assert/strict';
import { Names, cleanName, nameProblem } from '../public/js/names.js';

const people = [{ id: 'o', label: 'Owner' }, { id: 'a', label: 'Guest 1' }, { id: 'b', label: 'Guest 2' }];
const room = () => {
  const n = new Names();
  n.update(people);
  return n;
};

test('renaming keeps the original label available, and an empty name restores it', () => {
  const n = room();
  assert.equal(n.rename('a', '  Lan   Anh 🌸 '), null);
  assert.deepEqual([n.shown('a'), n.full('a'), n.original('a')], ['Lan Anh 🌸', 'Lan Anh 🌸 (Guest 1)', 'Guest 1']);
  assert.equal(n.rename('a', ' '), null);
  assert.equal(n.full('a'), 'Guest 1');
});

test('names cannot be confused with somebody else', () => {
  const n = room();
  assert.equal(n.rename('a', 'Lan'), null);
  for (const taken of ['lan', 'Owner', 'guest 1', 'You']) assert.match(n.rename('b', taken), /already in use/, taken);
  assert.equal(n.rename('b', 'Lân'), null); // accents make a different Vietnamese name
  assert.equal(n.rename('a', 'Lan'), null); // saving again is fine
});

test('people who left keep their name on old messages, and the name can be given again', () => {
  const n = room();
  n.rename('a', 'Lan');
  n.update([people[0], people[2], { id: 'c', label: 'Guest 3' }]);
  assert.equal(n.shown('a'), 'Lan');
  assert.equal(n.idOf('Guest 1'), 'a');
  assert.equal(n.rename('c', 'Lan'), null);
  assert.match(n.rename('c', 'Guest 1'), /already in use/);
});

test('length counts characters, and invisible direction controls are dropped', () => {
  assert.equal(nameProblem('😀'.repeat(30), []), null);
  assert.match(nameProblem('ắ'.repeat(31), []), /31 characters/);
  assert.equal(cleanName('a\u202eb\n c'), 'ab c');
});
