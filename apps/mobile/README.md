# Android developer entry point

The authoritative setup, signing, installation, behavior, production
prerequisites, verification, and device-support guidance is in
[the Android guide](../../docs/android.md). This file only lists the common
developer commands.

Use the Node.js 24 release pinned in [`.node-version`](../../.node-version),
pnpm 10.29.3, JDK 21, Android SDK platform 37.0, and Build Tools 36. Set
`JAVA_HOME`, `ANDROID_HOME`, and the trusted HTTPS `MDC_APP_ORIGIN` outside Git.

```sh
pnpm install --frozen-lockfile
pnpm --filter @mdc/mobile config
pnpm --filter @mdc/mobile build
pnpm --filter @mdc/mobile android:debug
pnpm --filter @mdc/mobile android:test
pnpm --filter @mdc/mobile android:lint
pnpm --filter @mdc/mobile android:guards
pnpm --filter @mdc/mobile android:release
```

`android:debug` and `android:release` generate public runtime configuration, build
the shared interface, synchronize Capacitor, and invoke Gradle. Release builds
require private signing and a positive `MDC_ANDROID_VERSION_CODE`; no signing key,
password, service-account credential, or generated artifact belongs in Git.

Automatic updates use the fixed public Preview catalog documented in
[the update procedure](../../docs/updates.md). The first updater-capable release
still requires a manual in-place install. Later updates are downloaded to private
cache, verified against their catalog digests and installed package identity, and
then handed to Android's permission and confirmation UI. Keep the signing key,
and application ID unchanged, and increase `MDC_ANDROID_VERSION_CODE` for every
release. Hosted web assets do not replace the interface bundled in an installed
APK.

### Voice notes on Android

Sign in and select a chat in Multi Device Context to set the destination for
the separate **Voice notes** launcher. The launcher can start or stop recording
while offline for the last verified account and selected chat. The microphone
requires permission. Recordings save automatically at two hours. A recording in
progress also has a Stop action in its notification when Android allows
recording notifications.

To set up a steering button, open **Voice notes** while parked, grant microphone
access, enable hands-free recording, and pin the voice shortcut. Map a button
that supports Android launcher shortcuts to **Start or stop a voice note**.
Ordinary app launches open visible controls and require a tap. Keep Android's
volume and audio route in mind when checking the start, save, and error sounds.
The save sound follows a durable local write. WorkManager retries uploads on a
network connection, including when the launcher is closed.

An active recording or a saved voice note waiting to sync is included in
sign-out review. Confirmed sign-out discards the reviewed local recordings.
Audio remains private to its originating installation until the server accepts
it or the user deletes it. A cloud deletion also needs a server tombstone when
it races a native upload. Physical DUDU7 key mapping and audio routing need
verification on the radio.

## iPadOS simulator development

The iPad app project is in `ios/App`. It is configured to load the bundled shared UI
but does not have a native sign-in or installation session yet. Use Xcode 27 or
later, an installed iPad simulator, and the repository's pinned Node/pnpm. Follow
the [iPad implementation plan](../../docs/superpowers/plans/2026-12-10-ipados-installation.md)
for test coverage and device-delivery gates.

From the repository root, synchronize an unsigned synthetic bundle, without
production sign-in or signing credentials:

```sh
export CI=true MDC_APP_ORIGIN=https://context.example.com
export MDC_MOBILE_CONFIG_FIXTURE="$PWD/apps/mobile/tests/fixtures/runtime-config.json"
pnpm --filter @mdc/mobile ios:sync
xcrun simctl list devices available
xcodebuild -project apps/mobile/ios/App/App.xcodeproj -scheme App \
  -configuration Debug -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath apps/mobile/ios/DerivedData CODE_SIGNING_ALLOWED=NO build
```

Boot the desired iPad using Simulator and install
`apps/mobile/ios/DerivedData/Build/Products/Debug-iphonesimulator/App.app` to that
simulator. Launch `com.multidevicecontext.ipad`. This setup does not produce an
installable physical-device IPA. Toolchain and simulator availability are
independent of the installed command-line tools. Do not select or provision a
signing team for simulator work.

The Foundation-only installation response fixtures can run without the iPad SDK:

```sh
swift run --package-path apps/mobile/ios/SessionCore mdc-session-core-smoke
```

This verifies native validation and bridge projection on the host. It is not a
simulator launch, a Firebase session test, or a claim that sign-in works. A local
bundle built from uncommitted changes identifies its Git base, not an exact
source revision; retain a separate source/artifact hash for review evidence.

With an installed runtime, `bash apps/mobile/scripts/ios-simulator-smoke.sh
<RUNTIME_ID> <IPAD_DEVICE_TYPE_ID>` creates a dedicated simulator for the
synthetic bundle just built and leaves local screenshots for verifying the
visible bootstrap gate. Use `xcrun simctl list runtimes` and `xcrun simctl list
devicetypes` to choose identifiers. This smoke does not test authentication or
count as iPadOS 18 coverage when run using a newer runtime.
