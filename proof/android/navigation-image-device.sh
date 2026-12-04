#!/usr/bin/env bash
set -euo pipefail
dest="$RUNNER_TEMP/nova-native-navigation"
mkdir -p "$dest"
trap 'adb logcat -d -s NovaNativeImageProof AndroidRuntime > "$dest/logcat.txt" || true; if [[ -n ${origin:-} ]]; then kill "$origin" 2>/dev/null || true; wait "$origin" 2>/dev/null || true; fi' EXIT
printf %s 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC' | base64 -d > "$dest/clinic.png"
python3 -m http.server --bind 127.0.0.1 --directory "$dest" 38183 > "$dest/origin.txt" 2>&1 &
origin=$!
mapfile -t apk < <(find "$RUNTIME/commcare-android/app/build/outputs/apk" -name '*commcare-debug.apk')
mapfile -t tests < <(find "$RUNTIME/commcare-android/app/build/outputs/apk" -name '*commcare-debug-androidTest.apk')
test "${#apk[@]}" -eq 1
test "${#tests[@]}" -eq 1
adb install -t "${apk[0]}"
adb install -t "${tests[0]}"
adb reverse tcp:38183 tcp:38183
adb shell am instrument -w -e class org.commcare.NavigationImageDeviceTest \
  -e imageUrl http://127.0.0.1:38183/clinic.png \
  org.commcare.dalvik.debug.test/org.commcare.CommCareJUnitRunner | tee "$dest/instrumentation.txt"
grep -F 'OK (1 test)' "$dest/instrumentation.txt"
