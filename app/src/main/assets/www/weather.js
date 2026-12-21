/**
 * Ski Tracker weather.
 *
 * Current conditions where you are, from Open-Meteo (https://open-meteo.com):
 * free, no key, data under CC BY 4.0. The phone's altitude is passed along,
 * so the temperature is for your height on the mountain, not the valley
 * the nearest weather station sits in.
 *
 * Pure functions (build the request, read the answer, describe it), so they
 * run in the WebView, a desktop browser and Node alike. Everything comes
 * back in metric units (C, m/s, cm, m); the page converts for display.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.SkiWeather = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var ENDPOINT = 'https://api.open-meteo.com/v1/forecast';

  /**
   * WMO weather codes, as Open-Meteo reports them, in words and as one of
   * the page's icons: clear, partly, cloud, fog, rain, sleet, snow, storm.
   */
  var CODES = {
    0: ['Clear', 'clear'], 1: ['Mostly clear', 'partly'], 2: ['Partly cloudy', 'partly'], 3: ['Overcast', 'cloud'],
    45: ['Fog', 'fog'], 48: ['Freezing fog', 'fog'],
    51: ['Light drizzle', 'rain'], 53: ['Drizzle', 'rain'], 55: ['Heavy drizzle', 'rain'],
    56: ['Freezing drizzle', 'sleet'], 57: ['Heavy freezing drizzle', 'sleet'],
    61: ['Light rain', 'rain'], 63: ['Rain', 'rain'], 65: ['Heavy rain', 'rain'],
    66: ['Freezing rain', 'sleet'], 67: ['Heavy freezing rain', 'sleet'],
    71: ['Light snow', 'snow'], 73: ['Snow', 'snow'], 75: ['Heavy snow', 'snow'], 77: ['Snow grains', 'snow'],
    80: ['Light showers', 'rain'], 81: ['Showers', 'rain'], 82: ['Heavy showers', 'rain'],
    85: ['Snow showers', 'snow'], 86: ['Heavy snow showers', 'snow'],
    95: ['Thunderstorm', 'storm'], 96: ['Thunderstorm with hail', 'storm'], 99: ['Thunderstorm with heavy hail', 'storm']
  };

  var POINTS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];

  /**
   * The request for one place. The position is rounded to two decimal
   * places (about 1 km), finer than the forecast grid needs to be.
   *
   * @param {number} lat
   * @param {number} lon
   * @param {?number} alt metres above sea level, or null to use the terrain height
   */
  function url(lat, lon, alt) {
    var q = 'latitude=' + lat.toFixed(2) + '&longitude=' + lon.toFixed(2) +
      (typeof alt === 'number' && isFinite(alt) ? '&elevation=' + Math.round(alt) : '') +
      '&current=temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,wind_gusts_10m,wind_direction_10m,snowfall,visibility' +
      '&daily=temperature_2m_max,temperature_2m_min,snowfall_sum&wind_speed_unit=ms&timezone=auto&forecast_days=1';
    return ENDPOINT + '?' + q;
  }

  function num(v) { return typeof v === 'number' && isFinite(v) ? v : null; }

  /**
   * Read an Open-Meteo answer.
   *
   * @returns {?{t: number, temp: ?number, feels: ?number, code: ?number, text: string,
   *   icon: string, isDay: boolean, wind: ?number, gust: ?number, dir: ?number,
   *   snowNow: ?number, visibility: ?number, hi: ?number, lo: ?number,
   *   snowToday: ?number, elevation: ?number}}
   *   t is the observation time (ms since 1970); temperatures C, wind m/s,
   *   snow cm, visibility m; null when the answer has no current conditions
   */
  function parse(json) {
    var c = json && json.current;
    if (!c) return null;
    var offset = num(json.utc_offset_seconds) || 0;
    // Times come as local wall-clock strings for the place ("2026-12-20T19:15").
    var t = typeof c.time === 'string' ? Date.parse(c.time + ':00Z') - offset * 1000 : NaN;
    var code = num(c.weather_code), d = json.daily || {};
    var first = function (a) { return a && a.length ? num(a[0]) : null; };
    var desc = describe(code);
    return {
      t: isFinite(t) ? t : Date.now(),
      temp: num(c.temperature_2m), feels: num(c.apparent_temperature),
      code: code, text: desc[0], icon: desc[1], isDay: c.is_day !== 0,
      wind: num(c.wind_speed_10m), gust: num(c.wind_gusts_10m), dir: num(c.wind_direction_10m),
      snowNow: num(c.snowfall), visibility: num(c.visibility),
      hi: first(d.temperature_2m_max), lo: first(d.temperature_2m_min), snowToday: first(d.snowfall_sum),
      elevation: num(json.elevation)
    };
  }

  /** [words, icon] for a weather code; unknown codes read as "—" with a cloud. */
  function describe(code) {
    return CODES[code] || ['—', 'cloud'];
  }

  /** Where the wind comes from, as an eight-point compass direction. */
  function compass(deg) {
    if (typeof deg !== 'number' || !isFinite(deg)) return '';
    return POINTS[Math.round((((deg % 360) + 360) % 360) / 45) % 8];
  }

  /**
   * Whether a stored reading is still good for a place: younger than
   * maxAgeMs and taken within 3 km and 300 m of height.
   */
  function fresh(stored, lat, lon, alt, now, maxAgeMs) {
    if (!stored || !stored.at || now - stored.at > maxAgeMs || now < stored.at) return false;
    var kx = 111320 * Math.cos(lat * Math.PI / 180);
    var d = Math.hypot((lon - stored.lon) * kx, (lat - stored.lat) * 110540);
    var dz = typeof alt === 'number' && typeof stored.alt === 'number' ? Math.abs(alt - stored.alt) : 0;
    return d < 3000 && dz < 300;
  }

  return { url: url, parse: parse, describe: describe, compass: compass, fresh: fresh, CODES: CODES };
});
