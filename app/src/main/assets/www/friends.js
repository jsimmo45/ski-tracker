/**
 * Ski Tracker friends: the parts that need no network.
 *
 * Groups of friends share where they are on the mountain and send each
 * other messages through a Firebase Realtime Database (see the README and
 * firebase/database.rules.json). A group is identified by a random code,
 * shown as SKI-XXXX-XXXX-XXXX-XXXX: knowing the code is what lets someone
 * join, so it is only ever sent by a member, by hand. Each member decides
 * for themselves whether their position is shared with the group.
 *
 * This file holds the pure helpers: codes, distances and directions, ages,
 * colours, and keeping a local copy of a database subtree up to date from
 * Firebase's streaming events. They run in the WebView, a desktop browser
 * and Node alike.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SkiFriends = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  /** Code letters: digits and capitals without 0, 1, I and O, which are easy to misread. */
  var ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZ';
  var CODE_LEN = 16;   // 80 bits: unguessable

  /** Messages one tap away. */
  var PINGS = ['Where are you?', 'Meet at the lift', 'Lunch?', 'On my way', 'Heading down', 'All good', 'Wait for me'];

  /** Marker colours, distinct on satellite imagery and snow. */
  var COLOURS = ['#e8590c', '#7048e8', '#0ca678', '#d6336c', '#1c7ed6', '#f59f00', '#5c940d', '#ae3ec9'];

  /**
   * A new group code from random bytes.
   *
   * @param {function(number): Uint8Array} randomBytes source of
   *   cryptographic randomness (crypto.getRandomValues in the page)
   */
  function newCode(randomBytes) {
    var bytes = randomBytes(CODE_LEN), s = '';
    for (var i = 0; i < CODE_LEN; i++) s += ALPHABET[bytes[i] & 31];   // 256 is a multiple of 32: no bias
    return s;
  }

  /** A code as people see it: SKI-ABCD-EFGH-JKLM-NPQR. */
  function showCode(code) {
    return 'SKI-' + code.match(/.{4}/g).join('-');
  }

  /**
   * Find a group code in whatever was pasted or typed: the code alone, with
   * or without dashes and the SKI- prefix, or a whole invite message.
   * Lower case, spaces and dashes are forgiven.
   *
   * @returns {?string} the 16-letter code, or null
   */
  function parseCode(text) {
    if (typeof text !== 'string') return null;
    var t = text.toUpperCase();
    var valid = function (raw) {
      var c = raw.replace(/[-\s]/g, '');
      if (c.length !== CODE_LEN) return null;
      for (var i = 0; i < c.length; i++) if (ALPHABET.indexOf(c[i]) < 0) return null;
      return c;
    };
    // An invite message: the first "SKI-" followed by a valid code. ("Ski Tracker" also starts with SKI.)
    var re = /SKI[-\s]*((?:[0-9A-Z][-\s]*){16})/g, m;
    while ((m = re.exec(t))) {
      var c = valid(m[1]);
      if (c) return c;
      re.lastIndex = m.index + 3;
    }
    // The code on its own.
    return valid(t.trim().replace(/^SKI[-\s]*/, ''));
  }

  /** Metres between two points (haversine). */
  function distance(lat1, lon1, lat2, lon2) {
    var R = 6371008.8, rad = Math.PI / 180;
    var dLat = (lat2 - lat1) * rad, dLon = (lon2 - lon1) * rad;
    var a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
  }

  /** Initial compass bearing (degrees, 0 = north) from the first point to the second. */
  function bearing(lat1, lon1, lat2, lon2) {
    var rad = Math.PI / 180;
    var y = Math.sin((lon2 - lon1) * rad) * Math.cos(lat2 * rad);
    var x = Math.cos(lat1 * rad) * Math.sin(lat2 * rad) - Math.sin(lat1 * rad) * Math.cos(lat2 * rad) * Math.cos((lon2 - lon1) * rad);
    return (Math.atan2(y, x) / rad + 360) % 360;
  }

  /** Eight-point compass direction for a bearing. */
  function compass(deg) {
    return ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'][Math.round(deg / 45) % 8];
  }

  /** How long ago, briefly: "just now", "4 min ago", "2 h ago", "3 days ago". */
  function ago(ms, now) {
    var s = Math.max(0, (now - ms) / 1000);
    if (s < 45) return 'just now';
    if (s < 3600) return Math.round(s / 60) + ' min ago';
    if (s < 86400) return Math.round(s / 3600) + ' h ago';
    var d = Math.round(s / 86400);
    return d + (d === 1 ? ' day ago' : ' days ago');
  }

  /** A stable colour for a member, from their id. */
  function colourFor(uid) {
    var h = 0;
    for (var i = 0; i < (uid || '').length; i++) h = (h * 31 + uid.charCodeAt(i)) >>> 0;
    return COLOURS[h % COLOURS.length];
  }

  /** One or two letters for a marker. */
  function initials(name) {
    var parts = String(name || '?').trim().split(/\s+/).filter(Boolean);
    if (!parts.length) return '?';
    return (parts[0][0] + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
  }

  /** A display name as the rules accept it: trimmed, 1 to 30 characters. */
  function cleanName(name) {
    var n = String(name || '').replace(/\s+/g, ' ').trim();
    return n.substring(0, 30);
  }

  /**
   * Apply one Firebase streaming event to a local copy of the subtree the
   * stream watches. "put" replaces what is at the path (null removes it);
   * "patch" replaces each named child under the path.
   *
   * @param {*} tree current copy (null for nothing yet)
   * @param {string} kind "put" or "patch"
   * @param {string} path "/" or "/a/b"
   * @param {*} data the event's data
   * @returns {*} the new copy (the same object, changed, where possible)
   */
  function applyEvent(tree, kind, path, data) {
    var keys = String(path || '/').split('/').filter(Boolean);
    if (kind === 'patch') {
      Object.keys(data || {}).forEach(function (k) { tree = applyEvent(tree, 'put', '/' + keys.concat([k]).join('/'), data[k]); });
      return tree;
    }
    if (kind !== 'put') return tree;
    if (!keys.length) return data === undefined ? null : data;
    if (tree === null || typeof tree !== 'object') tree = {};
    var node = tree;
    for (var i = 0; i < keys.length - 1; i++) {
      if (node[keys[i]] === null || typeof node[keys[i]] !== 'object') {
        if (data === null) return tree;   // removing under a path that is not there
        node[keys[i]] = {};
      }
      node = node[keys[i]];
    }
    var last = keys[keys.length - 1];
    if (data === null) delete node[last]; else node[last] = data;
    return tree;
  }

  /**
   * Messages as a list, oldest first, from the stream's copy of a group's
   * messages ({pushId: {from, name, text, t}}).
   */
  function messageList(msgs) {
    return Object.keys(msgs || {}).map(function (k) { var m = msgs[k]; return m && typeof m === 'object' ? Object.assign({ id: k }, m) : null; })
      .filter(function (m) { return m && typeof m.text === 'string' && typeof m.t === 'number'; })
      .sort(function (a, b) { return a.t - b.t || (a.id < b.id ? -1 : 1); });
  }

  return {
    ALPHABET: ALPHABET, CODE_LEN: CODE_LEN, PINGS: PINGS, COLOURS: COLOURS,
    newCode: newCode, showCode: showCode, parseCode: parseCode,
    distance: distance, bearing: bearing, compass: compass, ago: ago,
    colourFor: colourFor, initials: initials, cleanName: cleanName,
    applyEvent: applyEvent, messageList: messageList
  };
});
