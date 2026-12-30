#!/usr/bin/env bash
#
# End-to-end check of the recorder on a running emulator or device.
#
#   tools/smoke_test.sh APK OUTDIR
#
# Installs the APK (which must be built with -PskiTrackerTestHooks=true),
# starts a recording, feeds the emulator a descending GPS track, and checks
# that fixes keep landing in the day's log with the screen off, after the
# screen's process is killed, and after the page's renderer crashes. Then it
# stops, checks the day's summary, starts again and checks that the second
# recording carried on with the same day. Screenshots, the recorded log and
# logcat are left in OUTDIR. Exits non-zero if any check fails.
#
# Uses `adb emu geo fix`, so the GPS feed only works against an emulator.

set -u

if [ "$#" -ne 2 ]; then
  echo "usage: $0 APK OUTDIR" >&2
  exit 2
fi

APK="$1"
OUT="$2"
PKG="io.github.jsimmo45.skitracker"
ACTIVITY="$PKG/.MainActivity"
mkdir -p "$OUT"
failed=0

note() { echo "[smoke] $*" | tee -a "$OUT/summary.txt"; }

# check DESCRIPTION COMMAND...: run the command, record PASS or FAIL.
check() {
  local what="$1"
  shift
  if "$@"; then note "PASS: $what"; else note "FAIL: $what"; failed=1; fi
}

# Number of fixes in the track log on the device (comment lines excluded).
fix_count() {
  adb shell "run-as $PKG sh -c 'cat files/tracks/*.csv 2>/dev/null; zcat files/tracks/*.csv.gz 2>/dev/null'" | grep -vc '^#' || true
}

# Feed GPS fixes FROM..TO, one a second, moving downhill at roughly 10 m/s.
feed() {
  local i lat lon alt
  for i in $(seq "$1" "$2"); do
    lat=$(awk -v i="$i" 'BEGIN { printf "%.6f", 44.1000 - i * 0.00007 }')
    lon=$(awk -v i="$i" 'BEGIN { printf "%.6f", -110.7000 + i * 0.00006 }')
    alt=$(awk -v i="$i" 'BEGIN { printf "%.1f", 1400 - i * 3 }')
    adb emu geo fix "$lon" "$lat" "$alt" 10 19 > /dev/null
    sleep 1
  done
}

at_least() { [ "$1" -ge "$2" ]; }
equals() { [ "$1" = "$2" ]; }
differs() { [ -n "$1" ] && [ -n "$2" ] && [ "$1" != "$2" ]; }
alive() { [ -n "$(adb shell pidof "$1" | tr -d '\r')" ]; }
pid_of() { adb shell pidof "$1" | tr -d '\r'; }
csv_files() { adb shell "run-as $PKG sh -c 'ls files/tracks/*.csv 2>/dev/null'" | tr -d '\r' | grep -c '\.csv$' || true; }
has() { grep -q "$1" "$2"; }
has_e() { grep -qE "$1" "$2"; }
lacks() { ! grep -qE "$1" "$2"; }

note "device: $(adb shell getprop ro.build.version.release | tr -d '\r') (API $(adb shell getprop ro.build.version.sdk | tr -d '\r'))"
adb install -r "$APK" > "$OUT/install.txt" 2>&1 || { cat "$OUT/install.txt"; note "FAIL: install"; exit 1; }
note "PASS: install"

# The permission prompts cannot be tapped from here, so grant up front.
adb shell pm grant "$PKG" android.permission.ACCESS_FINE_LOCATION
adb shell pm grant "$PKG" android.permission.ACCESS_COARSE_LOCATION
adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS 2> /dev/null || true
adb shell pm grant "$PKG" android.permission.READ_MEDIA_IMAGES 2> /dev/null || true
adb shell settings put secure location_mode 3 2> /dev/null || true
adb logcat -c
adb emu geo fix -110.7000 44.1000 1400 10 0 > /dev/null

adb shell am start -W -n "$ACTIVITY" > /dev/null
sleep 10
adb exec-out screencap -p > "$OUT/01-launch.png"

adb shell am start -n "$ACTIVITY" --es debug start > /dev/null
sleep 4
feed 1 60
# A photo "taken" during the recording, to check it shows on the day's map.
adb shell am start -n "$ACTIVITY" --es debug add-test-photo > /dev/null
adb exec-out screencap -p > "$OUT/02-recording.png"
adb shell dumpsys activity services "$PKG" > "$OUT/services-recording.txt"
check "recorder is a foreground service" has "isForeground=true" "$OUT/services-recording.txt"
n1=$(fix_count)
check "fixes are logged while the app is on screen ($n1 after 60 s)" at_least "$n1" 30

adb shell input keyevent KEYCODE_SLEEP
sleep 2
feed 61 110
n2=$(fix_count)
check "fixes keep being logged with the screen off ($n1 -> $n2 after 50 s)" at_least "$n2" $((n1 + 25))

adb shell input keyevent KEYCODE_WAKEUP
adb shell wm dismiss-keyguard 2> /dev/null || true
sleep 2

# The recorder runs in a process of its own, so killing the screen's process
# (as the system may, to free memory) must not stop the recording.
main_pid=$(pid_of "$PKG")
rec_pid=$(pid_of "$PKG:recorder")
check "recorder runs in its own process (screen $main_pid, recorder $rec_pid)" differs "$main_pid" "$rec_pid"
adb shell "run-as $PKG kill -9 $main_pid" 2> /dev/null || adb shell am kill "$PKG"
sleep 1
n3=$(fix_count)
feed 111 140
n4=$(fix_count)
check "fixes keep being logged after the screen's process is killed ($n3 -> $n4 after 30 s)" at_least "$n4" $((n3 + 20))
check "the recorder process is untouched" equals "$(pid_of "$PKG:recorder")" "$rec_pid"
adb shell am start -W -n "$ACTIVITY" > /dev/null
sleep 8
adb exec-out screencap -p > "$OUT/02b-reopened.png"

# A crashed page renderer is replaced, without closing the app.
adb shell am start -n "$ACTIVITY" --es debug crash-renderer > /dev/null
sleep 8
adb exec-out screencap -p > "$OUT/02c-after-renderer-crash.png"
adb logcat -d | grep -E "SkiTracker" > "$OUT/logcat-crash.txt" || true
check "the page is rebuilt after its renderer crashes" has "Page renderer gone" "$OUT/logcat-crash.txt"
check "the app survives a renderer crash" alive "$PKG"
check "the recorder survives a renderer crash" equals "$(pid_of "$PKG:recorder")" "$rec_pid"

adb shell am start -n "$ACTIVITY" --es debug stop > /dev/null
sleep 6
adb shell dumpsys activity services "$PKG" > "$OUT/services-stopped.txt"
check "recorder stops when asked" lacks "isForeground=true" "$OUT/services-stopped.txt"
adb exec-out screencap -p > "$OUT/03-stopped.png"

adb shell am start -n "$ACTIVITY" --es debug open-last > /dev/null
sleep 6
adb exec-out screencap -p > "$OUT/04-day.png"

adb shell "run-as $PKG sh -c 'cat files/tracks/*.csv'" > "$OUT/track.csv"
adb shell "run-as $PKG sh -c 'cat files/tracks/*.json'" > "$OUT/meta.json"
adb logcat -d > "$OUT/logcat-full.txt"
grep -E "SkiTracker|AndroidRuntime|FATAL" "$OUT/logcat-full.txt" > "$OUT/logcat.txt" || true
rm -f "$OUT/logcat-full.txt"

check "no crash in logcat" lacks "FATAL EXCEPTION" "$OUT/logcat.txt"
check "page ran without script errors" lacks "page: .*(Uncaught|SyntaxError|ReferenceError|TypeError)" "$OUT/logcat.txt"
check "the day was summarised by the page" has '"summary"' "$OUT/meta.json"
check "the simulated descent was detected as one run" has '"runs":1,' "$OUT/meta.json"
# The trail lookup runs in the background; the simulated area has no ski
# trails, and the emulator may have no network, so this is only reported.
if grep -q "trails fetched" "$OUT/logcat.txt"; then note "info: $(grep -m1 -o 'trails fetched[^(]*' "$OUT/logcat.txt")"; else note "info: no trail lookup seen"; fi
grep -oE "(trail lookup failed|Trail query (failed|timed out))[^(]*" "$OUT/logcat.txt" | sort | uniq -c | while read -r line; do note "info: $line"; done
grep -iE "photo" "$OUT/logcat.txt" | grep -v "photos found" | head -5 | while read -r line; do note "info: ${line:0:200}"; done
check "the photo taken during the recording is found" has "photos found 1" "$OUT/logcat.txt"
# Shown as a pin on the map, or (if the emulator's WebView has no WebGL for the map) in the strip under it.
check "its thumbnail is served to the page" has_e "photo (pins|thumbs) loaded 1" "$OUT/logcat.txt"

# Weather on the Record screen (needs the network, so information only).
if grep -q "weather loaded" "$OUT/logcat.txt"; then note "info: weather loaded on the Record screen"
else note "info: no weather seen ($(grep -m1 -o 'weather failed.*' "$OUT/logcat.txt" | cut -c1-120))"; fi

# Friends: the database and its rules, checked end to end with two
# throwaway sign-ins. Only when this build has a Firebase project
# (the FIREBASE_* repository secrets); otherwise skipped.
if [ -n "${FIREBASE_API_KEY:-}" ] && [ -n "${FIREBASE_DATABASE_URL:-}" ]; then
  adb shell am start -n "$ACTIVITY" --es debug friends-selftest > /dev/null
  for _ in $(seq 1 30); do
    adb logcat -d | grep -q "friends selftest" && break
    sleep 2
  done
  adb logcat -d | grep -E "SkiTracker" > "$OUT/logcat-friends.txt" || true
  grep -o "friends selftest.*" "$OUT/logcat-friends.txt" | head -1 | while read -r line; do note "info: $line"; done
  # Which version of the database rules is published (see firebase/database.rules.json).
  grep -o "friends rules: .*" "$OUT/logcat-friends.txt" | head -1 | while read -r line; do note "info: $line"; done
  check "the Friends database and its rules work" has "friends selftest PASS" "$OUT/logcat-friends.txt"
else
  note "info: no Friends server in this build; database self-test skipped"
fi

# Backup: every day written to a zip, restored into an empty store and
# compared, plus a restore of files that are not backups (refused) or that
# try to write outside the folder (ignored).
adb shell am start -n "$ACTIVITY" --es debug backup-selftest > /dev/null
for _ in $(seq 1 20); do
  adb logcat -d | grep -q "backup selftest" && break
  sleep 1
done
adb logcat -d | grep -E "SkiTracker" > "$OUT/logcat-backup.txt" || true
note "info: $(grep -o "backup selftest.*" "$OUT/logcat-backup.txt" | head -1)"
check "a backup restores every day identically" has "backup selftest PASS" "$OUT/logcat-backup.txt"

# Finished days are stored compressed (normally once a day old; the hook
# does it now). The day must still open, with the same numbers as before.
before=$(adb shell "run-as $PKG sh -c 'cat files/tracks/*.json'" | grep -o '"skiVertical":[0-9.]*' | head -1)
fixes_plain=$(fix_count)
adb shell am start -n "$ACTIVITY" --es debug compress-now > /dev/null
for _ in $(seq 1 20); do
  adb logcat -d | grep -q "upkeep: compressed" && break
  sleep 1
done
adb shell "run-as $PKG sh -c 'ls files/tracks'" | tr -d '\r' > "$OUT/tracks-after-compress.txt"
note "info: $(adb logcat -d | grep -o "upkeep: compressed.*" | tail -1); files: $(tr '\n' ' ' < "$OUT/tracks-after-compress.txt")"
check "the finished day's log is compressed" has_e '\.csv\.gz$' "$OUT/tracks-after-compress.txt"
check "no plain log is left beside it" lacks '\.csv$' "$OUT/tracks-after-compress.txt"
fixes_gz=$(fix_count)
check "the compressed log holds the same fixes ($fixes_plain then $fixes_gz)" equals "$fixes_plain" "$fixes_gz"
adb logcat -c
adb shell am force-stop "$PKG"
adb shell am start -W -n "$ACTIVITY" > /dev/null
sleep 6
adb shell am start -n "$ACTIVITY" --es debug open-last > /dev/null
sleep 6
adb exec-out screencap -p > "$OUT/07-day-from-compressed.png"
adb logcat -d | grep -E "SkiTracker|AndroidRuntime|FATAL" > "$OUT/logcat-compressed.txt" || true
after=$(adb shell "run-as $PKG sh -c 'cat files/tracks/*.json'" | grep -o '"skiVertical":[0-9.]*' | head -1)
check "the app reopens on compressed days without a crash" lacks "FATAL EXCEPTION" "$OUT/logcat-compressed.txt"
check "the page has no script errors reading a compressed day" lacks "page: .*(Uncaught|SyntaxError|ReferenceError|TypeError)" "$OUT/logcat-compressed.txt"
check "the compressed day's numbers are unchanged (${before:-none} then ${after:-none})" equals "${before:-a}" "${after:-b}"
note "info: $(grep -o "day opened.*" "$OUT/logcat-compressed.txt" | tail -1 | cut -c1-80)"
check "the page opens the compressed day with all its fixes" has "day opened $fixes_plain fixes" "$OUT/logcat-compressed.txt"

# Sharing a day opens the phone's share sheet with the report.
adb shell am start -n "$ACTIVITY" --es debug share-day > /dev/null
sleep 12
adb exec-out screencap -p > "$OUT/05-share.png"
adb shell dumpsys activity activities > "$OUT/activities-share.txt"
adb logcat -d | grep -E "SkiTracker" > "$OUT/logcat-share.txt" || true
check "the report is made" has "report shared" "$OUT/logcat-share.txt"
check "the share sheet opens" has_e "ResumedActivity.*(Chooser|intentresolver)" "$OUT/activities-share.txt"
adb shell input keyevent KEYCODE_BACK
sleep 2

# The window is drawn behind the system bars (as Android 15 and later
# require), so the page must be inset below the status bar; and Back, which
# arrives through a callback on Android 13 and later, goes back within the
# page (from the day to the list of days) rather than closing the app.
adb shell am start -n "$ACTIVITY" --es debug open-last > /dev/null
sleep 4
adb shell input keyevent KEYCODE_BACK
sleep 3
adb exec-out screencap -p > "$OUT/06-after-back.png"
adb logcat -d | grep -E "SkiTracker" > "$OUT/logcat-back.txt" || true
top=$(grep -o "insets left,top,right,bottom = [0-9,]*" "$OUT/logcat-back.txt" | tail -1 | sed 's/.*= //' | cut -d, -f2)
note "info: insets $(grep -o "insets left,top,right,bottom = [0-9,]*" "$OUT/logcat-back.txt" | tail -1)"
check "the page is kept below the status bar (top inset ${top:-none} px)" at_least "${top:-0}" 1
check "Back from a day is handled by the page" has "back: handled by the page" "$OUT/logcat-back.txt"
adb shell dumpsys activity activities > "$OUT/activities-back.txt"
check "the app is still on screen after Back" has_e "ResumedActivity.*$PKG" "$OUT/activities-back.txt"

# Starting again on the same day carries on with that day's log.
n5=$(fix_count)
adb shell am start -n "$ACTIVITY" --es debug start > /dev/null
sleep 4
feed 141 170
adb shell am start -n "$ACTIVITY" --es debug stop > /dev/null
sleep 6
n6=$(fix_count)
check "a second recording on the same day adds to it ($n5 -> $n6 fixes)" at_least "$n6" $((n5 + 20))
# That day's log had been compressed (above), so this also shows that a
# compressed day is reopened with everything it held.
check "carrying on with a compressed day keeps its earlier fixes ($fixes_plain before, $n6 now)" at_least "$n6" $((fixes_plain + 20))
check "the same day has one log, not two" equals "$(csv_files)" "1"
adb shell "run-as $PKG sh -c 'cat files/tracks/*.csv'" > "$OUT/track.csv"
adb logcat -d | grep -E "SkiTracker|AndroidRuntime|FATAL" > "$OUT/logcat.txt" || true
check "no crash in logcat after resuming" lacks "FATAL EXCEPTION" "$OUT/logcat.txt"

note "first fixes:"
head -4 "$OUT/track.csv" | tee -a "$OUT/summary.txt"
exit "$failed"
