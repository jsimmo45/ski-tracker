#!/usr/bin/env bash
#
# End-to-end check of the recorder on a running emulator or device.
#
#   tools/smoke_test.sh APK OUTDIR
#
# Installs the APK (which must be built with -PskiTrackerTestHooks=true),
# starts a recording, feeds the emulator a descending GPS track, turns the
# screen off and checks that fixes keep landing in the day's log, then stops
# the recording. Screenshots, the recorded log and logcat are left in OUTDIR.
# Exits non-zero if any check fails.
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
  adb shell "run-as $PKG sh -c 'cat files/tracks/*.csv 2>/dev/null'" | grep -vc '^#' || true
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
has() { grep -q "$1" "$2"; }
lacks() { ! grep -qE "$1" "$2"; }

note "device: $(adb shell getprop ro.build.version.release | tr -d '\r') (API $(adb shell getprop ro.build.version.sdk | tr -d '\r'))"
adb install -r "$APK" > "$OUT/install.txt" 2>&1 || { cat "$OUT/install.txt"; note "FAIL: install"; exit 1; }
note "PASS: install"

# The permission prompts cannot be tapped from here, so grant up front.
adb shell pm grant "$PKG" android.permission.ACCESS_FINE_LOCATION
adb shell pm grant "$PKG" android.permission.ACCESS_COARSE_LOCATION
adb shell pm grant "$PKG" android.permission.POST_NOTIFICATIONS 2> /dev/null || true
adb shell settings put secure location_mode 3 2> /dev/null || true
adb logcat -c
adb emu geo fix -110.7000 44.1000 1400 10 0 > /dev/null

adb shell am start -W -n "$ACTIVITY" > /dev/null
sleep 10
adb exec-out screencap -p > "$OUT/01-launch.png"

adb shell am start -n "$ACTIVITY" --es debug start > /dev/null
sleep 4
feed 1 60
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

note "first fixes:"
head -4 "$OUT/track.csv" | tee -a "$OUT/summary.txt"
exit "$failed"
