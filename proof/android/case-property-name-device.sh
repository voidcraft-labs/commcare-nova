#!/usr/bin/env bash
set -euo pipefail
dest="$RUNNER_TEMP/nova-native-case-property-names"
mkdir -p "$dest"
trap 'adb logcat -d -s NovaCasePropertyNameProof AndroidRuntime > "$dest/logcat.txt" || true' EXIT
mapfile -t apk < <(find "$RUNTIME/commcare-android/app/build/outputs/apk" -name '*commcare-debug.apk')
mapfile -t tests < <(find "$RUNTIME/commcare-android/app/build/outputs/apk" -name '*commcare-debug-androidTest.apk')
test "${#apk[@]}" -eq 1
test "${#tests[@]}" -eq 1
adb install -t "${apk[0]}"
adb install -t "${tests[0]}"
adb shell am instrument -w -e class org.commcare.CasePropertyNameDeviceTest   org.commcare.dalvik.debug.test/org.commcare.CommCareJUnitRunner | tee "$dest/instrumentation.txt"
grep -F 'OK (1 test)' "$dest/instrumentation.txt"
