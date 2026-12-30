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

/** One clean run, its line (every 5th fix), and the analysed day. */
function oneRun(seed) {
  const day = S.syntheticDay({ seed, laps: 'A' });
  const res = E.analyze(day.fixes);
  const k = res.segments.findIndex(x => x.type === 'run');
  return { res, k, line: runLines(day)[0] };
}

/** Length (m) of a [lat, lon] polyline. */
function lengthOf(c) {
  let d = 0;
  for (let i = 1; i < c.length; i++) {
    const dy = (c[i][0] - c[i - 1][0]) * M_LAT, dx = (c[i][1] - c[i - 1][1]) * 111320 * Math.cos(c[i][0] * Math.PI / 180);
    d += Math.hypot(dx, dy);
  }
  return d;
}

test('a run\'s route lists its trails in order, with the stretch it skied off every trail', () => {
  const { res, k, line } = oneRun(4);
  const a = Math.floor(line.length * 0.35), b = Math.floor(line.length * 0.65);
  const gap = lengthOf(line.slice(a, b + 1));
  assert.ok(gap > 250, `gap ${gap}`);
  const trails = [
    { id: 'u', name: 'Upper', level: 'blue', area: false, c: shiftEast(line.slice(0, a + 1), 8) },
    { id: 'l', name: 'Lower', level: 'black', area: false, c: shiftEast(line.slice(b), 8) }
  ];
  const m = T.matchRuns(res, trails)[k];
  assert.deepEqual(m.route.map(r => r.off ? 'off' : r.name), ['Upper', 'off', 'Lower']);
  // The ends of the gap are within reach of the trails, so a little less than the gap is off-piste.
  assert.ok(m.off > gap * 0.6 && m.off < gap * 1.05, `off ${m.off} of a ${gap} m gap`);
  assert.equal(m.offRanges.length, 1);
  const [i0, i1] = m.offRanges[0];
  const seg = res.segments[k];
  assert.ok(i0 > seg.a0 && i1 < seg.a1 && i0 < i1);
  assert.equal(m.known, true);
  const t = T.tally(res, { [k]: m });
  assert.equal(t.off.runs, 1);
  assert.ok(Math.abs(t.off.distance - m.off) < 1e-6);
  // Shorter than the threshold, the same stretch is GPS wander, counted as the trail before it.
  const m2 = T.matchRuns(res, trails, { minOffMetres: gap * 2 })[k];
  assert.deepEqual(m2.route.map(r => r.off ? 'off' : r.name), ['Upper', 'Lower']);
  assert.equal(m2.off, 0);
  assert.equal(m2.offRanges.length, 0);
});

test('off-trail stretches at the very start or end of a run need to be longer to count', () => {
  const { res, k, line } = oneRun(5);
  const a = Math.floor(line.length * 0.2);
  // No trail mapped for the first fifth of the run (as at a lift's top station).
  const trails = [{ id: 'r', name: 'Rest', level: 'blue', area: false, c: shiftEast(line.slice(a), 8) }];
  const x = T.matchRuns(res, trails, { minOffMetres: 1, minOffEdgeMetres: 1 })[k].off;
  assert.ok(x > 30, `off at the start ${x}`);
  assert.equal(T.matchRuns(res, trails, { minOffMetres: 1, minOffEdgeMetres: x + 1 })[k].off, 0);
  assert.ok(Math.abs(T.matchRuns(res, trails, { minOffMetres: x + 1, minOffEdgeMetres: 1 })[k].off - x) < 1e-6);
  const r = T.matchRuns(res, trails, { minOffMetres: 1, minOffEdgeMetres: x + 1 })[k].route;
  assert.deepEqual(r.map(p => p.name), ['Rest']);
});

test('a short trail crossing is folded into the route; unnamed trails keep their level', () => {
  const { res, k, line } = oneRun(6);
  const a = Math.floor(line.length * 0.5);
  const trails = [
    { id: 'p', name: 'Main', level: 'blue', area: false, c: shiftEast(line.slice(0, a + 1), 8) },
    { id: 'x', name: 'Crossing', level: 'black', area: false, c: shiftEast(line.slice(a, a + 2), 2) },
    { id: 'q', name: '', level: 'green', area: false, c: shiftEast(line.slice(a + 1), 8) }
  ];
  const m = T.matchRuns(res, trails, { stickiness: 0, minRouteMetres: lengthOf(line.slice(a, a + 2)) + 20 })[k];
  assert.deepEqual(m.route.map(r => [r.name, r.level]), [['Main', 'blue'], ['', 'green']]);
  assert.equal(m.off, 0);
});

test('without trail data nothing is said about off-piste', () => {
  const { res, k } = oneRun(4);
  const m = T.matchRuns(res, [])[k];
  assert.equal(m.known, false);
  assert.equal(m.off, 0);
  assert.deepEqual(m.route, []);
  assert.equal(T.tally(res, { [k]: m }).off.runs, 0);
});

test('season tallies add up off-piste skiing', () => {
  const a = { off: { runs: 2, distance: 300 } }, b = { off: { runs: 1, distance: 120 } };
  const sum = T.addTally(T.addTally(T.addTally({}, a), b), { blue: { runs: 1, vertical: 1, distance: 1 } });
  assert.deepEqual(sum.off, { runs: 3, distance: 420 });
});

test('lifts in the trail answer are read separately and named after the lift they followed', () => {
  const day = S.syntheticDay({ seed: 7, laps: 'AB' });
  const res = E.analyze(day.fixes);
  const liftKs = res.segments.map((s, k) => s.type === 'lift' ? k : -1).filter(k => k >= 0);
  assert.ok(liftKs.length >= 2);
  // Each lift's line drawn from its own fixes (every 10th), 10 m to one side, plus a decoy far away.
  const lineOf = k => {
    const s = res.segments[k], c = [];
    for (let i = s.a0; i <= s.a1; i += 10) c.push([res.fixes[i].lat, res.fixes[i].lon]);
    return shiftEast(c, 10);
  };
  const geometry = c => c.map(p => ({ lat: p[0], lon: p[1] }));
  const json = { elements: [
    { type: 'way', id: 1, tags: { aerialway: 'chair_lift', name: 'Ballhooter' }, geometry: geometry(lineOf(liftKs[0])) },
    { type: 'way', id: 2, tags: { aerialway: 'gondola', name: 'Skyline' }, geometry: geometry(lineOf(liftKs[1])) },
    { type: 'way', id: 3, tags: { aerialway: 'chair_lift', name: 'Decoy' }, geometry: geometry(shiftEast(lineOf(liftKs[0]), 900)) },
    { type: 'way', id: 4, tags: { aerialway: 'station' }, geometry: geometry(lineOf(liftKs[0])) },
    { type: 'way', id: 5, tags: { 'piste:type': 'downhill', 'piste:difficulty': 'easy', name: 'Run' }, geometry: geometry(lineOf(liftKs[0])) }
  ] };
  const lifts = T.parseLifts(json);
  assert.deepEqual(lifts.map(l => l.name).sort(), ['Ballhooter', 'Decoy', 'Skyline']);
  assert.deepEqual(T.parseOverpass(json).map(t => t.name), ['Run'], 'lifts are not trails');
  const named = T.matchLifts(res, lifts);
  assert.equal(named[liftKs[0]].name, 'Ballhooter');
  assert.equal(named[liftKs[1]].name, 'Skyline');
  assert.equal(named[liftKs[0]].kind, 'chair_lift');
  assert.deepEqual(T.matchLifts(res, []), {});
  assert.ok(/aerialway/.test(T.overpassQuery({ s: 1, w: 2, n: 3, e: 4 })));
});

test('trail statistics count each run once and keep the top speed and the last time on each trail', () => {
  const { res, k, line } = oneRun(4);
  const a = Math.floor(line.length * 0.5);
  const trails = [
    { id: 'u', name: 'Upper', level: 'blue', area: false, c: shiftEast(line.slice(0, a + 1), 8) },
    { id: 'l', name: 'Lower', level: 'black', area: false, c: shiftEast(line.slice(a), 8) }
  ];
  const m = T.matchRuns(res, trails);
  // The same run counted under a second key stands in for a second lap of the same trails.
  const seg = res.segments[k];
  const res2 = Object.assign({}, res, { segments: res.segments.concat([Object.assign({}, seg, { number: 99 })]) });
  const k2 = res2.segments.length - 1;
  const stats = T.trailStats(res2, Object.assign({}, m, { [k2]: m[k] }));
  const by = Object.fromEntries(stats.map(e => [e.name, e]));
  assert.deepEqual(Object.keys(by).sort(), ['Lower', 'Upper']);
  assert.equal(by.Upper.times, 2);
  assert.deepEqual(by.Upper.runs, [k, k2]);
  assert.equal(by.Lower.level, 'black');
  const route = m[k].route;
  const upper = route.find(r => r.name === 'Upper');
  let vmax = 0;
  for (let i = upper.i0; i <= upper.i1; i++) vmax = Math.max(vmax, res.fixes[i].v);
  assert.ok(Math.abs(by.Upper.topSpeed - vmax) < 1e-9);
  assert.equal(by.Upper.last, res.fixes[upper.i0].t);
  assert.ok(by.Lower.first > by.Upper.first);
  assert.ok(by.Upper.metres > 0);
  assert.deepEqual(T.trailStats(res, {}), []);
});

// ------------------------------------------------------------------ where is a point?

/** [lat, lon] a given number of metres north and east of a reference point. */
function at(north, east) {
  const lat0 = 38.41, lon0 = -79.99;
  return [lat0 + north / M_LAT, lon0 + east / (111320 * Math.cos(lat0 * Math.PI / 180))];
}

test('a point is named by the trail it is on, or the lift it is on or beside', () => {
  // A trail running north to south, a lift crossing it at its middle and
  // running on to the east, and an unnamed trail 15 m west of the named one.
  const trails = [
    { id: 't1', name: 'Ballhooter', level: 'blue', area: false, c: [at(600, 0), at(300, 0), at(0, 0)] },
    { id: 't2', name: '', level: 'green', area: false, c: [at(600, -15), at(0, -15)] },
    { id: 't3', name: 'The Bowl', level: 'black', area: true, c: [at(900, 300), at(900, 500), at(700, 500), at(700, 300), at(900, 300)] }
  ];
  const lifts = [{ id: 'l1', name: 'Powder Monkey', kind: 'chair_lift', c: [at(300, -200), at(300, 400)] }];
  const where = T.locator(trails, lifts);

  // On the trail, well away from the lift.
  let w = where(...at(500, 5), null);
  assert.equal(w.kind, 'trail');
  assert.equal(w.name, 'Ballhooter');
  assert.equal(w.level, 'blue');
  // The named trail is preferred to an unnamed one that is a little nearer.
  w = where(...at(500, -9), null);
  assert.equal(w.name, 'Ballhooter');
  // Where the lift crosses the trail, movement decides: going up is the lift, going down the trail.
  w = where(...at(300, 3), 1.2);
  assert.deepEqual([w.kind, w.name, w.riding], ['lift', 'Powder Monkey', true]);
  w = where(...at(300, 3), -2.5);
  assert.deepEqual([w.kind, w.name], ['trail', 'Ballhooter']);
  // Standing still there, the nearer one is named, and a lift is not called a ride.
  w = where(...at(301, 20), 0);
  assert.deepEqual([w.kind, w.riding], ['lift', false]);
  // Along the lift, away from every trail, with no movement known.
  w = where(...at(300, 250), null);
  assert.deepEqual([w.kind, w.name, w.riding], ['lift', 'Powder Monkey', false]);
  // Inside a trail mapped as an area, far from its edges.
  w = where(...at(800, 400), -3);
  assert.deepEqual([w.kind, w.name, w.metres], ['trail', 'The Bowl', 0]);
  // Nowhere near anything.
  assert.equal(where(...at(-500, 900), null), null);
  assert.equal(where(NaN, 0, null), null);
  // No map at all.
  assert.equal(T.locator([], [])(38.41, -79.99, null), null);
  // The lists handed in are left as they were (a day's matcher may share them).
  assert.equal(Object.keys(trails[0]).join(), 'id,name,level,area,c');
});

test('a lift is called a lift only when its name does not already say so', () => {
  assert.equal(T.liftLabel('Ballhooter'), 'Ballhooter lift');
  assert.equal(T.liftLabel('Soaring Eagle Express'), 'Soaring Eagle Express');
  assert.equal(T.liftLabel('Powderidge Lift'), 'Powderidge Lift');
  assert.equal(T.liftLabel('Summit Gondola'), 'Summit Gondola');
  assert.equal(T.liftLabel(''), '');
});
