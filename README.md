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

**Once, if you installed a build from before the release key:** Android will
say the update is not compatible, because those builds were signed with a
test key. Export your days first (open each day and press Export fix log), uninstall
the old app, install the new one and import the files again with Import days.
After that, updates install over each other as usual.

## Use

- **Record**: press Start recording at the top of your first run, lock the
  phone, put it away. Press Stop and save at the end of the day. Starting
  again later the same day (after lunch, say) carries on with that day.
- **Days**: every recorded or imported day, with season totals and a count
  of runs by trail difficulty (green, blue, black, double black).
  **Import days** reads Ski Tracks exports (`.skiz`), GPX files and this app's
  own fix logs, several at a time.
- **A day**: the day's numbers, then the altitude profile (drag across it to
  read any moment, and the map follows), the map, photos, runs by difficulty
  and off-piste distance, a sortable table of every trail skied (times, top
  speed, last time), and a table of runs and lifts with each run's route (the
  trails it took, in order, and any off-piste stretches). Lifts are named
  after the lift they followed. Tap a run to highlight it on the profile and
  map. Runs are coloured by difficulty on the profile and the map.
- **Photos**: tap "Show photos from this day" once to let the app read your
  photos. Photos taken during the day then appear under the map and as
  thumbnails on it, placed where you were when you took them (from the time
  each was taken, so they need no location of their own). Tap one to see it.
- **Share**: the Share button makes a picture of the day (numbers, map,
  altitude, runs by difficulty, most-skied trails) and opens the phone's
  share menu, so it can go to a friend by text, email or any other app.
- **Map**: tap Open map for the full screen. 3D tilts the map over the
  terrain; Speed colours the track from blue (slow) to red (fast); Replay
  plays the day back (10, 30, 60 or 120 times real speed, with lifts and
  stops skipped through faster, naming the trail or lift at each moment) and
  follows you across the map; Save image saves the view as a picture with
  the day's numbers under it. Backgrounds: satellite (United
  States only), topographic, street.
- **Export**: GPX, the raw fix log, or a KML file that opens in Google Earth
  with each run coloured by its difficulty.
- **Trail map**: a day's map and the Friends map show the resort's trails in
  their sign colours, the lifts, and their names (the Trails button on a
  day's map turns this off). It is drawn from the trail data already on the
  phone, so it works with no signal, tiles or not.
- **Back up all days** (Settings): one zip file holding every day, to keep
  somewhere safe or to move to a new phone. **Restore a backup** adds the
  days a phone does not have and changes nothing else. The zip holds plain
  files (`days/<id>.csv`, `.json`), readable without the app.
- **Weather**: the Record screen shows the weather where you are, at your
  altitude: temperature and feels-like, sky, wind and gusts, today's high and
  low, snow today and visibility. It updates every 15 minutes, or sooner once
  you have moved a few kilometres or 300 m up or down.
- **Friends**: start a group and send its invite code to friends (Invite
  opens the share menu); they join by pasting it in. Each person turns
  "Share my location with this group" on for themselves; it is off until
  they do. While you record with it on, your position goes to the group
  every 15 seconds, and it is taken down when you stop or turn sharing off.
  The Friends tab shows everyone sharing on a map, with the trail or lift
  each one is on ("On Ballhooter", "Riding Soaring Eagle Express"), their
  distance, direction and height from you, and the group's messages: type one or tap a quick
  one (Meet at the lift, Lunch?, ...). While you record, friends' messages
  arrive as notifications with the phone in your pocket. Friends needs a
  Firebase project of your own; see [Friends setup](#friends-setup).

Driving to and from the mountain is recognised and left out of the totals, so
the recording can be started in the car park, or before the drive.

## How it works

| Part | Where | What it does |
| --- | --- | --- |
| Recorder | `app/src/main/java/.../TrackingService.kt` | Foreground location service in a process of its own. Appends one line per GPS fix (position, altitude, Doppler speed, accuracy, barometric pressure) to a CSV file, once a second, screen on or off. Reports its state to the screen through a small file (`RecorderState.kt`). |
| Engine | `app/src/main/assets/www/engine.js` | Turns a day of fixes into runs, lifts and totals. Pure functions, no I/O. |
| Trails | `app/src/main/assets/www/trails.js` | Matches each run to OpenStreetMap ski trails and rates it. |
| Formats | `app/src/main/assets/www/formats.js` | Reads and writes the fix log, `.skiz`, GPX and KML. |
| Interface | `app/src/main/assets/www/` | A web page shown in a WebView; maps drawn with MapLibre. |
| Shell | `MainActivity.kt`, `JsBridge.kt`, `TrackStore.kt` | Serves the page, handles permissions and file pickers, stores tracks, fetches trail maps for the page. |

The recorder keeps the raw fixes and does no analysis, so a better engine can
be re-applied to old days. Because it runs in its own process, the screen can
crash, or be closed by Android to free memory, without ending a recording; a
crashed page is reloaded.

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
4. **Driving.** Stretches that look like a road (a steady average of 40 km/h
   or more over two minutes on gentle grades, or highway speed for 20 s) are
   marked as driving and split off, so they count as neither runs nor lifts.
   The slowest ski runs and the fastest chairlifts in the test data stay well
   clear of these thresholds.
5. **Sanity rules.** A run must cover 100 m at skiing speed. A lift must end
   well away from where it began. A run starts and ends where skiing speed is
   held for 5 s, so a stop or a stray reading at either end does not stretch it.
6. **Statistics.** Vertical is the altitude difference across the leg.
   Distance integrates Doppler speed, which position jitter does not inflate.
   Time skiing counts time at 1.5 m/s or faster. Top speed ignores
   single-sample spikes.

Every threshold is a named option at the top of `engine.js`.

### How runs are rated

Once per day, with the phone online, the app downloads the ski trails around
the day's runs from OpenStreetMap (through the Overpass service) and stores
them with the day. Each run is matched to the trails it followed, point by
point, counting only the parts where you were moving. A run is rated by the
hardest trail it spent at least a quarter of its distance (or 400 m) on;
trails mapped as `novice` or `easy` count as green, `intermediate` as blue,
`advanced` as black and `expert` or `extreme` as double black. Off-piste and
unmapped runs are listed separately.

Each run also gets its route: the trails it followed, in order, as in
"Powderidge → Gangway → off-piste → Log Slide". A stretch counts as off-piste
when it is 50 m or more (120 m at either end of a run, where lift stations and
base areas are often unmapped) away from every mapped trail, or on a freeride
route. Off-piste distance is shown per run, per day and per season, and drawn
on the map with a magenta edge. A trail missing from the map counts as
off-piste too.

The ratings are only as good as the
resort's OpenStreetMap trail map. Tested against the real trail map of the
resort in the exported day above
with the day above: all 23 runs matched, and repeat laps of the same trail got
the same rating.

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
  a simulated descent, and checked to keep logging with the screen off, after
  the screen's process is killed and after the page's renderer crashes, and
  to carry on with the same day when recording starts again.

Not yet checked: a real day recorded by this app on a real phone. The noise
model is an assumption about what the phone will report until then.

## Develop

```sh
node --test tests/*.test.js                       # engine and format tests
SKI_TRACKER_SKIZ=day.skiz node --test tests/*.test.js   # also check a real export
node tools/compare_skiz.js --skiz day.skiz        # side-by-side with Ski Tracks
./gradlew assembleRelease -PsignWithDebugKey=true # build an installable APK (JDK 17, Android SDK 36)
```

The interface also opens straight from disk in a desktop browser
(`app/src/main/assets/www/index.html`), using an in-memory stand-in for the
phone, which is the quickest way to work on it. Use Import days to load a
track.

GitHub Actions runs the tests, builds the APK, runs Android lint and the
emulator test on every push, and attaches the APK to the `latest` release when
all of them pass. The emulator tests the same shrunk release code that ships,
built with test hooks and the debug key.

Real GPS tracks are deliberately kept out of the repository (`.gitignore`
excludes `.skiz` and `.gpx`); the tests generate their own data at an
arbitrary location.

## Friends setup

Friends talks to a Firebase Realtime Database that you own, through
Firebase's REST interface (no Google libraries in the app). The free Spark
plan is plenty. Once:

1. At [console.firebase.google.com](https://console.firebase.google.com),
   create a project. Analytics is not needed.
2. **Authentication** > Get started > Sign-in method: enable **Anonymous**.
   Nobody makes an account; each phone gets an anonymous identity.
3. **Realtime Database** > Create database, in locked mode. On its **Rules**
   tab, replace everything with the contents of
   [`firebase/database.rules.json`](firebase/database.rules.json) and
   publish.
4. Add two repository secrets (Settings > Secrets and variables > Actions):

| Secret | Where to find it |
| --- | --- |
| `FIREBASE_API_KEY` | Project settings > General > Web API key |
| `FIREBASE_DATABASE_URL` | Realtime Database > Data tab, the address at the top (`https://….firebaseio.com` or `https://….firebasedatabase.app`) |

The next build includes them, and its emulator test checks the database and
rules end to end with two throwaway identities (it leaves nothing behind).
The API key only names the project; what anyone can read or write is decided
by the rules:

- a group's id is its invite code, 16 random characters (about 80 bits), so
  groups cannot be found by guessing;
- only members can read a group, and joining needs the code;
- each person can write only their own name and position, and messages only
  under their own identity;
- every entry holds exactly its own fields and nothing else: positions must
  be real coordinates, names and messages have length limits (300 characters
  for a message), and a position's or message's time must be the moment it
  is written;
- a position more than three hours old may be removed by any member, so one
  left behind by a phone that died while sharing does not stay on the map;
- only the person who started a group can delete it.

When `firebase/database.rules.json` changes in the repository, publish it
again on the database's Rules tab; the emulator test's output says whether
the published rules are the current ones.

Without the secrets the Friends tab says it is not set up, and nothing else
changes.

## Signing key

Released APKs are signed with a private key kept in two GitHub repository
secrets (Settings > Secrets and variables > Actions):

| Secret | Contents |
| --- | --- |
| `SIGNING_KEYSTORE_BASE64` | The PKCS12 key file, base64-encoded |
| `SIGNING_PASSWORD` | Its password (key alias `skitracker`) |

CI decodes the key into the runner's temporary folder for the build and checks
that the APK is signed with it, not debuggable and without test hooks. Without
the secrets it builds an unsigned APK and publishes nothing. Keep a copy of
the key file and password somewhere safe outside GitHub (secrets cannot be
read back): an update signed with a different key will not install over the
app, so losing the key means uninstalling, and re-importing your days, once.

`app/debug.keystore` is public along with the rest of the repository and
signs only test builds.

## Privacy

Tracks are stored in the app's private storage and are never uploaded by the
app. Android's own backup of the app to your Google account may include
them, up to its limit of 25 MB (roughly 80 recorded days; once over it,
Android backs up nothing for the app), which is why Settings has Back up all
days. Network use, when the phone is online:

- the weather for where you are, from [Open-Meteo](https://open-meteo.com):
  the request carries your position (rounded to about 1 km) and altitude, and no
  identifier;
- Friends, only if you join a group: your chosen name, your messages and,
  only for groups where you turned sharing on and only while you are
  recording, your latest position (replaced each time, not a track), go to
  the app's Firebase database, where only that group's members can read
  them. Your position is removed when you stop recording or turn sharing off.
  If the phone cannot do that (it died, or had no signal), the app removes
  it the next time it is opened, and friends' phones stop showing it, and
  remove it, once it is three hours old. Leaving a group removes you from it;
- with the Friends tab open, or a friend's position showing, the ski trails
  and lifts for the area, from the Overpass service. The app asks by fixed
  squares of about 7 km, never by a box around a person, so the request
  says which square, not where in it anybody is;
- map tiles for the area on screen: satellite imagery from the USGS, the
  topographic map from OpenTopoMap, the street map from OpenStreetMap, and
  terrain heights from the AWS open data elevation tiles;
- once per day of skiing, the OpenStreetMap ski trails and lifts around that
  day's runs, from the Overpass service. The query contains only a rectangle
  around the runs, and identifies the app, not you.

Photos are read on the phone only, and only after you allow it; they are
never uploaded. A shared report goes only where you send it.

Android may include the app's data, and so your days, in the phone's Google
account backup, as it does for most apps; this is controlled by the phone's
backup setting.

## Licences

Code: MIT, see `LICENSE`. Bundled: [MapLibre GL JS](https://maplibre.org)
5.24.2 (BSD-3-Clause) and the [Archivo](https://github.com/Omnibus-Type/Archivo)
typeface (SIL OFL 1.1); their licence texts are in
`app/src/main/assets/www/vendor/`. Map and trail data © OpenStreetMap
contributors; topographic map © OpenTopoMap (CC-BY-SA); imagery USGS The
National Map; terrain Mapzen and AWS Open Data. Weather data by
[Open-Meteo.com](https://open-meteo.com) (CC BY 4.0).
