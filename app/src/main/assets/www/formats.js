/**
 * Ski Tracker file formats.
 *
 * Reads and writes the track formats the app deals with:
 *   - the app's own fix log (CSV, one fix per line)
 *   - Ski Tracks ".skiz" exports (a ZIP holding Track.xml and Nodes.csv)
 *   - GPX 1.0 / 1.1 tracks
 *
 * Like engine.js this has no DOM or storage dependencies, so the same code
 * runs in the WebView, a desktop browser and Node. The only platform feature
 * used is DecompressionStream, for inflating ZIP entries.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SkiFormats = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /**
   * Column order of the app's fix log. The first eight columns match Ski
   * Tracks' Nodes.csv, so both files go through the same parser.
   *   t     epoch seconds
   *   lat, lon  degrees
   *   alt   metres as reported by the receiver (WGS84 ellipsoid on Android)
   *   brg   degrees true
   *   spd   m/s
   *   hacc, vacc  accuracy estimates, metres
   *   sacc  speed accuracy, m/s
   *   pres  barometric pressure, hPa
   *   msl   altitude above mean sea level, metres, when the device provides it
   */
  var CSV_COLUMNS = ['t', 'lat', 'lon', 'alt', 'brg', 'spd', 'hacc', 'vacc', 'sacc', 'pres', 'msl'];

  function num(s) {
    if (s === undefined || s === null || s === '') return NaN;
    var v = Number(s);
    return isFinite(v) ? v : NaN;
  }

  /**
   * Parse a fix log (the app's CSV or a Ski Tracks Nodes.csv).
   *
   * Lines starting with '#' are comments. Malformed lines are skipped rather
   * than aborting the whole file: a log cut short by a crash should still load.
   * When a line carries an MSL altitude it becomes fix.alt and the receiver's
   * raw value is kept as fix.ell.
   *
   * @param {string} text file contents
   * @returns {Array<Object>} fixes (see engine.js for the shape)
   */
  function parseCsv(text) {
    var out = [];
    var pos = 0, len = text.length;
    while (pos < len) {
      var nl = text.indexOf('\n', pos);
      if (nl < 0) nl = len;
      var line = text.substring(pos, nl);
      pos = nl + 1;
      if (!line || line.charCodeAt(0) === 35 /* # */) continue;
      var c = line.split(',');
      if (c.length < 4) continue;
      var t = num(c[0]), lat = num(c[1]), lon = num(c[2]);
      if (isNaN(t) || isNaN(lat) || isNaN(lon)) continue;
      var alt = num(c[3]), msl = num(c[10]);
      var f = {
        t: t, lat: lat, lon: lon,
        alt: isNaN(msl) ? alt : msl,
        brg: num(c[4]), spd: num(c[5]),
        hacc: num(c[6]), vacc: num(c[7]), sacc: num(c[8]), pres: num(c[9])
      };
      if (!isNaN(msl)) f.ell = alt;
      out.push(f);
    }
    levelMissingMsl(out);
    return out;
  }

  /**
   * Put every fix on the same altitude datum.
   *
   * The recorder writes a sea-level altitude only when the phone's
   * converter supplies one. If that drops out for a stretch, those fixes
   * carry the receiver's ellipsoid height instead, which in North America is
   * about 30 m lower, and the step would read as climbing or descending. The
   * gap between the two datums is almost constant over a ski area, so fixes
   * without a sea-level value are shifted by the median gap seen elsewhere
   * in the same log.
   *
   * @param {Array<Object>} fixes parsed fixes, modified in place
   */
  function levelMissingMsl(fixes) {
    var diffs = [], i;
    for (i = 0; i < fixes.length; i++) {
      var f = fixes[i];
      if (typeof f.ell === 'number' && isFinite(f.ell) && isFinite(f.alt)) diffs.push(f.alt - f.ell);
    }
    if (!diffs.length || diffs.length === fixes.length) return;
    diffs.sort(function (a, b) { return a - b; });
    var off = diffs[diffs.length >> 1];
    for (i = 0; i < fixes.length; i++) {
      var g = fixes[i];
      if (g.ell === undefined && isFinite(g.alt)) { g.ell = g.alt; g.alt = g.alt + off; }
    }
  }

  function fmt(v, digits) {
    return typeof v === 'number' && isFinite(v) ? v.toFixed(digits) : '';
  }

  /**
   * Serialise fixes to the app's fix log format.
   * @param {Array<Object>} fixes
   * @returns {string} CSV text with a one-line '#' header
   */
  function toCsv(fixes) {
    var lines = ['#skitracker v1 ' + CSV_COLUMNS.join(',')];
    for (var i = 0; i < fixes.length; i++) {
      var f = fixes[i];
      var hasMsl = typeof f.ell === 'number' && isFinite(f.ell);
      lines.push([
        fmt(f.t, 3), fmt(f.lat, 7), fmt(f.lon, 7),
        fmt(hasMsl ? f.ell : f.alt, 2), fmt(f.brg, 1), fmt(f.spd, 2),
        fmt(f.hacc, 1), fmt(f.vacc, 1), fmt(f.sacc, 2), fmt(f.pres, 2),
        hasMsl ? fmt(f.alt, 2) : ''
      ].join(','));
    }
    return lines.join('\n') + '\n';
  }

  // ---------------------------------------------------------------- ZIP

  /** Inflate a raw DEFLATE stream. */
  function inflateRaw(bytes) {
    if (typeof DecompressionStream === 'undefined') {
      return Promise.reject(new Error('This browser cannot unpack ZIP files (no DecompressionStream).'));
    }
    var ds = new DecompressionStream('deflate-raw');
    var writer = ds.writable.getWriter();
    // Write and close without awaiting: the readable side applies back-pressure,
    // so awaiting the write before reading would deadlock on large entries.
    writer.write(bytes).catch(function () {});
    writer.close().catch(function () {});
    return new Response(ds.readable).arrayBuffer().then(function (ab) { return new Uint8Array(ab); });
  }

  /**
   * Read every file out of a ZIP archive.
   *
   * Minimal reader for the archives Ski Tracks writes: stored or deflated
   * entries, no encryption, no ZIP64. Sizes and offsets come from the central
   * directory, which is authoritative even when local headers leave them zero.
   *
   * @param {ArrayBuffer|Uint8Array} data archive bytes
   * @returns {Promise<Object<string, Uint8Array>>} entry name -> contents
   */
  function unzip(data) {
    var u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
    var dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
    var n = u8.length;
    // End-of-central-directory record: search backwards past any ZIP comment.
    var eocd = -1;
    for (var i = n - 22; i >= 0 && i >= n - 22 - 65535; i--) {
      if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
    }
    if (eocd < 0) return Promise.reject(new Error('Not a ZIP archive.'));
    var count = dv.getUint16(eocd + 10, true);
    var p = dv.getUint32(eocd + 16, true);
    var jobs = [];
    var names = [];
    var dec = new TextDecoder('utf-8');
    for (var e = 0; e < count; e++) {
      if (p + 46 > n || dv.getUint32(p, true) !== 0x02014b50) {
        return Promise.reject(new Error('Corrupt ZIP directory.'));
      }
      var flags = dv.getUint16(p + 8, true);
      var method = dv.getUint16(p + 10, true);
      var csize = dv.getUint32(p + 20, true);
      var nameLen = dv.getUint16(p + 28, true);
      var extraLen = dv.getUint16(p + 30, true);
      var commentLen = dv.getUint16(p + 32, true);
      var local = dv.getUint32(p + 42, true);
      var name = dec.decode(u8.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;
      if (name.charAt(name.length - 1) === '/') continue; // directory entry
      if (flags & 1) return Promise.reject(new Error('Encrypted ZIP entries are not supported.'));
      if (local + 30 > n || dv.getUint32(local, true) !== 0x04034b50) {
        return Promise.reject(new Error('Corrupt ZIP entry: ' + name));
      }
      var start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      var body = u8.subarray(start, start + csize);
      names.push(name);
      if (method === 0) jobs.push(Promise.resolve(body));
      else if (method === 8) jobs.push(csize ? inflateRaw(body) : Promise.resolve(new Uint8Array(0)));
      else return Promise.reject(new Error('Unsupported ZIP compression in ' + name));
    }
    return Promise.all(jobs).then(function (bodies) {
      var out = {};
      for (var k = 0; k < names.length; k++) out[names[k]] = bodies[k];
      return out;
    });
  }

  // ---------------------------------------------------------------- XML helpers

  function unescapeXml(s) {
    return s.replace(/&(#x?[0-9a-fA-F]+|amp|lt|gt|quot|apos);/g, function (m, e) {
      if (e === 'amp') return '&';
      if (e === 'lt') return '<';
      if (e === 'gt') return '>';
      if (e === 'quot') return '"';
      if (e === 'apos') return "'";
      var code = e.charAt(1) === 'x' ? parseInt(e.substring(2), 16) : parseInt(e.substring(1), 10);
      return isFinite(code) ? String.fromCodePoint(code) : m;
    });
  }

  function escapeXml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  /** Value of one attribute on an XML start tag, or '' when absent. */
  function attr(tag, name) {
    var m = new RegExp('(?:^|\\s)' + name + '\\s*=\\s*("([^"]*)"|\'([^\']*)\')').exec(tag);
    return m ? unescapeXml(m[2] !== undefined ? m[2] : m[3]) : '';
  }

  /** Text of the first <name>...</name> child inside a fragment, or ''. */
  function childText(xml, name) {
    var m = new RegExp('<' + name + '(?:\\s[^>]*)?>([\\s\\S]*?)</' + name + '>').exec(xml);
    return m ? unescapeXml(m[1].replace(/^<!\[CDATA\[|\]\]>$/g, '').trim()) : '';
  }

  /** Minutes east of UTC from a "+hh:mm" / "-hh:mm" / "Z" suffix; NaN if none. */
  function tzOffsetMinutes(s) {
    var m = /([+-])(\d{2}):?(\d{2})$/.exec(s || '');
    if (m) return (m[1] === '-' ? -1 : 1) * (parseInt(m[2], 10) * 60 + parseInt(m[3], 10));
    return /Z$/.test(s || '') ? 0 : NaN;
  }

  // ---------------------------------------------------------------- Ski Tracks

  /**
   * Parse a Ski Tracks .skiz export.
   *
   * Uses Track.xml for the day's name, description and time zone, and
   * Nodes.csv for the fixes. Ski Tracks' own run/lift table (Segment.csv) is
   * returned untouched as text for tools that want to compare against it; the
   * app always re-derives runs and lifts with its own engine.
   *
   * @param {ArrayBuffer|Uint8Array} data file bytes
   * @returns {Promise<{meta: Object, fixes: Array<Object>, segmentCsv: string, trackXml: string}>}
   */
  function parseSkiz(data) {
    return unzip(data).then(function (files) {
      var dec = new TextDecoder('utf-8');
      var find = function (want) {
        for (var k in files) if (k.toLowerCase().replace(/^.*\//, '') === want) return dec.decode(files[k]);
        return '';
      };
      var nodes = find('nodes.csv');
      if (!nodes) throw new Error('No Nodes.csv in this .skiz file.');
      var xml = find('track.xml');
      var tag = (/<track\b[^>]*>/.exec(xml) || [''])[0];
      var fixes = parseCsv(nodes);
      var start = attr(tag, 'start');
      var tz = tzOffsetMinutes(attr(tag, 'tz') || start);
      return {
        meta: {
          name: attr(tag, 'name'),
          note: attr(tag, 'description'),
          activity: attr(tag, 'activity') || 'skiing',
          tzOffsetMin: isNaN(tz) ? null : tz,
          source: 'skiz',
          device: attr(tag, 'device')
        },
        fixes: fixes,
        segmentCsv: find('segment.csv'),
        trackXml: xml
      };
    });
  }

  // ---------------------------------------------------------------- GPX

  /**
   * Parse the track points of a GPX file.
   *
   * Works on the text directly instead of a DOM so it also runs under Node.
   * Reads lat/lon, <ele>, <time> and, when present, speed and course from
   * either GPX 1.0 elements or common 1.1 extensions.
   *
   * @param {string} text GPX document
   * @returns {{meta: Object, fixes: Array<Object>}}
   */
  function parseGpx(text) {
    var fixes = [];
    var re = /<trkpt\b([^>]*?)(?:\/>|>([\s\S]*?)<\/trkpt>)/g;
    var m, tz = NaN;
    while ((m = re.exec(text))) {
      var lat = num(attr(m[1], 'lat')), lon = num(attr(m[1], 'lon'));
      var body = m[2] || '';
      var timeStr = childText(body, 'time');
      var t = timeStr ? Date.parse(timeStr) / 1000 : NaN;
      if (isNaN(lat) || isNaN(lon) || isNaN(t)) continue;
      if (isNaN(tz)) tz = tzOffsetMinutes(timeStr);
      var spd = num(childText(body, 'speed'));
      if (isNaN(spd)) spd = num(childText(body, '[A-Za-z0-9_]+:speed'));
      var brg = num(childText(body, 'course'));
      if (isNaN(brg)) brg = num(childText(body, '[A-Za-z0-9_]+:course'));
      fixes.push({
        t: t, lat: lat, lon: lon, alt: num(childText(body, 'ele')),
        spd: spd, brg: brg,
        hacc: num(childText(body, '[A-Za-z0-9_]+:hacc')), vacc: num(childText(body, '[A-Za-z0-9_]+:vacc')),
        sacc: NaN, pres: NaN
      });
    }
    var trk = (/<trk\b[^>]*>([\s\S]*?)<trkseg/.exec(text) || ['', ''])[1];
    return {
      meta: {
        name: childText(trk, 'name') || childText((/<metadata>([\s\S]*?)<\/metadata>/.exec(text) || ['', ''])[1], 'name'),
        note: childText(trk, 'desc'),
        activity: 'skiing',
        tzOffsetMin: isNaN(tz) || tz === 0 ? null : tz,
        source: 'gpx'
      },
      fixes: fixes
    };
  }

  /**
   * Write a track as GPX 1.1.
   *
   * Speed, course and accuracy go into a namespaced <extensions> block, which
   * is where GPX 1.1 requires non-core fields to live. Altitude is written as
   * given (the app passes mean-sea-level altitude where it has it).
   *
   * @param {Object} meta track metadata (name, note)
   * @param {Array<Object>} fixes
   * @returns {string} GPX document
   */
  function toGpx(meta, fixes) {
    var out = [];
    out.push('<?xml version="1.0" encoding="UTF-8"?>');
    out.push('<gpx version="1.1" creator="Ski Tracker" xmlns="http://www.topografix.com/GPX/1/1" ' +
      'xmlns:st="https://github.com/jsimmo45/ski-tracker/gpx/1">');
    out.push('<trk>');
    out.push('<name>' + escapeXml((meta && meta.name) || 'Ski day') + '</name>');
    if (meta && meta.note) out.push('<desc>' + escapeXml(meta.note) + '</desc>');
    out.push('<type>skiing</type>');
    out.push('<trkseg>');
    for (var i = 0; i < fixes.length; i++) {
      var f = fixes[i];
      var s = '<trkpt lat="' + f.lat.toFixed(7) + '" lon="' + f.lon.toFixed(7) + '">';
      if (isFinite(f.alt)) s += '<ele>' + f.alt.toFixed(2) + '</ele>';
      s += '<time>' + new Date(Math.round(f.t * 1000)).toISOString() + '</time>';
      var ext = '';
      if (isFinite(f.spd)) ext += '<st:speed>' + f.spd.toFixed(2) + '</st:speed>';
      if (isFinite(f.brg)) ext += '<st:course>' + f.brg.toFixed(1) + '</st:course>';
      if (isFinite(f.hacc)) ext += '<st:hacc>' + f.hacc.toFixed(1) + '</st:hacc>';
      if (isFinite(f.vacc)) ext += '<st:vacc>' + f.vacc.toFixed(1) + '</st:vacc>';
      if (ext) s += '<extensions>' + ext + '</extensions>';
      out.push(s + '</trkpt>');
    }
    out.push('</trkseg>');
    out.push('</trk>');
    out.push('</gpx>');
    return out.join('\n') + '\n';
  }

  /**
   * Write an analysed day as KML for Google Earth.
   *
   * Runs and lifts become separate placemarks in two folders, clamped to the
   * ground so Google Earth drapes them over its own terrain (recorded GPS
   * altitude is a few metres off and would leave lines floating or buried).
   * Driving and time spent standing are left out. Lines are thinned to one
   * point every two seconds, which keeps a full day well under a megabyte.
   *
   * @param {Object} meta day metadata (name, note)
   * @param {Object} result output of SkiEngine.analyze()
   * @param {Object} [opts]
   * @param {function(Object, number): string} [opts.title] placemark name for a segment
   * @param {function(Object, number): string} [opts.describe] placemark description (plain text)
   * @param {function(Object, number): ?string} [opts.runColour] '#rrggbb' for a run, to override the default
   * @returns {string} KML document
   */
  function toKml(meta, result, opts) {
    opts = opts || {};
    var fx = result.fixes;
    // KML colours are aabbggrr.
    var kml = function (hex, alpha) { return (alpha || 'ff') + hex.substring(5, 7) + hex.substring(3, 5) + hex.substring(1, 3); };
    var styles = {}, out = [];
    var style = function (hex, width) {
      var id = 's' + hex.substring(1) + width;
      if (!styles[id]) styles[id] = '<Style id="' + id + '"><LineStyle><color>' + kml(hex) + '</color><width>' + width + '</width></LineStyle></Style>';
      return id;
    };
    var placemark = function (seg, k, styleId) {
      var coords = [], last = -Infinity;
      for (var i = seg.a0; i <= seg.a1; i++) {
        if (i !== seg.a1 && fx[i].t - last < 2) continue;
        last = fx[i].t;
        coords.push(fx[i].lon.toFixed(6) + ',' + fx[i].lat.toFixed(6));
      }
      if (coords.length < 2) return '';
      var name = opts.title ? opts.title(seg, k) : (seg.type === 'run' ? 'Run ' : 'Lift ') + seg.number;
      var desc = opts.describe ? opts.describe(seg, k) : '';
      return '<Placemark><name>' + escapeXml(name) + '</name>' + (desc ? '<description>' + escapeXml(desc) + '</description>' : '') +
        '<styleUrl>#' + styleId + '</styleUrl><LineString><tessellate>1</tessellate><altitudeMode>clampToGround</altitudeMode><coordinates>' +
        coords.join(' ') + '</coordinates></LineString></Placemark>';
    };
    var runs = [], lifts = [];
    result.segments.forEach(function (seg, k) {
      if (seg.type === 'run') {
        var c = (opts.runColour && opts.runColour(seg, k)) || '#2f7bff';
        runs.push(placemark(seg, k, style(c, 4)));
      } else if (seg.type === 'lift') {
        lifts.push(placemark(seg, k, style('#ffffff', 2.5)));
      }
    });
    out.push('<?xml version="1.0" encoding="UTF-8"?>');
    out.push('<kml xmlns="http://www.opengis.net/kml/2.2"><Document>');
    out.push('<name>' + escapeXml((meta && (meta.note || meta.name)) || 'Ski day') + '</name>');
    for (var id in styles) out.push(styles[id]);
    out.push('<Folder><name>Runs</name>' + runs.join('') + '</Folder>');
    out.push('<Folder><name>Lifts</name>' + lifts.join('') + '</Folder>');
    out.push('</Document></kml>');
    return out.join('\n') + '\n';
  }

  /**
   * Work out what kind of track file a blob is and parse it.
   *
   * @param {string} filename used only as a hint
   * @param {ArrayBuffer} data file bytes
   * @returns {Promise<{meta: Object, fixes: Array<Object>}>}
   */
  function parseAny(filename, data) {
    var u8 = new Uint8Array(data);
    var isZip = u8.length > 3 && u8[0] === 0x50 && u8[1] === 0x4b;
    if (isZip) return parseSkiz(u8);
    var text = new TextDecoder('utf-8').decode(u8);
    if (/<gpx[\s>]/i.test(text.substring(0, 2000))) return Promise.resolve(parseGpx(text));
    var fixes = parseCsv(text);
    if (!fixes.length) return Promise.reject(new Error('Unrecognised file: ' + filename));
    return Promise.resolve({
      meta: { name: String(filename || '').replace(/\.[^.]+$/, ''), note: '', activity: 'skiing', tzOffsetMin: null, source: 'csv' },
      fixes: fixes
    });
  }

  return {
    CSV_COLUMNS: CSV_COLUMNS,
    parseCsv: parseCsv,
    toCsv: toCsv,
    unzip: unzip,
    parseSkiz: parseSkiz,
    parseGpx: parseGpx,
    toGpx: toGpx,
    toKml: toKml,
    parseAny: parseAny
  };
});
