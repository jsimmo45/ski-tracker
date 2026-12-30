/**
 * Ski Tracker trail matching.
 *
 * Works out which marked trails each run was skied on, using the ski trail
 * data in OpenStreetMap, and from that how many runs were green, blue, black
 * or double black.
 *
 * Trail data comes from the Overpass API (a read-only query service for
 * OpenStreetMap). The page fetches it once per day of skiing and keeps a
 * compact copy with the day, so a day only needs the network the first time
 * it is looked at. Everything else here is a pure function, so it runs in the
 * WebView, a desktop browser and Node alike.
 *
 * Difficulty follows OpenStreetMap's piste:difficulty key, read the North
 * American way:
 *   novice, easy   green circle
 *   intermediate   blue square
 *   advanced       black diamond
 *   expert,extreme double black diamond
 *   freeride       off-piste (an orange oval on North American maps)
 *
 * The same query brings the area's lifts (OpenStreetMap's aerialway key),
 * so lift rides can be named too.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SkiTrails = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Display order, easiest first. 'none' is a run that was not on a mapped trail. */
  var LEVELS = ['green', 'blue', 'black', 'double', 'freeride', 'none'];

  /** How hard each level is, for picking a run's hardest trail. Freeride ranks with black. */
  var RANK = { green: 1, blue: 2, black: 3, freeride: 3, double: 4 };

  /** OpenStreetMap aerialway values that carry skiers uphill. */
  var LIFT_KINDS = ['chair_lift', 'gondola', 'cable_car', 'mixed_lift', 'drag_lift', 't-bar', 'j-bar', 'platter', 'rope_tow', 'magic_carpet'];

  var FROM_OSM = {
    novice: 'green', easy: 'green', intermediate: 'blue', advanced: 'black',
    expert: 'double', extreme: 'double', freeride: 'freeride'
  };

  var DEFAULTS = {
    /** A fix this close (m) to a trail's centre line, or inside a trail area, is on that trail. */
    maxDistance: 35,
    /** Once on a trail, stay on it while it is no more than this much (m) further than the nearest one. */
    stickiness: 12,
    /** A trail level counts towards a run's rating if the run spent this share of its matched distance on it... */
    minShare: 0.25,
    /** ...or at least this many metres. */
    minMetres: 400,
    /** Below this share of its distance on any mapped trail, a run is "not on a mapped trail". */
    minMatched: 0.3,
    /** Only steps at this speed (m/s) or more count, as for the engine's ski distance. */
    minSpeed: 1.5,
    /** A stretch away from every mapped trail counts as off-piste only if it is at least this long (m); shorter ones are GPS wander or a trail's edge. */
    minOffMetres: 50,
    /** ...or this long (m) at the very start or end of a run, where lift stations and base areas are often left unmapped. */
    minOffEdgeMetres: 120,
    /** In a run's route, a trail followed for less than this (m) is folded into its neighbour (a crossing, a merge). */
    minRouteMetres: 60,
    /** Margin (m) added around the day's track when asking for trail data. */
    margin: 250
  };

  /** Bump when matching changes in a way that alters stored tallies. */
  var VERSION = 2;

  var OVERPASS_URL = 'https://overpass-api.de/api/interpreter';

  function withDefaults(opts) {
    var o = {}, k;
    for (k in DEFAULTS) o[k] = DEFAULTS[k];
    if (opts) for (k in opts) if (opts[k] !== undefined) o[k] = opts[k];
    return o;
  }

  // ------------------------------------------------------------------ fetching

  /**
   * Bounding box of the runs in an analysed day, with a margin.
   *
   * @param {Object} result output of SkiEngine.analyze()
   * @param {number} [margin] metres
   * @returns {?{s: number, w: number, n: number, e: number}} null if the day has no runs
   */
  function bboxOfRuns(result, margin) {
    var s = Infinity, w = Infinity, n = -Infinity, e = -Infinity, fx = result.fixes, any = false;
    result.segments.forEach(function (seg) {
      if (seg.type !== 'run') return;
      for (var i = seg.a0; i <= seg.a1; i++) {
        var f = fx[i];
        if (f.lat < s) s = f.lat; if (f.lat > n) n = f.lat;
        if (f.lon < w) w = f.lon; if (f.lon > e) e = f.lon;
        any = true;
      }
    });
    if (!any) return null;
    var m = margin === undefined ? DEFAULTS.margin : margin;
    var dLat = m / 111320, dLon = m / (111320 * Math.cos((s + n) / 2 * Math.PI / 180));
    return { s: s - dLat, w: w - dLon, n: n + dLat, e: e + dLon };
  }

  /**
   * The Overpass query for every downhill trail in a box: trail ways, and
   * the route relations that often carry a trail's name and rating for the
   * ways that make it up.
   *
   * @param {{s: number, w: number, n: number, e: number}} b
   * @returns {string} Overpass QL
   */
  function overpassQuery(b) {
    var box = [b.s, b.w, b.n, b.e].map(function (v) { return v.toFixed(5); }).join(',');
    return '[out:json][timeout:30];(' +
      'way["piste:type"="downhill"](' + box + ');' +
      'relation["piste:type"="downhill"](' + box + ');' +
      'way["aerialway"~"^(' + LIFT_KINDS.join('|') + ')$"](' + box + ');' +
      ');out body geom;';
  }

  /** Full GET URL for a box. GET (not POST) so the request is a simple, cacheable one. */
  function overpassUrl(b) {
    return OVERPASS_URL + '?data=' + encodeURIComponent(overpassQuery(b));
  }

  // ------------------------------------------------------------------ parsing

  function levelOf(tags) {
    var d = tags && tags['piste:difficulty'];
    return d && FROM_OSM[d] ? FROM_OSM[d] : null;
  }

  function nameOf(tags) {
    if (!tags) return '';
    return tags['piste:name'] || tags.name || tags['piste:ref'] || tags.ref || '';
  }

  function isArea(tags, coords) {
    if (coords.length < 4) return false;
    var a = coords[0], z = coords[coords.length - 1];
    if (a[0] !== z[0] || a[1] !== z[1]) return false;
    return !!(tags && (tags.area === 'yes' || tags.landuse || tags.natural));
  }

  function round6(v) { return Math.round(v * 1e6) / 1e6; }

  /**
   * Turn an Overpass JSON answer into a compact list of trails.
   *
   * A way's own name and rating win; where a way has none, it takes them
   * from a route relation it belongs to. Ways that only appear as relation
   * members are added with the relation's name and rating.
   *
   * @param {Object} json parsed Overpass response
   * @returns {Array<{id: string, name: string, level: ?string, area: boolean, c: number[][]}>}
   *   c is [[lat, lon], ...] rounded to 6 decimals (about 10 cm)
   */
  function parseOverpass(json) {
    var ways = {}, order = [];
    var elements = (json && json.elements) || [];
    elements.forEach(function (el) {
      // Lifts come in the same answer; they are read by parseLifts().
      if (el.type !== 'way' || !el.geometry || !el.tags || el.tags['piste:type'] !== 'downhill') return;
      var c = el.geometry.filter(function (p) { return p && isFinite(p.lat) && isFinite(p.lon); })
        .map(function (p) { return [round6(p.lat), round6(p.lon)]; });
      if (c.length < 2) return;
      ways['w' + el.id] = { id: 'w' + el.id, name: nameOf(el.tags), level: levelOf(el.tags), area: isArea(el.tags, c), c: c };
      order.push('w' + el.id);
    });
    elements.forEach(function (el) {
      if (el.type !== 'relation' || !el.members) return;
      var rName = nameOf(el.tags), rLevel = levelOf(el.tags);
      var isMulti = el.tags && el.tags.type === 'multipolygon';
      el.members.forEach(function (m) {
        if (m.type !== 'way' || !m.geometry) return;
        var key = 'w' + m.ref, w = ways[key];
        if (w) {
          if (!w.name && rName) w.name = rName;
          if (!w.level && rLevel) w.level = rLevel;
          return;
        }
        var c = m.geometry.filter(function (p) { return p && isFinite(p.lat) && isFinite(p.lon); })
          .map(function (p) { return [round6(p.lat), round6(p.lon)]; });
        if (c.length < 2) return;
        ways[key] = { id: key, name: rName, level: rLevel, area: isMulti && isArea({ area: 'yes' }, c), c: c };
        order.push(key);
      });
    });
    return order.map(function (k) { return ways[k]; });
  }

  /**
   * The lifts in an Overpass answer.
   *
   * @param {Object} json parsed Overpass response
   * @returns {Array<{id: string, name: string, kind: string, c: number[][]}>}
   */
  function parseLifts(json) {
    var out = [];
    ((json && json.elements) || []).forEach(function (el) {
      if (el.type !== 'way' || !el.geometry || !el.tags || LIFT_KINDS.indexOf(el.tags.aerialway) < 0) return;
      var c = el.geometry.filter(function (p) { return p && isFinite(p.lat) && isFinite(p.lon); })
        .map(function (p) { return [round6(p.lat), round6(p.lon)]; });
      if (c.length < 2) return;
      out.push({ id: 'w' + el.id, name: el.tags.name || el.tags.ref || '', kind: el.tags.aerialway, c: c });
    });
    return out;
  }

  // ------------------------------------------------------------------ matching

  /**
   * Spatial index over trail geometry in a local flat projection (metres
   * east and north of a reference point). Accurate to well under a metre
   * across a ski area, and far cheaper than spherical distance.
   */
  function buildIndex(trails, lat0, lon0, cell) {
    var kx = 111320 * Math.cos(lat0 * Math.PI / 180), ky = 110540;
    var proj = function (lat, lon) { return [(lon - lon0) * kx, (lat - lat0) * ky]; };
    var grid = {};
    var segs = [];
    trails.forEach(function (t, ti) {
      var pts = t.c.map(function (p) { return proj(p[0], p[1]); });
      t._pts = pts;
      for (var i = 1; i < pts.length; i++) {
        var a = pts[i - 1], b = pts[i];
        var si = segs.length;
        segs.push([a[0], a[1], b[0], b[1], ti]);
        var x0 = Math.floor((Math.min(a[0], b[0]) - cell) / cell), x1 = Math.floor((Math.max(a[0], b[0]) + cell) / cell);
        var y0 = Math.floor((Math.min(a[1], b[1]) - cell) / cell), y1 = Math.floor((Math.max(a[1], b[1]) + cell) / cell);
        for (var gx = x0; gx <= x1; gx++) for (var gy = y0; gy <= y1; gy++) {
          var key = gx + ',' + gy;
          (grid[key] || (grid[key] = [])).push(si);
        }
      }
    });
    return { proj: proj, grid: grid, segs: segs, cell: cell };
  }

  function segDist(px, py, s) {
    var dx = s[2] - s[0], dy = s[3] - s[1];
    var len2 = dx * dx + dy * dy;
    var u = len2 > 0 ? ((px - s[0]) * dx + (py - s[1]) * dy) / len2 : 0;
    if (u < 0) u = 0; else if (u > 1) u = 1;
    var qx = s[0] + u * dx - px, qy = s[1] + u * dy - py;
    return Math.sqrt(qx * qx + qy * qy);
  }

  /** Point-in-polygon by ray casting, for trails mapped as areas. */
  function inside(px, py, pts) {
    var c = false;
    for (var i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      var a = pts[i], b = pts[j];
      if ((a[1] > py) !== (b[1] > py) && px < (b[0] - a[0]) * (py - a[1]) / (b[1] - a[1]) + a[0]) c = !c;
    }
    return c;
  }

  /** Distance (m) from a point to every trail within reach, as {trailIndex: metres}. */
  function nearby(ix, trails, px, py, reach) {
    var out = {};
    var gx = Math.floor(px / ix.cell), gy = Math.floor(py / ix.cell);
    var list = ix.grid[gx + ',' + gy];
    if (list) {
      for (var k = 0; k < list.length; k++) {
        var s = ix.segs[list[k]];
        var d = segDist(px, py, s);
        if (d <= reach && !(out[s[4]] <= d)) out[s[4]] = d;
      }
    }
    for (var ti in out) {
      var t = trails[ti];
      if (t.area && inside(px, py, t._pts)) out[ti] = 0;
    }
    // An area trail can contain the point while every edge is out of reach.
    trails.forEach(function (t, i) {
      if (t.area && out[i] === undefined && t._bb && px >= t._bb[0] && px <= t._bb[2] && py >= t._bb[1] && py <= t._bb[3] && inside(px, py, t._pts)) out[i] = 0;
    });
    return out;
  }

  /**
   * Match every run of a day to the trails it was skied on.
   *
   * Walks each run fix by fix. A fix belongs to the nearest trail within
   * opts.maxDistance, except that it stays with the trail it was already on
   * while that one is nearly as close: where two trails merge, this keeps a
   * run from flickering between them. The distance between fixes is credited
   * to the trail of the fix it ends at.
   *
   * A run's rating is its hardest level that holds at least opts.minShare of
   * the matched distance or opts.minMetres. A short black pitch between two
   * blues makes it a black run; crossing a black for a few metres does not.
   *
   * @param {Object} result output of SkiEngine.analyze()
   * @param {Array<Object>} trails output of parseOverpass()
   * @param {Object} [opts] overrides for DEFAULTS
   * @returns {Object<number, {level: string, name: string, matched: number, byLevel: Object<string, number>, trails: Array<{name: string, level: ?string, metres: number}>}>}
   *   keyed by segment index; runs only
   */
  function matchRuns(result, trails, opts) {
    var o = withDefaults(opts);
    var out = {};
    var fx = result.fixes;
    var runs = [];
    result.segments.forEach(function (s, k) { if (s.type === 'run') runs.push(k); });
    if (!runs.length) return out;
    if (!trails || !trails.length) {
      runs.forEach(function (k) { out[k] = { level: 'none', name: '', matched: 0, byLevel: {}, trails: [], route: [], off: 0, offRanges: [], known: false }; });
      return out;
    }
    var mid = fx[Math.floor(fx.length / 2)];
    var ix = buildIndex(trails, mid.lat, mid.lon, 60);
    trails.forEach(function (t) {
      if (!t.area) return;
      var bb = [Infinity, Infinity, -Infinity, -Infinity];
      t._pts.forEach(function (p) { bb[0] = Math.min(bb[0], p[0]); bb[1] = Math.min(bb[1], p[1]); bb[2] = Math.max(bb[2], p[0]); bb[3] = Math.max(bb[3], p[1]); });
      t._bb = bb;
    });

    runs.forEach(function (k) {
      var seg = result.segments[k];
      var perTrail = {}, total = 0, matched = 0, current = -1;
      var prev = null;
      var on = [], steps = [];   // per fix of the run: trail index (-1 = none) and metres credited
      for (var i = seg.a0; i <= seg.a1; i++) {
        var p = ix.proj(fx[i].lat, fx[i].lon);
        var step = prev ? Math.sqrt((p[0] - prev[0]) * (p[0] - prev[0]) + (p[1] - prev[1]) * (p[1] - prev[1])) : 0;
        prev = p;
        // Credit only real travel, as the engine counts it: no recording gaps,
        // no jitter while standing still.
        if (step > 200 || i === seg.a0 || Math.max(fx[i].v, fx[i - 1].v) < o.minSpeed) step = 0;
        total += step;
        var near = nearby(ix, trails, p[0], p[1], o.maxDistance + o.stickiness);
        var best = -1, bestD = Infinity;
        for (var ti in near) if (near[ti] < bestD) { bestD = near[ti]; best = +ti; }
        if (current >= 0 && near[current] !== undefined && near[current] <= o.maxDistance + o.stickiness && near[current] <= bestD + o.stickiness) {
          best = current;
          bestD = near[current];
        } else if (bestD > o.maxDistance) {
          best = -1;
        }
        current = best;
        on.push(best);
        steps.push(step);
        if (best >= 0) {
          perTrail[best] = (perTrail[best] || 0) + step;
          matched += step;
        }
      }
      var route = buildRoute(trails, seg.a0, on, steps, o);
      var byLevel = {}, list = [];
      for (var t in perTrail) {
        var tr = trails[t];
        var lvl = tr.level || 'unrated';
        byLevel[lvl] = (byLevel[lvl] || 0) + perTrail[t];
        list.push({ name: tr.name, level: tr.level, metres: perTrail[t] });
      }
      // Merge pieces of the same named trail for display.
      var merged = {};
      list.forEach(function (e) {
        var key = (e.name || '') + '|' + (e.level || '');
        if (merged[key]) merged[key].metres += e.metres; else merged[key] = { name: e.name, level: e.level, metres: e.metres };
      });
      list = Object.keys(merged).map(function (key) { return merged[key]; }).sort(function (a, b) { return b.metres - a.metres; });

      var level = 'none';
      if (total > 0 && matched >= o.minMatched * total) {
        var hardest = 0;
        for (var l in byLevel) {
          if (!RANK[l]) continue;
          if (byLevel[l] >= o.minShare * matched || byLevel[l] >= o.minMetres) {
            if (RANK[l] > hardest || (RANK[l] === hardest && l !== 'freeride')) { hardest = RANK[l]; level = l; }
          }
        }
        if (level === 'none') {
          // Matched, but only to trails with no rating, or the rated part is too small:
          // fall back to the rated level with the most distance, if any.
          var most = 0;
          for (var l2 in byLevel) if (RANK[l2] && byLevel[l2] > most) { most = byLevel[l2]; level = l2; }
        }
      }
      var named = list.filter(function (e) { return e.name; });
      var off = 0, offRanges = [];
      route.forEach(function (r) {
        if (r.off || r.level === 'freeride') { off += r.metres; offRanges.push([r.i0, r.i1]); }
      });
      out[k] = {
        level: level, name: named.length ? named[0].name : '', matched: total > 0 ? matched / total : 0, byLevel: byLevel, trails: list,
        route: route.map(function (r) { return { name: r.name, level: r.level, metres: r.metres, off: r.off, i0: r.i0, i1: r.i1 }; }),
        off: off, offRanges: offRanges, known: true
      };
    });
    trails.forEach(function (t) { delete t._pts; delete t._bb; });
    return out;
  }

  /**
   * A run's route: the trails it followed, in order, with the stretches away
   * from every mapped trail between them.
   *
   * Consecutive fixes on the same trail (same name and level; unnamed
   * trails of one level count as one) become one piece. Then, so that GPS
   * wander does not chop the route up:
   *   1. a stretch off every trail shorter than minOffMetres (minOffEdgeMetres
   *      at either end of the run) is counted as part of the trail before it
   *      (or after it, at the start of a run);
   *   2. a trail followed for less than minRouteMetres (a crossing, a short
   *      link) is folded into the piece before it (or after it);
   *   3. neighbouring pieces that are now the same are joined.
   * Distances are the matcher's moving distance, not the engine's.
   *
   * @param {Array} trails as for matchRuns()
   * @param {number} a0 index of the run's first fix
   * @param {number[]} on trail index for each fix of the run, -1 for none
   * @param {number[]} steps metres credited to each fix
   * @param {Object} o options
   * @returns {Array<{name: string, level: ?string, metres: number, off: boolean, i0: number, i1: number}>}
   *   i0 and i1 are fix indices in the day, for drawing
   */
  function buildRoute(trails, a0, on, steps, o) {
    var pieces = [];
    var keyOf = function (t) {
      if (t < 0) return 'off';
      var tr = trails[t];
      return (tr.name ? 'n:' + tr.name : 'u:') + '|' + (tr.level || '');
    };
    for (var j = 0; j < on.length; j++) {
      var key = keyOf(on[j]), last = pieces[pieces.length - 1];
      if (last && last.key === key) {
        last.i1 = a0 + j; last.metres += steps[j];
      } else {
        var tr = on[j] >= 0 ? trails[on[j]] : null;
        pieces.push({ key: key, name: tr ? tr.name || '' : '', level: tr ? tr.level || null : null, off: !tr, metres: steps[j], i0: a0 + j, i1: a0 + j });
      }
    }
    var fold = function (isShort) {
      var outP = [];
      for (var q = 0; q < pieces.length; q++) {
        var pc = pieces[q];
        if (isShort(pc, q === 0 || q === pieces.length - 1) && (outP.length || q + 1 < pieces.length)) {
          if (outP.length) {
            var before = outP[outP.length - 1];
            before.i1 = pc.i1; before.metres += pc.metres;
          } else {
            var after = pieces[q + 1];
            after.i0 = pc.i0; after.metres += pc.metres;
          }
          continue;
        }
        var prevP = outP[outP.length - 1];
        if (prevP && prevP.key === pc.key) { prevP.i1 = pc.i1; prevP.metres += pc.metres; } else outP.push(pc);
      }
      pieces = outP;
    };
    fold(function (pc, atEnd) { return pc.off && pc.metres < (atEnd ? o.minOffEdgeMetres : o.minOffMetres); });
    fold(function (pc) { return !pc.off && pc.metres < o.minRouteMetres; });
    fold(function () { return false; });   // join neighbours that are now the same
    return pieces;
  }

  /**
   * Count runs, vertical and distance per level.
   *
   * @param {Object} result output of SkiEngine.analyze()
   * @param {Object} matches output of matchRuns()
   * @returns {Object} keyed by LEVELS, each {runs, vertical, distance}; plus
   *   off: {runs, distance}, the runs that went off-piste (away from every
   *   mapped trail, or on a freeride route) and how far, in metres
   */
  function tally(result, matches) {
    var t = {};
    LEVELS.forEach(function (l) { t[l] = { runs: 0, vertical: 0, distance: 0 }; });
    t.off = { runs: 0, distance: 0 };
    result.segments.forEach(function (s, k) {
      if (s.type !== 'run') return;
      var m = matches[k], l = m ? m.level : 'none';
      if (!t[l]) l = 'none';
      t[l].runs++; t[l].vertical += s.vertical; t[l].distance += s.distance;
      if (m && m.off > 0) { t.off.runs++; t.off.distance += m.off; }
    });
    return t;
  }

  /**
   * Name each lift ride after the mapped lift it followed.
   *
   * A ride follows a lift if most of its fixes lie close to the lift's line
   * (a chairlift's cable runs straight, and GPS on a chair stays within a
   * few tens of metres of it). The lift with the most fixes close by wins,
   * if at least `share` of them are.
   *
   * @param {Object} result SkiEngine.analyze() output
   * @param {Array} lifts from parseLifts()
   * @param {Object} [opts] reach (m, default 45), share (default 0.6)
   * @returns {Object<number, {name: string, kind: string}>} keyed by segment index; rides that matched no lift are absent
   */
  function matchLifts(result, lifts, opts) {
    var reach = (opts && opts.reach) || 45, share = (opts && opts.share) || 0.6, out = {};
    if (!lifts || !lifts.length || !result.fixes.length) return out;
    var f0 = result.fixes[Math.floor(result.fixes.length / 2)];
    var kx = 111320 * Math.cos(f0.lat * Math.PI / 180), ky = 110540;
    var proj = function (lat, lon) { return [(lon - f0.lon) * kx, (lat - f0.lat) * ky]; };
    var lines = lifts.map(function (l) { return l.c.map(function (p) { return proj(p[0], p[1]); }); });
    var near = function (pt, line) {
      for (var i = 1; i < line.length; i++) {
        var ax = line[i - 1][0], ay = line[i - 1][1], dx = line[i][0] - ax, dy = line[i][1] - ay;
        var len2 = dx * dx + dy * dy, u = len2 > 0 ? ((pt[0] - ax) * dx + (pt[1] - ay) * dy) / len2 : 0;
        u = u < 0 ? 0 : u > 1 ? 1 : u;
        var ex = ax + u * dx - pt[0], ey = ay + u * dy - pt[1];
        if (ex * ex + ey * ey <= reach * reach) return true;
      }
      return false;
    };
    result.segments.forEach(function (s, k) {
      if (s.type !== 'lift') return;
      var step = Math.max(1, Math.floor((s.a1 - s.a0) / 60)), pts = [];
      for (var i = s.a0; i <= s.a1; i += step) pts.push(proj(result.fixes[i].lat, result.fixes[i].lon));
      var best = -1, bestShare = 0;
      lines.forEach(function (line, li) {
        var hits = 0;
        pts.forEach(function (pt) { if (near(pt, line)) hits++; });
        var f = pts.length ? hits / pts.length : 0;
        if (f > bestShare) { bestShare = f; best = li; }
      });
      if (best >= 0 && bestShare >= share) out[k] = { name: lifts[best].name, kind: lifts[best].kind };
    });
    return out;
  }

  // ------------------------------------------------------------------ where is this point?

  /** Words that already say a name is a lift's, so "lift" is not added after them. */
  var LIFT_WORD = /\b(lift|express|chair|quad|triple|double|six|gondola|tram|cable ?car|t-?bar|j-?bar|poma|platter|tow|carpet|funicular|bahn|télé\w*|tele\w*)\b/i;

  /**
   * A lift's name as it reads in a sentence: "Ballhooter" becomes
   * "Ballhooter lift", "Soaring Eagle Express" stays as it is.
   */
  function liftLabel(name) {
    var n = String(name || '').trim();
    if (!n) return '';
    return LIFT_WORD.test(n) ? n : n + ' lift';
  }

  /**
   * A function that says where a point is on the trail map: on which trail,
   * or on or beside which lift. Built once for an area's trails and lifts,
   * then asked for one point at a time (a friend's shared position).
   *
   * A position is one point, so on its own it cannot tell someone skiing
   * under a lift from someone riding it. The caller passes how fast the
   * point is climbing when it knows (from two positions a few seconds
   * apart), which settles it: lifts go up, skiers go down. Without that, or
   * standing still, the nearer of the two wins, and a lift is "by", not
   * "riding".
   *
   * @param {Array<Object>} trails output of parseOverpass()
   * @param {Array<Object>} lifts output of parseLifts()
   * @param {Object} [opts] trailReach (m, default 40), liftReach (m, default 40),
   *   climbing (m/s, default 0.4): at least this fast up counts as riding a
   *   lift, this fast down as skiing
   * @returns {function(number, number, ?number): ?{kind: string, name: string, level: ?string, riding: boolean, metres: number}}
   *   called with lat, lon and the climb rate in m/s (null if unknown);
   *   returns null when the point is near nothing on the map. kind is
   *   'trail' or 'lift'; name may be '' for an unnamed one.
   */
  function locator(trails, lifts, opts) {
    var o = opts || {};
    var trailReach = o.trailReach || 40, liftReach = o.liftReach || 40, climbing = o.climbing || 0.4;
    // Private copies: the indexes add fields, and the caller's lists may be shared with a day's matcher.
    var ts = (trails || []).map(function (t) { return { name: t.name, level: t.level, area: t.area, c: t.c }; });
    var ls = (lifts || []).map(function (l) { return { name: l.name, kind: l.kind, c: l.c }; });
    var first = ts.length ? ts[0].c[0] : ls.length ? ls[0].c[0] : null;
    if (!first) return function () { return null; };
    var tix = buildIndex(ts, first[0], first[1], 60), lix = buildIndex(ls, first[0], first[1], 60);
    ts.forEach(function (t) {
      if (!t.area) return;
      var bb = [Infinity, Infinity, -Infinity, -Infinity];
      t._pts.forEach(function (p) { bb[0] = Math.min(bb[0], p[0]); bb[1] = Math.min(bb[1], p[1]); bb[2] = Math.max(bb[2], p[0]); bb[3] = Math.max(bb[3], p[1]); });
      t._bb = bb;
    });
    /** The nearest of the things within reach, named ones first: {i, d} or null. */
    var nearest = function (ix, list, p, reach) {
      var near = nearby(ix, list, p[0], p[1], reach), best = null;
      for (var k in near) {
        var cand = { i: Number(k), d: near[k], named: !!list[k].name };
        if (!best || (cand.named && !best.named) || (cand.named === best.named && cand.d < best.d)) best = cand;
      }
      return best;
    };
    return function (lat, lon, climb) {
      if (!isFinite(lat) || !isFinite(lon)) return null;
      var p = tix.proj(lat, lon);
      var t = nearest(tix, ts, p, trailReach), l = nearest(lix, ls, p, liftReach);
      if (!t && !l) return null;
      var up = typeof climb === 'number' && isFinite(climb) && climb >= climbing;
      var down = typeof climb === 'number' && isFinite(climb) && climb <= -climbing;
      var lift = l && (up || !t || (!down && l.d < t.d));
      if (lift) return { kind: 'lift', name: ls[l.i].name || '', level: null, riding: up, metres: l.d };
      return { kind: 'trail', name: ts[t.i].name || '', level: ts[t.i].level || null, riding: false, metres: t.d };
    };
  }

  /**
   * Every named trail skied in a day, from the runs' routes: how many runs
   * used it, the top speed on it, and when it was first and last skied.
   * A trail skied twice within one run (left and rejoined) counts once for
   * that run. Pieces of one trail mapped with different ratings count as
   * one trail, under the hardest.
   *
   * @param {Object} result SkiEngine.analyze() output
   * @param {Object} matches matchRuns() output
   * @returns {Array<{name: string, level: ?string, times: number, runs: number[],
   *   topSpeed: number, first: number, last: number, metres: number}>}
   *   runs are segment indices in time order; first and last are times (s)
   *   the trail was entered; topSpeed in m/s; unsorted
   */
  function trailStats(result, matches) {
    var by = {}, fx = result.fixes;
    result.segments.forEach(function (s, k) {
      var m = matches && matches[k];
      if (s.type !== 'run' || !m || !m.route) return;
      m.route.forEach(function (r) {
        if (r.off || !r.name || !(r.i1 >= r.i0)) return;
        var e = by[r.name];
        if (!e) e = by[r.name] = { name: r.name, level: null, times: 0, runs: [], topSpeed: 0, first: Infinity, last: -Infinity, metres: 0 };
        if (r.level && (!e.level || (RANK[r.level] || 0) > (RANK[e.level] || 0))) e.level = r.level;
        if (e.runs[e.runs.length - 1] !== k) { e.runs.push(k); e.times++; }
        e.metres += r.metres;
        var t = fx[r.i0].t;
        if (t < e.first) e.first = t;
        if (t > e.last) e.last = t;
        for (var i = r.i0; i <= r.i1; i++) if (fx[i].v > e.topSpeed) e.topSpeed = fx[i].v;
      });
    });
    return Object.keys(by).map(function (n) { return by[n]; });
  }

  /** Add one tally into another (for season totals). */
  function addTally(into, t) {
    LEVELS.forEach(function (l) {
      into[l] = into[l] || { runs: 0, vertical: 0, distance: 0 };
      if (!t || !t[l]) return;
      into[l].runs += t[l].runs || 0; into[l].vertical += t[l].vertical || 0; into[l].distance += t[l].distance || 0;
    });
    into.off = into.off || { runs: 0, distance: 0 };
    if (t && t.off) { into.off.runs += t.off.runs || 0; into.off.distance += t.off.distance || 0; }
    return into;
  }

  return {
    LEVELS: LEVELS,
    DEFAULTS: DEFAULTS,
    VERSION: VERSION,
    bboxOfRuns: bboxOfRuns,
    overpassQuery: overpassQuery,
    overpassUrl: overpassUrl,
    parseOverpass: parseOverpass,
    parseLifts: parseLifts,
    matchRuns: matchRuns,
    matchLifts: matchLifts,
    locator: locator,
    liftLabel: liftLabel,
    trailStats: trailStats,
    tally: tally,
    addTally: addTally
  };
});
