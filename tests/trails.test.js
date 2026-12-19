/**
 * Tests for trail matching (trails.js). Run with:  node --test tests/*.test.js
 *
 * Trails are built from the synthetic day's own run lines, so the right
 * answer is known: each run follows the trail laid along it, and decoy
 * trails sit beside and across it.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const www = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www');
const E = require(path.join(www, 'engine.js'));
const T = require(path.join(www, 'trails.js'));
const S = require('./sim.js');

const M_LAT = 110540;

/** Shift a list of [lat, lon] sideways by `metres` (east), as a mapped centre line would differ from a skier's line. */
function shiftEast(coords, metres) {
  return coords.map(([lat, lon]) => [lat, lon + metres / (111320 * Math.cos(lat * Math.PI / 180))]);
}

/** The line of each run in a clean synthetic day, as [lat, lon] lists, thinned to every 5th fix. */
function runLines(day) {
  const res = E.analyze(day.fixes);
  return res.segments.filter(s => s.type === 'run').map(s => {
    const out = [];
    for (let i = s.a0; i <= s.a1; i += 5) out.push([res.fixes[i].lat, res.fixes[i].lon]);
    out.push([res.fixes[s.a1].lat, res.fixes[s.a1].lon]);
    return out;
  });
}

test('parseOverpass reads ways, inherits names and ratings from route relations, and finds areas', () => {
  const json = {
    elements: [
      { type: 'way', id: 1, tags: { 'piste:type': 'downhill', 'piste:difficulty': 'advanced', name: 'Steep One' },
        geometry: [{ lat: 44.1, lon: -110.7 }, { lat: 44.101, lon: -110.7 }] },
      { type: 'way', id: 2, tags: { 'piste:type': 'downhill' },
        geometry: [{ lat: 44.101, lon: -110.7 }, { lat: 44.102, lon: -110.701 }] },
      { type: 'way', id: 3, tags: { 'piste:type': 'downhill', 'piste:difficulty': 'novice', area: 'yes', name: 'Bunny' },
        geometry: [{ lat: 44.2, lon: -110.7 }, { lat: 44.2, lon: -110.699 }, { lat: 44.201, lon: -110.699 }, { lat: 44.2, lon: -110.7 }] },
      { type: 'relation', id: 9, tags: { 'piste:type': 'downhill', 'piste:difficulty': 'intermediate', name: 'Long Blue', type: 'route' },
        members: [
          { type: 'way', ref: 2, role: '', geometry: [{ lat: 44.101, lon: -110.7 }, { lat: 44.102, lon: -110.701 }] },
          { type: 'way', ref: 4, role: '', geometry: [{ lat: 44.102, lon: -110.701 }, { lat: 44.103, lon: -110.702 }] }
        ] }
    ]
  };
  const trails = T.parseOverpass(json);
  const byId = Object.fromEntries(trails.map(t => [t.id, t]));
  assert.equal(trails.length, 4);
  assert.deepEqual([byId.w1.name, byId.w1.level], ['Steep One', 'black']);
  assert.deepEqual([byId.w2.name, byId.w2.level], ['Long Blue', 'blue']);  // inherited from the relation
  assert.deepEqual([byId.w4.name, byId.w4.level], ['Long Blue', 'blue']);  // member-only way
  assert.equal(byId.w3.area, true);
  assert.equal(byId.w3.level, 'green');
  assert.equal(T.parseOverpass(null).length, 0);
});

test('overpass query covers ways and relations in the day\'s box', () => {
  const d = S.syntheticDay({ seed: 1 });
  const res = E.analyze(d.fixes);
  const b = T.bboxOfRuns(res);
  assert.ok(b.s < b.n && b.w < b.e);
  const q = T.overpassQuery(b);
  assert.match(q, /way\["piste:type"="downhill"\]\(/);
  assert.match(q, /relation\["piste:type"="downhill"\]\(/);
  assert.match(T.overpassUrl(b), /^https:\/\/overpass-api\.de\/api\/interpreter\?data=/);
});

test('runs are matched to the trail they followed, ignoring a decoy trail alongside', () => {
  const day = S.syntheticDay({ seed: 1 });
  const lines = runLines(day);
  // Lift A runs are blue, lift B runs are black. Each trail's mapped centre line
  // is 12 m off the skier's line; a green decoy runs 90 m to the side.
  const laps = 'AABBA.BBAB'.replace('.', '');
  const trails = [];
  lines.forEach((c, i) => {
    trails.push({ id: 't' + i, name: (laps[i] === 'A' ? 'Blue ' : 'Black ') + i, level: laps[i] === 'A' ? 'blue' : 'black', area: false, c: shiftEast(c, 12) });
    trails.push({ id: 'd' + i, name: 'Decoy ' + i, level: 'green', area: false, c: shiftEast(c, 90) });
  });
  const res = E.analyze(S.degrade(day.fixes, { seed: 11, altSigma: 5 }));
  const m = T.matchRuns(res, trails);
  const runs = res.segments.map((s, k) => [s, k]).filter(([s]) => s.type === 'run');
  assert.equal(runs.length, 9);
  runs.forEach(([s, k], n) => {
    assert.equal(m[k].level, laps[n] === 'A' ? 'blue' : 'black', `run ${n + 1}`);
    assert.ok(m[k].matched > 0.9, `run ${n + 1} matched ${m[k].matched}`);
    assert.match(m[k].name, laps[n] === 'A' ? /^Blue/ : /^Black/);
  });
  const t = T.tally(res, m);
  assert.equal(t.blue.runs, 4);
  assert.equal(t.black.runs, 5);
  assert.equal(t.green.runs, 0);
  assert.equal(t.none.runs, 0);
});

test('a run is rated by its hardest substantial trail, not by a brief crossing', () => {
  const day = S.syntheticDay({ seed: 2, laps: 'BB' });
  const [first, second] = runLines(day);
  const half = Math.floor(first.length / 2);
  const tenth = Math.floor(second.length * 0.9);
  const trails = [
    // Run 1: blue for its first half, black for its second.
    { id: 'a', name: 'Upper Blue', level: 'blue', area: false, c: shiftEast(first.slice(0, half + 1), 8) },
    { id: 'b', name: 'Lower Black', level: 'black', area: false, c: shiftEast(first.slice(half), 8) },
    // Run 2: blue except for a short black stretch near the bottom (well under 25% and 400 m).
    { id: 'c', name: 'Cruiser', level: 'blue', area: false, c: shiftEast(second.slice(0, tenth + 1), 8) },
    { id: 'd', name: 'Short Pitch', level: 'black', area: false, c: shiftEast(second.slice(tenth, tenth + 4), 8) },
    { id: 'e', name: 'Cruiser', level: 'blue', area: false, c: shiftEast(second.slice(tenth + 3), 8) }
  ];
  const res = E.analyze(day.fixes);
  const m = T.matchRuns(res, trails);
  const runs = res.segments.map((s, k) => k).filter(k => res.segments[k].type === 'run');
  assert.equal(m[runs[0]].level, 'black');
  assert.equal(m[runs[1]].level, 'blue');
  assert.equal(m[runs[1]].name, 'Cruiser');
});

test('a run off every mapped trail, or with no trail data, is "none"', () => {
  const day = S.syntheticDay({ seed: 3, laps: 'AB' });
  const res = E.analyze(day.fixes);
  const far = runLines(day).map((c, i) => ({ id: 'f' + i, name: 'Far ' + i, level: 'blue', area: false, c: shiftEast(c, 400) }));
  const m1 = T.matchRuns(res, far);
  const m2 = T.matchRuns(res, []);
  for (const m of [m1, m2]) {
    const t = T.tally(res, m);
    assert.equal(t.none.runs, 2);
    assert.equal(t.blue.runs, 0);
  }
});

test('a run inside a trail mapped as an area matches it', () => {
  const day = S.syntheticDay({ seed: 1, laps: 'A' });
  const res = E.analyze(day.fixes);
  let s = 90, w = 180, n = -90, e = -180;
  for (const f of res.fixes) { s = Math.min(s, f.lat); n = Math.max(n, f.lat); w = Math.min(w, f.lon); e = Math.max(e, f.lon); }
  const pad = 0.002;
  const ring = [[s - pad, w - pad], [s - pad, e + pad], [n + pad, e + pad], [n + pad, w - pad], [s - pad, w - pad]];
  const m = T.matchRuns(res, [{ id: 'bowl', name: 'Big Bowl', level: 'double', area: true, c: ring }]);
  const k = res.segments.findIndex(x => x.type === 'run');
  assert.equal(m[k].level, 'double');
  assert.equal(m[k].name, 'Big Bowl');
});

test('season tallies add up day tallies', () => {
  const a = { green: { runs: 2, vertical: 300, distance: 2000 }, blue: { runs: 1, vertical: 200, distance: 900 } };
  const b = { blue: { runs: 3, vertical: 500, distance: 3000 }, none: { runs: 1, vertical: 50, distance: 200 } };
  const sum = T.addTally(T.addTally({}, a), b);
  assert.deepEqual(sum.blue, { runs: 4, vertical: 700, distance: 3900 });
  assert.equal(sum.green.runs, 2);
  assert.equal(sum.none.runs, 1);
  assert.equal(sum.double.runs, 0);
});
