#!/bin/bash
# Supply a freshly created MDC-CI simulator UUID, or "catalyst" for a local desktop run.
set -euo pipefail
cd "$(dirname "$0")"
target=${1:?expected simulator or catalyst}
output=${2:?expected absolute output directory}
[[ "$output" == /* ]]
mkdir -m 700 "$output"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
cat ../ios/App/App/WorkspacePresentation.swift DropProbe.swift > "$work/Probe.swift"
app="$work/DropProbe.app"
bundle=org.example.mdc.drop-probe
if [[ "$target" == catalyst ]]; then
  root="$app/Contents"
  executable="$root/MacOS/DropProbe"
  mkdir -p "$root/MacOS"
else
  xcrun simctl list devices --json | python3 -c '
import json, sys
if not any(d["udid"] == sys.argv[1] and d["name"] == "MDC-CI" and d["state"] == "Booted"
           for group in json.load(sys.stdin)["devices"].values() for d in group):
    sys.exit("Please supply an isolated booted MDC-CI simulator")' "$target"
  root="$app"
  executable="$root/DropProbe"
  mkdir "$root"
fi
cat > "$root/Info.plist" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleExecutable</key><string>DropProbe</string>
<key>CFBundleIdentifier</key><string>$bundle</string>
<key>CFBundleName</key><string>DropProbe</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0</string>
<key>UIDeviceFamily</key><array><integer>2</integer></array>
<key>UIApplicationSceneManifest</key><dict><key>UIApplicationSupportsMultipleScenes</key><false/></dict>
</dict></plist>
PLIST
if [[ "$target" == catalyst ]]; then
  sdk=$(xcrun --sdk macosx --show-sdk-path)
  xcrun --sdk macosx swiftc -parse-as-library -target "$(uname -m)-apple-ios16.0-macabi" -sdk "$sdk" \
    -F "$sdk/System/iOSSupport/System/Library/Frameworks" -I "$sdk/System/iOSSupport/usr/include" \
    -L "$sdk/System/iOSSupport/usr/lib" -o "$executable" "$work/Probe.swift"
  "$executable" "$output"
else
  xcrun --sdk iphonesimulator swiftc -parse-as-library -target "$(uname -m)-apple-ios16.0-simulator" \
    -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" -o "$executable" "$work/Probe.swift"
  xcrun simctl install "$target" "$app"
  docs="$(xcrun simctl get_app_container "$target" "$bundle" data)/Documents"
  test ! -f "$docs/measurements.txt"
  xcrun simctl launch "$target" "$bundle"
  for attempt in {1..30}; do
    if [[ -f "$docs/measurements.txt" ]]; then break; fi
    sleep 1
  done
  cp "$docs"/{*.png,measurements.txt} "$output"
fi
cat "$output/measurements.txt"
