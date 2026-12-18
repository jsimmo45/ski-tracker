/**
 * Ski Tracker user interface.
 *
 * One page, four views (Record, Days, one Day, Settings). All numbers come
 * from engine.js; this file only fetches fixes through the bridge, asks the
 * engine to analyse them, and draws the result.
 *
 * The page talks to the phone through `window.Android`, a small object the
 * Android app injects (see JsBridge.kt). When that object is missing, as in a
 * desktop browser, a stand-in that keeps tracks in memory is used instead, so
 * the whole interface can be opened and tested without a phone.
 */
(function () {
  'use strict';

  var E = window.SkiEngine;
  var F = window.SkiFormats;

  // ------------------------------------------------------------------ settings

  /** Small persistent key/value store. Storage can be unavailable or throw, so every access is guarded. */
  var Settings = {
    get: function (key, fallback) {
      try {
        var v = window.localStorage.getItem('skitracker.' + key);
        return v === null ? fallback : JSON.parse(v);
      } catch (e) { return fallback; }
    },
    set: function (key, value) {
      try { window.localStorage.setItem('skitracker.' + key, JSON.stringify(value)); } catch (e) { /* not fatal */ }
    }
  };

  // ------------------------------------------------------------------ units and formatting

  var UNITS = {
    imperial: { vert: 3.28084, vertUnit: 'ft', dist: 1 / 1609.344, distUnit: 'mi', speed: 2.236936, speedUnit: 'mph' },
    metric: { vert: 1, vertUnit: 'm', dist: 1 / 1000, distUnit: 'km', speed: 3.6, speedUnit: 'km/h' }
  };

  function units() { return UNITS[Settings.get('units', 'imperial')] || UNITS.imperial; }

  var nf0 = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  var nf1 = new Intl.NumberFormat('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });

  function ok(x) { return typeof x === 'number' && isFinite(x); }

  /** Vertical or altitude in the user's unit, as a bare number string. */
  function vertNum(m) { return ok(m) ? nf0.format(m * units().vert) : '–'; }
  function distNum(m) { return ok(m) ? nf1.format(m * units().dist) : '–'; }
  function speedNum(v) { return ok(v) ? nf1.format(v * units().speed) : '–'; }

  /** "1 h 24 min" for long spans, "3:05" for short ones. */
  function duration(sec) {
    if (!ok(sec)) return '–';
    sec = Math.max(0, Math.round(sec));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    if (h > 0) return h + ' h ' + (m < 10 ? '0' : '') + m + ' min';
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  /** Stopwatch style "2:14:07". */
  function stopwatch(sec) {
    sec = Math.max(0, Math.floor(sec));
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h + ':' + (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  /**
   * A Date whose UTC fields read as local wall-clock time at the given offset.
   * Tracks carry the UTC offset they were recorded at, so a day skied in
   * another time zone still shows the times that were on the lift clock.
   */
  function wall(t, offMin) { return new Date((t + offMin * 60) * 1000); }

  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  function clock(t, offMin) {
    var d = wall(t, offMin), h = d.getUTCHours(), m = d.getUTCMinutes();
    return ((h + 11) % 12 + 1) + ':' + (m < 10 ? '0' : '') + m + (h < 12 ? ' AM' : ' PM');
  }

  function dateLong(t, offMin) {
    var d = wall(t, offMin);
    return DOW[d.getUTCDay()] + ', ' + MON[d.getUTCMonth()] + ' ' + d.getUTCDate() + ', ' + d.getUTCFullYear();
  }

  function dateShort(t, offMin) {
    var d = wall(t, offMin);
    return DOW[d.getUTCDay()] + ', ' + MON[d.getUTCMonth()] + ' ' + d.getUTCDate();
  }

  /** Ski seasons run July to June; returns the starting year. */
  function seasonOf(t, offMin) {
    var d = wall(t, offMin);
    return d.getUTCMonth() >= 6 ? d.getUTCFullYear() : d.getUTCFullYear() - 1;
  }

  function seasonLabel(y) { return y + '–' + String((y + 1) % 100).padStart(2, '0') + ' season'; }

  function esc(s) {
    return String(s === undefined || s === null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function $(id) { return document.getElementById(id); }

  // ------------------------------------------------------------------ bridge

  /**
   * The phone. Every method is synchronous and returns plain data; anything
   * the phone has to ask the user about (permissions, where to save a file)
   * is reported back later through window.onNativeEvent.
   */
  function androidBridge(A) {
    return {
      kind: 'android',
      getState: function () { return JSON.parse(A.getState()); },
      start: function () { A.startRecording(); },
      stop: function () { A.stopRecording(); },
      list: function () { return JSON.parse(A.listTracks()); },
      read: function (id) { return A.readTrack(id); },
      tail: function (id, from) { return JSON.parse(A.readTrackTail(id, String(from))); },
      writeMeta: function (id, meta) { A.writeMeta(id, JSON.stringify(meta)); },
      create: function (meta, csv) { return A.createTrack(JSON.stringify(meta), csv); },
      remove: function (id) { A.deleteTrack(id); },
      saveFile: function (name, mime, base64) { A.saveFile(name, mime, base64); },
      open: function (what) { A.openSettings(what); },
      info: function () { return JSON.parse(A.appInfo()); }
    };
  }

  /**
   * Stand-in for the phone when the page is opened in a plain browser.
   *
   * Tracks live in memory. "Recording" replays window.__demoCsv (a fix log)
   * at many times real speed, which is enough to exercise the live screen.
   * Tracks listed in window.__seedTracks ({meta, csv}) are present from the
   * start.
   */
  function mockBridge() {
    var tracks = {};
    var rec = null;
    (window.__seedTracks || []).forEach(function (s) { tracks[s.meta.id] = { meta: s.meta, csv: s.csv }; });
    function download(name, mime, base64) {
      var a = document.createElement('a');
      a.href = 'data:' + mime + ';base64,' + base64;
      a.download = name;
      document.body.appendChild(a); a.click(); a.remove();
    }
    return {
      kind: 'mock',
      getState: function () {
        var last = null;
        if (rec && rec.shown > 0) {
          var f = rec.fixes[rec.shown - 1];
          last = { t: f.t, lat: f.lat, lon: f.lon, alt: f.alt, spd: f.spd, hacc: f.hacc };
        }
        return {
          recording: !!rec, trackId: rec ? rec.id : null,
          startedMs: rec ? Date.now() - (rec.shown ? (rec.fixes[rec.shown - 1].t - rec.fixes[0].t) * 1000 : 0) : 0,
          fixCount: rec ? rec.shown : 0, last: last, lastFixAgeMs: rec && rec.shown ? 400 : -1,
          gpsEnabled: true, hasLocationPermission: true, hasNotificationPermission: true,
          ignoringBatteryOptimizations: true, hasBarometer: false,
          tzOffsetMin: -new Date().getTimezoneOffset()
        };
      },
      start: function () {
        if (rec) return;
        if (!window.__demoCsv) { toast('Recording needs the Android app.'); return; }
        var fixes = F.parseCsv(window.__demoCsv);
        var id = 'rec-' + Math.round(fixes[0].t);
        rec = { id: id, fixes: fixes, shown: 0, lines: ['#skitracker v1 demo'] };
        tracks[id] = { meta: { id: id, name: '', note: '', source: 'recorded', startMs: fixes[0].t * 1000, tzOffsetMin: -new Date().getTimezoneOffset() }, csv: '' };
        var step = window.__demoStep || 40;
        rec.timer = setInterval(function () {
          var end = Math.min(rec.fixes.length, rec.shown + step);
          rec.lines.push(F.toCsv(rec.fixes.slice(rec.shown, end)).split('\n').slice(1).join('\n').trim());
          rec.shown = end;
          tracks[id].csv = rec.lines.join('\n') + '\n';
          if (end >= rec.fixes.length) clearInterval(rec.timer);
        }, 200);
      },
      stop: function () { if (rec) { clearInterval(rec.timer); rec = null; } },
      list: function () { return Object.keys(tracks).map(function (k) { return tracks[k].meta; }); },
      read: function (id) { return tracks[id] ? tracks[id].csv : ''; },
      tail: function (id, from) {
        var csv = tracks[id] ? tracks[id].csv : '';
        return { text: csv.substring(from), next: csv.length };
      },
      writeMeta: function (id, meta) { if (tracks[id]) tracks[id].meta = meta; },
      create: function (meta, csv) {
        if (tracks[meta.id]) return '';
        tracks[meta.id] = { meta: meta, csv: csv };
        return meta.id;
      },
      remove: function (id) { delete tracks[id]; },
      saveFile: function (name, mime, base64) {
        download(name, mime, base64);
        setTimeout(function () { window.onNativeEvent({ type: 'saved', ok: true, name: name }); }, 50);
      },
      open: function () { toast('Phone settings open from the Android app.'); },
      info: function () { return { version: 'browser preview', versionCode: 0, device: navigator.userAgent, sdk: 0 }; }
    };
  }

  var Bridge = window.Android ? androidBridge(window.Android) : mockBridge();

  // ------------------------------------------------------------------ state

  /**
   * Everything the interface knows, in one inspectable object
   * (window.DEBUG_STATE from devtools).
   */
  var S = {
    view: 'record',
    native: null,           // last state reported by the phone
    live: { id: null, offset: 0, fixes: [], result: null, analysed: -1, mode: '', confirm: false },
    days: [],               // track metadata, newest first
    season: null,           // starting year of the season shown on Days
    day: null,              // the day open in detail
    busy: ''                // progress text for imports and re-analysis
  };
  window.DEBUG_STATE = S;

  function deviceOffset() {
    return S.native && ok(S.native.tzOffsetMin) ? S.native.tzOffsetMin : -new Date().getTimezoneOffset();
  }

  function offsetOf(meta) { return meta && ok(meta.tzOffsetMin) ? meta.tzOffsetMin : deviceOffset(); }

  /** Engine options that depend on where a track came from. */
  function analyseOpts(meta, live) {
    return { filtered: !!(meta && (meta.filtered || meta.source === 'skiz')), live: !!live };
  }

  function startSeconds(meta) {
    if (meta.summary && ok(meta.summary.tStart)) return meta.summary.tStart;
    return (meta.startMs || 0) / 1000;
  }

  // ------------------------------------------------------------------ small UI helpers

  var toastTimer = 0;
  function toast(msg) {
    var el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('show'); }, 3200);
  }

  /**
   * Ask a question in a modal dialog.
   *
   * @param {Object} q title, body (plain text), fields [{name, label, value}],
   *   confirm (button label), danger (style the confirm button as destructive)
   * @returns {Promise<Object|null>} field values keyed by name, or null if dismissed
   */
  function ask(q) {
    return new Promise(function (resolve) {
      var dlg = $('dlg'), form = $('dlg-form');
      var html = '<h2>' + esc(q.title) + '</h2>';
      if (q.body) html += '<p>' + esc(q.body) + '</p>';
      (q.fields || []).forEach(function (f) {
        html += '<label for="dlg-' + f.name + '">' + esc(f.label) + '</label>' +
          '<input type="text" id="dlg-' + f.name + '" name="' + f.name + '" value="' + esc(f.value || '') + '" autocomplete="off">';
      });
      html += '<div class="btn-row"><button class="btn" value="cancel" formnovalidate>Cancel</button>' +
        '<button class="btn ' + (q.danger ? 'danger' : 'primary') + '" value="ok">' + esc(q.confirm || 'OK') + '</button></div>';
      form.innerHTML = html;
      dlg.onclose = function () {
        if (dlg.returnValue !== 'ok') { resolve(null); return; }
        var out = {};
        (q.fields || []).forEach(function (f) { out[f.name] = form.elements[f.name].value.trim(); });
        resolve(out);
      };
      dlg.returnValue = '';
      dlg.showModal();
    });
  }

  /** Let the browser paint before carrying on with a long job. */
  function breathe() { return new Promise(function (r) { setTimeout(r, 0); }); }

  /** UTF-8 text to base64, in chunks so large tracks do not overflow the call stack. */
  function toBase64(text) {
    var bytes = new TextEncoder().encode(text), bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return window.btoa(bin);
  }

  // ------------------------------------------------------------------ navigation

  function show(view) {
    S.view = view;
    ['record', 'days', 'day', 'settings'].forEach(function (v) { $('view-' + v).hidden = v !== view; });
    var tab = view === 'day' ? 'days' : view;
    Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function (b) {
      if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    window.scrollTo(0, 0);
    if (view === 'record') tick();
    if (view === 'days') renderDays();
    if (view === 'settings') renderSettings();
  }

  // ------------------------------------------------------------------ profile chart

  var COLORS = { piste: '#1756c9', ink: '#12233b', ink2: '#4a5b70', rule: '#d3dde6', idle: '#9fb0c0' };

  /**
   * Draw a day's altitude against time.
   *
   * Runs are filled and stroked in piste blue; lifts are a dashed ink line,
   * the way a trail map draws them; anything else is a thin grey line. The
   * canvas is sized in device pixels so the line stays crisp on dense screens.
   *
   * @param {HTMLCanvasElement} canvas
   * @param {Object} ser output of SkiEngine.series()
   * @param {Array<Object>} segs engine segments (for run/lift type lookup)
   * @param {Object} opt offMin (UTC offset), axis (draw time axis), selected
   *   (segment index or -1), cursor (sample index or -1)
   * @returns {?{x: function(number): number, t0: number, t1: number}} scale
   *   helpers for hit-testing, or null if the canvas has no size yet
   */
  function drawProfile(canvas, ser, segs, opt) {
    var dpr = window.devicePixelRatio || 1;
    var w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h) return null;
    if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
      canvas.width = Math.round(w * dpr); canvas.height = Math.round(h * dpr);
    }
    var ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, w, h);
    var n = ser.t.length;
    var padT = 16, padB = opt.axis ? 24 : 8;
    if (n < 2) {
      ctx.strokeStyle = COLORS.rule; ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.moveTo(0, h - padB); ctx.lineTo(w, h - padB); ctx.stroke();
      return null;
    }
    var t0 = ser.t[0], t1 = ser.t[n - 1], i;
    var lo = Infinity, hi = -Infinity;
    for (i = 0; i < n; i++) { if (ser.alt[i] < lo) lo = ser.alt[i]; if (ser.alt[i] > hi) hi = ser.alt[i]; }
    var realLo = lo, realHi = hi;
    if (hi - lo < 40) { var mid = (hi + lo) / 2; lo = mid - 20; hi = mid + 20; } // a flat day should look flat
    lo -= (hi - lo) * 0.08;
    var X = function (t) { return (t - t0) / (t1 - t0 || 1) * w; };
    var Y = function (a) { return padT + (1 - (a - lo) / (hi - lo)) * (h - padT - padB); };
    var base = h - padB;

    // Time axis.
    if (opt.axis) {
      var span = t1 - t0, step = span > 5400 ? 3600 : span > 1800 ? 900 : 300;
      var off = opt.offMin * 60;
      ctx.font = '500 11.5px Archivo, system-ui, sans-serif';
      ctx.fillStyle = COLORS.ink2; ctx.strokeStyle = COLORS.rule; ctx.lineWidth = 1;
      ctx.textBaseline = 'alphabetic';
      for (var tt = Math.ceil((t0 + off) / step) * step - off; tt <= t1; tt += step) {
        var x = Math.round(X(tt)) + 0.5;
        ctx.beginPath(); ctx.moveTo(x, padT - 6); ctx.lineTo(x, base); ctx.stroke();
        var d = wall(tt, opt.offMin), hh = d.getUTCHours(), mm = d.getUTCMinutes();
        var label = step === 3600 ? ((hh + 11) % 12 + 1) + (hh < 12 ? ' AM' : ' PM') : ((hh + 11) % 12 + 1) + ':' + (mm < 10 ? '0' : '') + mm;
        if (x < w - 34) ctx.fillText(label, x + 4, h - 7);
      }
    }

    // Contiguous spans of the same segment.
    var spans = [], a = 0;
    for (i = 1; i <= n; i++) {
      if (i === n || ser.seg[i] !== ser.seg[a]) { spans.push([a, i - 1, ser.seg[a]]); a = i; }
    }
    spans.forEach(function (sp) {
      var s = sp[0] > 0 ? sp[0] - 1 : sp[0], e = sp[1], k;
      var seg = sp[2] >= 0 ? segs[sp[2]] : null;
      var type = seg ? seg.type : 'idle';
      ctx.beginPath();
      ctx.moveTo(X(ser.t[s]), Y(ser.alt[s]));
      for (k = s + 1; k <= e; k++) ctx.lineTo(X(ser.t[k]), Y(ser.alt[k]));
      if (type === 'run') {
        ctx.save();
        ctx.lineTo(X(ser.t[e]), base); ctx.lineTo(X(ser.t[s]), base); ctx.closePath();
        ctx.globalAlpha = sp[2] === opt.selected ? 0.5 : 0.16;
        ctx.fillStyle = COLORS.piste; ctx.fill();
        ctx.restore();
        ctx.beginPath();
        ctx.moveTo(X(ser.t[s]), Y(ser.alt[s]));
        for (k = s + 1; k <= e; k++) ctx.lineTo(X(ser.t[k]), Y(ser.alt[k]));
      }
      ctx.setLineDash(type === 'lift' ? [5, 4] : []);
      ctx.lineWidth = type === 'run' ? 2.4 : type === 'lift' ? (sp[2] === opt.selected ? 2.6 : 1.4) : 1.4;
      ctx.strokeStyle = type === 'run' ? COLORS.piste : type === 'lift' ? COLORS.ink : COLORS.idle;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.setLineDash([]);
    });

    // Baseline and altitude range.
    ctx.strokeStyle = COLORS.ink; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(0, base + 0.5); ctx.lineTo(w, base + 0.5); ctx.stroke();
    if (opt.axis) {
      ctx.font = '600 11.5px Archivo, system-ui, sans-serif';
      ctx.fillStyle = COLORS.ink2; ctx.textAlign = 'right'; ctx.textBaseline = 'alphabetic';
      [[vertNum(realHi) + ' ' + units().vertUnit, 12], [vertNum(realLo) + ' ' + units().vertUnit, base - 5]].forEach(function (lab) {
        var tw = ctx.measureText(lab[0]).width;
        ctx.fillStyle = 'rgba(255,255,255,0.86)';
        ctx.fillRect(w - 12 - tw, lab[1] - 11, tw + 8, 14);
        ctx.fillStyle = COLORS.ink2;
        ctx.fillText(lab[0], w - 8, lab[1]);
      });
      ctx.textAlign = 'left';
    }

    // Scrub cursor.
    if (opt.cursor >= 0 && opt.cursor < n) {
      var cx = X(ser.t[opt.cursor]), cy = Y(ser.alt[opt.cursor]);
      ctx.strokeStyle = COLORS.ink; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.moveTo(cx, padT - 6); ctx.lineTo(cx, base); ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.strokeStyle = COLORS.ink; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(cx, cy, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
    return { x: X, t0: t0, t1: t1 };
  }

  // ------------------------------------------------------------------ Record view

  /** Fetch any fixes written since the last look and re-run the analysis when enough have arrived. */
  function pullLive(st) {
    var L = S.live;
    if (L.id !== st.trackId) {
      S.live = L = { id: st.trackId, offset: 0, fixes: [], result: null, analysed: -1, mode: L.mode, confirm: false };
    }
    if (st.fixCount !== L.fixes.length || L.offset === 0) {
      var tail = Bridge.tail(L.id, L.offset);
      if (tail && tail.text) {
        var more = F.parseCsv(tail.text);
        for (var i = 0; i < more.length; i++) L.fixes.push(more[i]);
      }
      if (tail && ok(tail.next)) L.offset = tail.next;
    }
    // Re-analysing a full day takes tens of milliseconds, so do it every few
    // seconds, not every tick.
    var every = L.fixes.length > 15000 ? 10 : 5;
    if (L.analysed < 0 || L.fixes.length - L.analysed >= every) {
      L.result = E.analyze(L.fixes, analyseOpts(null, true));
      L.series = E.series(L.result, 600);
      L.analysed = L.fixes.length;
    }
  }

  /** Things that would stop a recording from working, with a button that fixes each. */
  function renderAlerts(st) {
    var html = '';
    if (Bridge.kind === 'android') {
      if (!st.hasLocationPermission) {
        html += '<div class="alert">Location access is off. Recording needs precise location.' +
          '<br><button class="btn" data-open="location-permission">Allow location</button></div>';
      } else if (!st.gpsEnabled) {
        html += '<div class="alert">Location is turned off on this phone.' +
          '<br><button class="btn" data-open="location">Open location settings</button></div>';
      }
      if (!st.ignoringBatteryOptimizations) {
        html += '<div class="alert">Battery saving can stop a recording while the screen is off.' +
          '<br><button class="btn" data-open="battery">Allow background use</button></div>';
      }
    }
    var box = $('rec-alerts');
    if (box.dataset.html !== html) { box.innerHTML = html; box.dataset.html = html; }
  }

  function seasonTotals(year) {
    var T = { days: 0, vert: 0, dist: 0, top: 0, runs: 0 };
    S.days.forEach(function (m) {
      if (!m.summary || seasonOf(startSeconds(m), offsetOf(m)) !== year) return;
      T.days++; T.vert += m.summary.skiVertical || 0; T.dist += m.summary.skiDistance || 0;
      T.runs += m.summary.runs || 0; T.top = Math.max(T.top, m.summary.maxSpeed || 0);
    });
    return T;
  }

  function factsHtml(rows) {
    return '<dl class="facts">' + rows.map(function (r) {
      return '<div><dt>' + esc(r[0]) + '</dt><dd>' + esc(r[1]) + (r[2] ? '<small>' + esc(r[2]) + '</small>' : '') + '</dd></div>';
    }).join('') + '</dl>';
  }

  /** Build the Record screen for its current mode; called only when the mode changes. */
  function buildRecord(mode) {
    var u = units(), body = $('rec-body');
    if (mode === 'idle') {
      var year = seasonOf(Date.now() / 1000, deviceOffset()), T = seasonTotals(year);
      var lastDay = null;
      S.days.forEach(function (m) { if (m.summary && !lastDay) lastDay = m; });
      if (!T.days && lastDay) { year = seasonOf(startSeconds(lastDay), offsetOf(lastDay)); T = seasonTotals(year); }
      var html = '<div class="idle"><p>Recording carries on with the screen off and the phone in your pocket.</p>' +
        '<button type="button" class="btn primary big" id="btn-start">Start recording</button></div>';
      if (T.days) {
        html += '<section class="block"><h2>' + esc(seasonLabel(year)) + '</h2>' + factsHtml([
          ['Days', String(T.days)], ['Runs', nf0.format(T.runs)],
          ['Vertical', vertNum(T.vert), u.vertUnit], ['Distance', distNum(T.dist), u.distUnit],
          ['Top speed', speedNum(T.top), u.speedUnit]
        ]) + '</section>';
      }
      if (lastDay) {
        var lt = startSeconds(lastDay), lo = offsetOf(lastDay), lp = lastDay.note || lastDay.name || '';
        html += '<section class="block" style="padding-bottom:0"><h2>Last day</h2></section><ul class="daylist"><li><button type="button" data-day="' + esc(lastDay.id) + '">' +
          '<span class="date">' + esc(dateShort(lt, lo)) + (lp ? ' <span class="where">' + esc(lp) + '</span>' : '') + '</span>' +
          '<span class="vert">' + vertNum(lastDay.summary.skiVertical) + '<small>' + u.vertUnit + ' vertical</small></span>' +
          '<span class="place">' + nf0.format(lastDay.summary.runs || 0) + ' runs, top ' + speedNum(lastDay.summary.maxSpeed) + ' ' + u.speedUnit + '</span></button></li></ul>';
      }
      body.innerHTML = html;
    } else {
      body.innerHTML =
        '<div class="rec-main">' +
          '<div class="readout"><span class="num" id="r-vert">0</span><span class="unit">' + u.vertUnit + '</span><span class="what">vertical skied</span></div>' +
          '<div class="readout second"><span class="num" id="r-top">0.0</span><span class="unit">' + u.speedUnit + '</span><span class="what">top speed</span></div>' +
        '</div>' +
        '<section class="block"><dl class="facts">' +
          '<div><dt>Runs</dt><dd id="r-runs">0</dd></div>' +
          '<div><dt>Distance</dt><dd><span id="r-dist">0.0</span><small>' + u.distUnit + '</small></dd></div>' +
          '<div><dt>Time skiing</dt><dd id="r-ski">0:00</dd></div>' +
          '<div><dt>Lift rides</dt><dd id="r-lifts">0</dd></div>' +
        '</dl></section>' +
        '<div class="now"><span><b id="r-spd">–</b>' + u.speedUnit + ' now</span><span><b id="r-alt">–</b>' + u.vertUnit + ' altitude</span><span id="r-gps"></span></div>' +
        '<div class="profile mini"><canvas id="rec-chart" aria-label="Altitude so far today"></canvas></div>' +
        '<div class="stop-bar" id="stop-bar"><button type="button" class="btn stop big" id="btn-stop">Stop and save</button></div>' +
        '<div class="confirm" id="stop-confirm" hidden><p>Stop recording and save this day?</p><div class="btn-row">' +
          '<button type="button" class="btn" id="btn-keep">Keep recording</button>' +
          '<button type="button" class="btn danger" id="btn-stop-yes">Stop and save</button></div></div>';
    }
  }

  /** Refresh the Record screen from the phone's state. Runs once a second while visible. */
  function tick() {
    var st;
    try { st = Bridge.getState(); } catch (e) { console.warn('getState failed', e); return; }
    var ended = S.native && S.native.recording && !st.recording;
    S.native = st;
    if (ended) {
      // The recording stopped without the page's Stop button (the service was
      // stopped from outside, or the system ended it). The day is on disk
      // either way; pick it up and summarise it.
      S.live = { id: null, offset: 0, fixes: [], result: null, analysed: -1, mode: '', confirm: false };
      refreshDays();
      ensureSummaries().then(function () { S.live.mode = ''; if (S.view === 'days') renderDays(); });
    }
    if (S.view !== 'record') return;
    renderAlerts(st);
    var mode = st.recording ? 'rec' : 'idle';
    var key = mode + '|' + Settings.get('units', 'imperial') + '|' + S.days.length;
    if (S.live.mode !== key) { buildRecord(mode); S.live.mode = key; S.live.confirm = false; }
    var status = $('rec-status');
    if (!st.recording) { status.textContent = ''; status.className = 'status'; return; }

    pullLive(st);
    var L = S.live, T = L.result ? L.result.totals : null;
    status.className = 'status live';
    status.textContent = stopwatch((Date.now() - st.startedMs) / 1000);
    if (T) {
      // Include the leg in progress so the big number moves while you ski.
      $('r-vert').textContent = vertNum(T.skiVertical);
      $('r-top').textContent = speedNum(T.maxSpeed);
      $('r-runs').textContent = String(T.runs);
      $('r-dist').textContent = distNum(T.skiDistance);
      $('r-ski').textContent = duration(T.skiTime);
      $('r-lifts').textContent = String(T.lifts);
      drawProfile($('rec-chart'), L.series, L.result.segments, { axis: false, selected: -1, cursor: -1, offMin: deviceOffset() });
    }
    var fresh = st.last && st.lastFixAgeMs >= 0 && st.lastFixAgeMs < 10000;
    $('r-spd').textContent = fresh ? speedNum(st.last.spd) : '–';
    var lastAlt = L.result && L.result.fixes.length ? L.result.fixes[L.result.fixes.length - 1].sa : NaN;
    $('r-alt').textContent = fresh ? vertNum(lastAlt) : '–';
    $('r-gps').textContent = !st.last ? 'Waiting for GPS' : !fresh ? 'GPS signal lost' :
      'GPS ±' + nf0.format(st.last.hacc * (units() === UNITS.metric ? 1 : 3.28084)) + ' ' + units().vertUnit;
    $('stop-bar').hidden = L.confirm;
    $('stop-confirm').hidden = !L.confirm;
  }

  /** Stop the recording, store its summary and open the finished day. */
  function finishRecording() {
    var id = S.live.id;
    Bridge.stop();
    S.live.mode = '';
    if (!id) { tick(); return; }
    try {
      var meta = findMeta(id) || refreshDays() && findMeta(id);
      if (meta && S.live.fixes.length > 1) {
        var res = E.analyze(F.parseCsv(Bridge.read(id)), analyseOpts(meta, false));
        meta.summary = E.summarize(res);
        Bridge.writeMeta(id, meta);
      }
    } catch (e) { console.warn('could not summarise finished day', e); }
    refreshDays();
    toast('Day saved');
    if (findMeta(id) && S.live.fixes.length > 1) openDay(id); else tick();
  }

  // ------------------------------------------------------------------ Days view

  function findMeta(id) {
    for (var i = 0; i < S.days.length; i++) if (S.days[i].id === id) return S.days[i];
    return null;
  }

  /** Reload track metadata from the phone, newest first. */
  function refreshDays() {
    try { S.days = Bridge.list() || []; } catch (e) { console.warn('listTracks failed', e); S.days = []; }
    S.days.sort(function (a, b) { return startSeconds(b) - startSeconds(a); });
    return true;
  }

  /**
   * Compute summaries for tracks that lack one or were summarised by an older
   * engine. One track per turn of the event loop, so the list stays responsive.
   */
  var summarising = false;
  function ensureSummaries() {
    if (summarising) return Promise.resolve();
    var todo = S.days.filter(function (m) {
      return (!m.summary || m.summary.engine !== E.ENGINE_VERSION) && !(S.native && S.native.recording && S.native.trackId === m.id);
    });
    if (!todo.length) return Promise.resolve();
    summarising = true;
    var done = 0;
    var next = function () {
      if (!todo.length) { summarising = false; S.busy = ''; if (S.view === 'days') renderDays(); return Promise.resolve(); }
      var m = todo.shift();
      S.busy = 'Analysing ' + (++done) + ' of ' + (done + todo.length);
      if (S.view === 'days') renderDays();
      return breathe().then(function () {
        try {
          var res = E.analyze(F.parseCsv(Bridge.read(m.id)), analyseOpts(m, false));
          m.summary = E.summarize(res);
          Bridge.writeMeta(m.id, m);
        } catch (e) { console.warn('analysis failed for', m.id, e); m.summary = { engine: E.ENGINE_VERSION, runs: 0, failed: true }; }
        return next();
      });
    };
    return next();
  }

  function renderDays() {
    var body = $('days-body'), u = units();
    if (!S.days.length) {
      body.innerHTML = (S.busy ? '<p class="progress">' + esc(S.busy) + '</p>' : '') +
        '<div class="empty"><h2>No days yet</h2><p>Record a day from the Record tab, or bring in your history: ' +
        'Ski Tracks exports (.skiz) and GPX files both work, several at a time.</p>' +
        '<button type="button" class="btn primary" data-act="import">Import days</button></div>';
      return;
    }
    var seasons = {};
    S.days.forEach(function (m) { seasons[seasonOf(startSeconds(m), offsetOf(m))] = true; });
    var years = Object.keys(seasons).map(Number).sort(function (a, b) { return b - a; });
    if (S.season === null || years.indexOf(S.season) < 0) S.season = years[0];
    var T = seasonTotals(S.season);
    var html = S.busy ? '<p class="progress">' + esc(S.busy) + '</p>' : '';
    html += '<div class="season">';
    if (years.length > 1) {
      html += '<select id="season-pick" aria-label="Season">' + years.map(function (y) {
        return '<option value="' + y + '"' + (y === S.season ? ' selected' : '') + '>' + esc(seasonLabel(y)) + '</option>';
      }).join('') + '</select>';
    } else {
      html += '<h2>' + esc(seasonLabel(S.season)) + '</h2>';
    }
    html += '</div><section class="block">' + factsHtml([
      ['Days', String(T.days)], ['Runs', nf0.format(T.runs)],
      ['Vertical', vertNum(T.vert), u.vertUnit], ['Distance', distNum(T.dist), u.distUnit],
      ['Top speed', speedNum(T.top), u.speedUnit]
    ]) + '</section><ul class="daylist">';
    S.days.forEach(function (m) {
      var t = startSeconds(m), off = offsetOf(m);
      if (seasonOf(t, off) !== S.season) return;
      var sm = m.summary, live = S.native && S.native.recording && S.native.trackId === m.id;
      var place = m.note || m.name || (m.source === 'recorded' ? 'Recorded day' : 'Imported day');
      var line2 = live ? 'Recording now' : !sm ? 'Not analysed yet' :
        nf0.format(sm.runs || 0) + (sm.runs === 1 ? ' run' : ' runs') + ', ' + distNum(sm.skiDistance) + ' ' + u.distUnit + ', top ' + speedNum(sm.maxSpeed) + ' ' + u.speedUnit;
      html += '<li><button type="button" data-day="' + esc(m.id) + '">' +
        '<span class="date">' + esc(dateShort(t, off)) + (place ? ' <span class="where">' + esc(place) + '</span>' : '') + '</span>' +
        '<span class="vert">' + (sm ? vertNum(sm.skiVertical) : '–') + '<small>' + u.vertUnit + ' vertical</small></span>' +
        '<span class="place">' + esc(line2) + '</span></button></li>';
    });
    body.innerHTML = html + '</ul>';
  }

  /**
   * Import the chosen files. Each file becomes one day; a file whose first
   * fix matches a day already stored is skipped, so importing the same
   * export twice is harmless.
   */
  function importFiles(files) {
    var list = Array.prototype.slice.call(files), added = 0, skipped = 0, failed = [];
    var i = 0;
    var next = function () {
      if (i >= list.length) {
        S.busy = '';
        refreshDays(); renderDays();
        var msg = added + (added === 1 ? ' day imported' : ' days imported');
        if (skipped) msg += ', ' + skipped + ' already here';
        if (failed.length) msg += ', ' + failed.length + ' could not be read';
        toast(msg);
        if (failed.length) console.warn('import failures', failed);
        return Promise.resolve();
      }
      var file = list[i++];
      S.busy = 'Importing ' + i + ' of ' + list.length;
      renderDays();
      return breathe().then(function () { return file.arrayBuffer(); }).then(function (buf) {
        return F.parseAny(file.name, buf);
      }).then(function (day) {
        if (!day.fixes.length) throw new Error('no fixes');
        var meta = day.meta;
        meta.id = 'imp-' + Math.round(day.fixes[0].t);
        if (findMeta(meta.id)) { skipped++; return; }
        meta.startMs = Math.round(day.fixes[0].t * 1000);
        if (!ok(meta.tzOffsetMin)) meta.tzOffsetMin = deviceOffset();
        meta.file = file.name;
        var res = E.analyze(day.fixes, analyseOpts(meta, false));
        meta.summary = E.summarize(res);
        var id = Bridge.create(meta, F.toCsv(day.fixes));
        if (id) { added++; S.days.push(meta); } else skipped++;
      }).catch(function (e) { failed.push(file.name + ': ' + (e && e.message)); }).then(next);
    };
    return next();
  }

  // ------------------------------------------------------------------ Day view

  var map = null, mapLayers = null;

  /** Load one day, analyse it and show it. */
  function openDay(id) {
    var meta = findMeta(id);
    if (!meta) return;
    var fixes, res;
    try {
      fixes = F.parseCsv(Bridge.read(id));
      res = E.analyze(fixes, analyseOpts(meta, false));
    } catch (e) { console.warn('could not open day', id, e); toast('This day could not be read.'); return; }
    S.day = { meta: meta, result: res, series: E.series(res, 1400), selected: -1, table: 'run', cursor: -1, scale: null };
    if (!meta.summary || meta.summary.engine !== E.ENGINE_VERSION) {
      meta.summary = E.summarize(res);
      try { Bridge.writeMeta(id, meta); } catch (e) { console.warn('writeMeta failed', e); }
    }
    show('day');
    renderDay();
  }

  function renderDay() {
    var D = S.day, T = D.result.totals, u = units(), off = offsetOf(D.meta);
    var t0 = ok(T.tStart) ? T.tStart : startSeconds(D.meta);
    var title = D.meta.note || D.meta.name || 'Ski day';
    var sub = dateLong(t0, off) + (D.meta.note && D.meta.name ? ', ' + D.meta.name : '');
    var html =
      '<div class="day-head"><h1 id="day-title">' + esc(title) + '</h1><p>' + esc(sub) + '</p></div>' +
      '<div class="profile"><canvas id="day-chart" aria-label="Altitude through the day"></canvas>' +
        '<p class="scrub" id="scrub">Drag across the chart to read any moment.</p>' +
        '<div class="legend" style="padding-bottom:10px"><span><i></i>Runs</span><span><i class="lift"></i>Lifts</span></div></div>' +
      '<div class="rec-main" style="padding-top:14px">' +
        '<div class="readout"><span class="num">' + vertNum(T.skiVertical) + '</span><span class="unit">' + u.vertUnit + '</span><span class="what">vertical skied</span></div>' +
        '<div class="readout second"><span class="num">' + speedNum(T.maxSpeed) + '</span><span class="unit">' + u.speedUnit + '</span><span class="what">top speed</span></div>' +
      '</div>' +
      '<section class="block">' + factsHtml([
        ['Runs', String(T.runs)], ['Lift rides', String(T.lifts)],
        ['Distance', distNum(T.skiDistance), u.distUnit], ['Avg speed', speedNum(T.avgSkiSpeed), u.speedUnit],
        ['Time skiing', duration(T.skiTime)], ['On lifts', duration(T.liftTime)],
        ['Highest point', vertNum(T.maxAlt), u.vertUnit], ['Lowest point', vertNum(T.minAlt), u.vertUnit],
        ['Steepest pitch', ok(T.maxSlope) ? nf0.format(T.maxSlope) + '°' : '–'], ['First to last', duration(T.elapsed)]
      ]) + '<p class="note" style="margin-top:10px">Altitude from ' +
        (T.altSource === 'baro' ? 'the barometer, levelled to GPS.' : D.meta.source === 'skiz' ? 'the Ski Tracks export.' : 'GPS.') + '</p></section>' +
      '<div class="mapwrap" id="mapwrap"><div id="map"></div>' +
        '<button type="button" class="btn open-map" data-act="map-open">Open map</button>' +
        '<button type="button" class="btn close-map" data-act="map-close">Close map</button></div>' +
      '<section class="block"><div class="seg-switch" role="group" aria-label="Show">' +
        '<button type="button" data-table="run" aria-pressed="' + (D.table === 'run') + '">Runs</button>' +
        '<button type="button" data-table="lift" aria-pressed="' + (D.table === 'lift') + '">Lifts</button></div>' +
        '<div id="seg-table"></div></section>' +
      '<section class="block"><div class="btn-row">' +
        '<button type="button" class="btn" data-act="rename">Rename</button>' +
        '<button type="button" class="btn" data-act="gpx">Export GPX</button>' +
        '<button type="button" class="btn" data-act="csv">Export fix log</button>' +
        '<button type="button" class="btn danger" data-act="delete">Delete day</button></div></section>';
    $('day-body').innerHTML = html;
    renderSegTable();
    redrawDayChart();
    buildMap();
  }

  function redrawDayChart() {
    var D = S.day, c = $('day-chart');
    if (!D || !c) return;
    D.scale = drawProfile(c, D.series, D.result.segments, { axis: true, selected: D.selected, cursor: D.cursor, offMin: offsetOf(D.meta) });
  }

  function renderSegTable() {
    var D = S.day, u = units(), off = offsetOf(D.meta), run = D.table === 'run';
    var rows = [];
    D.result.segments.forEach(function (s, k) { if (s.type === D.table) rows.push([s, k]); });
    if (!rows.length) {
      $('seg-table').innerHTML = '<p class="note">' + (run ? 'No runs were found in this day.' : 'No lift rides were found in this day.') + '</p>';
      return;
    }
    var html = '<table class="runs"><thead><tr><th scope="col">' + (run ? 'Run' : 'Lift') + '</th><th scope="col">Start</th>' +
      '<th scope="col">Vertical</th><th scope="col">' + (run ? 'Distance' : 'Length') + '</th><th scope="col">' + (run ? 'Top speed' : 'Ride time') + '</th></tr></thead><tbody>';
    rows.forEach(function (r) {
      var s = r[0], k = r[1], sel = k === D.selected;
      html += '<tr data-seg="' + k + '" tabindex="0" role="button" aria-expanded="' + sel + '" class="' + (sel ? 'sel' : '') + (s.open ? ' open' : '') + '">' +
        '<td>' + s.number + '</td><td>' + esc(clock(s.tStart, off)) + '</td>' +
        '<td class="v">' + vertNum(s.vertical) + ' ' + u.vertUnit + '</td>' +
        '<td>' + distNum(s.distance) + ' ' + u.distUnit + '</td>' +
        '<td>' + (run ? speedNum(s.maxSpeed) + ' ' + u.speedUnit : duration(s.elapsed)) + '</td></tr>';
      if (sel) {
        html += '<tr class="more"><td colspan="5">' + (run
          ? '<b>' + duration(s.moving) + '</b> skiing, <b>' + duration(s.elapsed) + '</b> start to finish. ' +
            'Average <b>' + speedNum(s.avgSpeed) + ' ' + u.speedUnit + '</b>. Steepest pitch <b>' + nf0.format(s.maxSlope) + '°</b>. '
          : 'Average <b>' + speedNum(s.avgSpeed) + ' ' + u.speedUnit + '</b>. ') +
          'From <b>' + vertNum(s.startAlt) + '</b> to <b>' + vertNum(s.endAlt) + ' ' + u.vertUnit + '</b>.</td></tr>';
      }
    });
    $('seg-table').innerHTML = html + '</tbody></table>';
  }

  /** Select a run or lift (or clear the selection with -1) everywhere it is shown. */
  function selectSegment(k) {
    var D = S.day;
    D.selected = D.selected === k ? -1 : k;
    if (D.selected >= 0 && D.result.segments[D.selected].type !== D.table) {
      D.table = D.result.segments[D.selected].type;
      Array.prototype.forEach.call(document.querySelectorAll('[data-table]'), function (b) {
        b.setAttribute('aria-pressed', String(b.dataset.table === D.table));
      });
    }
    renderSegTable();
    redrawDayChart();
    highlightOnMap();
  }

  /** Put the chart cursor at a pointer position and describe that moment. */
  function scrubTo(clientX) {
    var D = S.day, c = $('day-chart');
    if (!D || !D.scale || !c) return;
    var rect = c.getBoundingClientRect();
    var t = D.scale.t0 + Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * (D.scale.t1 - D.scale.t0);
    var ser = D.series, lo = 0, hi = ser.t.length - 1;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (ser.t[mid] < t) lo = mid + 1; else hi = mid; }
    D.cursor = lo;
    var u = units(), k = ser.seg[lo], seg = k >= 0 ? D.result.segments[k] : null;
    $('scrub').innerHTML = '<b>' + esc(clock(ser.t[lo], offsetOf(D.meta))) + '</b> &nbsp; ' + vertNum(ser.alt[lo]) + ' ' + u.vertUnit +
      ' &nbsp; ' + speedNum(ser.v[lo]) + ' ' + u.speedUnit + (seg ? ' &nbsp; <b>' + (seg.type === 'run' ? 'Run ' : 'Lift ') + seg.number + '</b>' : '');
    redrawDayChart();
  }

  /**
   * Draw the day's track on a map.
   *
   * The track is drawn from the fixes directly, so it appears even with no
   * signal; the background tiles load only when the phone is online. In the
   * page the map is a still preview; "Open map" makes it full screen and
   * interactive, because a small map inside a scrolling page is hard to pan.
   */
  function buildMap() {
    var D = S.day;
    if (map) { map.remove(); map = null; }
    if (!window.L || !D.result.fixes.length) { $('mapwrap').hidden = true; return; }
    var L = window.L;
    map = L.map('map', { preferCanvas: true, zoomControl: false, attributionControl: true, zoomSnap: 0.25,
      dragging: false, touchZoom: false, scrollWheelZoom: false, doubleClickZoom: false, boxZoom: false, keyboard: false });
    var osm = L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
      maxZoom: 19, attribution: '&copy; OpenStreetMap contributors' });
    var topo = L.tileLayer('https://{s}.tile.opentopomap.org/{z}/{x}/{y}.png', {
      maxZoom: 17, attribution: 'Map data &copy; OpenStreetMap contributors, SRTM. Style &copy; OpenTopoMap (CC-BY-SA)' });
    osm.addTo(map);
    L.control.layers({ 'Street': osm, 'Terrain': topo }, null, { position: 'topright' }).addTo(map);
    L.control.zoom({ position: 'topleft' }).addTo(map);

    // One polyline per stretch of the same kind, thinned so a full day stays light.
    var fx = D.result.fixes, n = fx.length, stride = Math.max(1, Math.floor(n / 6000));
    var group = L.featureGroup(), i = 0;
    while (i < n) {
      var j = i, pts = [];
      while (j + 1 < n && fx[j + 1].seg === fx[i].seg && fx[j + 1].t - fx[j].t <= 60) j++;
      for (var k = i; k <= j; k += stride) pts.push([fx[k].lat, fx[k].lon]);
      pts.push([fx[j].lat, fx[j].lon]);
      if (j + 1 < n && fx[j + 1].t - fx[j].t <= 60) pts.push([fx[j + 1].lat, fx[j + 1].lon]); // join to the next stretch
      var seg = fx[i].seg >= 0 ? D.result.segments[fx[i].seg] : null;
      var style = !seg ? { color: COLORS.idle, weight: 2, opacity: 0.9 }
        : seg.type === 'run' ? { color: COLORS.piste, weight: 3.5, opacity: 0.95 }
        : { color: COLORS.ink, weight: 2, opacity: 0.9, dashArray: '6 6' };
      var line = L.polyline(pts, style);
      if (seg) (function (idx) { line.on('click', function () { selectSegment(idx); }); })(fx[i].seg);
      group.addLayer(line);
      i = j + 1;
    }
    group.addTo(map);
    mapLayers = { group: group, highlight: null };
    map.fitBounds(group.getBounds(), { padding: [18, 18] });
  }

  function highlightOnMap() {
    var D = S.day;
    if (!map || !mapLayers) return;
    if (mapLayers.highlight) { map.removeLayer(mapLayers.highlight); mapLayers.highlight = null; }
    if (D.selected < 0) { map.fitBounds(mapLayers.group.getBounds(), { padding: [18, 18] }); return; }
    var s = D.result.segments[D.selected], fx = D.result.fixes, pts = [];
    for (var i = s.i0; i <= s.i1; i++) pts.push([fx[i].lat, fx[i].lon]);
    mapLayers.highlight = window.L.polyline(pts, { color: '#ffb000', weight: 7, opacity: 0.75, interactive: false }).addTo(map);
    mapLayers.highlight.bringToBack();
    map.fitBounds(mapLayers.highlight.getBounds(), { padding: [30, 30] });
  }

  function setMapFull(full) {
    var wrap = $('mapwrap');
    if (!wrap || !map) return;
    wrap.classList.toggle('full', full);
    ['dragging', 'touchZoom', 'doubleClickZoom', 'scrollWheelZoom'].forEach(function (h) { if (map[h]) map[h][full ? 'enable' : 'disable'](); });
    setTimeout(function () {
      map.invalidateSize();
      var target = mapLayers.highlight || mapLayers.group;
      map.fitBounds(target.getBounds(), { padding: [24, 24] });
    }, 30);
  }

  function dayAction(act) {
    var D = S.day;
    if (!D && act !== 'import') return;
    if (act === 'map-open') return setMapFull(true);
    if (act === 'map-close') return setMapFull(false);
    var base = 'ski-' + wall(startSeconds(D.meta), offsetOf(D.meta)).toISOString().substring(0, 10);
    if (act === 'gpx') {
      Bridge.saveFile(base + '.gpx', 'application/gpx+xml', toBase64(F.toGpx(D.meta, D.result.fixes.map(function (f) {
        return { t: f.t, lat: f.lat, lon: f.lon, alt: f.sa, spd: f.v, brg: f.brg, hacc: f.hacc, vacc: f.vacc };
      }))));
    } else if (act === 'csv') {
      Bridge.saveFile(base + '.csv', 'text/csv', toBase64(Bridge.read(D.meta.id)));
    } else if (act === 'rename') {
      ask({ title: 'Rename this day', confirm: 'Save', fields: [
        { name: 'note', label: 'Place', value: D.meta.note }, { name: 'name', label: 'Name', value: D.meta.name }
      ] }).then(function (v) {
        if (!v) return;
        D.meta.note = v.note; D.meta.name = v.name;
        Bridge.writeMeta(D.meta.id, D.meta);
        renderDay();
        toast('Saved');
      });
    } else if (act === 'delete') {
      ask({ title: 'Delete this day?', body: 'The recording is removed from this phone. This cannot be undone.', confirm: 'Delete day', danger: true }).then(function (v) {
        if (!v) return;
        Bridge.remove(D.meta.id);
        S.day = null;
        refreshDays();
        show('days');
        toast('Day deleted');
      });
    }
  }

  // ------------------------------------------------------------------ Settings view

  function renderSettings() {
    var st = S.native || {}, info = {};
    try { info = Bridge.info(); } catch (e) { console.warn('appInfo failed', e); }
    var unit = Settings.get('units', 'imperial');
    var row = function (label, good, goodText, badText, open, action) {
      return '<div class="rowline"><span>' + esc(label) + '</span><span class="state' + (good ? '' : ' bad') + '">' + esc(good ? goodText : badText) + '</span>' +
        (!good && open ? '<button type="button" class="btn" data-open="' + open + '">' + esc(action) + '</button>' : '') + '</div>';
    };
    var html = '<section class="block"><h2>Units</h2><div class="seg-switch" role="group" aria-label="Units">' +
      '<button type="button" data-units="imperial" aria-pressed="' + (unit === 'imperial') + '">Feet, miles, mph</button>' +
      '<button type="button" data-units="metric" aria-pressed="' + (unit === 'metric') + '">Metres, km, km/h</button></div></section>';
    if (Bridge.kind === 'android') {
      html += '<section class="block"><h2>Ready to record</h2>' +
        row('Precise location', st.hasLocationPermission, 'Allowed', 'Not allowed', 'location-permission', 'Allow') +
        row('Phone location', st.gpsEnabled, 'On', 'Off', 'location', 'Turn on') +
        row('Background use', st.ignoringBatteryOptimizations, 'Unrestricted', 'Restricted', 'battery', 'Allow') +
        row('Recording notification', st.hasNotificationPermission, 'Allowed', 'Hidden', 'notification-permission', 'Allow') +
        row('Barometer', st.hasBarometer, 'Present', 'Not found', '', '') +
        '<p class="note" style="margin-top:10px">With a barometer, vertical comes from air pressure, which is far steadier than GPS altitude.</p></section>';
    }
    html += '<section class="block"><h2>About</h2><p class="note">Ski Tracker ' + esc(info.version || '') +
      '. Runs, lifts and statistics are worked out on this phone from the recorded fixes; nothing is uploaded. ' +
      'Map tiles come from OpenStreetMap and OpenTopoMap when the phone is online.</p></section>';
    $('settings-body').innerHTML = html;
  }

  // ------------------------------------------------------------------ events

  document.addEventListener('click', function (ev) {
    var t = ev.target.closest('button, tr[data-seg]');
    if (!t) return;
    if (t.dataset.tab) return show(t.dataset.tab);
    if (t.id === 'btn-start') { Bridge.start(); setTimeout(tick, 150); return; }
    if (t.id === 'btn-stop') { S.live.confirm = true; tick(); return; }
    if (t.id === 'btn-keep') { S.live.confirm = false; tick(); return; }
    if (t.id === 'btn-stop-yes') return finishRecording();
    if (t.id === 'btn-back') return show('days');
    if (t.id === 'btn-import' || t.dataset.act === 'import') return $('file-import').click();
    if (t.dataset.day) return openDay(t.dataset.day);
    if (t.dataset.seg !== undefined) return selectSegment(Number(t.dataset.seg));
    if (t.dataset.table) { S.day.table = t.dataset.table; S.day.selected = -1; renderDay(); return; }
    if (t.dataset.act) return dayAction(t.dataset.act);
    if (t.dataset.open) { Bridge.open(t.dataset.open); return; }
    if (t.dataset.units) {
      Settings.set('units', t.dataset.units);
      renderSettings();
      return;
    }
  });

  // Rows of the run table act as buttons for keyboard users too.
  document.addEventListener('keydown', function (ev) {
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches && ev.target.matches('tr[data-seg]')) {
      ev.preventDefault();
      selectSegment(Number(ev.target.dataset.seg));
    }
  });

  document.addEventListener('change', function (ev) {
    if (ev.target.id === 'season-pick') { S.season = Number(ev.target.value); renderDays(); }
    if (ev.target.id === 'file-import' && ev.target.files && ev.target.files.length) {
      importFiles(ev.target.files).then(function () { ev.target.value = ''; });
    }
  });

  // Scrubbing the day chart. Pointer events cover mouse, touch and pen with
  // one code path, and touch-action: pan-y (in the CSS) leaves vertical page
  // scrolling to the browser.
  var scrubbing = false;
  document.addEventListener('pointerdown', function (ev) {
    if (ev.target.id !== 'day-chart') return;
    scrubbing = true;
    try { ev.target.setPointerCapture(ev.pointerId); } catch (e) { /* older WebViews */ }
    scrubTo(ev.clientX);
  });
  document.addEventListener('pointermove', function (ev) { if (scrubbing) scrubTo(ev.clientX); });
  ['pointerup', 'pointercancel'].forEach(function (name) {
    document.addEventListener(name, function () { scrubbing = false; });
  });

  var resizeTimer = 0;
  window.addEventListener('resize', function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () {
      if (S.view === 'day') { redrawDayChart(); if (map) map.invalidateSize(); }
      if (S.view === 'record') tick();
    }, 120);
  });

  /** Messages from the phone: permission results, finished file saves. */
  window.onNativeEvent = function (ev) {
    if (!ev) return;
    if (ev.type === 'saved') toast(ev.ok ? 'Saved ' + (ev.name || 'file') : 'Not saved');
    if (ev.type === 'message' && ev.text) toast(ev.text);
    tick();
    if (S.view === 'settings') renderSettings();
  };

  /**
   * The phone's Back button. Returns true when the page handled it, false to
   * let the app close.
   */
  window.onNativeBack = function () {
    var dlg = $('dlg');
    if (dlg.open) { dlg.close('cancel'); return true; }
    var wrap = $('mapwrap');
    if (wrap && wrap.classList.contains('full')) { setMapFull(false); return true; }
    if (S.view === 'day') { show('days'); return true; }
    if (S.view !== 'record') { show('record'); return true; }
    return false;
  };

  // ------------------------------------------------------------------ start-up

  refreshDays();
  show('record');
  ensureSummaries().then(function () { S.live.mode = ''; if (S.view === 'record') tick(); });
  // Once a second is enough for a stopwatch and costs nothing when the page is hidden.
  setInterval(function () { if (!document.hidden) tick(); }, 1000);
  document.addEventListener('visibilitychange', function () { if (!document.hidden) { tick(); if (S.view === 'days') { refreshDays(); renderDays(); } } });
  // Fonts load after first paint; redraw the canvas text once they are in.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { if (S.view === 'day') redrawDayChart(); });
})();
