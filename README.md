# Ski Tracker

An Android app that records a ski day from the phone's GPS and barometer, then
works out the runs, lifts, vertical, distance and speeds. Everything stays on
the phone. No account, no subscription.

It is a personal project and is not affiliated with any other ski tracking app.

## Install

1. On the phone, open
   <https://github.com/jsimmo45/ski-tracker/releases/latest/download/ski-tracker.apk>.
2. Open the downloaded file. Android will ask whether your browser may install
   apps; allow it.
3. On first launch, press **Start recording** once at home and allow precise
   location and notifications. Then allow background use when the app asks:
   without it, battery saving can stop a recording while the screen is off.

To update, download and open the newer APK. It installs over the old one and
your days are kept.

## Use

- **Record**: press Start recording at the top of your first run, lock the
  phone, put it away. Press Stop and save at the end of the day.
- **Days**: every recorded or imported day, with season totals.
  **Import days** reads Ski Tracks exports (`.skiz`), GPX files and this app's
  own fix logs, several at a time.
- **A day**: altitude profile (drag across it to read any moment), map, and a
  table of runs and lifts. Tap a run to highlight it on the profile and map.
  A day can be exported as GPX or as the raw fix log.

## How it works

| Part | Where | What it does |
| --- | --- | --- |
| Recorder | `app/src/main/java/.../TrackingService.kt` | Foreground location service. Appends one line per GPS fix (position, altitude, Doppler speed, accuracy, barometric pressure) to a CSV file, once a second, screen on or off. |
| Engine | `app/src/main/assets/www/engine.js` | Turns a day of fixes into runs, lifts and totals. Pure functions, no I/O. |
| Formats | `app/src/main/assets/www/formats.js` | Reads and writes the fix log, `.skiz` and GPX. |
| Interface | `app/src/main/assets/www/` | A web page shown in a WebView. |
| Shell | `MainActivity.kt`, `JsBridge.kt`, `TrackStore.kt` | Serves the page, handles permissions and file pickers, stores tracks. |

The recorder keeps the raw fixes and does no analysis, so a better engine can
be re-applied to old days.

### How runs and lifts are found

1. **Altitude.** If the log has pressure, altitude is the barometric altitude
   plus a slowly varying offset that levels it to GPS (the barometer gives the
   shape, GPS gives the height above sea level). The barometer is only used if
   it rises and falls with GPS; a stuck or sealed sensor is ignored. Without
   pressure, GPS altitude is used.
2. **Stops.** While you are standing still, or the receiver reports poor
   accuracy, altitude is bridged with a straight line between the trusted
   values either side, so sensor wander over lunch is not counted as skiing.
3. **Turning points.** Peaks and valleys of the smoothed altitude are found
   with hysteresis: 15 m with a barometer, 25 m on GPS alone. Each descent
   between them is a run, each ascent a lift.
4. **Sanity rules.** A run must cover 100 m at skiing speed. A lift must end
   well away from where it began.
5. **Statistics.** Vertical is the altitude difference across the leg.
   Distance integrates Doppler speed, which position jitter does not inflate.
   Time skiing counts time at 1.5 m/s or faster. Top speed ignores
   single-sample spikes.

Every threshold is a named option at the top of `engine.js`.

### What has been checked

- **Against Ski Tracks.** For one exported day, re-analysed from its fixes and
  compared with the run and lift table in the same file: the same 23 runs and
  23 lifts (Ski Tracks also lists 7 segments of under 15 m around the lodge,
  which this engine does not count), ski vertical within 0.7%, ski distance
  within 0.6%, top speed identical. Reproduce with
  `node tools/compare_skiz.js --skiz YOUR.skiz`.
- **Under simulated phone noise.** Synthetic days with known answers, degraded
  with time-correlated position and altitude error, outliers and an indoor
  break: with a barometer, vertical stays within 0.5% of truth even with 12 m
  of GPS altitude error; on GPS alone with 5 m of error, run and lift counts
  hold and vertical is within 3%. These are the tests in `tests/`.
- **On an emulator.** Every build is installed on an Android 14 emulator, fed
  a simulated descent, and checked to keep logging with the screen off.

Not yet checked: a real day recorded by this app on a real phone. The noise
model is an assumption about what the phone will report until then.

## Develop

```sh
node --test tests/*.test.js                       # engine and format tests
SKI_TRACKER_SKIZ=day.skiz node --test tests/*.test.js   # also check a real export
node tools/compare_skiz.js --skiz day.skiz        # side-by-side with Ski Tracks
./gradlew assembleDebug                           # build the APK (JDK 17, Android SDK 35)
```

The interface also opens straight from disk in a desktop browser
(`app/src/main/assets/www/index.html`), using an in-memory stand-in for the
phone, which is the quickest way to work on it. Use Import days to load a
track.

GitHub Actions runs the tests, builds the APK, runs Android lint and the
emulator test on every push, and attaches the APK to the `latest` release when
all of them pass.

Real GPS tracks are deliberately kept out of the repository (`.gitignore`
excludes `.skiz` and `.gpx`); the tests generate their own data at an
arbitrary location.

## Signing key

Builds are signed with the debug key in `app/debug.keystore`, which is public
along with the rest of this repository. That is what lets any build install
over any other. It also means the signature proves nothing about who built an
APK, so install only from this repository's releases. If the app is ever
distributed to other people, switch to a private key held as a repository
secret; that requires uninstalling once, so export your days first.

## Privacy

Tracks are stored in the app's private storage and are never uploaded. The
only network traffic is map background tiles for the area being viewed,
fetched from OpenStreetMap or OpenTopoMap.

## Licences

Code: MIT, see `LICENSE`. Bundled: [Leaflet](https://leafletjs.com) 1.9.4
(BSD-2-Clause) and the [Archivo](https://github.com/Omnibus-Type/Archivo)
typeface (SIL OFL 1.1); their licence texts are in
`app/src/main/assets/www/vendor/`. Map data © OpenStreetMap contributors.
