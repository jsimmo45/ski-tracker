/**
 * Ski Tracker analysis engine.
 *
 * Turns a day's stream of GPS fixes into runs, lifts and day totals. Everything
 * here is a pure function of its inputs: no DOM, no storage, no clock. The same
 * file runs inside the Android WebView, in a desktop browser and under Node
 * (for the tests in /tests), so the numbers shown in the app are the numbers
 * the tests check.
 *
 * A "fix" is a plain object:
 *   t     seconds since the Unix epoch (float)
 *   lat   degrees
 *   lon   degrees
 *   alt   metres (mean sea level where the source provides it)
 *   spd   metres/second (GPS Doppler speed)
 *   brg   degrees true (optional)
 *   hacc  horizontal accuracy, metres (optional)
 *   vacc  vertical accuracy, metres (optional)
 *   pres  barometric pressure, hPa (optional, recorded for later use)
 *
 * All outputs are SI (metres, seconds, metres/second, degrees). Unit
 * conversion for display belongs to the UI.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SkiEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Default tuning. Every value can be overridden through analyze(fixes, opts). */
  var DEFAULTS = {
    /** Fixes with a worse horizontal accuracy than this (m) are dropped. */
    maxHacc: 40,
    /** Fixes with a worse vertical accuracy than this (m) keep their position but
     *  do not feed the altitude track. */
    maxVacc: 30,
    /** Half-width (s) of the median filter applied to altitude. Kills outliers. */
    medianHalfWin: 4,
    /** Half-width (s) of the mean filter applied after the median. */
    meanHalfWin: 8,
    /** Altitude must reverse by this much (m) before a peak or valley counts,
     *  when altitude comes from the barometer or from an already-filtered
     *  import. Sets the smallest run or lift that can be detected. */
    reversal: 15,
    /** Same, for raw GPS-only altitude, which wanders by several metres over
     *  tens of seconds and needs a wider dead band. */
    reversalGps: 25,
    /** Share of fixes that must carry a pressure reading before the barometer
     *  is used for altitude. */
    baroMinCoverage: 0.6,
    /** The barometer is only cross-checked against GPS on days whose GPS
     *  altitude spans at least this much (m); below it there is too little
     *  signal to judge. */
    baroCheckMinSpan: 60,
    /** Block length (s) for estimating the slowly changing offset between
     *  barometric and GPS altitude. */
    baroBlock: 60,
    /** Half-width (s) of the smoothing applied to that offset. Long enough to
     *  average GPS altitude error away, short enough to follow weather. */
    baroOffsetHalfWin: 900,
    /** Below this speed (m/s, median over a few seconds) the skier is treated
     *  as standing still, and altitude is not allowed to wander. */
    stillSpeed: 0.5,
    /** A stop must last this long (s) before altitude is held across it. */
    stillMinDuration: 20,
    /** Fixes with a horizontal accuracy worse than this (m) are indoors or
     *  under cover; their altitude is bridged rather than trusted. */
    altTrustHacc: 12,
    /** A fix counts as "moving" at or above this speed (m/s). Used for lifts
     *  and for the distance baseline behind slope angles. */
    moveSpeed: 0.6,
    /** Within a run, only time at or above this speed (m/s) counts as skiing.
     *  Slower than this is shuffling or walking, not sliding; counting it
     *  would dilute ski time and average speed. */
    skiMoveSpeed: 1.5,
    /** Continuous movement must last this long (s) to mark where a run or
     *  lift starts or ends. */
    sustainSeconds: 5,
    /** A step between fixes longer than this (s) is a recording gap, not travel. */
    maxGap: 20,
    /** A speed sample may exceed the median of its neighbours by at most this
     *  (m/s). Stops one bad Doppler reading from setting the day's top speed. */
    spikeDelta: 2,
    /** Measure distance by integrating GPS Doppler speed where the receiver
     *  supplies it, instead of summing position-to-position hops. Doppler
     *  speed is unaffected by position jitter, which otherwise pads every
     *  step and inflates distance by a few percent. */
    dopplerDistance: true,
    /** Horizontal baseline (m) over which slope angle is measured. */
    slopeWindow: 50,
    /** Driving. A descent or climb is treated as a car ride, not a run or a
     *  lift, when it is gentle (vertical / distance below driveMaxGrade) and
     *  its median moving speed is at or above driveMedianSpeed (m/s). Skiing
     *  a slope that gentle cannot hold that speed for most of a run. */
    driveMaxGrade: 0.08,
    driveMedianSpeed: 11,
    /** Climbs: lifts are steep and slow, roads are gentle. A climb gentler
     *  than this grade with a median speed at or above driveClimbSpeed
     *  (m/s) is a car, whatever its other numbers. */
    driveClimbMaxGrade: 0.12,
    driveClimbSpeed: 8,
    /** Stretches of driving inside a leg are found with a sliding window of
     *  this many seconds: averaging driveMedianSpeed or more over the window
     *  on a grade below driveMaxGrade marks the window as driving. This is
     *  what separates the last run from a drive that carries on downhill
     *  from the bottom of it. */
    driveWindow: 120,
    /** Any leg holding at least driveFastSpeed (m/s, about 67 mph) for
     *  driveFastSeconds in a row is a car. */
    driveFastSpeed: 30,
    driveFastSeconds: 20,
    /** A stretch of driving shorter than this (m) is not reported. */
    minDriveDistance: 300,
    /** A descent must cover at least this much ground (m) at skiing speed to
     *  count as a run. */
    minRunDistance: 100,
    /** An ascent must end at least this far (m, straight line) from where it
     *  began to count as a lift. */
    minLiftDisplacement: 40,
    /** A lift's straight-line displacement must also be at least this multiple
     *  of its vertical: lifts are not steeper than about 45 degrees. */
    minLiftRunout: 0.7
  };

  var EARTH_RADIUS_M = 6371008.8;
  var DEG = Math.PI / 180;

  /**
   * Great-circle distance between two points.
   * @param {number} lat1 degrees
   * @param {number} lon1 degrees
   * @param {number} lat2 degrees
   * @param {number} lon2 degrees
   * @returns {number} metres
   */
  function haversine(lat1, lon1, lat2, lon2) {
    var dLat = (lat2 - lat1) * DEG;
    var dLon = (lon2 - lon1) * DEG;
    var s1 = Math.sin(dLat / 2);
    var s2 = Math.sin(dLon / 2);
    var a = s1 * s1 + Math.cos(lat1 * DEG) * Math.cos(lat2 * DEG) * s2 * s2;
    return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  /** Merge user options over DEFAULTS without mutating either. */
  function withDefaults(opts) {
    var o = {};
    var k;
    for (k in DEFAULTS) o[k] = DEFAULTS[k];
    if (opts) for (k in opts) if (opts[k] !== undefined && opts[k] !== null) o[k] = opts[k];
    return o;
  }

  function isNum(x) { return typeof x === 'number' && isFinite(x); }

  /**
   * Validate, order and de-duplicate raw fixes.
   *
   * Drops fixes without a usable time or position, fixes whose horizontal
   * accuracy is worse than opts.maxHacc, and fixes that do not advance time.
   * Input objects are not modified; the result holds shallow copies.
   *
   * @param {Array<Object>} fixes raw fixes in any order
   * @param {Object} o resolved options
   * @returns {Array<Object>} cleaned fixes in ascending time order
   */
  function cleanFixes(fixes, o) {
    var out = [];
    var i, f;
    for (i = 0; i < fixes.length; i++) {
      f = fixes[i];
      if (!f || !isNum(f.t) || !isNum(f.lat) || !isNum(f.lon)) continue;
      if (Math.abs(f.lat) > 90 || Math.abs(f.lon) > 180) continue;
      if (f.lat === 0 && f.lon === 0) continue; // the classic "no fix" placeholder
      if (isNum(f.hacc) && f.hacc > o.maxHacc) continue;
      out.push({
        t: f.t, lat: f.lat, lon: f.lon,
        alt: isNum(f.alt) ? f.alt : NaN,
        spd: isNum(f.spd) && f.spd >= 0 ? f.spd : NaN,
        brg: isNum(f.brg) ? f.brg : NaN,
        hacc: isNum(f.hacc) ? f.hacc : NaN,
        vacc: isNum(f.vacc) ? f.vacc : NaN,
        pres: isNum(f.pres) ? f.pres : NaN
      });
    }
    out.sort(function (a, b) { return a.t - b.t; });
    var dedup = [];
    for (i = 0; i < out.length; i++) {
      if (dedup.length && out[i].t - dedup[dedup.length - 1].t <= 0) continue;
      dedup.push(out[i]);
    }
    return dedup;
  }

  /**
   * Fill in a speed for every fix and remove single-sample spikes.
   *
   * Sources without Doppler speed (plain GPX) get speed from position change.
   * A sample that stands more than opts.spikeDelta above its neighbourhood is
   * pulled down to that limit, so one bad Doppler reading cannot set the day's
   * top speed. Writes f.v (m/s) and f.doppler (speed came from the receiver)
   * on every fix.
   *
   * @param {Array<Object>} fx cleaned fixes
   * @param {Object} o resolved options
   */
  function fillSpeed(fx, o) {
    var n = fx.length;
    var i, dt, d;
    var raw = new Array(n);
    for (i = 0; i < n; i++) {
      if (isNum(fx[i].spd)) { raw[i] = fx[i].spd; continue; }
      // Derive from the step that ends at this fix (or starts at it, for i = 0).
      var a = i > 0 ? fx[i - 1] : fx[i];
      var b = i > 0 ? fx[i] : (n > 1 ? fx[1] : fx[i]);
      dt = b.t - a.t;
      d = haversine(a.lat, a.lon, b.lat, b.lon);
      raw[i] = dt > 0 && dt <= o.maxGap ? d / dt : 0;
    }
    // Compare each sample with the median of its neighbourhood (up to two
    // samples either side, within 3 s). A real peak rises and falls over
    // several samples and passes untouched; a lone bad reading does not.
    var win = [];
    for (i = 0; i < n; i++) {
      win.length = 0;
      for (var j = Math.max(0, i - 2); j <= Math.min(n - 1, i + 2); j++) {
        if (Math.abs(fx[j].t - fx[i].t) <= 3) win.push(raw[j]);
      }
      win.sort(function (x, y) { return x - y; });
      var med = win.length % 2 ? win[win.length >> 1] : (win[(win.length >> 1) - 1] + win[win.length >> 1]) / 2;
      fx[i].v = win.length >= 3 ? Math.min(raw[i], med + o.spikeDelta) : raw[i];
      fx[i].doppler = isNum(fx[i].spd);
    }
  }

  /** International barometric formula: pressure (hPa) to altitude (m). */
  function baroAltitude(p) {
    return 44330.77 * (1 - Math.pow(p / 1013.25, 0.190263));
  }

  /** Median of a numeric array (the array is sorted in place). */
  function medianOf(arr) {
    if (!arr.length) return NaN;
    arr.sort(function (x, y) { return x - y; });
    var m = arr.length >> 1;
    return arr.length % 2 ? arr[m] : (arr[m - 1] + arr[m]) / 2;
  }

  /**
   * Replace NaNs by linear interpolation in time between the nearest finite
   * neighbours (nearest value at the ends). Returns a new array.
   */
  function fillGaps(fx, a) {
    var n = a.length, out = a.slice(), i = 0;
    var last = -1;
    while (i < n) {
      if (!isNaN(out[i])) { last = i; i++; continue; }
      var j = i;
      while (j < n && isNaN(out[j])) j++;
      for (var k = i; k < j; k++) {
        if (last < 0 && j >= n) out[k] = 0;
        else if (last < 0) out[k] = out[j];
        else if (j >= n) out[k] = out[last];
        else {
          var span = fx[j].t - fx[last].t;
          out[k] = span > 0 ? out[last] + (out[j] - out[last]) * (fx[k].t - fx[last].t) / span : out[last];
        }
      }
      i = j;
    }
    return out;
  }

  /**
   * Decide whether the barometer is measuring the same climbs and descents as
   * the GPS.
   *
   * A pressure sensor can be stuck, blocked, or sealed in a waterproof case.
   * Pressure that does not follow height would flatten every run to nothing,
   * so before the barometer is trusted it has to track GPS altitude: over a
   * day with real vertical, the two must rise and fall together (a regression
   * slope near one and a decent correlation). On a day too flat to tell, the
   * barometer is accepted, since there is little vertical to get wrong.
   *
   * @param {number[]} gps GPS altitude per fix, NaN where unusable
   * @param {number[]} hb barometric altitude per fix
   * @param {Object} o resolved options
   * @returns {boolean}
   */
  function baroAgreesWithGps(gps, hb, o) {
    var g = [], b = [], i;
    for (i = 0; i < gps.length; i++) if (!isNaN(gps[i]) && !isNaN(hb[i])) { g.push(gps[i]); b.push(hb[i]); }
    var m = g.length;
    if (m < 30) return true;
    var sorted = g.slice().sort(function (x, y) { return x - y; });
    var span = sorted[Math.floor(m * 0.95)] - sorted[Math.floor(m * 0.05)];
    if (span < o.baroCheckMinSpan) return true;
    var mg = 0, mb = 0;
    for (i = 0; i < m; i++) { mg += g[i]; mb += b[i]; }
    mg /= m; mb /= m;
    var sgg = 0, sbb = 0, sgb = 0;
    for (i = 0; i < m; i++) { sgg += (g[i] - mg) * (g[i] - mg); sbb += (b[i] - mb) * (b[i] - mb); sgb += (g[i] - mg) * (b[i] - mb); }
    if (!(sbb > 0) || !(sgg > 0)) return false; // a constant reading: the sensor is not responding
    var slope = sgb / sbb, r2 = sgb * sgb / (sgg * sbb);
    return slope > 0.6 && slope < 1.6 && r2 > 0.5;
  }

  /**
   * Barometer-aided altitude.
   *
   * A phone barometer resolves height changes of well under a metre but has
   * no idea of absolute height, and its zero drifts with the weather. GPS
   * altitude is the opposite: right on average, noisy by several metres from
   * second to second. So the shape comes from pressure and the level comes
   * from GPS: altitude = barometric altitude + offset(t), where the offset is
   * the difference between the two, taken as medians over one-minute blocks
   * and then smoothed over about half an hour.
   *
   * @param {Array<Object>} fx cleaned fixes
   * @param {number[]} gps per-fix GPS altitude, NaN where not trustworthy
   * @param {Object} o resolved options
   * @returns {number[]|null} fused altitude per fix, or null when there is not
   *   enough pressure data to use
   */
  function baroFusedAltitude(fx, gps, o) {
    var n = fx.length, i, have = 0;
    var hb = new Array(n);
    for (i = 0; i < n; i++) {
      var p = fx[i].pres;
      if (isNum(p) && p > 300 && p < 1100) { hb[i] = baroAltitude(p); have++; }
      else hb[i] = NaN;
    }
    if (have < 10 || have / n < o.baroMinCoverage) return null;
    hb = fillGaps(fx, hb);
    if (!baroAgreesWithGps(gps, hb, o)) return null;
    // Block medians of (GPS - barometer).
    var t0 = fx[0].t;
    var nb = Math.floor((fx[n - 1].t - t0) / o.baroBlock) + 1;
    var buckets = new Array(nb);
    for (i = 0; i < n; i++) {
      if (isNaN(gps[i])) continue;
      var b = Math.floor((fx[i].t - t0) / o.baroBlock);
      (buckets[b] || (buckets[b] = [])).push(gps[i] - hb[i]);
    }
    var bt = [], bv = [], bw = [], all = [];
    for (i = 0; i < nb; i++) {
      if (!buckets[i] || buckets[i].length < 5) continue;
      bw.push(buckets[i].length);
      var m = medianOf(buckets[i]);
      bt.push(t0 + (i + 0.5) * o.baroBlock); bv.push(m); all.push(m);
    }
    if (!bv.length) return null; // pressure but no usable GPS altitude to level it with
    var global = medianOf(all.slice());
    // Smooth the block medians with a weighted mean over +/- baroOffsetHalfWin.
    var sm = new Array(bv.length), lo = 0, hi = -1, sw = 0, swv = 0;
    for (i = 0; i < bv.length; i++) {
      while (hi + 1 < bv.length && bt[hi + 1] - bt[i] <= o.baroOffsetHalfWin) { hi++; sw += bw[hi]; swv += bw[hi] * bv[hi]; }
      while (bt[i] - bt[lo] > o.baroOffsetHalfWin) { sw -= bw[lo]; swv -= bw[lo] * bv[lo]; lo++; }
      sm[i] = sw > 0 ? swv / sw : global;
    }
    // Interpolate the offset to every fix.
    var out = new Array(n), k = 0;
    for (i = 0; i < n; i++) {
      var t = fx[i].t, off;
      while (k + 1 < bt.length && bt[k + 1] <= t) k++;
      if (t <= bt[0]) off = sm[0];
      else if (k + 1 >= bt.length) off = sm[bt.length - 1];
      else off = sm[k] + (sm[k + 1] - sm[k]) * (t - bt[k]) / (bt[k + 1] - bt[k]);
      out[i] = hb[i] + off;
    }
    return out;
  }

  /**
   * Flag fixes whose altitude should not be trusted on its own: the skier is
   * standing still (so altitude cannot really be changing), or the receiver
   * reports poor accuracy (indoors, in a gondola cabin). Short interruptions
   * are ignored so a turn or a slow patch does not count as a stop.
   *
   * @returns {Uint8Array} 1 where altitude should be bridged
   */
  function untrustedAltitude(fx, o) {
    var n = fx.length, flag = new Uint8Array(n), i, j;
    var lo = 0, hi = 0, win = [];
    for (i = 0; i < n; i++) {
      while (fx[i].t - fx[lo].t > 5) lo++;
      if (hi < i) hi = i;
      while (hi + 1 < n && fx[hi + 1].t - fx[i].t <= 5) hi++;
      win.length = 0;
      for (j = lo; j <= hi; j++) win.push(fx[j].v);
      var still = medianOf(win) < o.stillSpeed;
      var poor = isNum(fx[i].hacc) && fx[i].hacc > o.altTrustHacc;
      flag[i] = still || poor ? 1 : 0;
    }
    // Keep only flagged stretches that last long enough.
    i = 0;
    while (i < n) {
      if (!flag[i]) { i++; continue; }
      j = i;
      while (j + 1 < n && flag[j + 1] && fx[j + 1].t - fx[j].t <= o.maxGap) j++;
      if (fx[j].t - fx[i].t < o.stillMinDuration) for (var k = i; k <= j; k++) flag[k] = 0;
      i = j + 1;
    }
    return flag;
  }

  /**
   * Build the altitude track every vertical statistic is read from.
   *
   * Steps:
   *  1. Take GPS altitude where the receiver says it is usable.
   *  2. If the log has pressure, switch to barometer-aided altitude.
   *  3. Median filter, to remove outliers.
   *  4. Across every stop (and every stretch of poor reception) replace
   *     altitude by a straight line between the trusted values either side.
   *     This cannot lose vertical, because the endpoints are kept, but it
   *     stops sensor wander over a lunch break from being counted as skiing.
   *  5. Mean filter.
   * Both filters are windowed in seconds, not samples, so irregular sampling
   * and recording gaps are handled correctly.
   *
   * Writes f.sa (m) on every fix.
   *
   * @param {Array<Object>} fx cleaned fixes carrying f.v
   * @param {Object} o resolved options
   * @returns {{source: string}} 'baro' or 'gps'
   */
  function smoothAltitude(fx, o) {
    var n = fx.length;
    var i, j;
    var gps = new Array(n), good = 0;
    for (i = 0; i < n; i++) {
      var ok = isNum(fx[i].alt) && !(isNum(fx[i].vacc) && fx[i].vacc > o.maxVacc);
      gps[i] = ok ? fx[i].alt : NaN;
      if (ok) good++;
    }
    if (good === 0) for (i = 0; i < n; i++) gps[i] = isNum(fx[i].alt) ? fx[i].alt : NaN;

    var fused = o.useBaro === false ? null : baroFusedAltitude(fx, gps, o);
    var a = fused || gps;

    a = fillGaps(fx, a);

    // Median over +/- medianHalfWin seconds. This runs before stops are
    // bridged so that the values a bridge is anchored on are already free of
    // single-sample outliers.
    var med = new Array(n);
    var lo = 0, hi = 0, win = [];
    for (i = 0; i < n; i++) {
      while (fx[i].t - fx[lo].t > o.medianHalfWin) lo++;
      if (hi < i) hi = i;
      while (hi + 1 < n && fx[hi + 1].t - fx[i].t <= o.medianHalfWin) hi++;
      win.length = 0;
      for (j = lo; j <= hi; j++) win.push(a[j]);
      med[i] = medianOf(win);
    }

    // Bridge stops and stretches of poor reception.
    var hold = untrustedAltitude(fx, o);
    var held = med.slice(), any = false, finite = 0;
    for (i = 0; i < n; i++) {
      if (hold[i]) { held[i] = NaN; any = true; } else finite++;
    }
    if (any && finite >= 2) {
      med = fillGaps(fx, held);
    } else if (any) {
      // Nothing to anchor on: the whole recording is one long stop (or was
      // made indoors). Its altitude is a single value.
      var flat = medianOf(med.slice());
      for (i = 0; i < n; i++) med[i] = flat;
    }

    // Mean over +/- meanHalfWin seconds.
    lo = 0; hi = 0;
    var sum = med[0];
    for (i = 0; i < n; i++) {
      while (fx[i].t - fx[lo].t > o.meanHalfWin) { sum -= med[lo]; lo++; }
      while (hi + 1 < n && fx[hi + 1].t - fx[i].t <= o.meanHalfWin) { hi++; sum += med[hi]; }
      fx[i].sa = sum / (hi - lo + 1);
    }
    return { source: fused ? 'baro' : 'gps' };
  }

  /**
   * Find the peaks and valleys of the smoothed altitude track.
   *
   * Classic "zigzag" with hysteresis: a high only becomes a peak once altitude
   * has fallen opts.reversal below it, and a low only becomes a valley once
   * altitude has risen opts.reversal above it. Bumps smaller than that are
   * absorbed into the leg they sit on, which is what keeps a short uphill
   * traverse from splitting a run in two.
   *
   * @param {Array<Object>} fx fixes carrying f.sa
   * @param {number} R reversal threshold, metres
   * @returns {{points: number[], tailOpen: boolean}} indices of alternating
   *   turning points; the last one is only a candidate (no reversal seen yet),
   *   flagged by tailOpen.
   */
  function turningPoints(fx, R) {
    var n = fx.length;
    var pts = [];
    if (n < 2) return { points: pts, tailOpen: false };
    var dir = 0, hi = 0, lo = 0, i, a;
    for (i = 1; i < n; i++) {
      a = fx[i].sa;
      if (dir === 0) {
        if (a > fx[hi].sa) hi = i;
        if (a < fx[lo].sa) lo = i;
        if (a - fx[lo].sa >= R) { pts.push(lo); dir = 1; hi = i; }
        else if (fx[hi].sa - a >= R) { pts.push(hi); dir = -1; lo = i; }
      } else if (dir === 1) {
        if (a > fx[hi].sa) hi = i;
        else if (fx[hi].sa - a >= R) { pts.push(hi); dir = -1; lo = i; }
      } else {
        if (a < fx[lo].sa) lo = i;
        else if (a - fx[lo].sa >= R) { pts.push(lo); dir = 1; hi = i; }
      }
    }
    if (dir === 1) pts.push(hi);
    else if (dir === -1) pts.push(lo);
    return { points: pts, tailOpen: dir !== 0 };
  }

  /**
   * Per-step geometry shared by all the statistics.
   *
   * For the step that ends at fix i: horizontal distance, whether it is real
   * travel (short enough not to be a gap, and at moving speed), and a running
   * total of horizontal distance for slope baselines. Writes f.cum on every fix
   * and returns the per-step arrays.
   *
   * @param {Array<Object>} fx fixes carrying f.v
   * @param {Object} o resolved options
   * @returns {{d: Float64Array, dt: Float64Array, moving: Uint8Array}}
   */
  function stepGeometry(fx, o) {
    var n = fx.length;
    var d = new Float64Array(n), dt = new Float64Array(n), moving = new Uint8Array(n);
    var cum = 0, i;
    if (n) fx[0].cum = 0;
    for (i = 1; i < n; i++) {
      dt[i] = fx[i].t - fx[i - 1].t;
      d[i] = haversine(fx[i - 1].lat, fx[i - 1].lon, fx[i].lat, fx[i].lon);
      if (o.dopplerDistance && fx[i].doppler && fx[i - 1].doppler && dt[i] <= 2.5) {
        d[i] = 0.5 * (fx[i].v + fx[i - 1].v) * dt[i];
      }
      var contiguous = dt[i] <= o.maxGap;
      // Doppler speed decides "moving"; position jitter while standing still
      // would otherwise add up to hundreds of metres over a lift queue.
      moving[i] = contiguous && Math.max(fx[i].v, fx[i - 1].v) >= o.moveSpeed ? 1 : 0;
      if (moving[i]) cum += d[i];
      fx[i].cum = cum;
    }
    return { d: d, dt: dt, moving: moving };
  }

  /**
   * Statistics for one leg between two turning points.
   *
   * @param {Array<Object>} fx prepared fixes
   * @param {Object} g output of stepGeometry
   * @param {number} i0 index of the leg's first fix
   * @param {number} i1 index of the leg's last fix
   * @param {Object} o resolved options
   * @returns {Object} segment record (see analyze for the field list)
   */
  function legStats(fx, g, i0, i1, o) {
    var down = fx[i1].sa < fx[i0].sa;
    var thr = down ? o.skiMoveSpeed : o.moveSpeed;
    var dist = 0, dist3 = 0, moving = 0, maxV = 0, maxAlt = -Infinity, minAlt = Infinity;
    var firstMove = -1, lastMove = -1, i;
    var speeds = [], fastRun = 0, fastStart = -1;
    // Start and end of the leg's real movement: the first and last stretch of
    // at least sustainSeconds of continuous movement. A lone noisy speed
    // reading while standing in a lodge must not stretch a run across lunch.
    var streakFrom = -1, firstSus = -1, lastSus = -1;
    for (i = i0; i <= i1; i++) {
      if (fx[i].sa > maxAlt) maxAlt = fx[i].sa;
      if (fx[i].sa < minAlt) minAlt = fx[i].sa;
      if (fx[i].v > maxV) maxV = fx[i].v;
      // Longest unbroken stretch at motorway speed.
      if (fx[i].v >= o.driveFastSpeed && (fastStart < 0 || fx[i].t - fx[i - 1].t <= 3)) {
        if (fastStart < 0) fastStart = i;
        if (fx[i].t - fx[fastStart].t > fastRun) fastRun = fx[i].t - fx[fastStart].t;
      } else fastStart = -1;
      if (i === i0) continue;
      if (g.dt[i] > o.maxGap || Math.max(fx[i].v, fx[i - 1].v) < thr) { streakFrom = -1; continue; }
      if (streakFrom < 0) streakFrom = i - 1;
      if (fx[i].t - fx[streakFrom].t >= o.sustainSeconds) {
        if (firstSus < 0) firstSus = streakFrom;
        lastSus = i;
      }
      speeds.push(fx[i].v);
      var dz = fx[i].sa - fx[i - 1].sa;
      dist += g.d[i];
      dist3 += Math.sqrt(g.d[i] * g.d[i] + dz * dz);
      moving += g.dt[i];
      if (firstMove < 0) firstMove = i - 1;
      lastMove = i;
    }
    // Steepest pitch: largest altitude change over a sliding horizontal baseline.
    var maxSlope = 0, j = i0;
    for (i = i0; i <= i1; i++) {
      while (j < i && fx[i].cum - fx[j + 1].cum >= o.slopeWindow) j++;
      var base = fx[i].cum - fx[j].cum;
      if (base >= o.slopeWindow) {
        var ang = Math.atan2(Math.abs(fx[i].sa - fx[j].sa), base) / DEG;
        if (ang > maxSlope) maxSlope = ang;
      }
    }
    if (firstSus >= 0) { firstMove = firstSus; lastMove = lastSus; }
    var tStart = firstMove >= 0 ? fx[firstMove].t : fx[i0].t;
    var tEnd = lastMove >= 0 ? fx[lastMove].t : fx[i1].t;
    return {
      type: down ? 'run' : 'lift',
      i0: i0, i1: i1,
      a0: firstMove >= 0 ? firstMove : i0,
      a1: lastMove >= 0 ? lastMove : i1,
      tStart: tStart, tEnd: tEnd,
      elapsed: tEnd - tStart,
      moving: moving,
      distance: dist,
      distance3d: dist3,
      displacement: haversine(fx[i0].lat, fx[i0].lon, fx[i1].lat, fx[i1].lon),
      vertical: Math.abs(fx[i1].sa - fx[i0].sa),
      startAlt: fx[i0].sa, endAlt: fx[i1].sa,
      maxAlt: maxAlt, minAlt: minAlt,
      maxSpeed: maxV,
      avgSpeed: moving > 0 ? dist / moving : 0,
      maxSlope: maxSlope,
      medianSpeed: speeds.length ? medianOf(speeds) : 0,
      fastSeconds: fastRun,
      open: false
    };
  }

  /**
   * Flag the fixes recorded while driving.
   *
   * Slides a window of opts.driveWindow seconds along the day. A window in
   * which the average speed is at least opts.driveMedianSpeed and the
   * altitude changes by less than opts.driveMaxGrade of the ground covered
   * is driving, and so is any stretch of opts.driveFastSeconds at
   * opts.driveFastSpeed or more. No skier holds 25 mph for two minutes on
   * ground that gentle.
   *
   * @param {Array<Object>} fx fixes carrying v, sa and cum
   * @param {Object} o resolved options
   * @returns {Uint8Array} 1 for fixes inside a stretch of driving
   */
  function markDriving(fx, o) {
    var n = fx.length, mark = new Int32Array(n + 1), out = new Uint8Array(n);
    var j = 0, i, fastFrom = -1;
    for (i = 0; i < n; i++) {
      while (j < i && fx[i].t - fx[j + 1].t >= o.driveWindow) j++;
      var span = fx[i].t - fx[j].t;
      if (span >= o.driveWindow * 0.9 && span <= o.driveWindow * 1.5) {
        var ground = fx[i].cum - fx[j].cum;
        if (ground / span >= o.driveMedianSpeed && Math.abs(fx[i].sa - fx[j].sa) < o.driveMaxGrade * ground) {
          mark[j]++; mark[i + 1]--;
        }
      }
      if (fx[i].v >= o.driveFastSpeed && (fastFrom < 0 || fx[i].t - fx[i - 1].t <= 3)) {
        if (fastFrom < 0) fastFrom = i;
        if (fx[i].t - fx[fastFrom].t >= o.driveFastSeconds) { mark[fastFrom]++; mark[i + 1]--; }
      } else fastFrom = -1;
    }
    var run = 0;
    for (i = 0; i < n; i++) { run += mark[i]; out[i] = run > 0 ? 1 : 0; }
    return out;
  }

  /**
   * Decide whether a leg was travelled by car rather than on skis or a lift.
   *
   * Recording often runs on into the drive home, and a mountain road gives
   * the same altitude shape as a run or a lift. What separates them is grade
   * against speed: a road is much gentler than a ski run or a lift line, yet
   * travelled faster than gravity can carry a skier down a slope that gentle.
   *
   * @param {Object} s segment record from legStats
   * @param {Object} o resolved options
   * @returns {boolean}
   */
  function isDrive(s, o) {
    if (s.fastSeconds >= o.driveFastSeconds) return true;
    var grade = s.vertical / Math.max(s.distance, 1);
    if (s.type === 'run') return grade < o.driveMaxGrade && s.medianSpeed >= o.driveMedianSpeed;
    return grade < o.driveClimbMaxGrade && s.medianSpeed >= o.driveClimbSpeed;
  }

  /**
   * Analyse a day of fixes.
   *
   * @param {Array<Object>} fixes raw fixes (any order; see the file header)
   * @param {Object} [opts] overrides for DEFAULTS, plus:
   *   live {boolean} true while still recording; the leg in progress is then
   *        reported with open: true instead of being held back.
   *   filtered {boolean} the altitude was already cleaned by whatever wrote
   *        the file (a Ski Tracks export), so the tighter threshold applies.
   *   useBaro {boolean} false ignores pressure even when it is present.
   * @returns {{fixes: Array<Object>, segments: Array<Object>, totals: Object}}
   *   fixes     cleaned fixes, each with v (filtered speed), sa (smoothed
   *             altitude), cum (cumulative moving distance) and seg (index
   *             into segments, or -1)
   *   segments  runs, lifts and drives in time order. Fields: type
   *             ('run'|'lift'|'drive'),
   *             number (1-based within its type), i0/i1 (fix indices of the
   *             peak and valley), a0/a1 (first/last moving fix),
   *             tStart/tEnd (times of a0/a1), elapsed, moving (s),
   *             distance (horizontal m), distance3d, displacement (straight
   *             line, m), vertical (m, positive),
   *             startAlt/endAlt/maxAlt/minAlt, maxSpeed, avgSpeed (m/s),
   *             maxSlope (degrees), medianSpeed (m/s, moving samples),
   *             fastSeconds (longest stretch at motorway speed), open
   *   totals    day summary; see the totals block below
   */
  function analyze(fixes, opts) {
    var o = withDefaults(opts);
    var fx = cleanFixes(fixes || [], o);
    var segments = [];
    var n = fx.length;
    var i, k;
    var altSource = 'gps', R = o.reversal, g = null;
    if (n >= 2) {
      fillSpeed(fx, o);
      altSource = smoothAltitude(fx, o).source;
      // Raw GPS altitude needs a wider dead band than barometric or
      // already-filtered altitude. Callers that know better (an import from
      // an app that filtered its own track) pass opts.filtered.
      R = altSource === 'baro' || o.filtered ? o.reversal : o.reversalGps;
      g = stepGeometry(fx, o);
      var tp = turningPoints(fx, R);
      var pts = tp.points.slice();
      // The stretch before the first turning point is a leg too if it is big
      // enough (recording that starts at the top of a run has no earlier peak).
      if (pts.length && pts[0] !== 0 && Math.abs(fx[pts[0]].sa - fx[0].sa) >= R) pts.unshift(0);
      var driving = markDriving(fx, o);
      for (k = 0; k + 1 < pts.length; k++) {
        var isTail = k + 2 === pts.length && tp.tailOpen;
        if (Math.abs(fx[pts[k + 1]].sa - fx[pts[k]].sa) < R) continue; // unconfirmed tail that has not grown enough yet
        // A leg can hold both skiing and driving (the last run, then the car
        // carrying on downhill from the base). Cut it where that changes and
        // judge each piece on its own.
        var from = pts[k];
        for (i = pts[k] + 1; i <= pts[k + 1] + 1; i++) {
          if (i <= pts[k + 1] && driving[i] === driving[from]) continue;
          var to = i - 1;
          var piece = addPiece(from, to, !!driving[from]);
          if (piece) piece.open = !!(isTail && o.live && to === pts[k + 1]);
          from = i;
        }
      }
    }

    /**
     * Turn part of a leg into a segment, or drop it if it is too small to be
     * one. Returns the segment added (or extended), or null.
     */
    function addPiece(a, b, isDriving) {
      if (b <= a) return null;
      var s = legStats(fx, g, a, b, o);
      if (isDriving || isDrive(s, o)) {
        s.type = 'drive';
        var prev = segments[segments.length - 1];
        if (prev && prev.type === 'drive' && prev.i1 >= a - 1) {
          // Consecutive stretches of driving become one segment.
          var merged = legStats(fx, g, prev.i0, b, o);
          merged.type = 'drive';
          segments[segments.length - 1] = merged;
          return merged;
        }
        if (s.distance < o.minDriveDistance) return null;
        segments.push(s);
        return s;
      }
      if (s.vertical < R) return null;
      if (s.type === 'run' && s.distance < o.minRunDistance) return null;
      if (s.type === 'lift') {
        // A lift carries you somewhere: it ends well away from where it
        // began, and the ground covered while moving accounts for that. A
        // receiver wandering indoors satisfies neither.
        if (s.displacement < Math.max(o.minLiftDisplacement, o.minLiftRunout * s.vertical)) return null;
        if (s.distance < o.minLiftRunout * s.displacement) return null;
      }
      segments.push(s);
      return s;
    }
    var runNo = 0, liftNo = 0, driveNo = 0;
    for (i = 0; i < n; i++) fx[i].seg = -1;
    for (k = 0; k < segments.length; k++) {
      var ty = segments[k].type;
      segments[k].number = ty === 'run' ? ++runNo : ty === 'lift' ? ++liftNo : ++driveNo;
      // Tag only the stretch actually travelled. A leg runs from peak to
      // valley, and the time spent standing at either end (a lift queue, lunch
      // at the top) belongs to neither the run nor the lift when drawn.
      for (i = segments[k].a0; i <= segments[k].a1; i++) fx[i].seg = k;
    }

    var T = {
      runs: runNo, lifts: liftNo, drives: driveNo, driveDistance: 0,
      skiVertical: 0, liftVertical: 0,
      skiDistance: 0, liftDistance: 0,
      skiTime: 0, liftTime: 0,
      maxSpeed: 0, avgSkiSpeed: 0, maxSlope: 0,
      maxAlt: NaN, minAlt: NaN,
      altSource: altSource,
      tStart: n ? fx[0].t : NaN, tEnd: n ? fx[n - 1].t : NaN,
      elapsed: n ? fx[n - 1].t - fx[0].t : 0,
      fixes: n
    };
    for (k = 0; k < segments.length; k++) {
      var sg = segments[k];
      if (sg.type === 'run') {
        T.skiVertical += sg.vertical; T.skiDistance += sg.distance; T.skiTime += sg.moving;
        if (sg.maxSpeed > T.maxSpeed) T.maxSpeed = sg.maxSpeed;
        if (sg.maxSlope > T.maxSlope) T.maxSlope = sg.maxSlope;
      } else if (sg.type === 'lift') {
        T.liftVertical += sg.vertical; T.liftDistance += sg.distance; T.liftTime += sg.moving;
      } else {
        T.driveDistance += sg.distance;
      }
    }
    T.avgSkiSpeed = T.skiTime > 0 ? T.skiDistance / T.skiTime : 0;
    for (i = 0; i < n; i++) {
      if (!(fx[i].sa <= T.maxAlt)) T.maxAlt = fx[i].sa;
      if (!(fx[i].sa >= T.minAlt)) T.minAlt = fx[i].sa;
    }
    return { fixes: fx, segments: segments, totals: T };
  }

  /**
   * Compact, storable summary of an analysis, for history lists and season
   * totals. Small enough to keep alongside each track so the history screen
   * never has to re-read a whole day of fixes.
   *
   * @param {Object} result output of analyze()
   * @returns {Object} plain JSON-safe object
   */
  function summarize(result) {
    var T = result.totals, out = {}, keys = ['runs', 'lifts', 'drives', 'skiVertical', 'liftVertical', 'skiDistance',
      'liftDistance', 'skiTime', 'liftTime', 'maxSpeed', 'avgSkiSpeed', 'maxSlope', 'maxAlt', 'minAlt',
      'tStart', 'tEnd', 'elapsed', 'fixes', 'altSource'];
    for (var i = 0; i < keys.length; i++) {
      var v = T[keys[i]];
      out[keys[i]] = typeof v === 'number' ? (isFinite(v) ? Math.round(v * 100) / 100 : null) : v;
    }
    out.engine = ENGINE_VERSION;
    return out;
  }

  /**
   * Thin a day down to at most maxPoints samples for drawing.
   *
   * Each output sample stands for one time bucket and carries the bucket's
   * highest speed (so peaks survive) and its last altitude and position.
   *
   * @param {Object} result output of analyze()
   * @param {number} maxPoints upper bound on samples returned
   * @returns {{t: number[], alt: number[], v: number[], seg: number[], lat: number[], lon: number[]}}
   */
  function series(result, maxPoints) {
    var fx = result.fixes, n = fx.length;
    var out = { t: [], alt: [], v: [], seg: [], lat: [], lon: [] };
    if (!n) return out;
    var stride = Math.max(1, Math.ceil(n / Math.max(1, maxPoints)));
    for (var i = 0; i < n; i += stride) {
      var end = Math.min(n, i + stride), vmax = 0, last = end - 1;
      for (var j = i; j < end; j++) if (fx[j].v > vmax) vmax = fx[j].v;
      out.t.push(fx[last].t); out.alt.push(fx[last].sa); out.v.push(vmax);
      out.seg.push(fx[last].seg); out.lat.push(fx[last].lat); out.lon.push(fx[last].lon);
    }
    return out;
  }

  /**
   * Bump when a change to the analysis would alter stored summaries, so the
   * app knows to recompute them.
   */
  var ENGINE_VERSION = 2;

  return {
    DEFAULTS: DEFAULTS,
    ENGINE_VERSION: ENGINE_VERSION,
    analyze: analyze,
    summarize: summarize,
    series: series,
    haversine: haversine,
    // Exposed for tests.
    _cleanFixes: cleanFixes,
    _turningPoints: turningPoints,
    _baroAltitude: baroAltitude,
    _isDrive: isDrive,
    _withDefaults: withDefaults
  };
});
