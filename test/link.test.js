import test from 'node:test';
import assert from 'node:assert/strict';
import { codeFromHash, linkTo } from '../public/js/link.js';

test('a shared link gives back its private code', () => {
  assert.equal(codeFromHash(new URL(linkTo('https://example.com', 'tin_hoc1')).hash), 'tin_hoc1');
  assert.equal(codeFromHash('#TinHoc'), 'tinhoc');
  assert.equal(codeFromHash('#tinhoc%20'), 'tinhoc');
});

test('nothing after # is not a link, and anything but a private code is refused', () => {
  for (const none of ['', '#']) assert.equal(codeFromHash(none), null);
  for (const bad of ['#abc', `#${'a'.repeat(21)}`, '#room-ab12cd34', '#%', '#a/../b', '#<img src=x>', '#tin%20hoc']) {
    assert.equal(codeFromHash(bad), '', bad);
  }
});
