#!/usr/bin/env bash
set -euo pipefail

proof_logs="${RUNNER_TEMP:-/tmp}/nova-android-preview"
mkdir -p "$proof_logs"
trap 'adb logcat -d -s ActivityTaskManager AndroidRuntime NovaPreviewHost NovaPreviewCallout > "$proof_logs/logcat.txt" || true' EXIT

shopt -s nullglob
app_apks=(android-preview/build/outputs/apk/debug/*.apk)
handler_apks=(android-preview/proof-handler/build/outputs/apk/debug/*.apk)
if [[ "${#app_apks[@]}" -ne 1 || "${#handler_apks[@]}" -ne 1 ]]; then
  echo "Expected one companion APK and one external test-handler APK." >&2
  exit 1
fi
adb install "${app_apks[0]}"
adb install "${handler_apks[0]}"
adb reverse tcp:3000 tcp:3000
adb reverse tcp:3009 tcp:3009

export SMOKE_LANE=app SMOKE_WORKERS=1 NOVA_PROOF_ANDROID_DEVICE_ORIGIN=http://127.0.0.1:3000
npm run test:smoke -- --project=authed e2e/tests/app/preview-android-device-lookup.spec.ts e2e/tests/app/search-workflow.spec.ts --fail-on-flaky-tests
