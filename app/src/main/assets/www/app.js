/**
 * Ski Tracker user interface.
 *
 * One page, four views (Record, Days, one Day, Settings). All numbers come
 * from engine.js and trails.js; this file fetches fixes through the bridge,
 * asks them to analyse, and draws the result.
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
  var TR = window.SkiTrails;
  var W = window.SkiWeather;
  var SF = window.SkiFriends;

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

  /** A short length with its unit: feet or metres up to 1,000, then miles or kilometres. */
  function shortDist(m) {
    var u = units();
    if (!ok(m)) return '–';
    return m * u.vert < 1000 ? nf0.format(Math.round(m * u.vert / 10) * 10) + ' ' + u.vertUnit : distNum(m) + ' ' + u.distUnit;
  }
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

  // ------------------------------------------------------------------ trail difficulty labels

  var LEVEL_NAME = {
    green: 'Green', blue: 'Blue', black: 'Black', double: 'Double black',
    freeride: 'Freeride route', none: 'Not on a mapped trail'
  };

  /** Colour for off-piste stretches, on the map and in text. Also in style.css (.offp). */
  var OFF_PISTE_COLOUR = '#c8177e';

  /**
   * Line colour for a run of each difficulty, on the chart, the map, in the
   * report and in Google Earth: the trail-sign colours. Runs not on a mapped
   * trail take the off-piste colour.
   */
  var LEVEL_COLOUR = { green: '#1d9a4a', blue: '#1f62e0', black: '#15202e', double: '#15202e', freeride: '#e07b12', none: OFF_PISTE_COLOUR };

  /** Android's share symbol (three joined dots), drawn inline so it needs no icon font. */
  var SHARE_ICON = '<svg class="icon" viewBox="0 0 24 24" aria-hidden="true"><circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/>' +
    '<path d="M8.6 13.5l6.8 4M15.4 6.5l-6.8 4" fill="none" stroke="currentColor" stroke-width="2"/></svg>';

  /** Colour of segment k's line by its trail rating, or null when not rated (yet). */
  function levelColour(D, k) {
    var m = D && D.matches && D.matches[k];
    return m && LEVEL_COLOUR[m.level] ? LEVEL_COLOUR[m.level] : null;
  }

  /**
   * What a moment of the day was, for the replay and the chart readout:
   * "Run 4 · Shay's Revenge", "Lift 3 · Ballhooter", "Driving", or "".
   * Trail and lift names appear once the day's trails are loaded.
   *
   * @param {Object} D the open day
   * @param {number} i fix index
   */
  function momentLabel(D, i) {
    var fx = D.result.fixes, k = fx[i] ? fx[i].seg : -1, seg = k >= 0 ? D.result.segments[k] : null;
    if (!seg) return '';
    if (seg.type === 'drive') return 'Driving';
    if (seg.type === 'lift') {
      var lift = D.liftNames && D.liftNames[k];
      return 'Lift ' + seg.number + (lift && lift.name ? ' · ' + lift.name : '');
    }
    var m = D.matches && D.matches[k], where = '';
    if (m && m.route) {
      for (var r = 0; r < m.route.length; r++) {
        var pc = m.route[r];
        if (i >= pc.i0 && i <= pc.i1) { where = pc.off ? 'off-piste' : pc.name || ''; break; }
      }
      if (!where && m.name) where = m.name;
    }
    return 'Run ' + seg.number + (where ? ' · ' + where : '');
  }

  /**
   * A run's route as text: the trails it followed in order, with its
   * off-piste stretches. Short form for the run list (named trails and
   * "off-piste" only, as HTML); long form for the run's details (every
   * piece, with its length).
   *
   * @param {Object} m one run's entry from TR.matchRuns()
   * @param {boolean} full long form
   * @param {boolean} [plain] text without HTML (for files)
   */
  function routeText(m, full, plain) {
    if (!m || !m.known || !m.route || !m.route.length) return '';
    var b = function (x) { return plain ? x : '<b>' + esc(x) + '</b>'; };
    var offp = function (x) { return plain ? x : '<span class="offp">' + esc(x) + '</span>'; };
    var parts = [];
    m.route.forEach(function (r) {
      var lvl = r.level && LEVEL_NAME[r.level] ? LEVEL_NAME[r.level].toLowerCase() : '';
      if (r.off) {
        parts.push(full ? offp('off-piste') + ' ' + shortDist(r.metres) : offp('off-piste'));
      } else if (r.name) {
        parts.push(full ? b(r.name) + (lvl ? ' (' + lvl + ')' : '') : (plain ? r.name : esc(r.name)));
      } else if (full) {
        parts.push('unnamed ' + (lvl || 'trail'));
      }
    });
    // The short form drops unnamed trails, which can leave repeats side by side.
    if (!full) parts = parts.filter(function (x, i) { return i === 0 || x !== parts[i - 1]; });
    return parts.join(' → ');
  }

  /** A day's runs by difficulty in one short line of trail signs and counts, for the lists of days; "" before it is rated. */
  function levelsLine(m) {
    var t = m && m.trails && m.trails.v === TR.VERSION ? m.trails.tally : null;
    if (!t) return '';
    var parts = ['green', 'blue', 'black', 'double', 'freeride'].filter(function (l) { return t[l] && t[l].runs; }).map(function (l) {
      return '<span class="lv" title="' + esc(LEVEL_NAME[l]) + '">' + sign(l) + t[l].runs + '</span>';
    });
    if (t.off && t.off.runs) parts.push('<span class="offp">' + shortDist(t.off.distance) + ' off-piste</span>');
    return parts.length ? '<span class="levels-mini">' + parts.join('') + '</span>' : '';
  }

  /** One line on off-piste skiing for a day's or a season's tally; "" without trail data. */
  function offPisteLine(tally) {
    var o = tally && tally.off;
    if (!o) return '';
    if (!o.runs) return '<p class="note">No off-piste skiing: every run stayed on mapped trails.</p>';
    return '<p class="note"><span class="offp">Off-piste</span>: <b>' + shortDist(o.distance) + '</b> on <b>' + o.runs + '</b> ' +
      (o.runs === 1 ? 'run' : 'runs') + '. Counted from stretches of ' + shortDist(TR.DEFAULTS.minOffMetres) +
      ' or more away from every trail on the map, and freeride routes; a trail missing from the map counts too.</p>';
  }

  /** The North American trail sign for a level, drawn in CSS (see .lvl in style.css). */
  function sign(level) {
    if (!level || !LEVEL_NAME[level]) return '';
    return '<span class="lvl ' + level + '" role="img" aria-label="' + esc(LEVEL_NAME[level]) + '"></span>';
  }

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
      readAux: function (id, name) { return A.readAux(id, name); },
      writeAux: function (id, name, text) { A.writeAux(id, name, text); },
      create: function (meta, csv) { return A.createTrack(JSON.stringify(meta), csv); },
      remove: function (id) { A.deleteTrack(id); },
      saveFile: function (name, mime, base64) { A.saveFile(name, mime, base64); },
      open: function (what) { A.openSettings(what); },
      info: function () { return JSON.parse(A.appInfo()); },
      share: function (name, mime, base64, text) { A.shareFile(name, mime, base64, text); },
      photoAccess: function () { return A.photoAccess(); },
      requestPhotos: function () { A.requestPhotoAccess(); },
      photosBetween: function (fromMs, toMs) { return JSON.parse(A.photosBetween(String(fromMs), String(toMs))); },
      photoUrl: function (id, kind) { return 'https://appassets.androidplatform.net/photo/' + encodeURIComponent(id) + '/' + kind; },
      openPhoto: function (id) { A.openPhoto(String(id)); },
      shareText: function (text) { A.shareText(text); },
      backupAll: function () { A.backupAll(); },
      restoreBackup: function () { A.restoreBackup(); },
      readCache: function (name) { return A.readCache(name); },
      writeCache: function (name, text) { A.writeCache(name, text); },
      lastLocation: function () { var s = A.lastLocation(); return s ? JSON.parse(s) : null; },
      friendsInfo: function () { return JSON.parse(A.friendsInfo()); },
      friendsSave: function (state) { A.friendsSave(JSON.stringify(state)); },
      friendsToken: function (id) { A.friendsToken(id); }
    };
  }

  /**
   * Stand-in for the phone when the page is opened in a plain browser.
   *
   * Tracks live in memory. "Recording" replays window.__demoCsv (a fix log)
   * at many times real speed, which is enough to exercise the live screen.
   * Tracks listed in window.__seedTracks ({meta, csv, aux}) are present from
   * the start.
   */
  function mockBridge() {
    var tracks = {};
    var rec = null;
    (window.__seedTracks || []).forEach(function (s) { tracks[s.meta.id] = { meta: s.meta, csv: s.csv, aux: s.aux || {} }; });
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
        tracks[id] = { meta: { id: id, name: '', note: '', source: 'recorded', startMs: fixes[0].t * 1000, tzOffsetMin: -new Date().getTimezoneOffset() }, csv: '', aux: {} };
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
      readAux: function (id, name) { return tracks[id] && tracks[id].aux[name] ? tracks[id].aux[name] : ''; },
      writeAux: function (id, name, text) { if (tracks[id]) tracks[id].aux[name] = text; },
      create: function (meta, csv) {
        if (tracks[meta.id]) return '';
        tracks[meta.id] = { meta: meta, csv: csv, aux: {} };
        return meta.id;
      },
      remove: function (id) { delete tracks[id]; },
      saveFile: function (name, mime, base64) {
        download(name, mime, base64);
        setTimeout(function () { window.onNativeEvent({ type: 'saved', ok: true, name: name }); }, 50);
      },
      open: function () { toast('Phone settings open from the Android app.'); },
      info: function () { return { version: 'browser preview', versionCode: 0, device: navigator.userAgent, sdk: 0 }; },
      share: function (name, mime, base64, text) {
        window.__lastShare = { name: name, mime: mime, bytes: base64.length, text: text };
        download(name, mime, base64);
        toast('Shared ' + name);
      },
      // Photos: window.__seedPhotos ([{id, t (ms), url}]) stand in for the phone's gallery.
      photoAccess: function () { return window.__seedPhotos ? (window.__photoAccess || 'all') : 'none'; },
      requestPhotos: function () {
        if (window.__seedPhotos) window.__photoAccess = 'all';
        setTimeout(function () { window.onNativeEvent({ type: 'photos', access: window.__seedPhotos ? 'all' : 'none' }); }, 30);
      },
      photosBetween: function (fromMs, toMs) {
        return (window.__seedPhotos || []).filter(function (p) { return p.t >= fromMs && p.t <= toMs; })
          .map(function (p) { return { id: p.id, t: p.t, w: 4000, h: 3000 }; });
      },
      photoUrl: function (id) {
        var ph = (window.__seedPhotos || []).filter(function (p) { return String(p.id) === String(id); })[0];
        return ph ? ph.url : '';
      },
      openPhoto: function () { toast('Photos open in the gallery from the Android app.'); },
      shareText: function (text) { window.__lastShareText = text; toast('Shared'); },
      // Backups have nowhere to go in a browser; the answers stand in for the phone's.
      backupAll: function () {
        var n = Object.keys(tracks).length;
        setTimeout(function () { window.onNativeEvent(window.__backupAnswer || { type: 'backup', ok: true, days: n }); }, 40);
      },
      restoreBackup: function () {
        var n = Object.keys(tracks).length;
        setTimeout(function () { window.onNativeEvent(window.__restoreAnswer || { type: 'restore', ok: true, added: 0, present: n, damaged: 0 }); }, 40);
      },
      readCache: function (name) { return (window.__pageCache && window.__pageCache[name]) || ''; },
      writeCache: function (name, text) { (window.__pageCache || (window.__pageCache = {}))[name] = text; },
      // Location and friends: window.__here ({lat, lon, alt}) and window.__fakeFirebase stand in for the phone.
      lastLocation: function () { return window.__here || null; },
      friendsInfo: function () {
        var st = window.__friendsState || (window.__friendsState = { name: '', groups: [] });
        return { configured: !!window.__fakeFirebase, dbUrl: window.__fakeFirebase ? window.__fakeFirebase.url : '', name: st.name, groups: JSON.parse(JSON.stringify(st.groups)) };
      },
      friendsSave: function (state) { window.__friendsState = JSON.parse(JSON.stringify(state)); },
      friendsToken: function (id) {
        var fb = window.__fakeFirebase;
        setTimeout(function () {
          window.onNativeEvent(fb ? { type: 'friends-token', id: id, ok: true, token: fb.token, uid: fb.uid, exp: Date.now() + 3600000 }
            : { type: 'friends-token', id: id, ok: false, error: 'not configured' });
        }, 10);
      }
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
    busy: '',               // progress text for imports and background work
    transfer: ''            // progress text while a backup or restore runs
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
   * Pressing Enter (the keyboard's Done or Go key) in a text field confirms,
   * as it would in any form. A dialog without fields starts with Cancel
   * focused, so a stray Enter never confirms a destructive action.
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
          '<input type="text" id="dlg-' + f.name + '" name="' + f.name + '" value="' + esc(f.value || '') + '" autocomplete="off" enterkeyhint="done">';
      });
      html += '<div class="btn-row"><button class="btn" value="cancel" formnovalidate>Cancel</button>' +
        '<button class="btn ' + (q.danger ? 'danger' : 'primary') + '" value="ok">' + esc(q.confirm || 'OK') + '</button></div>';
      form.innerHTML = html;
      Array.prototype.forEach.call(form.querySelectorAll('input[type="text"]'), function (input) {
        input.addEventListener('keydown', function (ev) {
          if (ev.key === 'Enter') { ev.preventDefault(); dlg.close('ok'); }
        });
      });
      dlg.onclose = function () {
        if (dlg.returnValue !== 'ok') { resolve(null); return; }
        var out = {};
        (q.fields || []).forEach(function (f) { out[f.name] = form.elements[f.name].value.trim(); });
        resolve(out);
      };
      dlg.returnValue = '';
      dlg.showModal();
      if (!(q.fields || []).length) form.querySelector('button[value="cancel"]').focus();
    });
  }

  /** Let the browser paint before carrying on with a long job. */
  function breathe() { return new Promise(function (r) { setTimeout(r, 0); }); }

  function bytesToBase64(bytes) {
    var bin = '';
    for (var i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return window.btoa(bin);
  }

  /** UTF-8 text to base64, in chunks so large tracks do not overflow the call stack. */
  function toBase64(text) { return bytesToBase64(new TextEncoder().encode(text)); }

  // ------------------------------------------------------------------ navigation

  function show(view) {
    if (S.view === 'day' && view !== 'day') { stopReplay(); destroyMap(); }
    if (S.view === 'friends' && view !== 'friends') destroyFriendsMap();
    S.view = view;
    ['record', 'days', 'day', 'friends', 'settings'].forEach(function (v) { $('view-' + v).hidden = v !== view; });
    var tab = view === 'day' ? 'days' : view;
    Array.prototype.forEach.call(document.querySelectorAll('#tabs button'), function (b) {
      if (b.dataset.tab === tab) b.setAttribute('aria-current', 'page'); else b.removeAttribute('aria-current');
    });
    window.scrollTo(0, 0);
    if (view === 'record') tick();
    if (view === 'days') renderDays();
    if (view === 'settings') renderSettings();
    if (view === 'friends') renderFriends();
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
   *   (segment index or -1), cursor (sample index or -1), colourOf (segment
   *   index to a run colour, or null for piste blue), width/height/dpr (to
   *   draw on a canvas that is not on the page, such as the shared report)
   * @returns {?{t0: number, t1: number}} time range drawn, or null if the
   *   canvas has no size yet
   */
  function drawProfile(canvas, ser, segs, opt) {
    var dpr = opt.dpr || window.devicePixelRatio || 1;
    var w = opt.width || canvas.clientWidth, h = opt.height || canvas.clientHeight;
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
      var runColour = type === 'run' ? (opt.colourOf && opt.colourOf(sp[2])) || COLORS.piste : null;
      if (type === 'run') {
        ctx.save();
        ctx.lineTo(X(ser.t[e]), base); ctx.lineTo(X(ser.t[s]), base); ctx.closePath();
        ctx.globalAlpha = sp[2] === opt.selected ? 0.5 : 0.16;
        ctx.fillStyle = runColour; ctx.fill();
        ctx.restore();
        ctx.beginPath();
        ctx.moveTo(X(ser.t[s]), Y(ser.alt[s]));
        for (k = s + 1; k <= e; k++) ctx.lineTo(X(ser.t[k]), Y(ser.alt[k]));
      }
      ctx.setLineDash(type === 'lift' ? [5, 4] : type === 'drive' ? [2, 3] : []);
      ctx.lineWidth = type === 'run' ? 2.4 : type === 'lift' ? (sp[2] === opt.selected ? 2.6 : 1.4) : 1.4;
      ctx.strokeStyle = type === 'run' ? runColour : type === 'lift' ? COLORS.ink : COLORS.idle;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.setLineDash([]);
    });

    // Baseline and altitude range.
    ctx.strokeStyle = COLORS.ink; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(0, base + 0.5); ctx.lineTo(w, base + 0.5); ctx.stroke();
    if (opt.axis) {
      ctx.font = '600 11.5px Archivo, system-ui, sans-serif';
      ctx.textAlign = 'right'; ctx.textBaseline = 'alphabetic';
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
    return { t0: t0, t1: t1 };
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
    // Re-analysing a full day takes about a tenth of a second, so do it
    // every few seconds, not every tick.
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
    var T = { days: 0, vert: 0, dist: 0, top: 0, runs: 0, tally: {}, rated: 0 };
    S.days.forEach(function (m) {
      if (!m.summary || seasonOf(startSeconds(m), offsetOf(m)) !== year) return;
      T.days++; T.vert += m.summary.skiVertical || 0; T.dist += m.summary.skiDistance || 0;
      T.runs += m.summary.runs || 0; T.top = Math.max(T.top, m.summary.maxSpeed || 0);
      if (trailsCurrent(m)) { TR.addTally(T.tally, m.trails.tally); T.rated++; }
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
        '<button type="button" class="btn primary big" id="btn-start">Start recording</button></div>' +
        '<section class="block" id="rec-friends" hidden></section>' +
        '<section class="block weather" id="weather-card"></section>';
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
          '<span class="place">' + nf0.format(lastDay.summary.runs || 0) + ' runs, top ' + speedNum(lastDay.summary.maxSpeed) + ' ' + u.speedUnit + '</span>' +
          levelsLine(lastDay) + '</button></li></ul>';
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
        '<section class="block" id="rec-friends" hidden></section>' +
        '<section class="block weather" id="weather-card"></section>' +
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
    var ended = S.native && S.native.recording && !st.recording ? S.native.trackId : null;
    S.native = st;
    if (ended) {
      // The recording stopped without the page's Stop button (the recorder
      // was stopped from outside, or the system ended it). The day is on
      // disk either way: summarise it again, since it may have continued an
      // earlier recording from the same day.
      S.live = { id: null, offset: 0, fixes: [], result: null, analysed: -1, mode: '', confirm: false };
      refreshDays();
      var m = findMeta(ended);
      if (m) { delete m.summary; delete m.trails; }
      ensureSummaries().then(function () { S.live.mode = ''; if (S.view === 'days') renderDays(); });
      // The recorder takes this phone's position off friends' maps as it
      // stops; make sure of it a little later, in case it could not.
      setTimeout(function () { frClearOwn(true); }, 20000);
    }
    S.ticks = (S.ticks || 0) + 1;
    if (S.ticks % 30 === 3) frClearOwn();
    if (S.view === 'friends' && S.ticks % 5 === 0) renderFriendPeople();
    if (S.view !== 'record') return;
    renderAlerts(st);
    if (S.ticks % 5 === 1) { updateWeather(); renderRecordFriends(); }
    var mode = st.recording ? 'rec' : 'idle';
    // Rebuilt when anything it shows changes: the mode, the units, the days,
    // and days gaining a summary or trail ratings in the background.
    var summarised = 0, rated = 0;
    S.days.forEach(function (m) { if (m.summary) summarised++; if (trailsCurrent(m)) rated++; });
    var key = mode + '|' + Settings.get('units', 'imperial') + '|' + S.days.length + '|' + summarised + '|' + rated;
    if (S.live.mode !== key) { buildRecord(mode); S.live.mode = key; S.live.confirm = false; renderWeather(); updateWeather(); renderRecordFriends(); }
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
    refreshDays();
    var meta = findMeta(id);
    try {
      if (meta && S.live.fixes.length > 1) {
        var res = E.analyze(F.parseCsv(Bridge.read(id)), analyseOpts(meta, false));
        meta.summary = E.summarize(res);
        delete meta.trails;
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

  function isLive(m) { return !!(S.native && S.native.recording && S.native.trackId === m.id); }

  /**
   * Compute summaries for tracks that lack one or were summarised by an older
   * engine, then look up trail ratings for days that lack them. One track per
   * turn of the event loop, so the list stays responsive.
   */
  var summarising = false;
  function ensureSummaries() {
    // Trail ratings follow in the background; they can wait on the network
    // for a long time and nothing that waits for the summaries needs them.
    var thenTrails = function () {
      ensureTrails().then(function () { if (S.view === 'days') renderDays(); });
    };
    if (summarising) return Promise.resolve();
    var todo = S.days.filter(function (m) {
      return (!m.summary || m.summary.engine !== E.ENGINE_VERSION) && !isLive(m);
    });
    if (!todo.length) { thenTrails(); return Promise.resolve(); }
    summarising = true;
    var done = 0;
    var next = function () {
      if (!todo.length) {
        summarising = false; S.busy = '';
        if (S.view === 'days') renderDays();
        thenTrails();
        return Promise.resolve();
      }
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
    ]) + '</section>';
    if (T.rated) {
      var missing = T.days - T.rated;
      html += '<section class="block"><h2>Runs by difficulty</h2>' + levelTable(T.tally) + offPisteLine(T.tally) +
        (missing ? '<p class="note">' + missing + (missing === 1 ? ' day has' : ' days have') + ' no trail ratings yet. They are looked up when the phone is online.</p>' : '') +
        '</section>';
    }
    html += '<ul class="daylist">';
    S.days.forEach(function (m) {
      var t = startSeconds(m), off = offsetOf(m);
      if (seasonOf(t, off) !== S.season) return;
      var sm = m.summary, live = isLive(m);
      var place = m.note || m.name || (m.source === 'recorded' ? 'Recorded day' : 'Imported day');
      var line2 = live ? 'Recording now' : !sm ? 'Not analysed yet' :
        nf0.format(sm.runs || 0) + (sm.runs === 1 ? ' run' : ' runs') + ', ' + distNum(sm.skiDistance) + ' ' + u.distUnit + ', top ' + speedNum(sm.maxSpeed) + ' ' + u.speedUnit;
      html += '<li><button type="button" data-day="' + esc(m.id) + '">' +
        '<span class="date">' + esc(dateShort(t, off)) + (place ? ' <span class="where">' + esc(place) + '</span>' : '') + '</span>' +
        '<span class="vert">' + (sm && !live ? vertNum(sm.skiVertical) : '–') + '<small>' + u.vertUnit + ' vertical</small></span>' +
        '<span class="place">' + esc(line2) + '</span>' + (live ? '' : levelsLine(m)) + '</button></li>';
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
        ensureTrails();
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

  // ------------------------------------------------------------------ trail ratings

  /**
   * Overpass servers to try, in order. The phone's app sends these requests
   * itself with its own name (see MainActivity), because the main server
   * turns away requests that do not identify the app making them.
   */
  var OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter'];

  /** True when a day's stored trail tally is up to date with the engine and the matcher. */
  function trailsCurrent(m) {
    return !!(m.trails && m.trails.tally && m.trails.v === TR.VERSION && m.trails.engine === E.ENGINE_VERSION);
  }

  /** Fetch with a time limit. */
  function fetchWithin(url, ms, opts) {
    var ctl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    var timer = ctl ? setTimeout(function () { ctl.abort(); }, ms) : 0;
    var o = Object.assign({}, opts || {});
    if (ctl) o.signal = ctl.signal;
    return fetch(url, o).finally(function () { clearTimeout(timer); });
  }

  /**
   * Download the trails around a day's runs, trying each server in turn.
   * Resolves to trails.js's compact list; rejects if no server answered.
   */
  function downloadTrails(bbox) {
    var q = TR.overpassQuery(bbox), i = 0, lastErr = null;
    var attempt = function () {
      if (i >= OVERPASS.length) return Promise.reject(lastErr || new Error('No trail server answered'));
      var url = OVERPASS[i++] + '?data=' + encodeURIComponent(q);
      return fetchWithin(url, 45000).then(function (r) {
        if (!r.ok) throw new Error('Trail server answered ' + r.status);
        return r.text();
      }).then(function (text) {
        var json;
        try { json = JSON.parse(text); } catch (e) { throw new Error('Trail server sent no data'); }
        if (json.remark && /error/i.test(json.remark) && !(json.elements || []).length) throw new Error(json.remark);
        var trails = TR.parseOverpass(json), lifts = TR.parseLifts(json);
        console.info('trails fetched ' + trails.length + ' from ' + new URL(url).host + ' (' + lifts.length + ' lifts)');
        return { trails: trails, lifts: lifts };
      }).catch(function (e) { lastErr = e; console.warn('trail lookup failed', e && e.message); return attempt(); });
    };
    return attempt();
  }

  /**
   * Trails and lifts for a day: from its stored copy if it has one,
   * otherwise downloaded and stored with the day.
   *
   * Copies stored before lifts were looked up (version 1) are replaced when
   * the network is allowed, and used as they are (trails, no lifts) when it
   * is not or the download fails.
   *
   * @param {Object} meta the day
   * @param {Object} result its analysis (for the area to look up)
   * @param {boolean} allowNetwork false to use only a stored copy
   * @returns {Promise<?{trails: Array, lifts: ?Array}>} null when there is no
   *   copy and the network is not allowed
   */
  function trailsForDay(meta, result, allowNetwork) {
    var stored = '', bbox = TR.bboxOfRuns(result), old = null;
    try { stored = Bridge.readAux(meta.id, 'trails'); } catch (e) { stored = ''; }
    if (stored) {
      try {
        var data = JSON.parse(stored);
        // A day can grow after its trails were stored (recording resumed
        // after lunch, on another part of the mountain): the stored copy is
        // used only if it covers every run.
        if (data && Array.isArray(data.trails) && covers(data.bbox, bbox)) {
          if (data.v === 2 && Array.isArray(data.lifts)) return Promise.resolve({ trails: data.trails, lifts: data.lifts });
          if (data.v === 1) old = { trails: data.trails, lifts: null };
        }
      } catch (e) { console.warn('stored trails unreadable', meta.id); }
    }
    if (!allowNetwork) return Promise.resolve(old);
    if (!bbox) return Promise.resolve({ trails: [], lifts: [] });
    return downloadTrails(bbox).then(function (got) {
      try {
        Bridge.writeAux(meta.id, 'trails', JSON.stringify({ v: 2, fetchedAt: Date.now(), bbox: bbox, trails: got.trails, lifts: got.lifts }));
      } catch (e) { console.warn('could not store trails', e); }
      return got;
    }, function (e) {
      if (old) return old;
      throw e;
    });
  }

  /** True if box a ({s, w, n, e}) contains box b; an empty b is covered by anything. */
  function covers(a, b) {
    if (!b) return true;
    if (!a) return false;
    return a.s <= b.s && a.w <= b.w && a.n >= b.n && a.e >= b.e;
  }

  /** Match a day's runs and keep the tally with the day, for season totals. */
  function rateDay(meta, result, trails) {
    var matches = TR.matchRuns(result, trails);
    meta.trails = { v: TR.VERSION, engine: E.ENGINE_VERSION, tally: TR.tally(result, matches), count: trails.length };
    try { Bridge.writeMeta(meta.id, meta); } catch (e) { console.warn('writeMeta failed', e); }
    return matches;
  }

  /**
   * Look up trail ratings, in the background, for days that have runs but
   * no current ratings. One day at a time, a few seconds apart, to go easy
   * on the free trail servers. Days whose trails are already stored are
   * re-rated without the network.
   */
  var rating = false;
  /** Days whose lookup failed in this session; retried on the next start or when the phone comes online. */
  var trailsFailed = {};
  function ensureTrails() {
    if (rating) return Promise.resolve();
    var todo = S.days.filter(function (m) {
      return m.summary && m.summary.runs > 0 && !trailsCurrent(m) && !isLive(m) && !trailsFailed[m.id];
    });
    if (!todo.length) return Promise.resolve();
    rating = true;
    var n = 0, total = todo.length;
    var next = function () {
      if (!todo.length) {
        rating = false; S.busy = '';
        if (S.view === 'days') renderDays();
        return Promise.resolve();
      }
      var m = todo.shift();
      S.busy = 'Looking up trails ' + (++n) + ' of ' + total;
      if (S.view === 'days') renderDays();
      var result;
      return breathe().then(function () {
        result = E.analyze(F.parseCsv(Bridge.read(m.id)), analyseOpts(m, false));
        return trailsForDay(m, result, navigator.onLine !== false);
      }).then(function (got) {
        if (got) rateDay(m, result, got.trails);
      }).catch(function (e) {
        // Try again next time the app starts, not over and over now.
        trailsFailed[m.id] = true;
        console.warn('trail ratings unavailable for', m.id, e && e.message);
      }).then(function () {
        return new Promise(function (r) { setTimeout(r, todo.length ? 2000 : 0); });
      }).then(next);
    };
    return next();
  }

  /** Table of runs, vertical and distance per difficulty. */
  function levelTable(tally) {
    var u = units(), rows = '';
    TR.LEVELS.forEach(function (l) {
      var r = tally[l] || { runs: 0, vertical: 0, distance: 0 };
      var always = l === 'green' || l === 'blue' || l === 'black' || l === 'double';
      if (!always && !r.runs) return;
      rows += '<tr><th scope="row">' + sign(l) + esc(LEVEL_NAME[l]) + '</th><td class="v">' + r.runs + '</td>' +
        '<td>' + vertNum(r.vertical) + ' ' + u.vertUnit + '</td><td>' + distNum(r.distance) + ' ' + u.distUnit + '</td></tr>';
    });
    return '<table class="levels"><thead><tr><th scope="col">Difficulty</th><th scope="col">Runs</th><th scope="col">Vertical</th><th scope="col">Distance</th></tr></thead><tbody>' + rows + '</tbody></table>';
  }

  // ------------------------------------------------------------------ Day view

  /** Load one day, analyse it and show it. */
  function openDay(id) {
    var meta = findMeta(id);
    if (!meta) return;
    var fixes, res;
    try {
      fixes = F.parseCsv(Bridge.read(id));
      res = E.analyze(fixes, analyseOpts(meta, false));
    } catch (e) { console.warn('could not open day', id, e); toast('This day could not be read.'); return; }
    S.day = {
      meta: meta, result: res, series: E.series(res, 1400), selected: -1, table: 'run', cursor: -1, scale: null,
      matches: null, trailsState: 'loading'
    };
    if (!meta.summary || meta.summary.engine !== E.ENGINE_VERSION) {
      meta.summary = E.summarize(res);
      try { Bridge.writeMeta(id, meta); } catch (e) { console.warn('writeMeta failed', e); }
    }
    console.info('day opened ' + fixes.length + ' fixes, ' + res.totals.runs + ' runs');
    show('day');
    renderDay();
    loadDayTrails(true);
  }

  /** Rate the open day's runs, downloading its trails if needed and allowed. */
  function loadDayTrails(allowNetwork) {
    var D = S.day;
    if (!D) return;
    if (!D.result.totals.runs) { D.trailsState = 'none'; renderTrailBlock(); return; }
    D.trailsState = 'loading';
    renderTrailBlock();
    var apply = function (got) {
      if (S.day !== D || !got) return;
      D.matches = rateDay(D.meta, D.result, got.trails);
      D.liftNames = TR.matchLifts(D.result, got.lifts || []);
      D.trailStats = TR.trailStats(D.result, D.matches);
      D.trailCount = got.trails.length;
      D.trailList = got.trails;
      D.liftList = got.lifts || [];
      D.trailsState = 'ready';
      renderTrailBlock();
      renderTrailStats();
      renderSegTable();
      redrawDayChart();
      if (Map3.map) { Map3.refreshTrack(); Map3.setTrails(); }
    };
    // A stored copy shows at once. One stored before lifts were looked up
    // is then refreshed in the background, so the lifts get their names
    // without making the trails wait for the network.
    trailsForDay(D.meta, D.result, false).then(function (stored) {
      if (S.day !== D) return null;
      apply(stored);
      if (stored && stored.lifts) return null;
      if (!allowNetwork) {
        if (!stored) { D.trailsState = 'offline'; renderTrailBlock(); }
        return null;
      }
      return trailsForDay(D.meta, D.result, true).then(apply);
    }).catch(function (e) {
      if (S.day !== D || D.matches) return;   // a stored copy is showing: keep it
      D.trailsState = 'failed';
      D.trailsError = e && e.message;
      renderTrailBlock();
    });
  }

  function renderTrailBlock() {
    var D = S.day, box = $('trail-block');
    if (!D || !box) return;
    var html = '<h2>Runs by difficulty</h2>';
    if (D.trailsState === 'ready') {
      html += levelTable(D.meta.trails.tally) + (D.trailCount ? offPisteLine(D.meta.trails.tally) : '') +
        '<p class="note">' + (D.trailCount ? 'Ratings from OpenStreetMap trail data. A run counts under the hardest trail it spent at least a quarter of its distance on. Tap a run below for its route.'
          : 'OpenStreetMap has no ski trails mapped here, so these runs have no rating.') + '</p>';
    } else if (D.trailsState === 'loading') {
      html += '<p class="note">Looking up trails…</p>';
    } else if (D.trailsState === 'none') {
      html += '<p class="note">No runs in this day.</p>';
    } else {
      html += '<p class="note">' + (D.trailsState === 'offline' ? 'Trail ratings need an internet connection the first time a day is opened.'
        : 'The trail data service did not answer. It is free and sometimes busy.') + '</p>' +
        '<button type="button" class="btn" data-act="trails-retry">Try again</button>';
    }
    box.innerHTML = html;
  }

  function renderDay() {
    var D = S.day, T = D.result.totals, u = units(), off = offsetOf(D.meta);
    var t0 = ok(T.tStart) ? T.tStart : startSeconds(D.meta);
    var title = D.meta.note || D.meta.name || 'Ski day';
    var sub = dateLong(t0, off) + (D.meta.note && D.meta.name ? ', ' + D.meta.name : '');
    var html =
      '<div class="day-head"><div class="day-title"><h1 id="day-title">' + esc(title) + '</h1><p>' + esc(sub) + '</p></div>' +
        '<button type="button" class="btn share" data-act="share" aria-label="Share this day">' + SHARE_ICON + 'Share</button></div>' +
      '<div class="rec-main" style="padding-top:4px">' +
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
        (T.altSource === 'baro' ? 'the barometer, levelled to GPS.' : D.meta.source === 'skiz' ? 'the Ski Tracks export.' : 'GPS.') +
        (T.drives ? ' ' + distNum(T.driveDistance) + ' ' + u.distUnit + ' of driving is left out of every total.' : '') + '</p></section>' +
      '<div class="profile"><h2 class="profile-title">Altitude</h2><canvas id="day-chart" aria-label="Altitude through the day"></canvas>' +
        '<p class="scrub" id="scrub">Drag across the chart to read any moment.</p>' +
        '<div class="legend" id="chart-legend"></div></div>' +
      mapHtml() +
      '<section class="block" id="photo-block" hidden></section>' +
      '<section class="block" id="trail-block"></section>' +
      '<section class="block" id="trail-stats" hidden></section>' +
      '<section class="block"><div class="seg-switch" role="group" aria-label="Show">' +
        '<button type="button" data-table="run" aria-pressed="' + (D.table === 'run') + '">Runs</button>' +
        '<button type="button" data-table="lift" aria-pressed="' + (D.table === 'lift') + '">Lifts</button></div>' +
        '<div id="seg-table"></div></section>' +
      '<section class="block"><div class="btn-row">' +
        '<button type="button" class="btn" data-act="share">Share</button>' +
        '<button type="button" class="btn" data-act="rename">Rename</button>' +
        '<button type="button" class="btn" data-act="kml">Export to Google Earth</button>' +
        '<button type="button" class="btn" data-act="gpx">Export GPX</button>' +
        '<button type="button" class="btn" data-act="csv">Export fix log</button>' +
        '<button type="button" class="btn danger" data-act="delete">Delete day</button></div></section>';
    $('day-body').innerHTML = html;
    renderTrailBlock();
    renderTrailStats();
    renderSegTable();
    redrawDayChart();
    buildMap();
    loadPhotos(false);
  }

  function redrawDayChart() {
    var D = S.day, c = $('day-chart');
    if (!D || !c) return;
    D.scale = drawProfile(c, D.series, D.result.segments, {
      axis: true, selected: D.selected, cursor: D.cursor, offMin: offsetOf(D.meta),
      colourOf: D.matches ? function (k) { return levelColour(D, k); } : null
    });
    renderChartLegend();
  }

  /** The chart's key: runs by difficulty once the trails are loaded, otherwise just runs. */
  function renderChartLegend() {
    var D = S.day, box = $('chart-legend');
    if (!D || !box) return;
    var html = '';
    if (D.matches) {
      var seen = {};
      D.result.segments.forEach(function (s, k) { if (s.type === 'run' && D.matches[k]) seen[D.matches[k].level] = true; });
      TR.LEVELS.forEach(function (l) {
        if (seen[l]) html += '<span><i style="border-top-color:' + LEVEL_COLOUR[l] + '"></i>' + esc(LEVEL_NAME[l]) + '</span>';
      });
    }
    if (!html) html = '<span><i></i>Runs</span>';
    html += '<span><i class="lift"></i>Lifts</span>' + (D.result.totals.drives ? '<span><i class="drive"></i>Driving</span>' : '');
    box.innerHTML = html;
  }

  /** Sortable columns of the trails table; the first sort of each is the useful one (most, fastest, latest, A to Z). */
  var TRAIL_SORTS = {
    name: { label: 'Trail', desc: false, key: function (e) { return e.name.toLowerCase(); } },
    times: { label: 'Times', desc: true, key: function (e) { return e.times; } },
    speed: { label: 'Top', desc: true, key: function (e) { return e.topSpeed; } },
    last: { label: 'Last', desc: true, key: function (e) { return e.last; } }
  };

  /**
   * Every named trail skied in the day: how many times, the top speed on
   * it and when it was last skied. Tap a heading to sort by it, again to
   * reverse; tap a trail to see which runs used it.
   */
  function renderTrailStats() {
    var D = S.day, box = $('trail-stats');
    if (!D || !box) return;
    var list = D.trailStats || [];
    if (!list.length) { box.hidden = true; return; }
    box.hidden = false;
    var sort = Settings.get('trails.sort', { by: 'times', desc: true });
    if (!TRAIL_SORTS[sort.by]) sort = { by: 'times', desc: true };
    var key = TRAIL_SORTS[sort.by].key, dir = sort.desc ? -1 : 1;
    var rows = list.slice().sort(function (a, b) {
      var x = key(a), y = key(b);
      if (x < y) return -dir;
      if (x > y) return dir;
      return b.times - a.times || a.name.localeCompare(b.name);   // ties: most skied, then A to Z
    });
    var u = units(), off = offsetOf(D.meta);
    var head = Object.keys(TRAIL_SORTS).map(function (k) {
      var on = sort.by === k;
      return '<th scope="col" aria-sort="' + (on ? (sort.desc ? 'descending' : 'ascending') : 'none') + '">' +
        '<button type="button" data-trailsort="' + k + '">' + TRAIL_SORTS[k].label + (k === 'speed' ? ' ' + units().speedUnit : '') +
        '<span class="arrow" aria-hidden="true">' + (on ? (sort.desc ? '▼' : '▲') : '') + '</span></button></th>';
    }).join('');
    var body = rows.map(function (e) {
      var open = D.trailOpen === e.name;
      var html = '<tr data-trail="' + esc(e.name) + '" tabindex="0" role="button" aria-expanded="' + open + '"' + (open ? ' class="sel"' : '') + '>' +
        '<th scope="row"><span class="tcell">' + sign(e.level) + '<span class="tname">' + esc(e.name) + '</span></span></th>' +
        '<td class="v">' + e.times + '</td><td>' + speedNum(e.topSpeed) + '</td><td>' + esc(clock(e.last, off)) + '</td></tr>';
      if (open) {
        html += '<tr class="more"><td colspan="4">' + (e.times === 1 ? 'On run ' : 'On runs ') +
          e.runs.map(function (k) {
            var sg = D.result.segments[k];
            return '<button type="button" class="link" data-seg="' + k + '">' + sg.number + '</button> (' + esc(clock(sg.tStart, off)) + ')';
          }).join(', ') + '. First skied at ' + esc(clock(e.first, off)) + '; ' + shortDist(e.metres) + ' on it in all.</td></tr>';
      }
      return html;
    }).join('');
    box.innerHTML = '<h2>Trails skied</h2><table class="trails"><thead><tr>' + head + '</tr></thead><tbody>' + body + '</tbody></table>' +
      '<p class="note">Counted from each run\'s route. Top speed is the fastest moment on that trail.</p>';
  }

  function renderSegTable() {
    var D = S.day, u = units(), off = offsetOf(D.meta), run = D.table === 'run';
    var box = $('seg-table');
    if (!box) return;
    var rows = [];
    D.result.segments.forEach(function (s, k) { if (s.type === D.table) rows.push([s, k]); });
    if (!rows.length) {
      box.innerHTML = '<p class="note">' + (run ? 'No runs were found in this day.' : 'No lift rides were found in this day.') + '</p>';
      return;
    }
    var html = '<table class="runs"><thead><tr><th scope="col">' + (run ? 'Run' : 'Lift') + '</th><th scope="col">Start</th>' +
      '<th scope="col">Vertical</th><th scope="col">' + (run ? 'Distance' : 'Length') + '</th><th scope="col">' + (run ? 'Top speed' : 'Ride time') + '</th></tr></thead><tbody>';
    rows.forEach(function (r) {
      var s = r[0], k = r[1], sel = k === D.selected;
      var m = run && D.matches ? D.matches[k] : null;
      var route = routeText(m, false);
      if (route && m.off > 0) route += ' <span class="sep">·</span> <span class="offp">' + shortDist(m.off) + ' off-piste</span>';
      html += '<tr data-seg="' + k + '" tabindex="0" role="button" aria-expanded="' + sel + '" class="' + (sel ? 'sel' : '') + (s.open ? ' open' : '') + (route ? ' has-route' : '') + '">' +
        '<td>' + (m ? sign(m.level) : '') + s.number + '</td><td>' + esc(clock(s.tStart, off)) + '</td>' +
        '<td class="v">' + vertNum(s.vertical) + ' ' + u.vertUnit + '</td>' +
        '<td>' + distNum(s.distance) + ' ' + u.distUnit + '</td>' +
        '<td>' + (run ? speedNum(s.maxSpeed) + ' ' + u.speedUnit : duration(s.elapsed)) + '</td></tr>';
      // The route under each run: tapping it selects the run, but it is not a second tab stop.
      if (route) html += '<tr class="route' + (sel ? ' sel' : '') + '" data-seg="' + k + '"><td colspan="5"><div>' + route + '</div></td></tr>';
      if (sel) {
        var trails = '';
        var full = routeText(m, true);
        if (full) trails = 'Route: ' + full + '. ';
        html += '<tr class="more"><td colspan="5">' + trails + (run
          ? '<b>' + duration(s.moving) + '</b> skiing, <b>' + duration(s.elapsed) + '</b> start to finish. ' +
            'Average <b>' + speedNum(s.avgSpeed) + ' ' + u.speedUnit + '</b>. Steepest pitch <b>' + nf0.format(s.maxSlope) + '°</b>. '
          : 'Average <b>' + speedNum(s.avgSpeed) + ' ' + u.speedUnit + '</b>. ') +
          'From <b>' + vertNum(s.startAlt) + '</b> to <b>' + vertNum(s.endAlt) + ' ' + u.vertUnit + '</b>.</td></tr>';
      }
    });
    box.innerHTML = html + '</tbody></table>';
  }

  /** Select a run or lift (or clear the selection by selecting it again) everywhere it is shown. */
  function selectSegment(k) {
    var D = S.day;
    D.selected = D.selected === k ? -1 : k;
    if (D.selected >= 0 && D.result.segments[D.selected].type !== D.table && D.result.segments[D.selected].type !== 'drive') {
      setTable(D.result.segments[D.selected].type);
    }
    renderSegTable();
    redrawDayChart();
    Map3.highlight();
  }

  /** Switch the run/lift table without touching anything else on the page. */
  function setTable(kind) {
    var D = S.day;
    D.table = kind;
    Array.prototype.forEach.call(document.querySelectorAll('[data-table]'), function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.table === kind));
    });
    renderSegTable();
  }

  /** Index of the fix at or just after time t (binary search). */
  function fixAt(fx, t) {
    var lo = 0, hi = fx.length - 1;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (fx[mid].t < t) lo = mid + 1; else hi = mid; }
    return lo;
  }

  /** Put the chart cursor at a pointer position, describe that moment, and mark it on the map. */
  function scrubTo(clientX) {
    var D = S.day, c = $('day-chart');
    if (!D || !D.scale || !c) return;
    var rect = c.getBoundingClientRect();
    var t = D.scale.t0 + Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * (D.scale.t1 - D.scale.t0);
    var ser = D.series, lo = 0, hi = ser.t.length - 1;
    while (lo < hi) { var mid = (lo + hi) >> 1; if (ser.t[mid] < t) lo = mid + 1; else hi = mid; }
    D.cursor = lo;
    var u = units();
    var label = momentLabel(D, fixAt(D.result.fixes, ser.t[lo]));
    $('scrub').innerHTML = '<b>' + esc(clock(ser.t[lo], offsetOf(D.meta))) + '</b> &nbsp; ' + vertNum(ser.alt[lo]) + ' ' + u.vertUnit +
      ' &nbsp; ' + speedNum(ser.v[lo]) + ' ' + u.speedUnit + (label ? ' &nbsp; <b>' + esc(label) + '</b>' : '');
    redrawDayChart();
    Map3.dot(ser.lat[lo], ser.lon[lo]);
  }

  // ------------------------------------------------------------------ map

  /**
   * Background map sources. All of them are free, need no key, and allow a
   * web page to read their tiles (which the 3D view and "Save image" need).
   */
  var BASES = {
    satellite: {
      label: 'Satellite',
      tiles: ['https://basemap.nationalmap.gov/arcgis/rest/services/USGSImageryOnly/MapServer/tile/{z}/{y}/{x}'],
      maxzoom: 16,
      attribution: 'Imagery: <a href="https://www.usgs.gov/programs/national-geospatial-program/national-map">USGS The National Map</a>'
    },
    topo: {
      label: 'Topo',
      tiles: ['https://tile.opentopomap.org/{z}/{x}/{y}.png'],
      maxzoom: 17,
      attribution: 'Map: &copy; <a href="https://opentopomap.org">OpenTopoMap</a> (CC-BY-SA), data &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, SRTM'
    },
    street: {
      label: 'Street',
      tiles: ['https://tile.openstreetmap.org/{z}/{x}/{y}.png'],
      maxzoom: 19,
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'
    }
  };

  /** How much the 3D view stretches heights; a little extra reads better on a phone. */
  var TERRAIN_EXAGGERATION = 1.3;

  /** Global elevation tiles (Terrarium encoding) for 3D terrain and hill shading. */
  var DEM = {
    type: 'raster-dem',
    tiles: ['https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png'],
    tileSize: 256,
    maxzoom: 15,
    encoding: 'terrarium',
    attribution: 'Terrain: <a href="https://github.com/tilezen/joerd/blob/master/docs/attribution.md">Mapzen, AWS Open Data</a>'
  };

  /**
   * Speed colour ramp, slow to fast, in m/s: blue, cyan, yellow, orange, red.
   * Fixed (not scaled to each day) so colours mean the same thing on every day.
   */
  var SPEED_STOPS = [[0, '#1f4fd6'], [5.5, '#13a3c9'], [11, '#f2c500'], [16.5, '#f26b0f'], [22, '#d7191c']];

  /** The USGS imagery covers the United States only; elsewhere the topo map is the better default. */
  function inUS(lat, lon) {
    return (lat > 24 && lat < 50 && lon > -125 && lon < -66) || (lat > 51 && lat < 72 && lon > -170 && lon < -129) || (lat > 18 && lat < 23 && lon > -161 && lon < -154);
  }

  function mapHtml() {
    return '<div class="mapwrap" id="mapwrap"><div id="map"></div>' +
      '<div class="map-legend" id="map-legend"></div>' +
      '<div class="map-readout" id="map-readout" hidden></div>' +
      '<button type="button" class="btn open-map" data-act="map-open">Open map</button>' +
      '<div class="map-bar top"><button type="button" class="btn" data-act="map-close">Close map</button>' +
        '<button type="button" class="btn" data-act="map-image">Save image</button></div>' +
      '<div class="map-bar bottom">' +
        '<div class="seg-switch" role="group" aria-label="View"><button type="button" data-map3d="0">2D</button><button type="button" data-map3d="1">3D</button></div>' +
        '<div class="seg-switch" role="group" aria-label="Colour"><button type="button" data-mapcolour="type">Runs</button><button type="button" data-mapcolour="speed">Speed</button></div>' +
        '<select id="map-base" aria-label="Background">' + Object.keys(BASES).map(function (k) { return '<option value="' + k + '">' + BASES[k].label + '</option>'; }).join('') + '</select>' +
        '<button type="button" class="btn" data-act="map-replay" id="btn-replay">Replay</button>' +
        '<button type="button" class="btn" data-act="replay-rate" id="btn-rate" aria-label="Replay speed">' + replayRate() + '×</button>' +
        '<button type="button" class="btn" data-act="map-trails" id="btn-trails" aria-pressed="' + Settings.get('map.trails', true) + '" hidden>Trails</button>' +
        '<button type="button" class="btn" data-act="map-photos" id="btn-photos" aria-pressed="' + Settings.get('map.photos', true) + '" hidden>Photos</button>' +
      '</div></div>';
  }

  /**
   * Everything about the day's map. One MapLibre map at a time; it is built
   * when a day opens and torn down when the day closes.
   */
  var Map3 = {
    map: null,
    full: false,
    replay: null,
    replayFrom: null,

    /** GeoJSON for the track: one feature per stretch of the same kind, plus short pieces of each run for speed colouring. */
    trackData: function () {
      var D = S.day, fx = D.result.fixes, n = fx.length, segs = D.result.segments;
      var stride = Math.max(1, Math.floor(n / 8000));
      var lines = [], pieces = [], i = 0;
      while (i < n) {
        var j = i;
        while (j + 1 < n && fx[j + 1].seg === fx[i].seg && fx[j + 1].t - fx[j].t <= 60) j++;
        var coords = [];
        for (var k = i; k <= j; k += stride) coords.push([fx[k].lon, fx[k].lat]);
        if (coords[coords.length - 1][0] !== fx[j].lon || coords[coords.length - 1][1] !== fx[j].lat) coords.push([fx[j].lon, fx[j].lat]);
        if (j + 1 < n && fx[j + 1].t - fx[j].t <= 60) coords.push([fx[j + 1].lon, fx[j + 1].lat]); // join to the next stretch
        var seg = fx[i].seg >= 0 ? segs[fx[i].seg] : null;
        var kind = seg ? seg.type : 'idle';
        var props = { kind: kind, seg: seg ? fx[i].seg : -1 };
        if (kind === 'run' && levelColour(D, fx[i].seg)) props.col = levelColour(D, fx[i].seg);
        if (coords.length >= 2) lines.push({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords } });
        if (kind === 'run') {
          // Speed pieces of about three seconds each, coloured by their fastest moment.
          for (var p = i; p < j; p += 3 * stride) {
            var q = Math.min(j, p + 3 * stride), v = 0, pc = [];
            for (var r = p; r <= q; r += stride) { pc.push([fx[r].lon, fx[r].lat]); if (fx[r].v > v) v = fx[r].v; }
            if (pc[pc.length - 1][0] !== fx[q].lon || pc[pc.length - 1][1] !== fx[q].lat) pc.push([fx[q].lon, fx[q].lat]);
            if (pc.length >= 2) pieces.push({ type: 'Feature', properties: { v: v, seg: fx[i].seg }, geometry: { type: 'LineString', coordinates: pc } });
          }
        }
        i = j + 1;
      }
      return { lines: { type: 'FeatureCollection', features: lines }, speed: { type: 'FeatureCollection', features: pieces }, off: this.offData() };
    },

    /** GeoJSON for the off-piste stretches of the day's runs (empty until the trails are matched). */
    offData: function () {
      var D = S.day, fx = D.result.fixes, feats = [];
      if (D.matches) {
        Object.keys(D.matches).forEach(function (k) {
          (D.matches[k].offRanges || []).forEach(function (r) {
            var c = [];
            for (var i = r[0]; i <= r[1]; i++) c.push([fx[i].lon, fx[i].lat]);
            if (c.length >= 2) feats.push({ type: 'Feature', properties: { seg: Number(k) }, geometry: { type: 'LineString', coordinates: c } });
          });
        });
      }
      return { type: 'FeatureCollection', features: feats };
    },

    /** Whether the open day has any off-piste stretch to show. */
    hasOff: function () {
      var D = S.day;
      return !!(D && D.matches && Object.keys(D.matches).some(function (k) { return D.matches[k].off > 0; }));
    },

    bounds: function (from, to) {
      var fx = S.day.result.fixes, s = 90, w = 180, nn = -90, e = -180;
      for (var i = from; i <= to; i++) {
        var f = fx[i];
        if (f.lat < s) s = f.lat; if (f.lat > nn) nn = f.lat; if (f.lon < w) w = f.lon; if (f.lon > e) e = f.lon;
      }
      return [[w, s], [e, nn]];
    },

    /** The day's extent, ignoring stretches of driving so the map frames the skiing. */
    dayBounds: function () {
      var D = S.day, fx = D.result.fixes, s = 90, w = 180, nn = -90, e = -180, any = false;
      D.result.segments.forEach(function (seg) {
        if (seg.type === 'drive') return;
        for (var i = seg.a0; i <= seg.a1; i++) {
          var f = fx[i]; any = true;
          if (f.lat < s) s = f.lat; if (f.lat > nn) nn = f.lat; if (f.lon < w) w = f.lon; if (f.lon > e) e = f.lon;
        }
      });
      return any ? [[w, s], [e, nn]] : this.bounds(0, fx.length - 1);
    },

    style: function (base) {
      var sources = {
        dem: DEM,
        hill: { type: 'raster-dem', tiles: DEM.tiles, tileSize: 256, maxzoom: 15, encoding: 'terrarium' },
        track: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
        speed: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
        off: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
        sel: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } },
        dot: { type: 'geojson', data: { type: 'FeatureCollection', features: [] } }
      };
      var overlay = TrailLayer.sources();
      Object.keys(overlay).forEach(function (k) { sources[k] = overlay[k]; });
      var layers = [{ id: 'bg', type: 'background', paint: { 'background-color': '#e9eef2' } }];
      Object.keys(BASES).forEach(function (k) {
        sources['base-' + k] = { type: 'raster', tiles: BASES[k].tiles, tileSize: 256, maxzoom: BASES[k].maxzoom, attribution: BASES[k].attribution };
        layers.push({ id: 'base-' + k, type: 'raster', source: 'base-' + k, layout: { visibility: k === base ? 'visible' : 'none' } });
      });
      var speedColour = ['interpolate', ['linear'], ['get', 'v']];
      SPEED_STOPS.forEach(function (s) { speedColour.push(s[0], s[1]); });
      layers.push({ id: 'hillshade', type: 'hillshade', source: 'hill', layout: { visibility: base === 'street' ? 'visible' : 'none' }, paint: { 'hillshade-exaggeration': 0.35, 'hillshade-shadow-color': '#3d4f66' } });
      // The resort's trail map goes under the day's own track, except its
      // name labels, which go over it so that the track does not strike them out.
      var trailLayers = TrailLayer.layers(Settings.get('map.trails', true), true), trailLabels = trailLayers.pop();
      trailLayers.forEach(function (l) { layers.push(l); });
      layers.push(
        { id: 'sel', type: 'line', source: 'sel', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffb000', 'line-width': 11, 'line-opacity': 0.85 } },
        { id: 'idle', type: 'line', source: 'track', filter: ['==', ['get', 'kind'], 'idle'], paint: { 'line-color': '#7d8fa3', 'line-width': 1.6, 'line-opacity': 0.8 } },
        { id: 'drive', type: 'line', source: 'track', filter: ['==', ['get', 'kind'], 'drive'], paint: { 'line-color': '#7d8fa3', 'line-width': 2, 'line-dasharray': [1, 2] } },
        { id: 'lift-case', type: 'line', source: 'track', filter: ['==', ['get', 'kind'], 'lift'], paint: { 'line-color': '#ffffff', 'line-width': 4.5, 'line-opacity': 0.9 } },
        { id: 'lift', type: 'line', source: 'track', filter: ['==', ['get', 'kind'], 'lift'], paint: { 'line-color': COLORS.ink, 'line-width': 2.2, 'line-dasharray': [2.5, 2] } },
        { id: 'run-case', type: 'line', source: 'track', filter: ['==', ['get', 'kind'], 'run'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': 6 } },
        // Off-piste: a wide magenta edge under the run line, visible whether runs are coloured by type or by speed.
        { id: 'off', type: 'line', source: 'off', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': OFF_PISTE_COLOUR, 'line-width': 10, 'line-opacity': 0.95 } },
        { id: 'run', type: 'line', source: 'track', filter: ['==', ['get', 'kind'], 'run'], layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['coalesce', ['get', 'col'], '#1f62e0'], 'line-width': 3.4 } },
        { id: 'speed', type: 'line', source: 'speed', layout: { 'line-cap': 'round', 'line-join': 'round', visibility: 'none' }, paint: { 'line-color': speedColour, 'line-width': 3.6 } },
        trailLabels,
        { id: 'hit', type: 'line', source: 'track', filter: ['in', ['get', 'kind'], ['literal', ['run', 'lift']]], paint: { 'line-color': '#000000', 'line-width': 22, 'line-opacity': 0 } },
        { id: 'dot', type: 'circle', source: 'dot', paint: { 'circle-radius': 7, 'circle-color': '#ffffff', 'circle-stroke-color': COLORS.ink, 'circle-stroke-width': 2.5 } }
      );
      return { version: 8, sources: sources, layers: layers };
    },

    refreshTrack: function () {
      if (!this.map || !this.map.getSource('track')) return;
      var d = this.trackData();
      this.map.getSource('track').setData(d.lines);
      this.map.getSource('speed').setData(d.speed);
      this.map.getSource('off').setData(d.off);
      this.legend();
    },

    /**
     * Keep the map's credit line clear of the bottom bar, which is one row
     * of buttons or two depending on the screen and on which buttons show.
     */
    fitBar: function () {
      var wrap = $('mapwrap'), bar = wrap && wrap.querySelector('.map-bar.bottom');
      if (wrap && bar && bar.offsetHeight) wrap.style.setProperty('--map-bar-h', bar.offsetHeight + 'px');
    },

    /** Draw (or redraw) the trail map under the track, from the day's trail data. */
    setTrails: function () {
      var D = S.day, on = Settings.get('map.trails', true), btn = $('btn-trails');
      if (btn) { btn.hidden = !(D && D.trailList && D.trailList.length); btn.setAttribute('aria-pressed', String(on)); }
      this.fitBar();
      if (!this.map || !D) return;
      TrailLayer.set(this.map, D.trailList || [], D.liftList || []);
      TrailLayer.show(this.map, on);
    },

    setColour: function (mode) {
      Settings.set('map.colour', mode);
      if (this.map && this.map.getLayer('speed')) {
        this.map.setLayoutProperty('speed', 'visibility', mode === 'speed' ? 'visible' : 'none');
        this.map.setLayoutProperty('run', 'visibility', mode === 'speed' ? 'none' : 'visible');
      }
      Array.prototype.forEach.call(document.querySelectorAll('[data-mapcolour]'), function (b) { b.setAttribute('aria-pressed', String(b.dataset.mapcolour === mode)); });
      this.legend();
    },

    setBase: function (base) {
      Settings.set('map.base', base);
      var m = this.map;
      if (m && m.getLayer('base-' + base)) {
        Object.keys(BASES).forEach(function (k) { m.setLayoutProperty('base-' + k, 'visibility', k === base ? 'visible' : 'none'); });
        m.setLayoutProperty('hillshade', 'visibility', base === 'street' ? 'visible' : 'none');
      }
      var sel = $('map-base');
      if (sel) sel.value = base;
    },

    set3D: function (on, animate, remember) {
      if (remember !== false) Settings.set('map.3d', !!on);
      var m = this.map;
      if (m) {
        if (on) {
          m.setTerrain({ source: 'dem', exaggeration: TERRAIN_EXAGGERATION });
          try { m.setSky({ 'sky-color': '#a9c8ec', 'horizon-color': '#e6eef6', 'fog-color': '#ffffff', 'sky-horizon-blend': 0.6, 'horizon-fog-blend': 0.5, 'fog-ground-blend': 0.8 }); } catch (e) { /* older renderer: no sky */ }
        } else {
          m.setTerrain(null);
        }
        this.frame(animate ? 900 : 0, on ? 60 : 0, on ? -18 : 0);
      }
      Array.prototype.forEach.call(document.querySelectorAll('[data-map3d]'), function (b) { b.setAttribute('aria-pressed', String((b.dataset.map3d === '1') === !!on)); });
    },

    /**
     * Fit the selected run (or the whole day) into the part of the map that
     * is not covered by the bars and legend, at the given tilt. Fitting at
     * the target tilt matters: a view fitted flat and then tilted pushes
     * the far half of the track up against the horizon.
     */
    frame: function (duration, pitch, bearing) {
      var m = this.map, D = S.day;
      if (!m || !D) return;
      if (pitch === undefined) pitch = m.getPitch();
      if (bearing === undefined) bearing = m.getBearing();
      var seg = D.selected >= 0 ? D.result.segments[D.selected] : null;
      var b = seg ? this.bounds(seg.a0, seg.a1) : this.dayBounds();
      var pad = this.full ? { top: 120, bottom: 170, left: 30, right: 30 } : { top: 50, bottom: 24, left: 24, right: 24 };
      // cameraForBounds fits a flat, top-down box and ignores tilt.
      var cam = m.cameraForBounds(b, { padding: pad, bearing: bearing, maxZoom: seg ? 16 : 17 });
      if (!cam) return;
      var opts = { center: cam.center, zoom: cam.zoom, bearing: bearing, pitch: pitch };
      var lifted = !!(m.getTerrain && m.getTerrain());
      if (lifted) {
        // Tilted over terrain: aim at the track's own height, not at sea
        // level, or the whole track slides up the screen by its altitude.
        // The renderer would aim at the ground under the centre, read from
        // elevation tiles that often have not arrived yet (so: sea level),
        // and easeTo ignores an elevation option. So the map is made with
        // centerClampedToGround off, the height is set first, and the ease
        // is told to leave it alone. Zoom out a little because tilting
        // stretches the near half of the box.
        opts.zoom -= pitch / 180;
      }
      m.setCenterElevation(lifted ? this.typicalAltitude(seg) * TERRAIN_EXAGGERATION : 0);
      if (duration) { opts.duration = duration; opts.freezeElevation = true; m.easeTo(opts); } else m.jumpTo(opts);
    },

    /** Median smoothed altitude (m) of the selected leg, or of the whole day. */
    typicalAltitude: function (seg) {
      var fx = S.day.result.fixes, a = seg ? seg.a0 : 0, z = seg ? seg.a1 : fx.length - 1, v = [];
      var step = Math.max(1, Math.floor((z - a) / 400));
      for (var i = a; i <= z; i += step) if (ok(fx[i].sa)) v.push(fx[i].sa);
      if (!v.length) return 0;
      v.sort(function (x, y) { return x - y; });
      return v[v.length >> 1];
    },

    legend: function () {
      var box = $('map-legend');
      if (!box) return;
      if (Settings.get('map.colour', 'type') === 'speed') {
        var u = units(), max = SPEED_STOPS[SPEED_STOPS.length - 1][0];
        box.innerHTML = '<div class="ramp" style="background:linear-gradient(90deg,' + SPEED_STOPS.map(function (s) { return s[1] + ' ' + (s[0] / max * 100) + '%'; }).join(',') + ')"></div>' +
          '<div class="ramp-labels"><span>0</span><span>' + nf0.format(max / 2 * u.speed) + '</span><span>' + nf0.format(max * u.speed) + '+ ' + u.speedUnit + '</span></div>' +
          (this.hasOff() ? '<div class="legend-off"><i class="off"></i>Off-piste</div>' : '');
      } else {
        var D = S.day, seen = {}, html = '';
        if (D && D.matches) D.result.segments.forEach(function (sg, k) { if (sg.type === 'run' && D.matches[k]) seen[D.matches[k].level] = true; });
        TR.LEVELS.forEach(function (l) {
          if (seen[l] && l !== 'none') html += '<span><i class="run" style="border-top-color:' + LEVEL_COLOUR[l] + '"></i>' + esc(LEVEL_NAME[l]) + '</span>';
        });
        box.innerHTML = (html || '<span><i class="run"></i>Runs</span>') + '<span><i class="lift"></i>Lifts</span>' +
          (this.hasOff() ? '<span><i class="off"></i>Off-piste</span>' : '');
      }
    },

    highlight: function () {
      var m = this.map, D = S.day;
      if (!m || !m.getSource('sel')) return;
      if (D.selected < 0) {
        m.getSource('sel').setData({ type: 'FeatureCollection', features: [] });
      } else {
        var s = D.result.segments[D.selected], fx = D.result.fixes, c = [];
        for (var i = s.a0; i <= s.a1; i++) c.push([fx[i].lon, fx[i].lat]);
        m.getSource('sel').setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c } });
      }
      this.frame(500);
    },

    /**
     * Photo thumbnails on the map, at the place each photo was taken (from
     * the track at the photo's time). Each is a button; tapping one opens
     * the photo. Shown unless turned off with the Photos button.
     */
    setPhotos: function () {
      var m = this.map, D = S.day;
      (this.markers || []).forEach(function (mk) { mk.remove(); });
      this.markers = [];
      var btn = $('btn-photos');
      var list = D && D.photos ? D.photos : [];
      if (btn) { btn.hidden = !list.length; btn.setAttribute('aria-pressed', String(Settings.get('map.photos', true))); }
      this.fitBar();
      if (!m || !list.length || !Settings.get('map.photos', true) || !window.maplibregl) return;
      var self = this;
      this.pinsLoaded = 0;
      list.forEach(function (ph, idx) {
        var el = document.createElement('button');
        el.type = 'button';
        el.className = 'photo-pin';
        el.dataset.photo = String(idx);
        el.setAttribute('aria-label', 'Photo at ' + clock(ph.t, offsetOf(D.meta)));
        el.innerHTML = '<img alt="" decoding="async" src="' + esc(ph.thumb) + '">';
        el.firstChild.addEventListener('load', function () { if (++self.pinsLoaded === list.length) console.info('photo pins loaded ' + list.length); });
        el.firstChild.addEventListener('error', function () { console.warn('photo pin failed to load', ph.id); });
        // Keep the map from treating a tap on a photo as a tap on the track under it.
        ['mousedown', 'touchstart', 'pointerdown'].forEach(function (n) { el.addEventListener(n, function (e) { e.stopPropagation(); }); });
        self.markers.push(new window.maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([ph.lon, ph.lat]).addTo(m));
      });
    },

    dot: function (lat, lon) {
      var m = this.map;
      if (!m || !m.getSource('dot')) return;
      m.getSource('dot').setData(ok(lat) ? { type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [lon, lat] } } : { type: 'FeatureCollection', features: [] });
    },

    /**
     * Keep a point on screen: when it nears an edge, glide the map to centre
     * it. Used by the replay so a zoomed-in map follows the skier.
     */
    follow: function (lat, lon) {
      var m = this.map;
      if (!m || !this.full || m.isMoving()) return;
      var p = m.project([lon, lat]), c = m.getCanvas();
      var w = c.clientWidth, h = c.clientHeight;
      if (p.x > w * 0.15 && p.x < w * 0.85 && p.y > h * 0.2 && p.y < h * 0.72) return;
      m.easeTo({ center: [lon, lat], duration: 700, freezeElevation: true });
    },

    interactive: function (on) {
      var m = this.map;
      if (!m) return;
      ['dragPan', 'scrollZoom', 'boxZoom', 'dragRotate', 'keyboard', 'doubleClickZoom', 'touchZoomRotate', 'touchPitch'].forEach(function (h) {
        if (m[h]) m[h][on ? 'enable' : 'disable']();
      });
    }
  };
  window.DEBUG_MAP = Map3;   // map state for devtools

  function destroyMap() {
    if (Map3.map) { try { Map3.map.remove(); } catch (e) { /* already gone */ } }
    Map3.map = null;
    Map3.markers = [];
    Map3.full = false;
    Map3.replayFrom = null;
  }

  /**
   * Draw the day on a MapLibre map. In the page it is a still 2D preview;
   * "Open map" makes it full screen and interactive, with 3D terrain, speed
   * colouring, a replay of the day and image export. The track is drawn
   * from the fixes, so it shows even when the background tiles cannot load.
   */
  function buildMap() {
    destroyMap();
    var D = S.day, wrap = $('mapwrap');
    if (!wrap) return;
    if (!window.maplibregl || !D.result.fixes.length) { wrap.hidden = true; return; }
    var fx = D.result.fixes, mid = fx[Math.floor(fx.length / 2)];
    var base = Settings.get('map.base', null);
    if (!BASES[base]) base = inUS(mid.lat, mid.lon) ? 'satellite' : 'topo';
    var map;
    try {
      map = new window.maplibregl.Map({
        container: 'map',
        style: Map3.style(base),
        bounds: Map3.dayBounds(),
        fitBoundsOptions: { padding: 24 },
        attributionControl: { compact: true },
        maxPitch: 75,
        // Kept so "Save image" can read the picture back.
        canvasContextAttributes: { preserveDrawingBuffer: true, antialias: true },
        centerClampedToGround: false,   // see Map3.frame
        fadeDuration: 0
      });
    } catch (e) {
      // No WebGL (very old phone or a broken GPU driver): no map, everything else still works.
      console.warn('map unavailable', e);
      wrap.hidden = true;
      return;
    }
    Map3.map = map;
    Map3.interactive(false);
    map.on('error', function (ev) { if (ev && ev.error) console.warn('map', ev.error.message || ev.error); });
    map.on('load', function () {
      if (Map3.map !== map) return;
      Map3.refreshTrack();
      Map3.setBase(base);
      Map3.setColour(Settings.get('map.colour', 'type'));
      Map3.set3D(false, false, false);
      Map3.setTrails();
      Map3.setPhotos();
      if (S.day && S.day.selected >= 0) Map3.highlight();
    });
    map.on('click', 'hit', function (ev) {
      if (!Map3.full || !ev.features || !ev.features.length) return;
      var k = ev.features[0].properties.seg;
      if (k >= 0) selectSegment(k);
    });
    Map3.legend();
  }

  function setMapFull(full) {
    var wrap = $('mapwrap'), m = Map3.map;
    if (!wrap || !m) return;
    Map3.full = full;
    wrap.classList.toggle('full', full);
    document.body.classList.toggle('map-full', full);
    Map3.interactive(full);
    if (!full) stopReplay();
    setTimeout(function () {
      m.resize();
      Map3.fitBar();
      Map3.set3D(full && Settings.get('map.3d', false), false, false);
    }, 40);
  }

  // ------------------------------------------------------------------ replay

  /**
   * Replay speeds, times real time. Runs play at the chosen speed; lifts,
   * stops and lunch play REPLAY_SKIP times faster, so the replay spends its
   * time on the skiing. At 30x a three-minute run takes six seconds.
   */
  var REPLAY_RATES = [10, 30, 60, 120];
  var REPLAY_SKIP = 6;

  function replayRate() {
    var r = Settings.get('replay.rate', 30);
    return REPLAY_RATES.indexOf(r) >= 0 ? r : 30;
  }

  /** Step the replay speed to the next choice (10x, 30x, 60x, 120x, then back to 10x). */
  function cycleReplayRate() {
    var r = REPLAY_RATES[(REPLAY_RATES.indexOf(replayRate()) + 1) % REPLAY_RATES.length];
    Settings.set('replay.rate', r);
    var b = $('btn-rate');
    if (b) b.textContent = r + '×';
  }

  function startReplay() {
    var D = S.day, m = Map3.map;
    if (!D || !m) return;
    var fx = D.result.fixes;
    var t0 = fx[0].t, t1 = fx[fx.length - 1].t;
    var R = Map3.replay = { t: Map3.replayFrom || t0, t1: t1, last: 0, raf: 0, shown: 0, text: '' };
    $('btn-replay').textContent = 'Pause';
    $('map-readout').hidden = false;
    var u = units(), off = offsetOf(D.meta), box = $('map-readout');
    var frame = function (now) {
      if (Map3.replay !== R) return;
      var i = fixAt(fx, R.t), f = fx[i];
      var onRun = f.seg >= 0 && D.result.segments[f.seg].type === 'run';
      if (R.last) R.t += (now - R.last) / 1000 * replayRate() * (onRun ? 1 : REPLAY_SKIP);
      R.last = now;
      if (R.t >= R.t1) { Map3.replayFrom = null; stopReplay(); return; }
      i = fixAt(fx, R.t); f = fx[i];
      Map3.dot(f.lat, f.lon);
      Map3.follow(f.lat, f.lon);
      // The numbers change four times a second, not every frame, so they can be read.
      if (now - R.shown >= 250) {
        R.shown = now;
        var v = 0, nv = 0;
        for (var j = i; j >= 0 && fx[j].t > f.t - 3; j--) { v += fx[j].v; nv++; }   // speed over the last three seconds
        var label = momentLabel(D, i);
        var html = '<b>' + esc(label || 'Stopped') + '</b><span>' + esc(clock(f.t, off)) + ' · ' + speedNum(nv ? v / nv : f.v) + ' ' + u.speedUnit +
          ' · ' + vertNum(f.sa) + ' ' + u.vertUnit + '</span>';
        if (html !== R.text) { box.innerHTML = html; R.text = html; }
      }
      Map3.replayFrom = R.t;
      R.raf = requestAnimationFrame(frame);
    };
    R.raf = requestAnimationFrame(frame);
  }

  function stopReplay() {
    var R = Map3.replay;
    if (R) cancelAnimationFrame(R.raf);
    Map3.replay = null;
    var b = $('btn-replay');
    if (b) b.textContent = Map3.replayFrom ? 'Resume' : 'Replay';
  }

  // ------------------------------------------------------------------ photos

  /**
   * Photos taken during the open day, from the phone's gallery.
   *
   * Each photo is placed on the track where you were at the moment it was
   * taken, so it needs no location of its own (many phones leave location
   * out of photos, and a phone in a pocket often has a stale one). Photos
   * taken up to ten minutes before the first fix or after the last are
   * placed at the ends of the day.
   *
   * @param {boolean} ask ask for permission to read photos if the app has none
   * @param {boolean} [answered] called back after the permission prompt
   */
  var PHOTO_SLACK = 600;   // seconds
  function loadPhotos(ask, answered) {
    var D = S.day, box = $('photo-block');
    if (!D || !box || !D.result.fixes.length) return;
    var access = 'none';
    try { access = Bridge.photoAccess(); } catch (e) { access = 'none'; }
    D.photoAccess = access;
    if (access === 'none' || access === 'unsupported') {
      if (ask && access === 'none') { Bridge.requestPhotos(); return; }
      D.photos = [];
      renderPhotoBlock(answered ? 'denied' : 'ask');
      Map3.setPhotos();
      return;
    }
    var fx = D.result.fixes, t0 = fx[0].t, t1 = fx[fx.length - 1].t, list = [];
    try { list = Bridge.photosBetween(Math.round((t0 - PHOTO_SLACK) * 1000), Math.round((t1 + PHOTO_SLACK) * 1000)); } catch (e) { console.warn('photo lookup failed', e); }
    D.photos = list.map(function (p) {
      var t = Math.min(t1, Math.max(t0, p.t / 1000)), i = fixAt(fx, t), a = fx[Math.max(0, i - 1)], b = fx[i];
      var u = b.t > a.t ? Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))) : 0;
      return {
        id: p.id, t: p.t / 1000, i: i,
        lat: a.lat + (b.lat - a.lat) * u, lon: a.lon + (b.lon - a.lon) * u,
        thumb: Bridge.photoUrl(p.id, 'thumb'), view: Bridge.photoUrl(p.id, 'view')
      };
    }).sort(function (x, y) { return x.t - y.t; });
    console.info('photos found ' + D.photos.length);
    renderPhotoBlock(access);
    Map3.setPhotos();
  }

  /** The strip of the day's photos under the map, or an offer to show them. */
  function renderPhotoBlock(state) {
    var D = S.day, box = $('photo-block');
    if (!D || !box) return;
    box.hidden = false;
    var off = offsetOf(D.meta), html = '<h2>Photos</h2>';
    if (state === 'ask' || state === 'denied') {
      html += '<p class="note">' + (state === 'denied'
        ? 'Photo access is off. Allow it in the app\'s settings to see photos from this day on the map.'
        : 'Photos you took during this day can be shown on the map, where you took them.') + '</p>' +
        '<div class="btn-row"><button type="button" class="btn" data-' + (state === 'denied' ? 'open="app"' : 'act="photos-allow"') + '>' +
        (state === 'denied' ? 'Open app settings' : 'Show photos from this day') + '</button></div>';
    } else if (!D.photos.length) {
      html += '<p class="note">No photos ' + (state === 'partial' ? 'among the ones you chose were ' : '') + 'taken during this day.</p>';
    } else {
      var loaded = 0;
      html += '<div class="photo-strip">' + D.photos.map(function (ph, idx) {
        return '<button type="button" class="photo-thumb" data-photo="' + idx + '"><img alt="" loading="lazy" decoding="async" src="' + esc(ph.thumb) + '">' +
          '<span>' + esc(clock(ph.t, off)) + '</span></button>';
      }).join('') + '</div>';
      setTimeout(function () {
        Array.prototype.forEach.call(box.querySelectorAll('.photo-thumb img'), function (img) {
          img.addEventListener('load', function () { if (++loaded === D.photos.length) console.info('photo thumbs loaded ' + loaded); });
          img.addEventListener('error', function () { img.parentNode.classList.add('broken'); });
        });
      }, 0);
    }
    if (state === 'partial') html += '<div class="btn-row" style="margin-top:10px"><button type="button" class="btn" data-act="photos-allow">Choose more photos</button></div>';
    box.innerHTML = html;
  }

  /** Full-screen view of one of the day's photos, with when and where it was taken. */
  function openPhotoViewer(idx) {
    var D = S.day;
    if (!D || !D.photos || !D.photos[idx]) return;
    var ph = D.photos[idx], u = units(), off = offsetOf(D.meta), f = D.result.fixes[ph.i];
    var view = $('photo-view');
    if (!view) {
      view = document.createElement('div');
      view.id = 'photo-view';
      view.className = 'photo-view';
      view.setAttribute('role', 'dialog');
      view.setAttribute('aria-modal', 'true');
      view.setAttribute('aria-label', 'Photo');
      document.body.appendChild(view);
      view.addEventListener('click', function (ev) {
        var b = ev.target.closest('button');
        if (!b) return;
        ev.stopPropagation();
        if (b.dataset.pv === 'close') closePhotoViewer();
        if (b.dataset.pv === 'prev') openPhotoViewer(S.day.photoIdx - 1);
        if (b.dataset.pv === 'next') openPhotoViewer(S.day.photoIdx + 1);
        if (b.dataset.pv === 'gallery') Bridge.openPhoto(S.day.photos[S.day.photoIdx].id);
        if (b.dataset.pv === 'where') {
          var p2 = S.day.photos[S.day.photoIdx], k = S.day.result.fixes[p2.i].seg;
          closePhotoViewer();
          if (k >= 0 && S.day.selected !== k) selectSegment(k);
          if (!Map3.full) setMapFull(true);
        }
      });
    }
    D.photoIdx = idx;
    var label = momentLabel(D, ph.i);
    view.innerHTML = '<img src="' + esc(ph.view) + '" alt="Photo taken at ' + esc(clock(ph.t, off)) + '">' +
      '<div class="pv-top"><button type="button" class="btn" data-pv="close">Close</button>' +
        '<span class="pv-count">' + (idx + 1) + ' of ' + D.photos.length + '</span></div>' +
      '<div class="pv-bottom"><p><b>' + esc(clock(ph.t, off)) + '</b>' + (label ? ' · ' + esc(label) : '') +
        (f ? ' · ' + vertNum(f.sa) + ' ' + u.vertUnit : '') + '</p>' +
        '<div class="btn-row"><button type="button" class="btn" data-pv="prev"' + (idx > 0 ? '' : ' disabled') + ' aria-label="Previous photo">‹</button>' +
        '<button type="button" class="btn" data-pv="where">On the map</button>' +
        (Bridge.kind === 'android' ? '<button type="button" class="btn" data-pv="gallery">Open in Gallery</button>' : '') +
        '<button type="button" class="btn" data-pv="next"' + (idx < D.photos.length - 1 ? '' : ' disabled') + ' aria-label="Next photo">›</button></div></div>';
    view.hidden = false;
    document.body.classList.add('photo-open');
    var close = view.querySelector('[data-pv="close"]');
    if (close) close.focus();
  }

  function closePhotoViewer() {
    var view = $('photo-view');
    if (view) { view.hidden = true; view.innerHTML = ''; }
    document.body.classList.remove('photo-open');
  }

  // ------------------------------------------------------------------ exports

  /**
   * Save what the map shows as a PNG, with the day's name and headline
   * numbers in a band underneath and the credits the map providers ask for.
   */
  function saveMapImage() {
    var D = S.day, m = Map3.map;
    if (!D || !m) return;
    var draw = function () {
      var src = m.getCanvas(), w = src.width, h = src.height;
      var band = Math.round(Math.max(90, w * 0.13));
      var c = document.createElement('canvas');
      c.width = w; c.height = h + band;
      var ctx = c.getContext('2d');
      try {
        ctx.drawImage(src, 0, 0);
      } catch (e) { toast('The map image could not be read.'); return; }
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, h, w, band);
      var T = D.result.totals, u = units(), off = offsetOf(D.meta);
      var px = function (k) { return Math.round(band * k); };
      ctx.fillStyle = COLORS.ink;
      ctx.font = '780 ' + px(0.3) + 'px Archivo, system-ui, sans-serif';
      ctx.textBaseline = 'alphabetic';
      ctx.fillText(D.meta.note || D.meta.name || 'Ski day', px(0.22), h + px(0.4));
      ctx.font = '520 ' + px(0.18) + 'px Archivo, system-ui, sans-serif';
      ctx.fillStyle = COLORS.ink2;
      ctx.fillText(dateLong(T.tStart, off) + '. ' + vertNum(T.skiVertical) + ' ' + u.vertUnit + ' vertical, ' + T.runs + ' runs, top speed ' + speedNum(T.maxSpeed) + ' ' + u.speedUnit,
        px(0.22), h + px(0.68));
      ctx.font = '500 ' + px(0.11) + 'px Archivo, system-ui, sans-serif';
      var base = Settings.get('map.base', 'topo');
      var credit = (BASES[base] ? BASES[base].attribution : '') + (m.getTerrain && m.getTerrain() ? '; ' + DEM.attribution : '');
      ctx.fillText(credit.replace(/<[^>]+>/g, '').replace(/&copy;/g, '©').replace(/&amp;/g, '&'), px(0.22), h + px(0.9));
      var data = c.toDataURL('image/png');
      var name = 'ski-' + wall(startSeconds(D.meta), offsetOf(D.meta)).toISOString().substring(0, 10) + '-map.png';
      Bridge.saveFile(name, 'image/png', data.substring(data.indexOf(',') + 1));
    };
    if (m.loaded()) draw(); else m.once('idle', draw);
  }

  // ------------------------------------------------------------------ shared report

  /**
   * Picture of the map showing the whole day from above, for the report.
   * The map is briefly moved to frame the day in 2D without a selected run,
   * read back, and put back where it was. Resolves to null without a map.
   */
  function mapSnapshot() {
    var m = Map3.map, D = S.day;
    if (!m || !D) return Promise.resolve(null);
    var cam = { center: m.getCenter(), zoom: m.getZoom(), pitch: m.getPitch(), bearing: m.getBearing(), elevation: m.getCenterElevation() };
    var terrain = m.getTerrain && m.getTerrain(), sel = D.selected;
    return new Promise(function (resolve) {
      var done = false;
      var grab = function () {
        if (done) return;
        done = true;
        var c = null;
        try {
          var src = m.getCanvas();
          c = document.createElement('canvas');
          c.width = src.width; c.height = src.height;
          c.getContext('2d').drawImage(src, 0, 0);
        } catch (e) { console.warn('map snapshot failed', e); c = null; }
        if (terrain) m.setTerrain(terrain);
        if (sel >= 0) Map3.highlight();
        m.jumpTo(cam);
        resolve(c);
      };
      try {
        if (terrain) m.setTerrain(null);
        if (sel >= 0) m.getSource('sel').setData({ type: 'FeatureCollection', features: [] });
        Map3.dot(null, null);
        var fit = m.cameraForBounds(Map3.dayBounds(), { padding: 28 });
        m.setCenterElevation(0);
        m.jumpTo({ center: fit.center, zoom: fit.zoom, pitch: 0, bearing: 0 });
        m.once('idle', grab);
        setTimeout(grab, 8000);   // tiles that never come (offline): use what is there
      } catch (e) { console.warn('map snapshot failed', e); done = true; resolve(null); }
    });
  }

  /** Draw a trail sign (circle, square, diamond, double diamond) centred at x, y. */
  function drawSign(ctx, level, x, y, r) {
    ctx.fillStyle = LEVEL_COLOUR[level] || COLORS.ink;
    var diamond = function (cx) {
      ctx.beginPath(); ctx.moveTo(cx, y - r); ctx.lineTo(cx + r, y); ctx.lineTo(cx, y + r); ctx.lineTo(cx - r, y); ctx.closePath(); ctx.fill();
    };
    if (level === 'green') { ctx.beginPath(); ctx.arc(x, y, r * 0.8, 0, Math.PI * 2); ctx.fill(); }
    else if (level === 'blue') ctx.fillRect(x - r * 0.75, y - r * 0.75, r * 1.5, r * 1.5);
    else if (level === 'black') diamond(x);
    else if (level === 'double') { diamond(x - r * 0.85); diamond(x + r * 0.85); }
    else { ctx.beginPath(); ctx.ellipse(x, y, r * 1.1, r * 0.65, 0, 0, Math.PI * 2); ctx.fill(); }
  }

  /** Shrink a font until the text fits the width. */
  function fitFont(ctx, text, weight, size, maxW) {
    for (; size > 12; size -= 2) {
      ctx.font = weight + ' ' + size + 'px Archivo, system-ui, sans-serif';
      if (ctx.measureText(text).width <= maxW) break;
    }
    return size;
  }

  /**
   * The day as a picture to send to a friend: headline numbers, the map,
   * the altitude profile, runs by difficulty and the most-skied trails.
   * 1080 px wide, the width messaging apps show without shrinking.
   *
   * @returns {Promise<{canvas: HTMLCanvasElement, text: string, name: string}>}
   */
  function buildReport() {
    var D = S.day, T = D.result.totals, u = units(), off = offsetOf(D.meta);
    var title = D.meta.note || D.meta.name || 'Ski day';
    var date = dateLong(ok(T.tStart) ? T.tStart : startSeconds(D.meta), off);
    var trails = (D.trailStats || []).slice().sort(function (a, b) { return b.times - a.times || b.topSpeed - a.topSpeed; }).slice(0, 5);
    var tally = D.matches && D.meta.trails ? D.meta.trails.tally : null;
    return (document.fonts && document.fonts.ready ? document.fonts.ready : Promise.resolve()).then(mapSnapshot).then(function (snap) {
      var W = 1080, P = 56, y = 0;
      var mapH = snap ? Math.round(W * Math.min(0.9, snap.height / snap.width)) : 0;
      var H = 250 + 330 + (mapH ? mapH + 20 : 0) + 370 + (tally ? 185 : 0) + (trails.length ? 90 + trails.length * 62 : 0) + 120;
      var c = document.createElement('canvas');
      c.width = W; c.height = H;
      var ctx = c.getContext('2d');
      ctx.fillStyle = '#f2f5f7'; ctx.fillRect(0, 0, W, H);
      ctx.textBaseline = 'alphabetic';

      // Header: place and date on the ink band.
      ctx.fillStyle = COLORS.ink; ctx.fillRect(0, 0, W, 250);
      ctx.fillStyle = '#ffffff';
      fitFont(ctx, title, '800', 84, W - 2 * P);
      ctx.fillText(title, P, 128);
      ctx.font = '500 38px Archivo, system-ui, sans-serif';
      ctx.fillStyle = '#c9d6e4';
      ctx.fillText(date, P, 192);
      y = 250;

      // Headline numbers.
      var big = [[vertNum(T.skiVertical), u.vertUnit, 'vertical skied'], [speedNum(T.maxSpeed), u.speedUnit, 'top speed']];
      var small = [[String(T.runs), '', T.runs === 1 ? 'run' : 'runs'], [distNum(T.skiDistance), u.distUnit, 'skied'],
        [duration(T.skiTime), '', 'skiing'], [vertNum(T.maxAlt), u.vertUnit, 'highest point']];
      big.forEach(function (b, k) {
        var x = P + k * (W - 2 * P) / 2;
        ctx.fillStyle = COLORS.ink; ctx.font = '800 112px Archivo, system-ui, sans-serif';
        ctx.fillText(b[0], x, y + 140);
        var wNum = ctx.measureText(b[0]).width;
        ctx.font = '650 40px Archivo, system-ui, sans-serif'; ctx.fillStyle = COLORS.ink2;
        ctx.fillText(b[1], x + wNum + 10, y + 140);
        ctx.font = '520 32px Archivo, system-ui, sans-serif';
        ctx.fillText(b[2], x, y + 186);
      });
      small.forEach(function (b, k) {
        var colW = (W - 2 * P) / 4, x = P + k * colW, size = 50, wNum = 0, wUnit = 0;
        for (; size > 24; size -= 2) {
          ctx.font = '760 ' + size + 'px Archivo, system-ui, sans-serif'; wNum = ctx.measureText(b[0]).width;
          ctx.font = '600 26px Archivo, system-ui, sans-serif'; wUnit = b[1] ? ctx.measureText(b[1]).width + 6 : 0;
          if (wNum + wUnit <= colW - 18) break;
        }
        ctx.fillStyle = COLORS.ink; ctx.font = '760 ' + size + 'px Archivo, system-ui, sans-serif';
        ctx.fillText(b[0], x, y + 272);
        ctx.font = '600 26px Archivo, system-ui, sans-serif'; ctx.fillStyle = COLORS.ink2;
        if (b[1]) ctx.fillText(b[1], x + wNum + 6, y + 272);
        ctx.font = '500 26px Archivo, system-ui, sans-serif';
        ctx.fillText(b[2], x, y + 308);
      });
      y += 330;

      // The map.
      if (mapH) {
        var sh = Math.round(snap.width * mapH / W);
        ctx.drawImage(snap, 0, Math.max(0, Math.round((snap.height - sh) / 2)), snap.width, Math.min(sh, snap.height), 0, y, W, mapH);
        y += mapH + 20;
      }

      // Altitude through the day.
      var prof = document.createElement('canvas');
      drawProfile(prof, D.series, D.result.segments, {
        axis: true, selected: -1, cursor: -1, offMin: off, width: W / 2, height: 150, dpr: 2,
        colourOf: D.matches ? function (k) { return levelColour(D, k); } : null
      });
      ctx.fillStyle = '#ffffff'; ctx.fillRect(0, y, W, 370);
      ctx.fillStyle = COLORS.ink; ctx.font = '700 32px Archivo, system-ui, sans-serif';
      ctx.fillText('Altitude', P, y + 46);
      ctx.drawImage(prof, 0, y + 64);
      y += 390;

      // Runs by difficulty.
      if (tally) {
        ctx.fillStyle = COLORS.ink; ctx.font = '700 32px Archivo, system-ui, sans-serif';
        ctx.fillText('Runs by difficulty', P, y + 40);
        var levels = ['green', 'blue', 'black', 'double'], colW = (W - 2 * P) / 4;
        levels.forEach(function (l, k) {
          var x = P + k * colW;
          drawSign(ctx, l, x + 22, y + 102, 20);
          ctx.fillStyle = COLORS.ink; ctx.font = '780 56px Archivo, system-ui, sans-serif';
          ctx.fillText(String(tally[l] ? tally[l].runs : 0), x + (l === 'double' ? 68 : 56), y + 122);
        });
        if (tally.off && tally.off.runs) {
          ctx.fillStyle = OFF_PISTE_COLOUR; ctx.font = '600 28px Archivo, system-ui, sans-serif';
          ctx.fillText('Off-piste: ' + shortDist(tally.off.distance) + ' on ' + tally.off.runs + (tally.off.runs === 1 ? ' run' : ' runs'), P, y + 172);
        }
        y += 185;
      }

      // Most-skied trails.
      if (trails.length) {
        ctx.fillStyle = COLORS.ink; ctx.font = '700 32px Archivo, system-ui, sans-serif';
        ctx.fillText('Most skied', P, y + 50);
        y += 90;
        trails.forEach(function (e) {
          drawSign(ctx, e.level, P + 18, y + 10, 15);
          ctx.fillStyle = COLORS.ink;
          var right = (e.times === 1 ? 'once' : e.times + ' times') + ' · ' + speedNum(e.topSpeed) + ' ' + u.speedUnit;
          ctx.font = '520 30px Archivo, system-ui, sans-serif';
          var rw = ctx.measureText(right).width;
          ctx.fillStyle = COLORS.ink2; ctx.fillText(right, W - P - rw, y + 21);
          ctx.fillStyle = COLORS.ink;
          fitFont(ctx, e.name, '650', 34, W - 2 * P - 60 - rw - 20);
          ctx.fillText(e.name, P + 52, y + 22);
          y += 62;
        });
      }

      // Footer: the app and the map credits.
      ctx.fillStyle = COLORS.ink2; ctx.font = '520 22px Archivo, system-ui, sans-serif';
      var base = Settings.get('map.base', 'topo');
      var credit = mapH ? (BASES[base] ? BASES[base].attribution : '').replace(/<[^>]+>/g, '').replace(/&copy;/g, '©').replace(/&amp;/g, '&') : '';
      ctx.fillText('Recorded with Ski Tracker' + (tally ? '. Trail data © OpenStreetMap contributors' : ''), P, H - 70);
      if (credit) ctx.fillText(credit, P, H - 38);

      var text = title + ', ' + date + ': ' + vertNum(T.skiVertical) + ' ' + u.vertUnit + ' vertical, ' + T.runs + (T.runs === 1 ? ' run, ' : ' runs, ') +
        distNum(T.skiDistance) + ' ' + u.distUnit + ', top speed ' + speedNum(T.maxSpeed) + ' ' + u.speedUnit + '.' +
        (trails.length ? ' Most skied: ' + trails[0].name + (trails[0].times > 1 ? ' (' + trails[0].times + ' times)' : '') + '.' : '');
      var name = 'ski-' + wall(startSeconds(D.meta), off).toISOString().substring(0, 10) + '.png';
      return { canvas: c, text: text, name: name };
    });
  }

  /** Make the report and hand it to the phone's share sheet. */
  var sharing = false;
  function shareDay() {
    if (sharing || !S.day) return;
    sharing = true;
    toast('Preparing the report…');
    buildReport().then(function (r) {
      var data = r.canvas.toDataURL('image/png');
      Bridge.share(r.name, 'image/png', data.substring(data.indexOf(',') + 1), r.text);
      console.info('report shared ' + r.canvas.width + 'x' + r.canvas.height);
    }).catch(function (e) {
      console.warn('report failed', e);
      toast('The report could not be made.');
    }).then(function () { sharing = false; });
  }

  /** Google Earth file: runs coloured by trail difficulty when known. */
  function exportKml() {
    var D = S.day, u = units(), off = offsetOf(D.meta);
    var kml = F.toKml(D.meta, D.result, {
      title: function (s, k) {
        var m = D.matches && D.matches[k];
        return (s.type === 'run' ? 'Run ' : 'Lift ') + s.number + ', ' + clock(s.tStart, off) + (m && m.name ? ', ' + m.name : '');
      },
      describe: function (s, k) {
        var m = D.matches && D.matches[k];
        return vertNum(s.vertical) + ' ' + u.vertUnit + ' vertical, ' + distNum(s.distance) + ' ' + u.distUnit +
          (s.type === 'run' ? ', top speed ' + speedNum(s.maxSpeed) + ' ' + u.speedUnit : ', ' + duration(s.elapsed)) +
          (m && LEVEL_NAME[m.level] && m.level !== 'none' ? '. ' + LEVEL_NAME[m.level] + '.' : '') +
          (m && routeText(m, false, true) ? ' Route: ' + routeText(m, false, true) + '.' : '') +
          (m && m.off > 0 ? ' Off-piste ' + shortDist(m.off) + '.' : '');
      },
      runColour: function (s, k) { var m = D.matches && D.matches[k]; return m ? LEVEL_COLOUR[m.level] || null : null; }
    });
    var name = 'ski-' + wall(startSeconds(D.meta), off).toISOString().substring(0, 10) + '.kml';
    Bridge.saveFile(name, 'application/vnd.google-earth.kml+xml', toBase64(kml));
  }

  function dayAction(act) {
    var D = S.day;
    if (!D && act !== 'import') return;
    if (act === 'map-open') return setMapFull(true);
    if (act === 'map-close') return setMapFull(false);
    if (act === 'map-image') return saveMapImage();
    if (act === 'map-replay') { if (Map3.replay) stopReplay(); else startReplay(); return; }
    if (act === 'trails-retry') { delete trailsFailed[D.meta.id]; return loadDayTrails(true); }
    if (act === 'replay-rate') return cycleReplayRate();
    if (act === 'share') return shareDay();
    if (act === 'photos-allow') return loadPhotos(true);
    if (act === 'map-photos') {
      Settings.set('map.photos', !Settings.get('map.photos', true));
      return Map3.setPhotos();
    }
    if (act === 'map-trails') {
      Settings.set('map.trails', !Settings.get('map.trails', true));
      TrailLayer.show(Map3.map, Settings.get('map.trails', true));
      var tb = $('btn-trails');
      if (tb) tb.setAttribute('aria-pressed', String(Settings.get('map.trails', true)));
      return;
    }
    if (act === 'kml') return exportKml();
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
        $('day-title').textContent = D.meta.note || D.meta.name || 'Ski day';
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
    var last = Settings.get('backup.last', null);
    html += '<section class="block"><h2>Your days</h2>' +
      '<p class="note">' + (S.days.length === 1 ? '1 day' : nf0.format(S.days.length) + ' days') + ' on this phone. ' +
        'A backup is one file holding all of them, to keep somewhere safe or to move to a new phone. Restoring adds the days this phone does not have and changes nothing else.</p>' +
      '<div class="btn-row" style="margin-top:12px"><button type="button" class="btn" data-backup="save"' + (S.days.length && !S.transfer ? '' : ' disabled') + '>Back up all days</button>' +
        '<button type="button" class="btn" data-backup="restore"' + (S.transfer ? ' disabled' : '') + '>Restore a backup</button></div>' +
      '<p class="note" id="backup-status" role="status" style="margin-top:10px">' +
        esc(S.transfer || (last && ok(last.t) ? 'Last backup: ' + dateShort(last.t / 1000, deviceOffset()) + ' (' + (last.days === 1 ? '1 day' : nf0.format(last.days) + ' days') + ').' : 'No backup made from this phone yet.')) +
      '</p></section>';
    html += '<section class="block"><h2>About</h2><p class="note">Ski Tracker ' + esc(info.version || '') +
      '. Runs, lifts and statistics are worked out on this phone from the recorded fixes, and your tracks are never sent anywhere by the app. ' +
      'When the phone is online the app downloads map tiles and terrain for the area on screen, and, once per day of skiing, ' +
      'the OpenStreetMap ski trails around your runs to rate them. With the Friends tab open, or a friend sharing their position, it also downloads the ski trails for the 7 km square you or they are in. Android may include your days in your Google account backup, ' +
      'but only while they fit in 25 MB, roughly 80 recorded days; a backup file made above has no limit.</p></section>';
    $('settings-body').innerHTML = html;
  }

  // ------------------------------------------------------------------ backup and restore

  /** Start a backup of every day, or a restore; the phone asks where, does the work and answers with an event. */
  function startTransfer(kind) {
    if (S.transfer) return;
    S.transfer = kind === 'save' ? 'Choose where to keep the backup…' : 'Choose the backup file…';
    renderSettings();
    try {
      if (kind === 'save') Bridge.backupAll(); else Bridge.restoreBackup();
    } catch (e) {
      console.warn('backup bridge failed', e);
      S.transfer = '';
      renderSettings();
      toast('This copy of the app cannot make backups.');
    }
  }

  /** The phone finished (or gave up on) a backup or restore. */
  function transferDone(ev) {
    S.transfer = '';
    var days = function (n) { return n === 1 ? '1 day' : nf0.format(n) + ' days'; };
    if (ev.type === 'backup') {
      if (ev.ok) {
        Settings.set('backup.last', { t: Date.now(), days: ev.days });
        toast('Backed up ' + days(ev.days));
      } else if (!ev.cancelled) toast(ev.error || 'The backup could not be made.');
    } else if (ev.ok) {
      var text = ev.added ? 'Added ' + days(ev.added) + (ev.present ? '; ' + days(ev.present) + ' already here' : '')
        : ev.present ? 'Nothing to add: this phone already has ' + (ev.present === 1 ? 'that day' : 'all ' + nf0.format(ev.present) + ' of those days') : 'That backup holds no days';
      if (ev.damaged) text += '. ' + days(ev.damaged) + ' could not be read';
      toast(text);
      if (ev.added) {
        refreshDays();
        ensureSummaries().then(function () { if (S.view === 'days') renderDays(); });
      }
    } else if (!ev.cancelled) toast(ev.error || 'That file could not be read as a backup.');
    if (S.view === 'settings') renderSettings();
    if (S.view === 'days') renderDays();
  }

  // ------------------------------------------------------------------ weather

  /**
   * Current conditions on the Record screen, from Open-Meteo, for where the
   * phone is and at its altitude. Fetched when the screen is open and the
   * last reading is more than 15 minutes old or from somewhere else (3 km
   * away or 300 m higher or lower); the last reading is kept between visits.
   */
  var WX_MAX_AGE = 15 * 60 * 1000, WX_RETRY = 5 * 60 * 1000;
  var wxBusy = false, wxFailedAt = 0;

  /** Where the phone is: the recorder's last fix, or the phone's last known location. */
  function hereNow() {
    var st = S.native;
    if (st && st.recording && st.last && ok(st.last.lat)) return { lat: st.last.lat, lon: st.last.lon, alt: ok(st.last.alt) ? st.last.alt : null, t: st.last.t * 1000 };
    try {
      var l = Bridge.lastLocation();
      if (l && ok(l.lat)) return l;
    } catch (e) { console.warn('lastLocation failed', e); }
    return null;
  }

  function updateWeather() {
    var box = $('weather-card');
    if (!box) return;
    var stored = Settings.get('weather.last', null), here = hereNow(), now = Date.now();
    if (here && !wxBusy && now - wxFailedAt > WX_RETRY && !W.fresh(stored, here.lat, here.lon, here.alt, now, WX_MAX_AGE)) {
      wxBusy = true;
      fetchWithin(W.url(here.lat, here.lon, here.alt), 20000).then(function (r) {
        if (!r.ok) throw new Error('Weather service answered ' + r.status);
        return r.json();
      }).then(function (json) {
        var reading = W.parse(json);
        if (!reading) throw new Error('No current weather in the answer');
        Settings.set('weather.last', { at: Date.now(), lat: here.lat, lon: here.lon, alt: here.alt, reading: reading });
        console.info('weather loaded');
        renderWeather();
      }).catch(function (e) {
        wxFailedAt = Date.now();
        console.warn('weather failed', e && e.message);
        renderWeather();
      }).then(function () { wxBusy = false; });
    }
    if (box.dataset.shown !== String((stored && stored.at) || 0) + (here ? 'h' : '')) renderWeather();
  }

  /** Simple weather symbols drawn in SVG; the night versions swap the sun for a moon. */
  function weatherIcon(icon, isDay) {
    var sun = '<circle cx="24" cy="22" r="8" fill="#f2b705"/>' + [0, 45, 90, 135, 180, 225, 270, 315].map(function (a) {
      var r = a * Math.PI / 180;
      return '<line x1="' + (24 + 11 * Math.cos(r)).toFixed(1) + '" y1="' + (22 + 11 * Math.sin(r)).toFixed(1) + '" x2="' + (24 + 15 * Math.cos(r)).toFixed(1) + '" y2="' + (22 + 15 * Math.sin(r)).toFixed(1) + '" stroke="#f2b705" stroke-width="2.4" stroke-linecap="round"/>';
    }).join('');
    var moon = '<path d="M28 9a12 12 0 1 0 9 19 10 10 0 1 1-9-19z" fill="#9db4cf"/>';
    var cloud = function (x, y, fill) {
      return '<path transform="translate(' + x + ' ' + y + ')" d="M10 30h24a8 8 0 0 0 0-16 11 11 0 0 0-21-2A9 9 0 0 0 10 30z" fill="' + (fill || '#c6d3e1') + '" stroke="#8a9bb0" stroke-width="1.5"/>';
    };
    var drops = function (c) { return [14, 22, 30].map(function (x) { return '<line x1="' + x + '" y1="38" x2="' + (x - 3) + '" y2="45" stroke="' + c + '" stroke-width="2.4" stroke-linecap="round"/>'; }).join(''); };
    var flakes = [14, 24, 34].map(function (x) { return '<circle cx="' + x + '" cy="42" r="2.6" fill="#7aa2d6"/>'; }).join('');
    var body = {
      clear: isDay ? sun : moon,
      partly: (isDay ? '<g transform="translate(-6 -6)">' + sun + '</g>' : '<g transform="translate(-6 -4)">' + moon + '</g>') + cloud(4, 6),
      cloud: cloud(0, 2, '#b4c3d4') + cloud(6, 8),
      fog: [18, 25, 32, 39].map(function (y, i) { return '<line x1="' + (8 + i % 2 * 4) + '" y1="' + y + '" x2="' + (40 - i % 2 * 4) + '" y2="' + y + '" stroke="#9aa9bb" stroke-width="3" stroke-linecap="round"/>'; }).join(''),
      rain: cloud(2, -4) + drops('#3d7fd9'),
      sleet: cloud(2, -4) + drops('#3d7fd9').replace(/<line x1="30"[^>]*\/>/, '') + '<circle cx="33" cy="42" r="2.6" fill="#7aa2d6"/>',
      snow: cloud(2, -4) + flakes,
      storm: cloud(2, -4) + '<path d="M24 34l-5 8h5l-3 7 9-10h-5l3-5z" fill="#f2b705"/>'
    }[icon] || cloud(2, 2);
    return '<svg class="wx-icon" viewBox="0 0 48 50" aria-hidden="true">' + body + '</svg>';
  }

  function renderWeather() {
    var box = $('weather-card');
    if (!box) return;
    var stored = Settings.get('weather.last', null), here = hereNow(), u = units(), metric = Settings.get('units', 'imperial') === 'metric';
    box.dataset.shown = String((stored && stored.at) || 0) + (here ? 'h' : '');
    if (!stored || !stored.reading) {
      box.innerHTML = '<h2>Weather</h2><p class="note">' + (here ? (wxBusy ? 'Getting the weather…' : 'The weather service did not answer. It will try again in a few minutes.')
        : 'Weather shows here once the phone has a location fix.') + '</p>';
      return;
    }
    var r = stored.reading;
    var deg = function (c) { return ok(c) ? nf0.format(metric ? c : c * 9 / 5 + 32) + '°' : '–'; };
    var snow = function (cm) { return ok(cm) ? (metric ? nf1.format(cm) + ' cm' : nf1.format(cm / 2.54) + ' in') : '–'; };
    var vis = ok(r.visibility) ? (r.visibility >= 10000 ? (metric ? '10+ km' : '6+ mi') : metric ? nf1.format(r.visibility / 1000) + ' km' : nf1.format(r.visibility / 1609.344) + ' mi') : '–';
    var off = -new Date().getTimezoneOffset();
    var stale = Date.now() - stored.at > 2 * 3600 * 1000;
    box.innerHTML = '<h2>Weather</h2>' +
      '<div class="wx">' + weatherIcon(r.icon, r.isDay) +
        '<div class="wx-now"><span class="wx-temp">' + deg(r.temp) + '</span><span class="wx-unit">' + (metric ? 'C' : 'F') + '</span></div>' +
        '<div class="wx-desc"><b>' + esc(r.text) + '</b><span>Feels like ' + deg(r.feels) + '</span></div></div>' +
      factsHtml([
        ['Wind', ok(r.wind) ? W.compass(r.dir) + ' ' + nf0.format(r.wind * u.speed) : '–', u.speedUnit],
        ['Gusts', ok(r.gust) ? nf0.format(r.gust * u.speed) : '–', u.speedUnit],
        ['Today', deg(r.hi) + ' / ' + deg(r.lo)], ['Snow today', snow(r.snowToday)],
        ['Visibility', vis]
      ]) +
      '<p class="note wx-note">' + (ok(stored.alt) ? 'At ' + vertNum(stored.alt) + ' ' + u.vertUnit + ', w' : 'W') + 'here you are. Updated ' + esc(clock(stored.at / 1000, off)) +
        (stale ? ' (old: no connection since)' : '') + '. Weather data by <a href="https://open-meteo.com/" rel="noopener">Open-Meteo.com</a>.</p>';
  }

  // ------------------------------------------------------------------ trail map overlay

  /**
   * The resort's trail map, drawn over any of the app's maps: every mapped
   * trail in its sign colour, lifts as dark lines with their stations, and
   * name labels. It comes from the same OpenStreetMap data that rates the
   * runs, so once that is on the phone the overlay needs no network, and
   * shows on a blank background when the map tiles cannot load.
   *
   * Labels are small pictures drawn here (a sign, the name) and placed by
   * the map as icons, which hides the ones that would overlap. Map text
   * proper would need a set of font files for the map; this needs none and
   * uses the app's own typeface.
   */
  var TrailLayer = {
    /** Ids of this overlay's layers, bottom to top. */
    IDS: ['tm-areas', 'tm-lines-case', 'tm-lines', 'tm-lifts-case', 'tm-lifts', 'tm-stations', 'tm-labels'],
    UNRATED: '#66788c',
    MAX_LABELS: 300,

    /** Empty sources for a style; filled later by set(). */
    sources: function () {
      var empty = function (attribution) {
        var src = { type: 'geojson', data: { type: 'FeatureCollection', features: [] } };
        if (attribution) src.attribution = attribution;
        return src;
      };
      return {
        'tm-lines': empty('Trails: &copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>'),
        'tm-areas': empty(), 'tm-lifts': empty(), 'tm-stations': empty(), 'tm-labels': empty()
      };
    },

    /**
     * The overlay's layers, for a style.
     *
     * @param {boolean} visible whether they start shown
     * @param {boolean} quiet thinner and fainter, for a map whose subject is
     *   something drawn over the trails (a day's own track)
     */
    layers: function (visible, quiet) {
      var vis = visible ? 'visible' : 'none', k = quiet ? 0.8 : 1;
      var w = function (lo, hi) { return ['interpolate', ['linear'], ['zoom'], 11, lo * k, 15, hi * k, 18, hi * k * 1.6]; };
      return [
        { id: 'tm-areas', type: 'fill', source: 'tm-areas', layout: { visibility: vis }, paint: { 'fill-color': ['get', 'col'], 'fill-opacity': quiet ? 0.14 : 0.2 } },
        { id: 'tm-lines-case', type: 'line', source: 'tm-lines', layout: { visibility: vis, 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ffffff', 'line-width': w(2.2, 4.6), 'line-opacity': 0.75 } },
        { id: 'tm-lines', type: 'line', source: 'tm-lines', layout: { visibility: vis, 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'col'], 'line-width': w(1.1, 2.4), 'line-opacity': quiet ? 0.85 : 1 } },
        { id: 'tm-lifts-case', type: 'line', source: 'tm-lifts', layout: { visibility: vis }, paint: { 'line-color': '#ffffff', 'line-width': w(2.4, 4), 'line-opacity': 0.8 } },
        { id: 'tm-lifts', type: 'line', source: 'tm-lifts', layout: { visibility: vis }, paint: { 'line-color': COLORS.ink, 'line-width': w(1, 1.8) } },
        { id: 'tm-stations', type: 'circle', source: 'tm-stations', minzoom: 12, layout: { visibility: vis }, paint: { 'circle-radius': w(2, 3.6), 'circle-color': COLORS.ink, 'circle-stroke-color': '#ffffff', 'circle-stroke-width': 1.2 } },
        { id: 'tm-labels', type: 'symbol', source: 'tm-labels', minzoom: 12.3, layout: {
          visibility: vis, 'icon-image': ['get', 'img'], 'icon-padding': 3, 'symbol-sort-key': ['get', 'rank'],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 12.3, 0.82, 15, 1]
        } }
      ];
    },

    /** Length of a line of [lat, lon] in metres, and the point half-way along it. */
    measure: function (c) {
      var len = 0, parts = [], i;
      for (i = 1; i < c.length; i++) { var d = E.haversine(c[i - 1][0], c[i - 1][1], c[i][0], c[i][1]); parts.push(d); len += d; }
      var half = len / 2, mid = c[0];
      for (i = 1; i < c.length; i++) {
        if (half <= parts[i - 1] || i === c.length - 1) {
          var f = parts[i - 1] > 0 ? Math.min(1, half / parts[i - 1]) : 0;
          mid = [c[i - 1][0] + (c[i][0] - c[i - 1][0]) * f, c[i - 1][1] + (c[i][1] - c[i - 1][1]) * f];
          break;
        }
        half -= parts[i - 1];
      }
      return { metres: len, mid: mid };
    },

    /**
     * Map data for an area's trails and lifts.
     *
     * A trail is usually mapped in several pieces with the same name; it is
     * labelled once, at the middle of its longest piece, and the labels are
     * ranked longest trail first, so that when the map has no room for all
     * of them the main trails keep theirs.
     *
     * @param {Array<Object>} trails trails.js parseOverpass() output
     * @param {Array<Object>} lifts trails.js parseLifts() output
     * @returns {{lines: Object, areas: Object, lifts: Object, stations: Object, labels: Object, images: Array<{id: string, text: string, level: ?string, lift: boolean}>}}
     */
    data: function (trails, lifts) {
      var self = this, fc = function (features) { return { type: 'FeatureCollection', features: features }; };
      var lonLat = function (c) { return c.map(function (p) { return [p[1], p[0]]; }); };
      var lines = [], areas = [], liftLines = [], stations = [], named = {};
      (trails || []).forEach(function (t) {
        if (!t || !t.c || t.c.length < 2) return;
        var col = LEVEL_COLOUR[t.level] || self.UNRATED;
        var m = self.measure(t.c);
        if (t.area) {
          areas.push({ type: 'Feature', properties: { col: col }, geometry: { type: 'Polygon', coordinates: [lonLat(t.c)] } });
          var la = 0, lo = 0;
          t.c.forEach(function (p) { la += p[0]; lo += p[1]; });
          m.mid = [la / t.c.length, lo / t.c.length];
        } else {
          lines.push({ type: 'Feature', properties: { col: col }, geometry: { type: 'LineString', coordinates: lonLat(t.c) } });
        }
        if (!t.name) return;
        var key = 't|' + (t.level || '') + '|' + t.name, g = named[key] || (named[key] = { text: t.name, level: t.level || null, lift: false, total: 0, best: 0, mid: m.mid });
        g.total += m.metres;
        if (m.metres > g.best) { g.best = m.metres; g.mid = m.mid; }
      });
      (lifts || []).forEach(function (l) {
        if (!l || !l.c || l.c.length < 2) return;
        liftLines.push({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: lonLat(l.c) } });
        [l.c[0], l.c[l.c.length - 1]].forEach(function (p) { stations.push({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: [p[1], p[0]] } }); });
        if (!l.name) return;
        var m = self.measure(l.c), key = 'l|' + l.name, g = named[key] || (named[key] = { text: TR.liftLabel(l.name), level: null, lift: true, total: 0, best: 0, mid: m.mid });
        g.total += m.metres;
        if (m.metres > g.best) { g.best = m.metres; g.mid = m.mid; }
      });
      var groups = Object.keys(named).map(function (k) { return named[k]; }).sort(function (a, b) { return b.total - a.total; }).slice(0, this.MAX_LABELS);
      var images = [], labels = groups.map(function (g, i) {
        var id = 'tm:' + (g.lift ? 'l' : 't') + ':' + (g.level || '') + ':' + g.text;
        images.push({ id: id, text: g.text, level: g.level, lift: g.lift });
        return { type: 'Feature', properties: { img: id, rank: i }, geometry: { type: 'Point', coordinates: [g.mid[1], g.mid[0]] } };
      });
      return { lines: fc(lines), areas: fc(areas), lifts: fc(liftLines), stations: fc(stations), labels: fc(labels), images: images };
    },

    /**
     * A label as a picture: a white plate with the trail's sign and name,
     * or a dark plate with a lift's name. Twice the size it is shown at, so
     * it is sharp on dense screens.
     */
    labelImage: function (text, level, lift) {
      var R = 2, H = 20 * R, PAD = 7 * R, r = 4.6 * R;
      var name = text.length > 28 ? text.substring(0, 27).trim() + '…' : text;
      var font = '620 ' + (12 * R) + 'px Archivo, system-ui, sans-serif';
      var c = document.createElement('canvas'), ctx = c.getContext('2d');
      ctx.font = font;
      var signW = lift || !level ? 0 : (level === 'double' ? r * 3.9 : r * 2.2) + 4 * R;
      c.width = Math.ceil(ctx.measureText(name).width + signW + PAD * 2);
      c.height = H;
      ctx = c.getContext('2d');
      var x = 1, y = 1, w = c.width - 2, h = H - 2, rad = 5 * R;
      ctx.beginPath();
      ctx.moveTo(x + rad, y); ctx.arcTo(x + w, y, x + w, y + h, rad); ctx.arcTo(x + w, y + h, x, y + h, rad);
      ctx.arcTo(x, y + h, x, y, rad); ctx.arcTo(x, y, x + w, y, rad); ctx.closePath();
      ctx.fillStyle = lift ? 'rgba(18, 35, 59, 0.92)' : 'rgba(255, 255, 255, 0.95)';
      ctx.fill();
      ctx.lineWidth = R;
      ctx.strokeStyle = lift ? 'rgba(255, 255, 255, 0.85)' : (LEVEL_COLOUR[level] || this.UNRATED);
      ctx.stroke();
      if (signW) drawSign(ctx, level, PAD + (signW - 4 * R) / 2, H / 2, r);
      ctx.font = font;
      ctx.textBaseline = 'middle';
      ctx.fillStyle = lift ? '#ffffff' : COLORS.ink;
      ctx.fillText(name, PAD + signW, H / 2 + R * 0.5);
      return ctx.getImageData(0, 0, c.width, c.height);
    },

    /**
     * Put an area's trail map on a map whose style has loaded, replacing
     * whatever trail map it showed.
     */
    set: function (map, trails, lifts) {
      if (!map || !map.getSource || !map.getSource('tm-lines')) return;
      var self = this, d = this.data(trails, lifts);
      map.getSource('tm-lines').setData(d.lines);
      map.getSource('tm-areas').setData(d.areas);
      map.getSource('tm-lifts').setData(d.lifts);
      map.getSource('tm-stations').setData(d.stations);
      // The label pictures use the app's typeface, which has to be loaded before a canvas can draw with it.
      var ready = document.fonts && document.fonts.load ? document.fonts.load('620 24px Archivo').catch(function () { return null; }) : Promise.resolve();
      ready.then(function () {
        if (!map.getSource || !map.style || !map.getSource('tm-labels')) return;   // the map was closed meanwhile
        var keep = {};
        d.images.forEach(function (im) {
          keep[im.id] = true;
          if (map.hasImage(im.id)) return;
          try { map.addImage(im.id, self.labelImage(im.text, im.level, im.lift), { pixelRatio: 2 }); } catch (e) { console.warn('trail label', e && e.message); }
        });
        (map.__tmImages || []).forEach(function (id) { if (!keep[id] && map.hasImage(id)) map.removeImage(id); });
        map.__tmImages = Object.keys(keep);
        map.getSource('tm-labels').setData(d.labels);
      });
    },

    /** Show or hide the overlay. */
    show: function (map, on) {
      if (!map || !map.getLayer) return;
      this.IDS.forEach(function (id) { if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none'); });
    }
  };
  window.DEBUG_TRAILS = TrailLayer;

  // ------------------------------------------------------------------ trail maps of areas

  /**
   * Trail maps for places the user is not looking at a day of: where they
   * are now, and where their friends are. Used to draw the trail map on
   * the Friends map and to say which trail or lift a friend is on.
   *
   * The world is cut into fixed cells of about 7 km, and the trail map is
   * fetched and kept one cell at a time, for the cells people are actually
   * in. Asking by cell, never by a box around someone, means the trail
   * server learns only that the app wants a certain 7 km square, not where
   * in it anybody is. Cells are kept on the phone (Bridge.readCache) for
   * 30 days, the newest dozen of them, so a resort looked at once (in the
   * lodge, say) works later on the hill with no signal.
   */
  var Areas = {
    CELL_LAT: 0.06, CELL_LON: 0.08, PAD: 0.01,
    MAX_AGE: 30 * 24 * 60 * 60 * 1000, RETRY: 5 * 60 * 1000,
    mem: {},          // cell name -> {v, bbox, fetchedAt, trails, lifts}, or false when the phone has none
    locators: {},     // cell name -> TR.locator() for it
    failedAt: {},     // cell name -> when its download last failed
    busy: false,

    /** The cell holding a point: its cache name and the box to fetch for it (the cell plus a margin). */
    cell: function (lat, lon) {
      var iy = Math.floor(lat / this.CELL_LAT), ix = Math.floor(lon / this.CELL_LON);
      return {
        name: 'area-' + (iy < 0 ? 's' : 'n') + Math.abs(iy) + '-' + (ix < 0 ? 'w' : 'e') + Math.abs(ix),
        bbox: { s: iy * this.CELL_LAT - this.PAD, w: ix * this.CELL_LON - this.PAD, n: (iy + 1) * this.CELL_LAT + this.PAD, e: (ix + 1) * this.CELL_LON + this.PAD }
      };
    },

    /** The stored trail map of a cell, or null if the phone has none. */
    get: function (name) {
      if (this.mem[name] === undefined) {
        var data = null;
        try {
          var text = Bridge.readCache(name);
          data = text ? JSON.parse(text) : null;
          if (!data || data.v !== 1 || !Array.isArray(data.trails) || !Array.isArray(data.lifts)) data = null;
        } catch (e) { console.warn('stored area unreadable', name); data = null; }
        this.mem[name] = data || false;
      }
      return this.mem[name] || null;
    },

    /** What is at a point on the trail map (see TR.locator), or null if unknown or nothing. */
    locate: function (lat, lon, climb) {
      if (!ok(lat) || !ok(lon)) return null;
      var c = this.cell(lat, lon), data = this.get(c.name);
      if (!data) return null;
      var key = c.name + '@' + data.fetchedAt;
      if (!this.locators[key]) {
        if (Object.keys(this.locators).length >= 4) this.locators = {};   // a handful at most: each holds a copy of its trails
        this.locators[key] = TR.locator(data.trails, data.lifts);
      }
      return this.locators[key](lat, lon, ok(climb) ? climb : null);
    },

    /** Trails and lifts of every stored cell that holds one of the points, pieces shared by two cells once. */
    around: function (points) {
      var self = this, seenCell = {}, seen = {}, trails = [], lifts = [];
      points.forEach(function (p) {
        if (!p || !ok(p.lat) || !ok(p.lon)) return;
        var c = self.cell(p.lat, p.lon);
        if (seenCell[c.name]) return;
        seenCell[c.name] = true;
        var data = self.get(c.name);
        if (!data) return;
        data.trails.forEach(function (t) { if (!seen['t' + t.id]) { seen['t' + t.id] = true; trails.push(t); } });
        data.lifts.forEach(function (l) { if (!seen['l' + l.id]) { seen['l' + l.id] = true; lifts.push(l); } });
      });
      return { trails: trails, lifts: lifts, key: Object.keys(seenCell).sort().map(function (n) { var d = self.get(n); return n + '@' + (d ? d.fetchedAt : 0); }).join(',') };
    },

    /**
     * Make sure the phone has the trail map for each point's cell: fetch
     * the first one that is missing, or older than MAX_AGE, in the
     * background. One download at a time; a cell that failed waits RETRY
     * before another try; nothing is tried while the phone says it is
     * offline (a stale cell goes on being used).
     *
     * @param {Array<{lat: number, lon: number}>} points
     * @param {function()} [changed] called when a cell arrives
     */
    ensure: function (points, changed) {
      var self = this;
      if (this.busy || navigator.onLine === false) return;
      var want = null, now = Date.now();
      points.some(function (p) {
        if (!p || !ok(p.lat) || !ok(p.lon)) return false;
        var c = self.cell(p.lat, p.lon), data = self.get(c.name);
        if (data && now - data.fetchedAt < self.MAX_AGE) return false;
        if (self.failedAt[c.name] && now - self.failedAt[c.name] < self.RETRY) return false;
        want = c;
        return true;
      });
      if (!want) return;
      this.busy = true;
      downloadTrails(want.bbox).then(function (got) {
        var data = { v: 1, bbox: want.bbox, fetchedAt: Date.now(), trails: got.trails, lifts: got.lifts };
        self.mem[want.name] = data;
        try { Bridge.writeCache(want.name, JSON.stringify(data)); } catch (e) { console.warn('could not store area', e); }
        console.info('area stored ' + want.name + ' (' + got.trails.length + ' trails, ' + got.lifts.length + ' lifts)');
        self.busy = false;
        if (changed) changed();
      }).catch(function (e) {
        self.failedAt[want.name] = Date.now();
        self.busy = false;
        console.warn('area lookup failed', want.name, e && e.message);
      });
    }
  };
  window.DEBUG_AREAS = Areas;

  // ------------------------------------------------------------------ friends

  /**
   * Friends: groups who share where they are on the mountain and send each
   * other messages, through the app's Firebase Realtime Database.
   *
   * The phone signs in anonymously (no account) and keeps the list of its
   * groups and the user's name (Bridge.friendsInfo). While the app is open
   * the page streams each group's members, positions and messages straight
   * from the database. While recording, the recorder sends this phone's
   * position to the groups where the user turned sharing on, and turns new
   * messages into notifications, even with the screen off.
   *
   * Consent works both ways: joining needs the code from a member, and each
   * person's position is shared only if they turn sharing on for that group.
   */
  var FR = {
    info: null, active: null, data: {}, streams: {}, token: null, uid: null, exp: 0,
    waiting: {}, seq: 0, map: null, markers: {}, myMarker: null, fitted: false, busy: '', error: '',
    expired: {},            // "group/uid/time" of old positions this phone has already tried to remove
    motion: {},             // group -> uid -> {t, alt, climb}: how each member's position is changing
    cleared: false,         // whether this phone's own leftover position has been removed since the app started
    clearTriedAt: 0,
    trailsKey: ''           // which stored cells the Friends map's trail overlay was last drawn from
  };
  window.DEBUG_FRIENDS = FR;

  function frInfo() {
    try { FR.info = Bridge.friendsInfo(); } catch (e) { FR.info = { configured: false }; }
    if (!FR.info.groups) FR.info.groups = [];
    if (FR.active && !FR.info.groups.some(function (g) { return g.id === FR.active; })) FR.active = null;
    if (!FR.active && FR.info.groups.length) FR.active = Settings.get('friends.active', FR.info.groups[0].id);
    if (FR.active && !FR.info.groups.some(function (g) { return g.id === FR.active; })) FR.active = FR.info.groups[0].id;
    return FR.info;
  }

  function frSave() {
    Bridge.friendsSave({ name: FR.info.name || '', groups: FR.info.groups });
    Settings.set('friends.active', FR.active);
  }

  /** A fresh sign-in token from the phone (which signs in the first time it is asked). */
  function frAuth() {
    if (FR.token && FR.exp - Date.now() > 120000) return Promise.resolve(FR.token);
    return new Promise(function (resolve, reject) {
      var id = 'f' + (++FR.seq);
      FR.waiting[id] = { resolve: resolve, reject: reject };
      Bridge.friendsToken(id);
      setTimeout(function () { if (FR.waiting[id]) { delete FR.waiting[id]; reject(new Error('No answer from the sign-in service')); } }, 30000);
    });
  }

  /** The phone's answer to frAuth(). */
  function frTokenEvent(ev) {
    var w = FR.waiting[ev.id];
    if (!w) return;
    delete FR.waiting[ev.id];
    if (!ev.ok) { w.reject(new Error(ev.error || 'Could not sign in')); return; }
    FR.token = ev.token; FR.uid = ev.uid; FR.exp = ev.exp;
    w.resolve(ev.token);
  }

  /**
   * One request to the database's REST interface. A refused token is
   * renewed once. Rejects with an Error whose status is the HTTP status.
   */
  function frRest(method, path, body, query) {
    var attempt = function (retry) {
      return frAuth().then(function (token) {
        return fetchWithin(FR.info.dbUrl + path + '.json?auth=' + encodeURIComponent(token) + (query || ''), 20000, {
          method: method, headers: { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body)
        });
      }).then(function (r) {
        if (r.status === 401 && retry) { FR.token = null; return attempt(false); }
        return r.text().then(function (text) {
          if (!r.ok) { var e = new Error('Database answered ' + r.status + ' ' + text.slice(0, 120)); e.status = r.status; throw e; }
          return text ? JSON.parse(text) : null;
        });
      });
    };
    return attempt(true);
  }

  var SERVER_TIME = { '.sv': 'timestamp' };

  /** Open the live streams for the active group: members, positions and the last 50 messages. */
  function frConnect() {
    var gid = FR.active;
    if (!gid || !FR.info.configured || document.hidden) return;
    if (FR.streams.gid === gid) return;
    frDisconnect();
    FR.streams.gid = gid;
    FR.data[gid] = FR.data[gid] || { members: null, pos: null, msgs: null };
    ['members', 'pos', 'msgs'].forEach(function (part) {
      var query = part === 'msgs' ? '&orderBy=%22t%22&limitToLast=50' : '';
      frStream(gid, part, query);
    });
  }

  function frStream(gid, part, query) {
    frAuth().then(function (token) {
      if (FR.streams.gid !== gid) return;
      var es = new window.EventSource(FR.info.dbUrl + '/groups/' + gid + '/' + part + '.json?auth=' + encodeURIComponent(token) + query);
      FR.streams[part] = es;
      var handle = function (kind) {
        return function (e) {
          var msg;
          try { msg = JSON.parse(e.data); } catch (x) { return; }
          if (!msg) return;
          var d = FR.data[gid];
          d[part] = SF.applyEvent(d[part], kind, msg.path, msg.data);
          if (part === 'pos') frTrackPositions(gid);
          if (part === 'msgs') frNoteMessages(gid);
          frChanged(part);
        };
      };
      es.addEventListener('put', handle('put'));
      es.addEventListener('patch', handle('patch'));
      // The token ran out: start again with a new one.
      es.addEventListener('auth_revoked', function () { es.close(); FR.token = null; if (FR.streams.gid === gid) frStream(gid, part, query); });
      // Access was refused: this phone is not (or no longer) in the group.
      es.addEventListener('cancel', function () {
        es.close();
        console.warn('friends stream refused', part);
        FR.error = 'This phone is not a member of that group any more.';
        frChanged('error');
      });
    }).catch(function (e) {
      console.warn('friends stream failed', e && e.message);
      FR.error = 'Could not reach the friends service. Check the connection.';
      frChanged('error');
      setTimeout(function () { if (FR.streams.gid === gid && !FR.streams[part]) frStream(gid, part, query); }, 30000);
    });
  }

  function frDisconnect() {
    ['members', 'pos', 'msgs'].forEach(function (p) { if (FR.streams[p]) FR.streams[p].close(); });
    FR.streams = {};
  }

  /**
   * Who a message is from. A message carries a name, but that is whatever
   * its sender's phone wrote; the group's member list is the one each
   * person can only set for themselves, so it is used when it has the
   * sender (someone who has since left the group is shown by the message's
   * own name).
   */
  function frNameOf(gid, m) {
    var members = (FR.data[gid] || {}).members || {}, mem = members[m.from];
    return (mem && typeof mem.name === 'string' && mem.name) || (typeof m.name === 'string' && m.name) || 'Someone';
  }

  /** Count messages from others that arrived after the group was last looked at, and announce new ones. */
  function frNoteMessages(gid) {
    var list = SF.messageList(FR.data[gid].msgs), seen = Settings.get('friends.seen.' + gid, 0);
    var looking = S.view === 'friends' && !document.hidden;
    var fresh = list.filter(function (m) { return m.from !== FR.uid && m.t > seen; });
    if (looking && fresh.length) { Settings.set('friends.seen.' + gid, list[list.length - 1].t); fresh = []; }
    if (!looking && fresh.length && FR.lastAnnounced !== fresh[fresh.length - 1].id && FR.started) {
      var m = fresh[fresh.length - 1];
      toast(frNameOf(gid, m) + ': ' + m.text);
    }
    if (fresh.length) FR.lastAnnounced = fresh[fresh.length - 1].id;
    FR.started = true;
    var badge = $('friends-badge');
    if (badge) { badge.hidden = !fresh.length; badge.textContent = fresh.length ? String(fresh.length) : ''; }
  }

  /** Something in the streams changed: redraw what shows it. */
  var frRedrawTimer = 0, frDirty = {};
  function frChanged(part) {
    // Several streams often change within a moment of each other (when a
    // group is first opened, all three do): remember each, redraw once.
    frDirty[part] = true;
    clearTimeout(frRedrawTimer);
    frRedrawTimer = setTimeout(function () {
      var dirty = frDirty;
      frDirty = {};
      if (S.view === 'friends') {
        // The member list changes the header and everything under it; positions and messages only their own parts.
        if (Object.keys(dirty).some(function (k) { return k !== 'pos' && k !== 'msgs'; })) renderFriends(true);
        else {
          if (dirty.msgs) renderFriendMessages();
          if (dirty.pos) renderFriendPeople();
        }
      }
      if (S.view === 'record') renderRecordFriends();
    }, 60);
  }

  /** Positions of the active group's members, with distance and direction from here. */
  function frPeople() {
    var gid = FR.active, d = FR.data[gid] || {}, here = hereNow(), now = Date.now(), out = [];
    Object.keys(d.members || {}).forEach(function (uid) {
      var mem = d.members[uid] || {}, p = d.pos && d.pos[uid];
      var e = { uid: uid, name: mem.name || 'Someone', me: uid === FR.uid, colour: SF.colourFor(uid), pos: null };
      if (p && ok(p.lat) && ok(p.lon) && ok(p.t) && now - p.t >= FR_EXPIRE_MS) {
        // Left behind by a phone that died or lost its connection while
        // sharing: too old to be where that person is. Not shown, and
        // removed from the group for everyone.
        frExpire(gid, uid, p.t);
        e.old = true;
      } else if (p && ok(p.lat) && ok(p.lon) && ok(p.t)) {
        e.pos = p; e.age = now - p.t; e.live = e.age < 10 * 60 * 1000;
        e.place = e.me ? null : frPlace(gid, uid, p);
        if (here && !e.me) {
          e.dist = SF.distance(here.lat, here.lon, p.lat, p.lon);
          e.dir = SF.compass(SF.bearing(here.lat, here.lon, p.lat, p.lon));
          if (ok(p.alt) && ok(here.alt)) e.dz = p.alt - here.alt;
        }
      }
      out.push(e);
    });
    return out.sort(function (a, b) { return (a.me ? -1 : 0) - (b.me ? -1 : 0) || (a.dist || Infinity) - (b.dist || Infinity) || a.name.localeCompare(b.name); });
  }

  /** A shared position this old is no longer shown, and any member's phone removes it. */
  var FR_EXPIRE_MS = 3 * 60 * 60 * 1000;

  /**
   * Remove a position that has expired. A person's own is theirs to remove;
   * someone else's can be removed by any member once it is this old (the
   * database's rules allow exactly that). Tried once per position; a
   * database still on the first version of the rules refuses, and the
   * position is then only hidden.
   */
  function frExpire(gid, uid, t) {
    var key = gid + '/' + uid + '/' + t;
    if (FR.expired[key] || !FR.uid) return;
    FR.expired[key] = true;
    frRest('DELETE', '/groups/' + gid + '/pos/' + uid).catch(function (e) { console.info('expired position not removed', e && e.status); });
  }

  /**
   * Take this phone's own position off every group's map when nothing is
   * being recorded. The recorder removes it when a recording stops, but it
   * cannot if the phone dies, loses its connection or Android ends the
   * recorder; this catches up the next time the app is open. Once per
   * start of the app, and again after a recording ends on its own.
   */
  function frClearOwn(force) {
    if (force) FR.cleared = false;
    if (FR.cleared || !FR.info || !FR.info.configured || !FR.info.groups.length) return;
    if (!S.native || S.native.recording) return;
    if (FR.clearTriedAt && Date.now() - FR.clearTriedAt < 5 * 60 * 1000) return;
    FR.clearTriedAt = Date.now();
    frAuth().then(function () {
      if (S.native && S.native.recording) return null;   // started in the meantime: the recorder owns it now
      return Promise.all(FR.info.groups.map(function (g) { return frRest('DELETE', '/groups/' + g.id + '/pos/' + FR.uid); }));
    }).then(function (done) {
      if (done) FR.cleared = true;
    }).catch(function (e) { console.info('own position not cleared yet', e && e.message); });
  }

  /**
   * Note how each member's position is changing, for telling a lift ride
   * from a run: {climb} in m/s between the last two positions, or null
   * when it cannot be known (no altitude, or the positions too far apart
   * in time). A change of a few metres is GPS noise and counts as level.
   */
  function frTrackPositions(gid) {
    var pos = (FR.data[gid] || {}).pos || {}, tr = FR.motion[gid] || (FR.motion[gid] = {});
    Object.keys(pos).forEach(function (uid) {
      var p = pos[uid], was = tr[uid];
      if (!p || !ok(p.t)) return;
      if (was && was.t === p.t) return;
      var climb = null;
      if (was && ok(was.alt) && ok(p.alt)) {
        var dt = (p.t - was.t) / 1000, dz = p.alt - was.alt;
        if (dt >= 5 && dt <= 120) climb = Math.abs(dz) < 6 ? 0 : dz / dt;
      }
      tr[uid] = { t: p.t, alt: p.alt, climb: climb };
    });
  }

  /**
   * Where on the trail map a member is: {html, text}, or null when the
   * trail map for that spot is not on this phone (it is then fetched in
   * the background) or nothing on it is near.
   */
  function frPlace(gid, uid, p) {
    var where = Areas.locate(p.lat, p.lon, ((FR.motion[gid] || {})[uid] || {}).climb);
    if (!where) return null;
    if (where.kind === 'lift') {
      var lift = TR.liftLabel(where.name);
      var lt = where.riding ? (lift ? 'Riding ' + lift : 'Riding a lift') : (lift ? 'By the ' + lift : 'By a lift');
      return { text: lt, html: esc(lt) };
    }
    var t = where.name ? 'On ' + where.name
      : where.level === 'freeride' ? 'On a freeride route'
      : where.level && LEVEL_NAME[where.level] ? 'On a ' + LEVEL_NAME[where.level].toLowerCase() + ' trail' : 'On a trail';
    return { text: t, html: (where.name ? sign(where.level) : '') + esc(t) };
  }

  /** "0.4 mi NE, 120 ft below, 2 min ago" for a member. */
  function frWhere(e) {
    var u = units();
    if (e.me) {
      var g = (FR.info.groups || []).filter(function (x) { return x.id === FR.active; })[0];
      return g && g.share ? (S.native && S.native.recording ? 'Sharing your location' : 'Sharing turns on when you record') : 'Not sharing your location';
    }
    if (!e.pos) return e.old ? 'No recent location' : 'Not sharing location';
    var parts = [];
    if (ok(e.dist)) parts.push(shortDist(e.dist) + ' ' + e.dir);
    if (ok(e.dz) && Math.abs(e.dz) * u.vert >= 50) parts.push(vertNum(Math.abs(e.dz)) + ' ' + u.vertUnit + (e.dz > 0 ? ' above' : ' below'));
    parts.push(e.live ? SF.ago(e.pos.t, Date.now()) : 'last seen ' + SF.ago(e.pos.t, Date.now()));
    return parts.join(', ');
  }

  /** The Friends tab. */
  function renderFriends(keepMap) {
    var box = $('friends-body');
    if (!box) return;
    var info = frInfo();
    if (!info.configured) {
      destroyFriendsMap();
      box.innerHTML = '<section class="block"><p class="note">Friends needs the app\'s Firebase database, which this build does not have. ' +
        'The setup steps are in the README.</p></section>';
      return;
    }
    if (!info.name) {
      destroyFriendsMap();
      box.innerHTML = '<section class="block"><h2>Find each other on the mountain</h2>' +
        '<p class="note">Share where you are with friends while you ski, and send each other messages. Start with the name your friends will see.</p>' +
        '<form class="inline-form" id="fr-name-form"><label for="fr-name">Your name</label><div class="row"><input id="fr-name" maxlength="30" autocomplete="nickname" enterkeyhint="done" required>' +
        '<button class="btn primary" type="submit">Save</button></div></form></section>';
      return;
    }
    var g = info.groups.filter(function (x) { return x.id === FR.active; })[0];
    if (!g || FR.choosing) {
      destroyFriendsMap();
      box.innerHTML = (g ? '<section class="block"><button type="button" class="btn quiet back" data-fr="back">' + esc(g.name) + '</button></section>' : '') +
        '<section class="block"><h2>Find each other on the mountain</h2>' +
        '<p class="note">Start a group and send its code to your friends, or join a friend\'s group with the code they sent you. ' +
        'Everyone in a group can see the others who turn on location sharing, and send messages to the group.</p>' +
        '<div class="btn-row" style="margin-top:14px"><button type="button" class="btn primary" data-fr="create">Start a group</button>' +
        '<button type="button" class="btn" data-fr="join">Join with a code</button></div>' + frStatus() + '</section>' + frMeHtml();
      return;
    }
    frConnect();
    var people = frPeople(), u = units();
    var picker = info.groups.length > 1 ? '<select id="fr-group" aria-label="Group">' + info.groups.map(function (x) {
      return '<option value="' + esc(x.id) + '"' + (x.id === g.id ? ' selected' : '') + '>' + esc(x.name) + '</option>';
    }).join('') + '<option value="+new">Start or join another group…</option></select>' : '';
    var html = '<section class="block fr-head"><div class="fr-title">' + (picker || '<h2>' + esc(g.name) + '</h2>') +
        '<p class="note">' + people.length + (people.length === 1 ? ' member' : ' members') + ' · code ' + esc(SF.showCode(g.id)) + '</p></div>' +
        '<button type="button" class="btn share" data-fr="invite">' + SHARE_ICON + 'Invite</button></section>' +
      '<section class="block fr-share"><button type="button" class="switch" role="switch" aria-checked="' + !!g.share + '" data-fr="share">' +
        '<span class="track"><span class="knob"></span></span><span class="label">Share my location with this group</span></button>' +
        '<p class="note">' + (g.share ? 'Your position goes to this group every 15 seconds while you are recording, and is removed when you stop.'
          : 'Off: nobody in the group can see where you are. You can still see friends who share theirs.') + '</p></section>' +
      '<div class="fr-mapwrap"><div id="fr-map"></div><button type="button" class="btn fr-center" data-fr="center">Show everyone</button></div>' +
      '<section class="block"><ul class="fr-people" id="fr-people">' + peopleHtml(people) + '</ul></section>' +
      '<section class="block"><h2>Messages</h2><div id="fr-msgs" class="fr-msgs"></div>' +
        '<div class="pings">' + SF.PINGS.map(function (p) { return '<button type="button" class="chip" data-ping="' + esc(p) + '">' + esc(p) + '</button>'; }).join('') + '</div>' +
        '<form class="fr-compose" id="fr-compose"><input id="fr-text" maxlength="300" placeholder="Message the group" autocomplete="off" enterkeyhint="send">' +
        '<button class="btn primary" type="submit">Send</button></form>' + frStatus() + '</section>' +
      '<section class="block"><div class="btn-row"><button type="button" class="btn" data-fr="create">New group</button>' +
        '<button type="button" class="btn" data-fr="join">Join group</button>' +
        '<button type="button" class="btn danger" data-fr="leave">Leave this group</button></div></section>' + frMeHtml();
    var keepScroll = window.scrollY;
    if (keepMap && FR.map && $('fr-map')) {
      // Update in place so the map is not rebuilt for every position.
      var fresh = document.createElement('div');
      fresh.innerHTML = html;
      var oldWrap = box.querySelector('.fr-mapwrap');
      fresh.querySelector('.fr-mapwrap').replaceWith(oldWrap);
      var typed = $('fr-text') ? $('fr-text').value : '', focused = document.activeElement && document.activeElement.id;
      box.replaceChildren.apply(box, Array.prototype.slice.call(fresh.childNodes));
      if ($('fr-text')) $('fr-text').value = typed;
      if (focused && $(focused)) $(focused).focus();
      window.scrollTo(0, keepScroll);
    } else {
      destroyFriendsMap();
      box.innerHTML = html;
      buildFriendsMap();
    }
    renderFriendMessages();
    updateFriendsMap();
  }

  function peopleHtml(people) {
    return people.map(function (e) {
      return '<li' + (e.pos && !e.live ? ' class="stale"' : '') + '><span class="dot" style="background:' + e.colour + '">' + esc(SF.initials(e.name)) + '</span>' +
        '<span class="who"><b>' + esc(e.name) + (e.me ? ' (you)' : '') + '</b>' + (e.place ? '<span class="place">' + e.place.html + '</span>' : '') +
        '<span>' + esc(frWhere(e)) + '</span></span></li>';
    }).join('');
  }

  /** Refresh just the list of members and the map (positions move often; the rest rarely changes). */
  function renderFriendPeople() {
    var ul = $('fr-people');
    if (!ul) return;
    ul.innerHTML = peopleHtml(frPeople());
    updateFriendsMap();
  }

  function frStatus() {
    return FR.busy ? '<p class="note fr-status">' + esc(FR.busy) + '</p>' : FR.error ? '<p class="note fr-status bad">' + esc(FR.error) + '</p>' : '';
  }

  function frMeHtml() {
    return '<section class="block"><p class="note">You appear to friends as <b>' + esc(FR.info.name) + '</b>. ' +
      '<button type="button" class="link" data-fr="rename">Change</button></p></section>';
  }

  function renderFriendMessages() {
    var box = $('fr-msgs'), gid = FR.active;
    if (!box || !gid) return;
    var d = FR.data[gid] || {}, list = SF.messageList(d.msgs), off = -new Date().getTimezoneOffset();
    if (!list.length) { box.innerHTML = '<p class="note">' + (d.msgs === null && FR.streams.msgs ? 'Loading…' : 'No messages yet. Tap one of the quick messages to send it.') + '</p>'; return; }
    box.innerHTML = list.map(function (m) {
      var mine = m.from === FR.uid;
      return '<div class="msg' + (mine ? ' mine' : '') + '"><span class="from" style="color:' + SF.colourFor(m.from) + '">' + esc(mine ? 'You' : frNameOf(gid, m)) + '</span>' +
        '<span class="text">' + esc(m.text) + '</span><span class="time">' + esc(clock(m.t / 1000, off)) + '</span></div>';
    }).join('');
    box.scrollTop = box.scrollHeight;
    frNoteMessages(gid);
  }

  /** A short list of friends' whereabouts on the Record screen, while any are sharing. */
  function renderRecordFriends() {
    var box = $('rec-friends');
    if (!box) return;
    if (!FR.info || !FR.info.configured || !FR.active) { box.hidden = true; return; }
    var others = frPeople().filter(function (e) { return !e.me && e.pos && e.live; });
    if (!others.length) { box.hidden = true; return; }
    Areas.ensure(others.map(function (e) { return e.pos; }), function () { frChanged('pos'); });
    box.hidden = false;
    box.innerHTML = '<h2>Friends nearby</h2><ul class="fr-people compact">' + others.slice(0, 4).map(function (e) {
      return '<li><span class="dot" style="background:' + e.colour + '">' + esc(SF.initials(e.name)) + '</span><span class="who"><b>' + esc(e.name) + '</b>' +
        (e.place ? '<span class="place">' + e.place.html + '</span>' : '') + '<span>' + esc(frWhere(e)) + '</span></span></li>';
    }).join('') + '</ul><button type="button" class="btn" data-tab="friends">Open Friends</button>';
  }

  // The friends map: members' markers and this phone, on the same backgrounds as a day's map.
  function buildFriendsMap() {
    var el = $('fr-map');
    if (!el || !window.maplibregl) return;
    var here = hereNow(), base = Settings.get('map.base', null);
    if (!BASES[base]) base = here && inUS(here.lat, here.lon) ? 'satellite' : 'topo';
    var sources = {}, layers = [{ id: 'bg', type: 'background', paint: { 'background-color': '#e9eef2' } }];
    sources.base = { type: 'raster', tiles: BASES[base].tiles, tileSize: 256, maxzoom: BASES[base].maxzoom, attribution: BASES[base].attribution };
    layers.push({ id: 'base', type: 'raster', source: 'base' });
    var overlay = TrailLayer.sources();
    Object.keys(overlay).forEach(function (k) { sources[k] = overlay[k]; });
    TrailLayer.layers(true, false).forEach(function (l) { layers.push(l); });
    try {
      FR.map = new window.maplibregl.Map({
        container: el, style: { version: 8, sources: sources, layers: layers },
        center: here ? [here.lon, here.lat] : [-98, 39], zoom: here ? 14 : 3,
        attributionControl: { compact: true }, dragRotate: false, pitchWithRotate: false, fadeDuration: 0
      });
    } catch (e) { console.warn('friends map unavailable', e); el.parentNode.hidden = true; FR.map = null; return; }
    FR.markers = {}; FR.myMarker = null; FR.fitted = false; FR.mapReady = false; FR.trailsKey = '';
    var map = FR.map;
    map.on('error', function (ev) { if (ev && ev.error) console.warn('friends map', ev.error.message || ev.error); });
    map.on('load', function () {
      if (FR.map !== map) return;
      FR.mapReady = true;
      updateFriendsMap();
    });
  }

  function destroyFriendsMap() {
    if (FR.map) { try { FR.map.remove(); } catch (e) { /* gone */ } }
    FR.map = null; FR.markers = {}; FR.myMarker = null; FR.fitted = false; FR.mapReady = false; FR.trailsKey = '';
  }

  /**
   * Trail maps for where everyone on the Friends map is: fetch any that
   * are missing, and draw the ones the phone has under the markers.
   *
   * @param {Array<Object>} people frPeople() output
   */
  function frAreas(people) {
    var pts = [], here = hereNow();
    if (here) pts.push(here);
    people.forEach(function (e) { if (!e.me && e.pos) pts.push(e.pos); });
    if (!pts.length) return;
    Areas.ensure(pts, function () { frChanged('pos'); });
    if (!FR.map || !FR.mapReady) return;
    var a = Areas.around(pts);
    if (a.key === FR.trailsKey) return;
    FR.trailsKey = a.key;
    TrailLayer.set(FR.map, a.trails, a.lifts);
  }

  function updateFriendsMap(fit) {
    var m = FR.map;
    var people = frPeople(), seen = {}, pts = [], here = hereNow();
    frAreas(people);   // also without a map: the list names friends' trails from the same data
    if (!m || !window.maplibregl) return;
    people.forEach(function (e) {
      if (e.me || !e.pos) return;
      seen[e.uid] = true;
      pts.push([e.pos.lon, e.pos.lat]);
      var mk = FR.markers[e.uid];
      if (!mk) {
        var el = document.createElement('div');
        el.className = 'fr-pin';
        mk = FR.markers[e.uid] = new window.maplibregl.Marker({ element: el, anchor: 'bottom' }).setLngLat([e.pos.lon, e.pos.lat]).addTo(m);
      }
      mk.getElement().innerHTML = '<span class="dot" style="background:' + e.colour + '">' + esc(SF.initials(e.name)) + '</span><span class="tag">' + esc(e.name) + (e.live ? '' : ' · ' + esc(SF.ago(e.pos.t, Date.now()))) + '</span>';
      mk.getElement().classList.toggle('stale', !e.live);
      mk.setLngLat([e.pos.lon, e.pos.lat]);
    });
    Object.keys(FR.markers).forEach(function (uid) { if (!seen[uid]) { FR.markers[uid].remove(); delete FR.markers[uid]; } });
    if (here) {
      pts.push([here.lon, here.lat]);
      if (!FR.myMarker) {
        var me = document.createElement('div');
        me.className = 'fr-me';
        me.setAttribute('aria-label', 'You');
        FR.myMarker = new window.maplibregl.Marker({ element: me }).setLngLat([here.lon, here.lat]).addTo(m);
      } else FR.myMarker.setLngLat([here.lon, here.lat]);
    }
    if ((fit || !FR.fitted) && pts.length) {
      FR.fitted = true;
      if (pts.length === 1) m.jumpTo({ center: pts[0], zoom: 14.5 });
      else {
        var w = 180, s = 90, e2 = -180, n = -90;
        pts.forEach(function (p) { w = Math.min(w, p[0]); e2 = Math.max(e2, p[0]); s = Math.min(s, p[1]); n = Math.max(n, p[1]); });
        m.fitBounds([[w, s], [e2, n]], { padding: 50, maxZoom: 16, duration: fit ? 600 : 0 });
      }
    }
  }

  /** Buttons on the Friends tab. */
  function friendsAction(act) {
    if (act === 'back') { FR.choosing = false; return renderFriends(); }
    if (act === 'create') {
      FR.choosing = false;
      return ask({ title: 'Start a group', body: 'Give it a name your friends will recognise. You can then send them its code.', confirm: 'Start group',
        fields: [{ name: 'name', label: 'Group name', value: (FR.info.name || 'My') + "'s group" }] }).then(function (v) {
        if (!v || !v.name) return;
        var code = SF.newCode(function (n) { return window.crypto.getRandomValues(new Uint8Array(n)); });
        var name = v.name.substring(0, 40);
        frBusy('Starting the group…');
        frAuth().then(function () {
          return frRest('PUT', '/groups/' + code + '/meta', { name: name, createdBy: FR.uid, created: SERVER_TIME });
        }).then(function () {
          return frRest('PUT', '/groups/' + code + '/members/' + FR.uid, { name: FR.info.name, joined: SERVER_TIME });
        }).then(function () {
          FR.info.groups.push({ id: code, name: name, share: false });
          FR.active = code; frSave(); frBusy('');
          toast('Group started. Tap Invite to send friends the code.');
        }).catch(function (e) { frFail('Could not start the group.', e); });
      });
    }
    if (act === 'join') {
      FR.choosing = false;
      return ask({ title: 'Join a group', body: 'Paste or type the code a friend sent you (SKI-XXXX-XXXX-XXXX-XXXX). Pasting their whole message works too.', confirm: 'Join',
        fields: [{ name: 'code', label: 'Code', value: '' }] }).then(function (v) {
        if (!v) return;
        var code = SF.parseCode(v.code);
        if (!code) { toast('That does not look like a group code.'); return; }
        if (FR.info.groups.some(function (x) { return x.id === code; })) { FR.active = code; frSave(); renderFriends(); return; }
        frBusy('Joining…');
        frAuth().then(function () {
          return frRest('PUT', '/groups/' + code + '/members/' + FR.uid, { name: FR.info.name, joined: SERVER_TIME });
        }).then(function () {
          return frRest('GET', '/groups/' + code + '/meta');
        }).then(function (meta) {
          FR.info.groups.push({ id: code, name: (meta && meta.name) || 'Group', share: false });
          FR.active = code; frSave(); frBusy('');
          toast('Joined ' + ((meta && meta.name) || 'the group'));
        }).catch(function (e) {
          frFail(e && (e.status === 401 || e.status === 403) ? 'No group has that code. Check it with your friend.' : 'Could not join the group.', e);
        });
      });
    }
    var g = FR.info.groups.filter(function (x) { return x.id === FR.active; })[0];
    if (act === 'rename') {
      return ask({ title: 'Your name', body: 'Friends see this name next to your position and messages.', confirm: 'Save',
        fields: [{ name: 'name', label: 'Your name', value: FR.info.name }] }).then(function (v) {
        var n = v && SF.cleanName(v.name);
        if (!n) return;
        FR.info.name = n; frSave();
        Promise.all(FR.info.groups.map(function (x) { return frRest('PATCH', '/groups/' + x.id + '/members/' + FR.uid, { name: n }).catch(function () { return null; }); }))
          .then(function () { renderFriends(); });
      });
    }
    if (!g) return;
    if (act === 'invite') {
      var text = 'Join my Ski Tracker group "' + g.name + '" so we can find each other on the mountain. In the app, open Friends, tap Join with a code and paste this message, or type the code: ' +
        SF.showCode(g.id) + '\nGet the app (Android): https://github.com/jsimmo45/ski-tracker/releases/latest/download/ski-tracker.apk';
      return Bridge.shareText(text);
    }
    if (act === 'share') {
      g.share = !g.share; frSave();
      if (!g.share) frRest('DELETE', '/groups/' + g.id + '/pos/' + FR.uid).catch(function (e) { console.warn('could not remove position', e); });
      toast(g.share ? (S.native && S.native.recording ? 'Sharing your location with ' + g.name : 'Your location will be shared with ' + g.name + ' while you record') : 'Location sharing off');
      return renderFriends(true);
    }
    if (act === 'center') return updateFriendsMap(true);
    if (act === 'leave') {
      return ask({ title: 'Leave ' + g.name + '?', body: 'You stop seeing the group and its messages, and it stops seeing you. You can join again with its code.', confirm: 'Leave group', danger: true }).then(function (v) {
        if (!v) return;
        var gid = g.id;
        frDisconnect();
        frRest('DELETE', '/groups/' + gid + '/pos/' + FR.uid).catch(function () { return null; }).then(function () {
          return frRest('DELETE', '/groups/' + gid + '/members/' + FR.uid);
        }).catch(function (e) { console.warn('leave failed', e); }).then(function () {
          FR.info.groups = FR.info.groups.filter(function (x) { return x.id !== gid; });
          delete FR.data[gid];
          FR.active = FR.info.groups.length ? FR.info.groups[0].id : null;
          frSave(); renderFriends();
        });
      });
    }
  }

  function frBusy(text) { FR.busy = text; FR.error = ''; renderFriends(); }
  function frFail(text, e) { console.warn(text, e && e.message); FR.busy = ''; FR.error = text; renderFriends(); }

  /** Send a message (typed or a quick one) to the active group. */
  function frSend(text) {
    var g = FR.active, t = String(text || '').trim().substring(0, 300);
    if (!g || !t) return Promise.resolve();
    return frRest('POST', '/groups/' + g + '/msgs', { from: FR.uid, name: FR.info.name, text: t, t: SERVER_TIME })
      .then(function () { console.info('friends message sent'); })
      .catch(function (e) { frFail('The message was not sent. Check the connection.', e); });
  }

  /** Start streaming when the app is open, stop when it is not. */
  function frWake() {
    frInfo();
    if (FR.info.configured && FR.active && !document.hidden) frConnect();
    if (document.hidden) frDisconnect();
    else frClearOwn();
  }

  // ------------------------------------------------------------------ events

  document.addEventListener('click', function (ev) {
    var t = ev.target.closest('button, tr[data-seg], tr[data-trail]');
    if (!t) return;
    if (t.classList.contains('link') && t.dataset.seg !== undefined) {
      // A run number in the trails table: show that run on the map.
      if (S.day.selected !== Number(t.dataset.seg)) selectSegment(Number(t.dataset.seg));
      var mw = $('mapwrap');
      if (mw) mw.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    if (t.dataset.trailsort) return sortTrails(t.dataset.trailsort);
    if (t.dataset.fr) return friendsAction(t.dataset.fr);
    if (t.dataset.backup) return startTransfer(t.dataset.backup);
    if (t.dataset.ping) return frSend(t.dataset.ping);
    if (t.dataset.trail !== undefined) return toggleTrail(t.dataset.trail);
    if (t.dataset.photo !== undefined) return openPhotoViewer(Number(t.dataset.photo));
    if (t.dataset.tab) return show(t.dataset.tab);
    if (t.id === 'btn-start') { Bridge.start(); setTimeout(tick, 150); return; }
    if (t.id === 'btn-stop') { S.live.confirm = true; tick(); return; }
    if (t.id === 'btn-keep') { S.live.confirm = false; tick(); return; }
    if (t.id === 'btn-stop-yes') return finishRecording();
    if (t.id === 'btn-back') return show('days');
    if (t.id === 'btn-import' || t.dataset.act === 'import') return $('file-import').click();
    if (t.dataset.day) return openDay(t.dataset.day);
    if (t.dataset.seg !== undefined) return selectSegment(Number(t.dataset.seg));
    if (t.dataset.table) {
      if (S.day.selected >= 0) { S.day.selected = -1; Map3.highlight(); redrawDayChart(); }
      return setTable(t.dataset.table);
    }
    if (t.dataset.map3d !== undefined) return Map3.set3D(t.dataset.map3d === '1', true);
    if (t.dataset.mapcolour) return Map3.setColour(t.dataset.mapcolour);
    if (t.dataset.act) return dayAction(t.dataset.act);
    if (t.dataset.open) { Bridge.open(t.dataset.open); return; }
    if (t.dataset.units) {
      Settings.set('units', t.dataset.units);
      renderSettings();
      return;
    }
  });

  // Rows of the run and trail tables act as buttons for keyboard users too.
  document.addEventListener('keydown', function (ev) {
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches && ev.target.matches('tr[data-seg]')) {
      ev.preventDefault();
      selectSegment(Number(ev.target.dataset.seg));
    }
    if ((ev.key === 'Enter' || ev.key === ' ') && ev.target.matches && ev.target.matches('tr[data-trail]')) {
      ev.preventDefault();
      toggleTrail(ev.target.dataset.trail);
    }
    if (ev.key === 'Escape' && $('photo-view') && !$('photo-view').hidden) closePhotoViewer();
  });

  /** Sort the trails table by a column; the same column again reverses it. */
  function sortTrails(by) {
    var cur = Settings.get('trails.sort', { by: 'times', desc: true });
    Settings.set('trails.sort', cur.by === by ? { by: by, desc: !cur.desc } : { by: by, desc: TRAIL_SORTS[by].desc });
    renderTrailStats();
  }

  /** Show or hide the runs that used a trail. */
  function toggleTrail(name) {
    S.day.trailOpen = S.day.trailOpen === name ? null : name;
    renderTrailStats();
  }

  document.addEventListener('submit', function (ev) {
    if (ev.target.id === 'fr-name-form') {
      ev.preventDefault();
      var n = SF.cleanName($('fr-name').value);
      if (!n) return;
      frInfo(); FR.info.name = n; frSave(); renderFriends();
    }
    if (ev.target.id === 'fr-compose') {
      ev.preventDefault();
      var input = $('fr-text'), text = input.value;
      if (!text.trim()) return;
      input.value = '';
      frSend(text);
    }
  });

  document.addEventListener('change', function (ev) {
    if (ev.target.id === 'season-pick') { S.season = Number(ev.target.value); renderDays(); }
    if (ev.target.id === 'map-base') Map3.setBase(ev.target.value);
    if (ev.target.id === 'fr-group') {
      if (ev.target.value === '+new') { FR.choosing = true; renderFriends(); return; }
      FR.active = ev.target.value; frSave(); frDisconnect(); renderFriends();
    }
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
      if (S.view === 'day') { redrawDayChart(); if (Map3.map) { Map3.map.resize(); Map3.fitBar(); } }
      if (S.view === 'record') tick();
    }, 120);
  });

  /** Messages from the phone: permission results, finished file saves. */
  window.onNativeEvent = function (ev) {
    if (!ev) return;
    if (ev.type === 'saved') toast(ev.ok ? 'Saved ' + (ev.name || 'file') : 'Not saved');
    if (ev.type === 'message' && ev.text) toast(ev.text);
    if (ev.type === 'photos' && S.view === 'day' && S.day) loadPhotos(false, true);
    if (ev.type === 'friends-token') { frTokenEvent(ev); return; }
    if (ev.type === 'backup' || ev.type === 'restore') { transferDone(ev); return; }
    if (ev.type === 'open' && ev.view === 'friends') {
      // A tapped message notification: show that group's messages.
      frInfo();
      if (ev.group && FR.info.groups.some(function (g) { return g.id === ev.group; }) && ev.group !== FR.active) {
        frDisconnect();
        FR.active = ev.group;
        Settings.set('friends.active', FR.active);
      }
      show('friends');
      frWake();
      return;
    }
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
    if ($('photo-view') && !$('photo-view').hidden) { closePhotoViewer(); return true; }
    if (Map3.full) { setMapFull(false); return true; }
    if (S.view === 'day') { show('days'); return true; }
    if (S.view !== 'record') { show('record'); return true; }
    return false;
  };

  // ------------------------------------------------------------------ start-up

  refreshDays();
  frWake();
  show('record');
  ensureSummaries().then(function () { S.live.mode = ''; if (S.view === 'record') tick(); });
  // Once a second is enough for a stopwatch and costs nothing when the page is hidden.
  setInterval(function () { if (!document.hidden) tick(); }, 1000);
  document.addEventListener('visibilitychange', function () {
    frWake();
    if (!document.hidden) { tick(); if (S.view === 'days') { refreshDays(); renderDays(); } if (S.view === 'friends') renderFriends(); }
  });
  window.addEventListener('online', function () {
    trailsFailed = {};
    ensureTrails();
    if (S.day && (S.day.trailsState === 'offline' || S.day.trailsState === 'failed')) loadDayTrails(true);
  });
  // Fonts load after first paint; redraw the canvas text once they are in.
  if (document.fonts && document.fonts.ready) document.fonts.ready.then(function () { if (S.view === 'day') redrawDayChart(); });
})();
