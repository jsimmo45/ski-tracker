'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const W = require('../app/src/main/assets/www/weather.js');

test('the request asks for current conditions at the given height, in metric', () => {
  const u = W.url(44.1, -110.7, 2450.6);
  assert.match(u, /^https:\/\/api\.open-meteo\.com\/v1\/forecast\?/);
  assert.match(u, /latitude=44\.10&longitude=-110\.70/);
  assert.match(u, /elevation=2451/);
  assert.match(u, /current=[^&]*temperature_2m/);
  assert.match(u, /wind_speed_unit=ms/);
  assert.doesNotMatch(W.url(44.1, -110.7, null), /elevation=/);
});

test('an answer is read into one reading, with times in UTC', () => {
  const json = {
    latitude: 44.1, longitude: -110.7, elevation: 2450, utc_offset_seconds: -25200, timezone: 'America/Denver',
    current: { time: '2026-12-20T10:15', interval: 900, temperature_2m: -6.4, apparent_temperature: -13.2, weather_code: 73,
      is_day: 1, wind_speed_10m: 6.1, wind_gusts_10m: 12.4, wind_direction_10m: 305, snowfall: 0.42, visibility: 2400 },
    daily: { time: ['2026-12-20'], temperature_2m_max: [-3.1], temperature_2m_min: [-11.8], snowfall_sum: [6.3] }
  };
  const r = W.parse(json);
  assert.equal(r.t, Date.UTC(2026, 11, 20, 17, 15));
  assert.equal(r.temp, -6.4);
  assert.equal(r.feels, -13.2);
  assert.equal(r.text, 'Snow');
  assert.equal(r.icon, 'snow');
  assert.equal(r.isDay, true);
  assert.equal(r.gust, 12.4);
  assert.equal(r.hi, -3.1);
  assert.equal(r.lo, -11.8);
  assert.equal(r.snowToday, 6.3);
  assert.equal(r.elevation, 2450);
  assert.equal(W.parse({}), null);
  assert.equal(W.parse({ current: { time: 'x', weather_code: 999 } }).text, '—');
});

test('wind directions read as the compass point the wind comes from', () => {
  assert.equal(W.compass(0), 'N');
  assert.equal(W.compass(305), 'NW');
  assert.equal(W.compass(359), 'N');
  assert.equal(W.compass(-90), 'W');
  assert.equal(W.compass(null), '');
});

test('a stored reading is reused only nearby and while recent', () => {
  const s = { at: 1000000, lat: 44.1, lon: -110.7, alt: 2400 };
  assert.equal(W.fresh(s, 44.101, -110.7, 2410, 1000000 + 60000, 900000), true);
  assert.equal(W.fresh(s, 44.2, -110.7, 2400, 1000000 + 60000, 900000), false, '11 km away');
  assert.equal(W.fresh(s, 44.1, -110.7, 2800, 1000000 + 60000, 900000), false, '400 m higher');
  assert.equal(W.fresh(s, 44.1, -110.7, 2400, 1000000 + 1000000, 900000), false, 'too old');
  assert.equal(W.fresh(null, 44.1, -110.7, 2400, 1, 1), false);
});
