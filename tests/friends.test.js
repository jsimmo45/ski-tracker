'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const F = require('../app/src/main/assets/www/friends.js');

test('group codes are 16 letters from an unambiguous alphabet and survive being pasted', () => {
  const seen = new Set();
  for (let i = 0; i < 500; i++) {
    const c = F.newCode(n => crypto.randomBytes(n));
    assert.match(c, /^[2-9A-HJ-NP-Z]{16}$/);
    seen.add(c);
    assert.equal(F.parseCode(F.showCode(c)), c);
    assert.equal(F.parseCode(F.showCode(c).toLowerCase()), c);
    assert.equal(F.parseCode('Join my Ski Tracker group "Snowshoe crew" with code ' + F.showCode(c) + ' — get the app at https://github.com/x'), c);
    assert.equal(F.parseCode(c.match(/.{4}/g).join(' ')), c);
  }
  assert.equal(seen.size, 500);
  assert.equal(F.showCode('ABCDEFGHJKLMNPQR'), 'SKI-ABCD-EFGH-JKLM-NPQR');
  assert.equal(F.parseCode('SKI-ABCD-EFGH-JKLM-NPQ'), null, 'too short');
  assert.equal(F.parseCode('SKI-ABCD-EFGH-JKLM-NPQO'), null, 'O is not a code letter');
  assert.equal(F.parseCode(''), null);
  assert.equal(F.parseCode(null), null);
});

test('distances and directions between two skiers', () => {
  // About 1 km north, then 1 km east, at 44 degrees north.
  const d = F.distance(44.0, -110.7, 44.009, -110.7);
  assert.ok(Math.abs(d - 1000.8) < 2, String(d));
  assert.equal(F.compass(F.bearing(44.0, -110.7, 44.009, -110.7)), 'N');
  assert.equal(F.compass(F.bearing(44.0, -110.7, 44.0, -110.6875)), 'E');
  assert.equal(F.compass(F.bearing(44.0, -110.7, 43.99, -110.71)), 'SW');
  assert.equal(F.distance(44, -110, 44, -110), 0);
});

test('ages, names, colours and initials', () => {
  const now = 10000000;
  assert.equal(F.ago(now - 10000, now), 'just now');
  assert.equal(F.ago(now - 4 * 60000, now), '4 min ago');
  assert.equal(F.ago(now - 2 * 3600000, now), '2 h ago');
  assert.equal(F.ago(now - 86400000, now), '1 day ago');
  assert.equal(F.cleanName('  Ryan   S  '), 'Ryan S');
  assert.equal(F.cleanName('x'.repeat(50)).length, 30);
  assert.equal(F.initials('Ryan Simmons'), 'RS');
  assert.equal(F.initials('alex'), 'A');
  assert.equal(F.initials(''), '?');
  assert.equal(F.colourFor('abc'), F.colourFor('abc'));
  assert.ok(F.COLOURS.includes(F.colourFor('someone')));
});

test('streaming events keep a local copy of the database in step', () => {
  let t = F.applyEvent(null, 'put', '/', { a: { name: 'A' }, b: { name: 'B' } });
  assert.deepEqual(t, { a: { name: 'A' }, b: { name: 'B' } });
  t = F.applyEvent(t, 'put', '/c', { name: 'C' });
  assert.equal(t.c.name, 'C');
  t = F.applyEvent(t, 'put', '/a', null);
  assert.equal(t.a, undefined);
  t = F.applyEvent(t, 'patch', '/b', { lat: 44, lon: -110 });
  assert.deepEqual(t.b, { name: 'B', lat: 44, lon: -110 });
  t = F.applyEvent(t, 'put', '/d/e/f', 1);
  assert.equal(t.d.e.f, 1);
  t = F.applyEvent(t, 'put', '/x/y', null);
  assert.equal(t.x, undefined, 'removing a missing path changes nothing');
  t = F.applyEvent(t, 'put', '/', null);
  assert.equal(t, null);
  t = F.applyEvent(null, 'patch', '/', { m1: { text: 'hi', t: 2 } });
  assert.deepEqual(t, { m1: { text: 'hi', t: 2 } });
  assert.equal(F.applyEvent(t, 'keep-alive', '/', null), t);
});

test('messages come out oldest first, and malformed ones are skipped', () => {
  const list = F.messageList({
    m2: { from: 'u2', name: 'B', text: 'second', t: 20 },
    m1: { from: 'u1', name: 'A', text: 'first', t: 10 },
    bad: { from: 'u1', text: 5, t: 30 },
    worse: 'x'
  });
  assert.deepEqual(list.map(m => m.text), ['first', 'second']);
  assert.equal(list[0].id, 'm1');
  assert.deepEqual(F.messageList(null), []);
});
