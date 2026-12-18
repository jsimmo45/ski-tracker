#!/usr/bin/env node
/**
 * Compare this app's analysis of a Ski Tracks .skiz export with the numbers
 * Ski Tracks itself stored in the same file (Segment.csv and Track.xml).
 *
 * Usage:
 *   node tools/compare_skiz.js --skiz path/to/Day.skiz [--min-vertical 15] [--json out.json]
 *
 * Ski Tracks labels every altitude wiggle as a run or lift, including a few
 * metres of walking around a lodge, so its segments are first filtered to
 * those with at least --min-vertical metres before matching. Each remaining
 * reference segment is matched to the engine segment of the same type with
 * the greatest time overlap.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const { parseArgs } = require('util');
const www = path.join(__dirname, '..', 'app', 'src', 'main', 'assets', 'www');
const Engine = require(path.join(www, 'engine.js'));
const Formats = require(path.join(www, 'formats.js'));

/** Parse Ski Tracks' Segment.csv into objects with SI fields. */
function parseSegments(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const c = line.split(',');
    if (c.length < 22) continue;
    out.push({
      tStart: +c[0], tEnd: +c[1], name: c[5], type: c[7] === 'ski_run' ? 'run' : 'lift',
      moving: +c[11], avgSpeed: +c[12], distance: +c[13], vertical: Math.abs(+c[14]),
      maxSpeed: +c[15], maxSlope: +c[17], minAlt: +c[18], maxAlt: +c[19]
    });
  }
  return out;
}

/** Pull one numeric <metric> out of Track.xml. */
function metric(xml, name) {
  const m = new RegExp('<' + name + '>([^<]+)</' + name + '>').exec(xml);
  return m ? +m[1] : NaN;
}

function pct(a, b) { return b ? ((a - b) / b * 100) : NaN; }
function pad(s, n) { s = String(s); return s.length >= n ? s : ' '.repeat(n - s.length) + s; }

async function main() {
  const { values } = parseArgs({
    options: {
      skiz: { type: 'string' },
      'min-vertical': { type: 'string', default: '15' },
      json: { type: 'string' },
      opts: { type: 'string' },
      help: { type: 'boolean', short: 'h' }
    }
  });
  if (values.help || !values.skiz) {
    console.log('usage: compare_skiz.js --skiz FILE.skiz [--min-vertical M] [--opts JSON] [--json OUT.json]');
    process.exit(values.help ? 0 : 2);
  }
  const minV = Number(values['min-vertical']);
  const buf = fs.readFileSync(values.skiz);
  const day = await Formats.parseSkiz(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
  const res = Engine.analyze(day.fixes, values.opts ? JSON.parse(values.opts) : undefined);
  const refAll = parseSegments(day.segmentCsv);
  const ref = refAll.filter(s => s.vertical >= minV);

  console.log(`track: ${day.meta.name} (${day.meta.note}), ${day.fixes.length} fixes`);
  console.log(`reference segments: ${refAll.length} total, ${ref.length} with >= ${minV} m vertical ` +
    `(${ref.filter(s => s.type === 'run').length} runs, ${ref.filter(s => s.type === 'lift').length} lifts)`);
  console.log(`engine segments:    ${res.segments.length} (${res.totals.runs} runs, ${res.totals.lifts} lifts)\n`);

  const used = new Set();
  const rows = [];
  console.log(pad('ref', 8), pad('type', 5), pad('vert', 14), pad('dist2d', 16), pad('dist3d', 9), pad('moving', 12), pad('vmax', 14), pad('slope', 12));
  for (const r of ref) {
    let best = -1, bestOv = 0;
    res.segments.forEach((s, k) => {
      if (s.type !== r.type || used.has(k)) return;
      const f = res.fixes;
      const ov = Math.min(r.tEnd, f[s.i1].t) - Math.max(r.tStart, f[s.i0].t);
      if (ov > bestOv) { bestOv = ov; best = k; }
    });
    if (best < 0) { console.log(pad(r.name, 8), pad(r.type, 5), ' UNMATCHED'); rows.push({ ref: r, eng: null }); continue; }
    used.add(best);
    const s = res.segments[best];
    rows.push({ ref: r, eng: s });
    const cell = (a, b, d) => pad(a.toFixed(d), 7) + '/' + pad(b.toFixed(d), 6);
    console.log(pad(r.name, 8), pad(r.type, 5), cell(s.vertical, r.vertical, 0), cell(s.distance, r.distance, 0),
      pad(s.distance3d.toFixed(0), 9), cell(s.moving, r.moving, 0), cell(s.maxSpeed, r.maxSpeed, 2), cell(s.maxSlope, r.maxSlope, 1));
  }
  const extra = res.segments.filter((s, k) => !used.has(k));
  console.log(`\nengine segments with no reference match: ${extra.length}`);
  for (const s of extra) console.log('  ', s.type, new Date(s.tStart * 1000).toISOString(), 'vert', s.vertical.toFixed(0), 'dist', s.distance.toFixed(0));

  const sum = (arr, f) => arr.reduce((a, x) => a + f(x), 0);
  const runs = rows.filter(x => x.eng && x.ref.type === 'run');
  const lifts = rows.filter(x => x.eng && x.ref.type === 'lift');
  const T = res.totals;
  const refRunV = sum(ref.filter(s => s.type === 'run'), s => s.vertical);
  const refLiftV = sum(ref.filter(s => s.type === 'lift'), s => s.vertical);
  const refRunD = sum(ref.filter(s => s.type === 'run'), s => s.distance);
  const refLiftD = sum(ref.filter(s => s.type === 'lift'), s => s.distance);
  const refRunT = sum(ref.filter(s => s.type === 'run'), s => s.moving);
  const refMax = Math.max(...ref.filter(s => s.type === 'run').map(s => s.maxSpeed));
  const line = (label, a, b, d) => console.log(pad(label, 22), pad(a.toFixed(d), 10), pad(b.toFixed(d), 10), pad(pct(a, b).toFixed(2) + '%', 9));
  console.log('\n' + pad('day totals', 22), pad('engine', 10), pad('reference', 10), pad('diff', 9));
  line('ski vertical (m)', T.skiVertical, refRunV, 1);
  line('lift vertical (m)', T.liftVertical, refLiftV, 1);
  line('ski distance (m)', T.skiDistance, refRunD, 0);
  line('lift distance (m)', T.liftDistance, refLiftD, 0);
  line('ski moving time (s)', T.skiTime, refRunT, 0);
  line('max speed (m/s)', T.maxSpeed, refMax, 2);
  line('max altitude (m)', T.maxAlt, metric(day.trackXml, 'maxaltitude'), 1);
  line('min altitude (m)', T.minAlt, metric(day.trackXml, 'minaltitude'), 1);
  console.log('\nTrack.xml (all segments, including the small ones): descents', metric(day.trackXml, 'descents'),
    'ascents', metric(day.trackXml, 'ascents'), 'totaldescent', metric(day.trackXml, 'totaldescent').toFixed(1),
    'totalascent', metric(day.trackXml, 'totalascent').toFixed(1), 'maxspeed', metric(day.trackXml, 'maxspeed').toFixed(2));
  const worst = (arr, f) => arr.reduce((a, x) => Math.max(a, Math.abs(f(x))), 0);
  console.log('worst per-run vertical diff (m):', worst(runs, x => x.eng.vertical - x.ref.vertical).toFixed(1),
    ' worst per-lift vertical diff (m):', worst(lifts, x => x.eng.vertical - x.ref.vertical).toFixed(1));
  console.log('worst per-run distance diff (%):', worst(runs, x => pct(x.eng.distance, x.ref.distance)).toFixed(1),
    ' worst per-run max-speed diff (m/s):', worst(runs, x => x.eng.maxSpeed - x.ref.maxSpeed).toFixed(2));
  if (values.json) fs.writeFileSync(values.json, JSON.stringify({ totals: T, segments: res.segments }, null, 1));
}

main().catch(e => { console.error(e); process.exit(1); });
