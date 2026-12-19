/**
 * Test helpers: a synthetic ski day with known answers, and a noise model
 * that turns a clean track into something like a raw phone recording.
 *
 * The app has to work on raw 1 Hz phone fixes, which are much rougher than
 * the filtered tracks other apps export. These helpers let the tests check
 * the engine against ground truth under that kind of noise without needing
 * anyone's real GPS data in the repository.
 */
'use strict';

/** Small seeded PRNG (mulberry32) so every test run sees the same noise. */
function rng(seed) {
  let a = seed >>> 0;
  const f = function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  /** Standard normal deviate (Box-Muller). */
  f.normal = function () {
    let u = 0;
    while (u === 0) u = f();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * f());
  };
  f.between = function (lo, hi) { return lo + (hi - lo) * f(); };
  return f;
}

const M_PER_DEG_LAT = 111320;

/**
 * Build a clean, noise-free ski day at 1 Hz with known totals.
 *
 * Two lifts share a base: a slow one (250 m vertical) and a fast one (400 m).
 * Each lap is: queue, ride up in a straight line, stand at the top, ski down
 * a winding line with a varying speed and a few stops. A long indoor break
 * sits in the middle of the day.
 *
 * @param {Object} [opt]
 * @param {number} [opt.seed=1]
 * @param {string} [opt.laps='AABBA.BBAB'] lift per lap; '.' is the lunch break
 * @returns {{fixes: Array<Object>, truth: Object}} truth has runs, lifts,
 *   skiVertical, liftVertical, maxSpeed and skiDistance
 */
function syntheticDay(opt) {
  opt = opt || {};
  const r = rng(opt.seed === undefined ? 1 : opt.seed);
  const laps = opt.laps || 'AABBA.BBAB';
  const lat0 = 44.1, lon0 = -110.7, baseAlt = 1000; // an arbitrary spot; nothing depends on where
  const mPerDegLon = M_PER_DEG_LAT * Math.cos(lat0 * Math.PI / 180);
  const lifts = {
    A: { dx: 300, dy: 1050, rise: 250, speed: 2.3 },
    B: { dx: -900, dy: 1550, rise: 400, speed: 5.0 }
  };
  const fixes = [];
  let t = 1700000000; // an arbitrary start time
  let x = 0, y = 0, alt = baseAlt;
  const truth = { runs: 0, lifts: 0, skiVertical: 0, liftVertical: 0, maxSpeed: 0, skiDistance: 0 };
  const emit = function (nx, ny, nalt, inside) {
    const d = Math.hypot(nx - x, ny - y);
    x = nx; y = ny; alt = nalt; t += 1;
    fixes.push({ t: t, lat: lat0 + y / M_PER_DEG_LAT, lon: lon0 + x / mPerDegLon, alt: alt, spd: d, hacc: 4, vacc: 3, inside: !!inside });
    return d;
  };
  const stand = function (seconds, inside) { for (let i = 0; i < seconds; i++) emit(x, y, alt, inside); };

  for (const ch of laps) {
    if (ch === '.') { stand(40 * 60, true); continue; }
    const L = lifts[ch];
    // Queue: shuffle a few metres towards the lift.
    const q = Math.round(r.between(60, 240));
    for (let i = 0; i < q; i++) emit(x + (i % 20 === 0 ? 0.8 : 0), y, alt);
    // Ride: straight line at line speed, with one stoppage.
    const len = Math.hypot(L.dx, L.dy);
    const rideSteps = Math.round(len / L.speed);
    const stopAt = Math.round(r.between(0.2, 0.8) * rideSteps);
    const x0 = x, y0 = y;
    for (let i = 1; i <= rideSteps; i++) {
      if (i === stopAt) stand(30);
      const f = i / rideSteps;
      emit(x0 + L.dx * f, y0 + L.dy * f, baseAlt + L.rise * f);
    }
    truth.lifts++; truth.liftVertical += L.rise;
    stand(Math.round(r.between(20, 120)));
    // Run: back to the base along a sinuous line. The line is laid out
    // first and then travelled by arc length, so ground speed is exactly v.
    const tx = x, ty = y;
    const wig = r.between(40, 110), waves = Math.round(r.between(3, 6));
    const px = -L.dy / len, py = L.dx / len; // unit vector across the fall line
    const N = 4000, path = [], cumLen = [0];
    for (let k = 0; k <= N; k++) {
      const s = k / N;
      const lateral = Math.sin(2 * Math.PI * waves * s) * wig * Math.sin(Math.PI * s);
      path.push([tx - L.dx * s + px * lateral, ty - L.dy * s + py * lateral]);
      if (k) cumLen.push(cumLen[k - 1] + Math.hypot(path[k][0] - path[k - 1][0], path[k][1] - path[k - 1][1]));
    }
    const pathLen = cumLen[N];
    const stops = [];
    for (let i = Math.round(r.between(1, 3)); i > 0; i--) stops.push(r.between(0.15, 0.9) * pathLen);
    let dAlong = 0, v = 5, runDist = 0, idx = 0;
    while (dAlong < pathLen) {
      v = Math.max(3.5, Math.min(17, v + r.normal() * 0.8));
      const nd = Math.min(pathLen, dAlong + v);
      for (let k = 0; k < stops.length; k++) {
        if (dAlong < stops[k] && nd >= stops[k]) stand(Math.round(r.between(10, 60)));
      }
      dAlong = nd;
      while (idx < N && cumLen[idx + 1] < dAlong) idx++;
      const seg = cumLen[idx + 1] - cumLen[idx] || 1;
      const f = Math.min(1, (dAlong - cumLen[idx]) / seg);
      const nx = path[idx][0] + (path[Math.min(N, idx + 1)][0] - path[idx][0]) * f;
      const ny = path[idx][1] + (path[Math.min(N, idx + 1)][1] - path[idx][1]) * f;
      const s = dAlong / pathLen;
      const h = s + 0.12 * Math.sin(2 * Math.PI * s); // monotonic, uneven pitch
      const d = emit(nx, ny, baseAlt + L.rise * (1 - h));
      runDist += d;
      if (d > truth.maxSpeed) truth.maxSpeed = d;
    }
    truth.runs++; truth.skiVertical += L.rise; truth.skiDistance += runDist;
    x = 0; y = 0; alt = baseAlt; // snap exactly onto the base
  }
  stand(120);
  return { fixes: fixes, truth: truth };
}

/**
 * Append a car journey to a track: down a switchbacked mountain road, then
 * along a rolling highway. Used to check that a recording left running on
 * the drive home is not counted as skiing.
 *
 * @param {Array<Object>} fixes clean 1 Hz fixes to extend (modified in place)
 * @param {Object} [opt]
 * @param {number} [opt.seed=9]
 * @param {number} [opt.drop=600] metres lost on the mountain road
 * @param {number} [opt.roadLength=9000] metres of mountain road
 * @param {number} [opt.highwayMinutes=20]
 * @param {boolean} [opt.uphill=false] drive the mountain road upwards instead
 * @returns {Array<Object>} the same array
 */
function appendDrive(fixes, opt) {
  opt = opt || {};
  const r = rng(opt.seed === undefined ? 9 : opt.seed);
  const drop = opt.drop === undefined ? 600 : opt.drop;
  const roadLength = opt.roadLength || 9000;
  const last = fixes[fixes.length - 1];
  const mPerDegLon = M_PER_DEG_LAT * Math.cos(last.lat * Math.PI / 180);
  let t = last.t, x = 0, y = 0, alt = last.alt, heading = r.between(0, 2 * Math.PI);
  const push = (spd) => {
    t += 1;
    fixes.push({ t: t, lat: last.lat + y / M_PER_DEG_LAT, lon: last.lon + x / mPerDegLon, alt: alt, spd: spd, hacc: 4, vacc: 3, inside: false });
  };
  // Mountain road: hairpins every ~600 m, 7 m/s through the bends, up to 20 m/s between.
  let along = 0, v = 10;
  const sign = opt.uphill ? 1 : -1;
  while (along < roadLength) {
    const inBend = (along % 600) > 540;
    const target = inBend ? 7 : r.between(15, 20);
    v += Math.max(-2, Math.min(1.5, target - v));
    along += v;
    heading += inBend ? Math.PI / 60 * v / 7 : r.normal() * 0.01;
    x += Math.cos(heading) * v; y += Math.sin(heading) * v;
    alt += sign * drop * v / roadLength;
    push(v);
  }
  // Rolling highway: +/- 40 m hills about every 3 km at 27-31 m/s.
  const end = t + (opt.highwayMinutes === undefined ? 20 : opt.highwayMinutes) * 60;
  const base = alt;
  let dist = 0;
  while (t < end) {
    v += Math.max(-1, Math.min(1, r.between(27, 31) - v));
    dist += v;
    heading += r.normal() * 0.004;
    x += Math.cos(heading) * v; y += Math.sin(heading) * v;
    alt = base + 40 * Math.sin(2 * Math.PI * dist / 3000);
    push(v);
  }
  return fixes;
}

/**
 * Resample a track to a steady 1 Hz, standing still across recording gaps.
 * Exports from other apps often drop stationary points; a raw phone log does not.
 *
 * @param {Array<Object>} fixes time-ordered fixes
 * @param {number} [maxGap=20] seconds; longer gaps are treated as standing still
 * @returns {Array<Object>} 1 Hz fixes, flagged inside: true during long gaps
 */
function resample1Hz(fixes, maxGap) {
  maxGap = maxGap || 20;
  const out = [];
  let j = 0;
  const t0 = Math.ceil(fixes[0].t), t1 = Math.floor(fixes[fixes.length - 1].t);
  for (let t = t0; t <= t1; t++) {
    while (j + 1 < fixes.length && fixes[j + 1].t <= t) j++;
    const a = fixes[j], b = fixes[Math.min(j + 1, fixes.length - 1)];
    const gap = b.t - a.t;
    if (gap <= 0 || gap > maxGap) {
      out.push({ t: t, lat: a.lat, lon: a.lon, alt: a.alt, spd: 0, hacc: 4, vacc: 3, inside: gap > 120 });
    } else {
      const f = (t - a.t) / gap;
      out.push({
        t: t, lat: a.lat + (b.lat - a.lat) * f, lon: a.lon + (b.lon - a.lon) * f,
        alt: a.alt + (b.alt - a.alt) * f, spd: a.spd + (b.spd - a.spd) * f, hacc: 4, vacc: 3, inside: false
      });
    }
  }
  return out;
}

/**
 * Add phone-like GPS noise to a clean 1 Hz track.
 *
 * Position and altitude errors are time-correlated (first-order
 * autoregressive), which is how real receiver error behaves and is much
 * harder on a run detector than white noise. Occasional single-sample
 * altitude and speed outliers are added, and fixes flagged inside: true get
 * the large, wandering errors of an indoor receiver.
 *
 * @param {Array<Object>} fixes clean 1 Hz fixes
 * @param {Object} [opt]
 * @param {number} [opt.seed=7]
 * @param {number} [opt.altSigma=5] metres, correlated altitude error
 * @param {number} [opt.altTau=30] seconds, altitude error correlation time
 * @param {number} [opt.posSigma=2.5] metres per axis
 * @param {number} [opt.outlierRate=0.002] per-sample chance of an altitude outlier
 * @returns {Array<Object>} noisy copies of the fixes
 */
function degrade(fixes, opt) {
  opt = opt || {};
  const r = rng(opt.seed === undefined ? 7 : opt.seed);
  const altSigma = opt.altSigma === undefined ? 5 : opt.altSigma;
  const altTau = opt.altTau || 30;
  const posSigma = opt.posSigma === undefined ? 2.5 : opt.posSigma;
  const posTau = 15;
  const outlierRate = opt.outlierRate === undefined ? 0.002 : opt.outlierRate;
  const ar = function (prev, sigma, tau) {
    const phi = Math.exp(-1 / tau);
    return prev * phi + r.normal() * sigma * Math.sqrt(1 - phi * phi);
  };
  let ea = 0, ex = 0, ey = 0;
  const out = [];
  for (const f of fixes) {
    const k = f.inside ? 3 : 1; // indoor error is several times larger
    ea = ar(ea, altSigma * k, altTau);
    ex = ar(ex, posSigma * k * (f.inside ? 2 : 1), posTau);
    ey = ar(ey, posSigma * k * (f.inside ? 2 : 1), posTau);
    let alt = f.alt + ea + r.normal() * 1.0;
    if (r() < outlierRate) alt += (r() < 0.5 ? -1 : 1) * r.between(25, 60);
    let spd = f.spd + r.normal() * 0.15;
    if (f.inside) spd = Math.abs(r.normal()) * 0.5;
    if (r() < outlierRate / 2) spd += r.between(6, 12);
    // Pressure follows true altitude plus a slow weather drift, with the small
    // white noise of a phone barometer (about 0.25 m).
    let pres;
    if (opt.baro) {
      const weather = 35 + 20 * Math.sin(2 * Math.PI * (f.t - fixes[0].t) / (6 * 3600));
      pres = 1013.25 * Math.pow(1 - (f.alt + weather) / 44330.77, 1 / 0.190263) + r.normal() * 0.03;
    }
    out.push({
      t: f.t, pres: pres,
      lat: f.lat + ey / M_PER_DEG_LAT,
      lon: f.lon + ex / (M_PER_DEG_LAT * Math.cos(f.lat * Math.PI / 180)),
      alt: alt,
      spd: Math.max(0, spd),
      hacc: f.inside ? r.between(15, 35) : r.between(3, 6),
      vacc: f.inside ? r.between(12, 28) : r.between(2, 5)
    });
  }
  return out;
}

module.exports = { rng: rng, syntheticDay: syntheticDay, appendDrive: appendDrive, resample1Hz: resample1Hz, degrade: degrade };
