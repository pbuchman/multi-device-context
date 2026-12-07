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
