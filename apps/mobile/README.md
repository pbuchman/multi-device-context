# Mobile development

The Android and iPad apps bundle the shared UI. A hosted web deployment will
not update either installation. Run these commands at the repository root
after the [quick start](../../README.md#quick-start). Start with `pnpm test:mobile`
for configuration and packaging checks without a device.

## Android

Follow [build tools](../../docs/android.md#build-tools) for JDK and SDK versions.
Use the [synthetic build and tests](../../docs/android.md#verification-and-ci)
for development without a deployment or signing key. Build the debug APK before
unit tests and lint on a fresh checkout. For an authorized installation,
follow [configuration and signing](../../docs/android.md#real-configuration-and-signing)
and [Preview updates](../../docs/updates.md).

A launcher test needs a destination check as well as a recording check.
[Record note](../../docs/android.md#record-a-new-note-from-the-home-screen)
starts a new chat when idle. The [hands-free shortcut and DUDU button](../../docs/android.md#use-a-steering-wheel-button)
can continue an open chat. Test both cases and confirm the saved item uploads
once after reconnect. The save tone indicates a durable local write. See
[voice notes](../../docs/voice-notes.md) for playback and transcription.

## iPadOS simulator development

The iPad app uses a native session and a bundled renderer with network access
disabled. The checked-in project has no approved identity binding. A successful
launch should show **The iPad app is not ready to sign in**. For a configured
installation, see [native authentication](../../docs/operations/ipad-native-auth.md),
[private device installation](../../docs/ipad-development-install.md) and
[workspace activation](../../docs/operations/ipad-workspace.md).

On a Mac with Xcode 27 and an iPad simulator runtime, use the same unsigned
Release build as [iPad CI](../../.github/workflows/ipad.yml). Keep the Android
fixture variable unset. The iPad build removes `mobile-config.json` and does
not use the Android origin or fixture.

```sh
swift test --package-path apps/mobile/ios/SessionCore
pnpm --filter @mdc/mobile ios:sync --release
xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App \
  -configuration Release -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath apps/mobile/ios/DerivedData \
  -onlyUsePackageVersionsFromResolvedFile CODE_SIGNING_ALLOWED=NO build
xcrun simctl list devices available
```

Boot a dedicated test iPad in Simulator, set `SIMULATOR_ID` to its identifier
and run the following commands. Avoid the old `ios-simulator-smoke.sh` helper.
It expects an Android-style configuration file in a Debug bundle.

```sh
xcrun simctl install "$SIMULATOR_ID" apps/mobile/ios/DerivedData/Build/Products/Release-iphonesimulator/App.app
xcrun simctl launch "$SIMULATOR_ID" com.multidevicecontext.ipad
```

Verify the gate visually. Record the runtime separately from the deployment
target. Simulator launch does not establish provider login, physical-device
compatibility or a signed installation. No signing team is needed here.
