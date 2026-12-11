#!/bin/bash
set -euo pipefail

case "${1:-}" in com.apple.CoreSimulator.SimRuntime.iOS-*) ;; *) echo 'Pass an installed iOS runtime identifier.' >&2; exit 64;; esac
case "${2:-}" in com.apple.CoreSimulator.SimDeviceType.iPad-*) ;; *) echo 'Pass a compatible iPad simulator device type.' >&2; exit 64;; esac
if [[ $# != 2 ]]; then echo 'Usage: ios-simulator-smoke.sh RUNTIME IPAD_DEVICE_TYPE' >&2; exit 64; fi

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
root=$(cd "$script_dir/../../.." && pwd)
cd "$root"
xcodebuild -checkFirstLaunchStatus
bundle="$root/apps/mobile/ios/DerivedData/Build/Products/Debug-iphonesimulator/App.app"
fixture="$root/apps/mobile/tests/fixtures/runtime-config.json"
[[ -x "$bundle/App" ]] || { echo 'Build the unsigned simulator app first.' >&2; exit 66; }
node --input-type=module - "$bundle/public/mobile-config.json" "$fixture" <<'JS'
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
const read = (file) => JSON.parse(readFileSync(file, 'utf8'));
assert.deepEqual(read(process.argv[2]), read(process.argv[3]), 'Use only the synthetic application configuration');
JS
id=$(plutil -extract CFBundleIdentifier raw -o - "$bundle/Info.plist")
[[ "$id" == com.multidevicecontext.ipad ]]
evidence=$(mktemp -d "${TMPDIR:-/tmp}/mdc-ipad-smoke.XXXXXX")
udid=$(xcrun simctl create "MDC iPad smoke $(date -u +%Y%m%dT%H%M%SZ)" "$2" "$1")
# Only this freshly created test simulator is shut down. Keep its artifacts for diagnosis.
trap 'xcrun simctl shutdown "$udid" >/dev/null 2>&1 || true' EXIT
xcrun simctl bootstatus "$udid" -b
xcrun simctl install "$udid" "$bundle"
xcrun simctl launch "$udid" "$id"
for delay in 2 4 8; do
  sleep "$delay"
  xcrun simctl io "$udid" screenshot "$evidence/gate-after-$delay.png"
done
printf 'Runtime %s; device type %s; screenshots %s\n' "$1" "$2" "$evidence"
printf 'Verify the app shows Contexts is unavailable / The iPad app is not ready to sign in. Screenshots alone are not a pass.\n'
