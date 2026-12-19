/**
 * Tests for the analysis engine. Run with:  node --test tests/*.test.js
 *
 * Everything here uses synthetic data with known answers (see sim.js), so the
 * suite needs no private GPS tracks. To also check against a real Ski Tracks
 * export, point SKI_TRACKER_SKIZ at a .skiz file; that test is skipped when
 * the variable is unset.
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const www = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www');
const E = require(path.join(www, 'engine.js'));
const F = require(path.join(www, 'formats.js'));
const S = require('./sim.js');

/** Assert |actual - expected| / expected <= tol. */
function near(actual, expected, tol, label) {
  const rel = Math.abs(actual - expected) / Math.abs(expected);
  assert.ok(rel <= tol, `${label}: got ${actual.toFixed(2)}, expected ${expected.toFixed(2)} within ${(tol * 100).toFixed(1)}% (off by ${(rel * 100).toFixed(2)}%)`);
}

test('haversine: one degree of latitude is about 111.2 km', () => {
  near(E.haversine(44, -110, 45, -110), 111195, 0.001, 'distance');
  assert.equal(E.haversine(44, -110, 44, -110), 0);
});

test('turning points: a triangle wave yields its peaks and valleys', () => {
  const fx = [];
  for (let i = 0; i <= 400; i++) fx.push({ t: i, sa: 100 * Math.abs(((i / 100) % 2) - 1) }); // 100,0,100,0,100
  const tp = E._turningPoints(fx, 15);
  assert.deepEqual(tp.points, [0, 100, 200, 300, 400]);
});

test('turning points: bumps smaller than the threshold are absorbed', () => {
  const fx = [];
  for (let i = 0; i <= 200; i++) fx.push({ t: i, sa: 200 - i + (i > 90 && i < 100 ? 10 : 0) }); // descent with a 10 m bump
  assert.deepEqual(E._turningPoints(fx, 15).points, [0, 200]);
});

test('clean synthetic day: runs, lifts and totals are recovered', () => {
  for (const seed of [1, 2, 3]) {
    const d = S.syntheticDay({ seed });
    const T = E.analyze(d.fixes).totals;
    assert.equal(T.runs, d.truth.runs, `runs (seed ${seed})`);
    assert.equal(T.lifts, d.truth.lifts, `lifts (seed ${seed})`);
    near(T.skiVertical, d.truth.skiVertical, 0.005, 'ski vertical');
    near(T.liftVertical, d.truth.liftVertical, 0.005, 'lift vertical');
    near(T.skiDistance, d.truth.skiDistance, 0.01, 'ski distance');
    near(T.maxSpeed, d.truth.maxSpeed, 0.01, 'max speed');
  }
});

test('phone-like GPS noise without a barometer: counts hold, vertical within 3%', () => {
  for (const seed of [1, 2, 3]) {
    const d = S.syntheticDay({ seed });
    const res = E.analyze(S.degrade(d.fixes, { seed: 11, altSigma: 5 }));
    const T = res.totals;
    assert.equal(T.altSource, 'gps');
    assert.equal(T.runs, d.truth.runs, `runs (seed ${seed})`);
    assert.equal(T.lifts, d.truth.lifts, `lifts (seed ${seed})`);
    near(T.skiVertical, d.truth.skiVertical, 0.03, 'ski vertical');
    near(T.skiDistance, d.truth.skiDistance, 0.02, 'ski distance');
    near(T.maxSpeed, d.truth.maxSpeed, 0.05, 'max speed');
  }
});

test('with a barometer: vertical within 0.5% even under heavy GPS altitude noise', () => {
  for (const seed of [1, 2, 3]) {
    const d = S.syntheticDay({ seed });
    const T = E.analyze(S.degrade(d.fixes, { seed: 11, altSigma: 12, baro: true })).totals;
    assert.equal(T.altSource, 'baro');
    assert.equal(T.runs, d.truth.runs, `runs (seed ${seed})`);
    assert.equal(T.lifts, d.truth.lifts, `lifts (seed ${seed})`);
    near(T.skiVertical, d.truth.skiVertical, 0.005, 'ski vertical');
    near(T.liftVertical, d.truth.liftVertical, 0.005, 'lift vertical');
  }
});

test('barometer altitude is levelled to GPS, not left at the pressure-altitude offset', () => {
  const d = S.syntheticDay({ seed: 2 });
  const T = E.analyze(S.degrade(d.fixes, { seed: 5, altSigma: 5, baro: true })).totals;
  assert.ok(Math.abs(T.minAlt - 1000) < 6, `base altitude ${T.minAlt}`);
  assert.ok(Math.abs(T.maxAlt - 1400) < 6, `top altitude ${T.maxAlt}`);
});

test('a barometer that does not follow altitude is ignored in favour of GPS', () => {
  const d = S.syntheticDay({ seed: 1 });
  const noisy = S.degrade(d.fixes, { seed: 11, altSigma: 5, baro: true });
  // Stuck sensor: the same reading all day.
  const stuck = noisy.map(f => Object.assign({}, f, { pres: 1013.25 }));
  let T = E.analyze(stuck).totals;
  assert.equal(T.altSource, 'gps');
  assert.equal(T.runs, d.truth.runs);
  near(T.skiVertical, d.truth.skiVertical, 0.03, 'ski vertical');
  // Sealed case: pressure responds to only a fraction of the height change.
  const mean = noisy.reduce((a, f) => a + f.pres, 0) / noisy.length;
  const damped = noisy.map(f => Object.assign({}, f, { pres: mean + (f.pres - mean) * 0.2 }));
  T = E.analyze(damped).totals;
  assert.equal(T.altSource, 'gps');
  assert.equal(T.runs, d.truth.runs);
});

test('the drive home is not counted as skiing', () => {
  for (const seed of [1, 2, 3]) {
    const d = S.syntheticDay({ seed });
    const fixes = S.appendDrive(d.fixes.map(f => Object.assign({}, f)), { seed: seed + 20 });
    for (const noisy of [false, true]) {
      const input = noisy ? S.degrade(fixes, { seed: 11, altSigma: 5 }) : fixes;
      const T = E.analyze(input).totals;
      assert.equal(T.runs, d.truth.runs, `runs (seed ${seed}, noisy ${noisy})`);
      assert.equal(T.lifts, d.truth.lifts, `lifts (seed ${seed}, noisy ${noisy})`);
      assert.ok(T.drives >= 1, `drives (seed ${seed}, noisy ${noisy})`);
      near(T.skiVertical, d.truth.skiVertical, noisy ? 0.03 : 0.005, 'ski vertical');
      near(T.maxSpeed, d.truth.maxSpeed, noisy ? 0.05 : 0.01, 'max speed');
    }
  }
});

test('a drive up the mountain road before skiing is not counted as a lift', () => {
  const d = S.syntheticDay({ seed: 2 });
  const start = d.fixes[0];
  const before = [{ t: start.t - 3000, lat: start.lat + 0.05, lon: start.lon, alt: start.alt - 500, spd: 0, hacc: 4, vacc: 3 }];
  S.appendDrive(before, { seed: 4, uphill: true, drop: 500, highwayMinutes: 0 });
  const shift = start.t - 1 - before[before.length - 1].t;
  const pre = before.map(f => Object.assign({}, f, { t: f.t + shift }));
  const T = E.analyze(S.degrade(pre.concat(d.fixes), { seed: 3, altSigma: 5 })).totals;
  assert.equal(T.lifts, d.truth.lifts);
  assert.equal(T.runs, d.truth.runs);
  near(T.liftVertical, d.truth.liftVertical, 0.03, 'lift vertical');
});

test('an hour standing still, indoors and out, produces no runs, lifts or distance', () => {
  const clean = [];
  for (let i = 0; i < 3600; i++) clean.push({ t: 1.7e9 + i, lat: 44.1, lon: -110.7, alt: 1200, spd: 0, inside: i > 1200 && i < 3000 });
  for (const baro of [false, true]) {
    const res = E.analyze(S.degrade(clean, { seed: 3, altSigma: 8, baro }));
    assert.equal(res.segments.length, 0, `segments (baro ${baro})`);
    assert.equal(res.totals.skiDistance, 0);
    assert.equal(res.totals.skiVertical, 0);
  }
});

test('a run ends where skiing ends, not at a noisy speed reading during lunch', () => {
  const d = S.syntheticDay({ seed: 1 });
  const res = E.analyze(S.degrade(d.fixes, { seed: 11, altSigma: 5 }));
  // Lap 5 is followed by a 40-minute indoor break. No run or lift should span it.
  for (const s of res.segments) assert.ok(s.elapsed < 20 * 60, `${s.type} ${s.number} lasted ${(s.elapsed / 60).toFixed(0)} min`);
});

test('a single bad speed reading does not set the top speed', () => {
  const d = S.syntheticDay({ seed: 1 });
  const fixes = d.fixes.map(f => Object.assign({}, f));
  const k = fixes.findIndex(f => f.spd > 10);
  fixes[k].spd += 25;
  const T = E.analyze(fixes).totals;
  assert.ok(T.maxSpeed <= d.truth.maxSpeed + E.DEFAULTS.spikeDelta + 0.01, `max speed ${T.maxSpeed} vs truth ${d.truth.maxSpeed}`);
});

test('live mode reports the leg in progress as open', () => {
  const d = S.syntheticDay({ seed: 1 });
  const full = E.analyze(d.fixes);
  const run3 = full.segments.filter(s => s.type === 'run')[2];
  const mid = Math.round((run3.i0 + run3.i1) / 2);
  const part = E.analyze(d.fixes.slice(0, mid), { live: true });
  const last = part.segments[part.segments.length - 1];
  assert.equal(last.type, 'run');
  assert.equal(last.open, true);
  assert.equal(part.totals.runs, 3);
  // Without live, the same leg is still counted (it is already big enough), just not flagged.
  assert.equal(E.analyze(d.fixes.slice(0, mid)).segments.slice(-1)[0].open, false);
});

test('degenerate input does not throw', () => {
  assert.equal(E.analyze([]).segments.length, 0);
  assert.equal(E.analyze(null).totals.fixes, 0);
  assert.equal(E.analyze([{ t: 1, lat: 44, lon: -110, alt: 100, spd: 0 }]).totals.fixes, 1);
  // Unsorted, duplicated and invalid fixes are tolerated.
  const junk = [{ t: 5, lat: 44, lon: -110 }, { t: 5, lat: 44, lon: -110 }, { t: 1, lat: 0, lon: 0 }, { t: NaN, lat: 1, lon: 1 }, null, { t: 2, lat: 44, lon: -110, hacc: 500 }];
  assert.equal(E.analyze(junk).totals.fixes, 1);
});

test('summaries are JSON-safe and series respects its point budget', () => {
  const d = S.syntheticDay({ seed: 1 });
  const res = E.analyze(d.fixes);
  const sum = JSON.parse(JSON.stringify(E.summarize(res)));
  assert.equal(sum.runs, 9);
  assert.equal(sum.drives, 0);
  assert.equal(sum.engine, E.ENGINE_VERSION);
  const ser = E.series(res, 500);
  assert.ok(ser.t.length <= 500 && ser.t.length > 400);
  near(Math.max(...ser.v), res.totals.maxSpeed, 0.2, 'series keeps speed peaks');
});

// ------------------------------------------------------------------ formats

test('CSV round trip, including the separate MSL column', () => {
  const fixes = [
    { t: 1700000000.25, lat: 44.1234567, lon: -110.7654321, alt: 2210.55, brg: 87.8, spd: 2.49, hacc: 3.8, vacc: 2.5, sacc: 0.3, pres: 853.21 },
    { t: 1700000001.25, lat: 44.12346, lon: -110.76541, alt: 2222.2, ell: 2210.45, brg: NaN, spd: 3.35, hacc: 3.8, vacc: 2.5, sacc: NaN, pres: NaN }
  ];
  const text = F.toCsv(fixes);
  assert.ok(text.startsWith('#skitracker v1 '));
  const back = F.parseCsv(text);
  assert.equal(back.length, 2);
  assert.equal(back[0].t, 1700000000.25);
  assert.equal(back[0].pres, 853.21);
  // The first fix has no sea-level value, so it is levelled by the gap seen on the second.
  assert.equal(back[0].ell, 2210.55);
  assert.ok(Math.abs(back[0].alt - (2210.55 + (2222.2 - 2210.45))) < 1e-9);
  assert.equal(back[1].alt, 2222.2);  // MSL wins as the working altitude
  assert.equal(back[1].ell, 2210.45); // receiver value is kept
  assert.ok(Number.isNaN(back[1].pres));
});

test('fixes without a sea-level altitude are levelled to the ones with it', () => {
  // 20 fixes on flat ground at 2000 m: the middle six lack the sea-level column,
  // so their altitude column holds the receiver's ellipsoid height, 31 m lower.
  const lines = ['#skitracker v1'];
  for (let i = 0; i < 20; i++) {
    const gap = i >= 7 && i < 13;
    lines.push([1700000000 + i, 44.1, -110.7, (1969).toFixed(2), '', 2, 4, 3, '', '', gap ? '' : (2000).toFixed(2)].join(','));
  }
  const fx = F.parseCsv(lines.join('\n'));
  assert.deepEqual(fx.map(f => f.alt), new Array(20).fill(2000));
  // A log with no sea-level column at all is left as it is.
  const raw = F.parseCsv('1,44,-110,1969,,2,4,3\n2,44,-110,1970,,2,4,3');
  assert.deepEqual(raw.map(f => f.alt), [1969, 1970]);
});

test('CSV parser skips comments, blank and truncated lines', () => {
  const text = '#header\n\n1,44,-110,100,0,1,5,5\ngarbage\n2,44,-110\n3,44.1,-110,101,,2';
  const fx = F.parseCsv(text);
  assert.deepEqual(fx.map(f => f.t), [1, 3]);
});

test('GPX round trip keeps time, position, elevation and speed', () => {
  const d = S.syntheticDay({ seed: 1, laps: 'A' });
  const gpx = F.toGpx({ name: 'Test <day> & more', note: 'Hill' }, d.fixes);
  const back = F.parseGpx(gpx);
  assert.equal(back.meta.name, 'Test <day> & more');
  assert.equal(back.meta.note, 'Hill');
  assert.equal(back.fixes.length, d.fixes.length);
  const i = 500;
  assert.equal(back.fixes[i].t, d.fixes[i].t);
  assert.ok(Math.abs(back.fixes[i].lat - d.fixes[i].lat) < 1e-6);
  assert.ok(Math.abs(back.fixes[i].alt - d.fixes[i].alt) < 0.01);
  assert.ok(Math.abs(back.fixes[i].spd - d.fixes[i].spd) < 0.01);
  assert.equal(E.analyze(back.fixes).totals.runs, 1);
});

test('KML export: one placemark per run and lift, clamped to the ground', () => {
  const d = S.syntheticDay({ seed: 1, laps: 'AB' });
  const res = E.analyze(d.fixes);
  const kml = F.toKml({ note: 'Test & Hill' }, res, {
    title: (s) => (s.type === 'run' ? 'Run ' : 'Lift ') + s.number + ' <x>',
    runColour: (s) => s.number === 2 ? '#000000' : null
  });
  assert.match(kml, /^<\?xml/);
  assert.match(kml, /<name>Test &amp; Hill<\/name>/);
  assert.equal((kml.match(/<Placemark>/g) || []).length, 4);
  assert.equal((kml.match(/<altitudeMode>clampToGround<\/altitudeMode>/g) || []).length, 4);
  assert.match(kml, /<name>Run 1 &lt;x&gt;<\/name>/);
  assert.match(kml, /<color>ffff7b2f<\/color>/); // #2f7bff as aabbggrr
  assert.match(kml, /<color>ff000000<\/color>/);
  const first = /<coordinates>([^<]+)<\/coordinates>/.exec(kml)[1].split(' ')[0].split(',').map(Number);
  assert.ok(Math.abs(first[1] - 44.1) < 0.1 && Math.abs(first[0] + 110.7) < 0.1);
});

test('GPX without speed: speed is derived from positions', () => {
  const d = S.syntheticDay({ seed: 1, laps: 'B' });
  const bare = d.fixes.map(f => ({ t: f.t, lat: f.lat, lon: f.lon, alt: f.alt }));
  const T = E.analyze(F.parseGpx(F.toGpx({}, bare)).fixes).totals;
  assert.equal(T.runs, 1);
  near(T.maxSpeed, d.truth.maxSpeed, 0.03, 'max speed');
});

/** Build a small ZIP in memory (enough of the format for the reader under test). */
function makeZip(entries) {
  const zlib = require('zlib');
  const crcTable = new Int32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; return c; });
  const crc32 = buf => { let c = -1; for (const b of buf) c = crcTable[(c ^ b) & 255] ^ (c >>> 8); return (c ^ -1) >>> 0; };
  const locals = [], central = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name), raw = Buffer.from(e.data);
    const body = e.store ? raw : zlib.deflateRawSync(raw);
    const h = Buffer.alloc(30);
    h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(e.store ? 0 : 8, 8);
    h.writeUInt32LE(crc32(raw), 14); h.writeUInt32LE(body.length, 18); h.writeUInt32LE(raw.length, 22); h.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(e.store ? 0 : 8, 10);
    c.writeUInt32LE(crc32(raw), 16); c.writeUInt32LE(body.length, 20); c.writeUInt32LE(raw.length, 24); c.writeUInt16LE(name.length, 28); c.writeUInt32LE(offset, 42);
    locals.push(h, name, body); central.push(c, name);
    offset += 30 + name.length + body.length;
  }
  const cd = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
  return new Uint8Array(Buffer.concat([...locals, cd, eocd]));
}

test('ZIP reader handles deflated, stored and empty entries', async () => {
  const big = 'line of text\n'.repeat(20000);
  const files = await F.unzip(makeZip([{ name: 'a.txt', data: big }, { name: 'b.txt', data: 'stored', store: true }, { name: 'empty.csv', data: '' }]));
  const dec = new TextDecoder();
  assert.equal(dec.decode(files['a.txt']), big);
  assert.equal(dec.decode(files['b.txt']), 'stored');
  assert.equal(files['empty.csv'].length, 0);
  await assert.rejects(F.unzip(new Uint8Array([1, 2, 3, 4])), /Not a ZIP/);
});

test('.skiz import: metadata, time zone and fixes', async () => {
  const d = S.syntheticDay({ seed: 1, laps: 'AB' });
  const nodes = d.fixes.map(f => [f.t.toFixed(3), f.lat.toFixed(6), f.lon.toFixed(6), f.alt.toFixed(2), '90.0', f.spd.toFixed(2), '3.79', '2.50'].join(',')).join('\n');
  const xml = '<?xml version="1.0" encoding="UTF-8"?>\n<track version="1.0" start="2023-11-14T09:00:00.000-07:00" tz="-07:00" name="Day 2 &amp; more" description="Test Hill" activity="skiing" device="x">\n<metrics></metrics></track>';
  const zip = makeZip([{ name: 'Track.xml', data: xml }, { name: 'Nodes.csv', data: nodes }, { name: 'Segment.csv', data: '4\n' }, { name: 'Photos.csv', data: '' }]);
  const day = await F.parseSkiz(zip);
  assert.equal(day.meta.name, 'Day 2 & more');
  assert.equal(day.meta.note, 'Test Hill');
  assert.equal(day.meta.tzOffsetMin, -420);
  assert.equal(day.fixes.length, d.fixes.length);
  assert.equal(E.analyze(day.fixes, { filtered: true }).totals.runs, 2);
  // parseAny recognises the same bytes as a ZIP, and GPX / CSV by content.
  assert.equal((await F.parseAny('whatever.bin', zip.buffer)).meta.source, 'skiz');
  const enc = s => new TextEncoder().encode(s).buffer;
  assert.equal((await F.parseAny('x.gpx', enc(F.toGpx({}, d.fixes.slice(0, 50))))).meta.source, 'gpx');
  assert.equal((await F.parseAny('x.csv', enc(F.toCsv(d.fixes.slice(0, 50))))).fixes.length, 50);
  await assert.rejects(F.parseAny('x.txt', enc('nothing useful')), /Unrecognised/);
});

test('real Ski Tracks export matches its own run and lift table', { skip: !process.env.SKI_TRACKER_SKIZ }, async () => {
  const buf = fs.readFileSync(process.env.SKI_TRACKER_SKIZ);
  const day = await F.parseSkiz(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  const ref = day.segmentCsv.split('\n').map(l => l.split(',')).filter(c => c.length >= 22)
    .map(c => ({ type: c[7] === 'ski_run' ? 'run' : 'lift', vertical: Math.abs(+c[14]), distance: +c[13], maxSpeed: +c[15] }))
    .filter(s => s.vertical >= 15);
  const T = E.analyze(day.fixes, { filtered: true }).totals;
  const refRuns = ref.filter(s => s.type === 'run'), refLifts = ref.filter(s => s.type === 'lift');
  assert.equal(T.runs, refRuns.length);
  assert.equal(T.lifts, refLifts.length);
  near(T.skiVertical, refRuns.reduce((a, s) => a + s.vertical, 0), 0.01, 'ski vertical');
  near(T.skiDistance, refRuns.reduce((a, s) => a + s.distance, 0), 0.02, 'ski distance');
  near(T.maxSpeed, Math.max(...refRuns.map(s => s.maxSpeed)), 0.01, 'max speed');
});
