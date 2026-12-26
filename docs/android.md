# Android app

The Android package reuses the React interface, account, contexts and attachment
storage used by the web and desktop apps. Its application ID is
`com.multidevicecontext.mobile`. It targets Android 17 (API 37) and supports
Android 8.0 (API 26) or later. Builds use JDK 21 and Capacitor 9.1.0.
Preview APKs are distributed through GitHub
and installed outside an app store. The signing key and local build configuration
remain private.

Realtime chat updates run while the app is active. Returning to the app or
reconnecting refreshes the context list, selected items and deletion markers,
and resumes eligible pending sends. **Refresh** repeats those reads and retains
the selected chat and its draft unless the server confirms deletion. Preview
APKs can update in the app after the first updater-capable build is installed
manually.

## Install the Preview APK

1. Download the signed `Multi-Device-Context-VERSION-android-vCODE-release.apk`
   from the [Preview releases](https://github.com/pbuchman/multi-device-context/releases).
2. Open the APK and confirm installation in Android’s installer. If prompted,
   allow **Install unknown apps** for the app opening the APK.
3. Open **Multi Device Context** and choose **Continue with Google**. Use the same
   account on your other devices. To open chats created on those devices, follow
   the [Device access instructions](installation.md#device-access).

Update in place to keep your drafts and queued shares. Open **Settings → Check
for updates**, then choose **Download and install** when an update is available.
See [application updates](updates.md) for the verification and retry behavior.

Preview v0.8.1 (code 28) resumes pending voice uploads after reconnect or
foreground return, and keeps pending voice chats visible below pinned chats.

Preview v0.7.4 (code 26) cleans up temporary exports after saving a file and
continues processing readable files when an incoming share contains an unreadable
attachment. See the [v0.7.4 release notes](https://github.com/pbuchman/multi-device-context/releases/tag/v0.7.4).

## Build tools

CI debug APKs use synthetic configuration and a generic test key. Use the signed
Preview APK for a personal installation or upgrade. See
[Device support boundaries](#device-support-boundaries) for physical-device checks.

Use the Node.js 24 release pinned in [`.node-version`](../.node-version) and
pnpm 10.29.3. Install JDK 21 and the Android command-line
tools from the [Android SDK tools distribution](https://developer.android.com/studio#command-tools).
Place the tools under `SDK/cmdline-tools/latest`, then set the local paths:

```sh
export JAVA_HOME=/absolute/path/to/jdk-21
export ANDROID_HOME=/absolute/path/to/android-sdk
export ANDROID_SDK_ROOT="$ANDROID_HOME"
export PATH="$JAVA_HOME/bin:$ANDROID_HOME/platform-tools:$ANDROID_HOME/cmdline-tools/latest/bin:$PATH"
sdkmanager "platform-tools" "platforms;android-37.0" "build-tools;36.0.0"
java -version
sdkmanager --list_installed
adb version
pnpm install --frozen-lockfile
```

## Real configuration and signing

Set `MDC_APP_ORIGIN` to the trusted deployment. The build fetches `/api/config`
from that exact HTTPS origin, rejects redirects and mismatched configuration,
and embeds only the public runtime configuration. Native assets are bundled and
served from `https://localhost`; the app does not load a remote website as its
application.

```sh
export MDC_APP_ORIGIN=https://context.example.com
pnpm --filter @mdc/mobile config
```

This generates ignored `apps/web/public/mobile-config.json` and Android
`mobile_config.xml` resources. No service-account credential or Auth0 client
secret belongs in the APK. Google login uses the existing public native Auth0
client, system browser and PKCE. Secure native storage holds credentials; the
JavaScript interface receives an access token rather than a refresh token.

For a trusted HTTPS server reachable only on the local network, set
`MDC_ANDROID_LOCAL_NETWORK=true` when building the APK. This includes Android's
Local network permission in that APK. On Android 17 and later, open the app and
allow access before it connects to the configured server. If access is denied,
enable it in Android's app settings and tap **Retry**. Public builds omit the
permission when the variable is unset or `false`. Android 16 and earlier can
connect to the configured origin without this prompt.

The local Gradle build automatically reads
`~/.config/multi-device-context/android-signing.json`. The JSON object contains
`keystore` (absolute path), `alias`, `storePassword` and `keyPassword`.
Keep the directory private (0700), both files private (0600), and an encrypted
backup of the original key and passwords outside Git. Do not print the JSON or
pass its passwords as command-line arguments.

`MDC_ANDROID_SIGNING_CONFIG` selects another private JSON file. The optional
environment overrides are `MDC_ANDROID_KEYSTORE`, `MDC_ANDROID_KEY_ALIAS`,
`MDC_ANDROID_STORE_PASSWORD` and `MDC_ANDROID_KEY_PASSWORD`. Both debug and release
use the same private key when configured. A release fails without private
signing. A debug build without it uses Android's generic debug key and cannot
update a privately signed installation.

Set an explicit positive `MDC_ANDROID_VERSION_CODE` for every device build and
increase it for each update. It is not automatically incremented. Keep the
application ID and signing key unchanged. The 0.11.0 build uses code 45. A
higher code can update an older installation in place only when signed with the
same key. Verify the 0.10.5/code 44 to 0.11.0/code 45 path on the exact accepted
release APK. Reserve published codes for their original releases.

```sh
export MDC_ANDROID_VERSION_CODE=45
pnpm --filter @mdc/mobile android:release
```

The APK is `apps/mobile/android/app/build/outputs/apk/release/app-release.apk`.
For a locally signed debug build, use `android:debug`; its output is
`apps/mobile/android/app/build/outputs/apk/debug/app-debug.apk`. These commands
generate configuration, build bundled web assets, run Capacitor sync and invoke
Gradle. `build` only builds the mobile web assets; `sync` only synchronizes the
already-built assets with Android.

## Install on an authorized USB phone

Enable USB debugging on the intended phone, connect it and approve its computer
authorization prompt. Inspect the exact target before installation:

```sh
adb devices -l
export MDC_ANDROID_SERIAL=the-authorized-phone-serial
adb -s "$MDC_ANDROID_SERIAL" get-state
adb -s "$MDC_ANDROID_SERIAL" install -r apps/mobile/android/app/build/outputs/apk/release/app-release.apk
```

Select the serial explicitly even if only one device is listed. An `unauthorized`
or absent device cannot be used. Open **Multi Device Context** from the launcher
and sign in using the same Google account as the desktop app.

A new installation starts with access to contexts it creates. Use the browser
access panel and its passkey confirmation to grant access to all account contexts.
For an existing installation, follow the identity-preserving migration in the
[device-access guide](operations/device-access.md).

To bootstrap an older installation without the updater, install the same-key
Preview APK in place using Android’s system installer or `adb install -r` as
shown above. Later Preview releases appear in the app's settings. The app
checks its fixed public Preview catalog at startup, every six
hours while its process is running, and when it returns to the foreground after
six hours. It does not use a GitHub token or the product server for update
downloads. The Android package contains bundled interface assets, so a hosted
web deployment cannot update an installed Android app.

When an update is selected, Android downloads the catalog-named APK to private
cache and verifies its declared byte length, SHA-256, SHA-512, package name,
version name, increasing version code, supported minimum SDK, and installed
signing certificate. Immediately before installation it verifies the cached APK
again and hashes the bytes copied into a private `PackageInstaller` session. The
renderer cannot provide a URL or filesystem path. Android may first open the
per-app **Install unknown apps** settings screen; this permission is never
granted silently. Android then shows its own installation confirmation. A
refusal, cancellation, interrupted download, or offline check leaves the app and
its data usable so the operation can be retried. The handoff uses Android's
[PackageInstaller](https://developer.android.com/reference/android/content/pm/PackageInstaller)
API rather than deleting or replacing application data itself.

For release production and catalog publication, follow the shared
[Preview update procedure](updates.md). Every APK must increase
`MDC_ANDROID_VERSION_CODE`, keep the same application ID and signing key, and be
published by that procedure. Do not uninstall, clear app data, or use a different
key to work around an upgrade failure: those actions can discard unsent drafts,
local shares and the session. The `android:install` script invokes Gradle's debug
installation; the explicit serial command above is preferred for personal-device
acceptance.

## Sharing and offline behavior

- In the shared composer, the first primary mouse click, touch or pen contact
  on an unfocused field places the cursor at the end of its existing draft.
  While it remains focused, later gestures support normal cursor placement and
  selection. This behavior also applies in browser and desktop clients.
- Ordinary text paste edits the draft at the cursor. Use **Send** to publish;
  Android Enter adds a new line in both text and code modes. **Paste and send**
  immediately shares a captured clipboard snapshot without clearing your draft.
  Ordinary file/image paste requires confirmation; Cancel sends nothing.
  Receiving content never changes the clipboard automatically.
- Android's system Share action sends text or files to a new context while
  preserving an existing draft. Native incoming shares are stored before the
  interface is notified and acknowledged only after the durable outbox accepts
  them. Returning to the app checks the pending inbox, including shares received
  while it was in the background; failed intake can be retried.
- **Add files or code → Choose and send files** uses the system picker and
  sends the selected files immediately. Message options include **Save to this
  device** and **Share through Android**. A recipient's support for copied file URIs
  determines whether pasting files is available there.
- Text is limited to 262,144 UTF-8 bytes. A share can contain at most 32 files,
  totaling 100 MiB; the pending native inbox is bounded at 256 MiB. Files retain
  their original bytes.
- Drafts and queued content survive ordinary backgrounding and process restarts.
  Resume replays stable item IDs so uncertain sends can be reconciled. Permanent
  authentication/permission errors require attention rather than endless retry.
- An authenticated cold start may need connectivity to restore the session.
  This does not delete the durable queue. Reopen online to continue. Sign-out
  clears local account data after the app's pending-share confirmation.
- Confirmed context deletion removes its associated draft and pending sends.
  Confirmed item deletion removes that item's pending send. Foreground catch-up
  waits for both deletion streams and durable local cleanup before publishing
  resumes. Failed refreshes and incomplete cached reads do not imply deletion.
  A failed context or item refresh keeps synchronization incomplete until that
  stream receives a fresh server result.

## Recording a voice note

The Android recorder and launcher shortcut are in the main branch. The published
v0.7.4 APK predates them. A compatible build uses a microphone foreground service
and can upload saved recordings in the background when connected, including
after switching to navigation. Keep the account that made the recording signed in.

### Record a new note from the home screen

1. Sign in to Multi Device Context. Touch and hold its main app icon and tap
   **Record note**. To keep a separate icon on your home screen, drag **Record note**
   out of the menu on a launcher that supports pinned shortcuts.
2. Allow microphone access if prompted. Recording starts in a new chat. The
   recorder shows elapsed time and the microphone level. Opening the shortcut
   again while recording brings the active recording back into view.
3. To discard the current take, tap **Cancel recording**, then **Discard**.
   Choose **Keep recording** or dismiss the confirmation to keep the microphone on.
4. To keep the note, tap **Stop and save**. Once the audio is saved on the device, a three-second
   countdown starts. The app then opens the chat containing the recording.
   Tap **Open chat now** to skip the countdown, or use Android Back to dismiss
   the recorder and keep the saved note. The chat briefly highlights the recording
   and shows its duration before playback. Tap **Play** to listen. Audio can sync later.

### Screen, background recording and notifications

When a recording has started and MDC is the active app, its recording windows
keep the screen awake. Normal screen timeout returns when you stop or leave
MDC. The Power button still locks the phone normally. Going Home, switching to
another app or locking the device doesn't start a new recording or stop the
current one.

Look for MDC's recording icon and ongoing notification with elapsed time and
**Stop**. If Android and your device settings allow, the lock screen shows the
same controls without the chat name or recording details. Some devices require
unlocking before Stop works, hide notifications on the lock screen, or format
them differently from their built-in recorder. Once unlocked, you can stop from
the notification or in MDC. Tapping the notification opens controls, not a new
recording.

If notifications are disabled, go to MDC **Settings → Hands-free recording…**
(or open **Voice notes** from the Android launcher). A warning there links to
Android's settings for this app or for the voice-recording notification channel.
Denying notification access or dismissing the card where Android allows it
doesn't stop a recording. Android 13 and later may instead show the recorder
under active apps even when normal notifications are off. Microphone permission
is still required.

You can still stop the current recording yourself. Android's system stop
controls, force stop, reboot, an OEM killing the app after removal from Recents,
or recording errors and the existing recording limits may end a session.
Android may mute or redirect the microphone during a call or other competing
audio capture. MDC doesn't override those controls or restart a killed recording.

### Use a steering-wheel button

In Preview 0.10.5, the DUDU APP1 button and **Start or stop a voice note**
use the chat open when recording starts. This also applies when you tap the
pinned shortcut on the home screen.

- Leave a chat open and switch to navigation to continue that chat in the background.
- Return to the chat list or close MDC to start a new chat with the next recording.
  If Android ends the MDC process, the next recording starts a new chat even
  when MDC still appears in Recents.
- Press again to save to the destination chosen at the start. Leave the saved
  chat open to add another recording to it.

The separate **Record note** shortcut always starts a new chat when idle.

To configure a steering-wheel button while parked:

1. Sign in, open a chat and grant microphone access by starting
   a recording. Stop to save it.
2. Open **Voice notes** from the Android launcher or use **Settings → Hands-free
   recording…** in MDC. Enable **Allow hands-free recording with the pinned
   shortcut**, then choose **Pin voice shortcut** if the launcher supports it.
   If prompted, use **Allow recording notification** to show the recording status.
3. If the head unit's button mapper can launch pinned Android shortcuts, assign
   **Start or stop a voice note**. One activation starts recording and
   the next stops it. If the mapper supports launching
   activities only, assign **Voice notes** and activate **Record voice note** or
   **Stop recording** with touch or an accessibility action.
4. Verify the saved attachment in the expected chat on the actual head unit.
   Available button-mapping targets depend on the head unit and its launcher.

#### DUDU APP1 package mapping

For a DUDU head unit with a privileged APP1 launcher and Android 13 or later,
update **Multi Device Context** to 0.11.0 Preview in place. Keep your existing
**MDC Voice Toggle** 1.1.0/code 2. If it is missing, install the companion APK
from [0.10.2 Preview](https://github.com/pbuchman/multi-device-context/releases/tag/v0.10.2).
Use the Android installer to replace an older local DUDU build in place.
Both APKs must use the existing MDC signing key. This historical build example
applies only to the 0.10.1 source. Do not reuse code 40 for a newer build:

```sh
MDC_ANDROID_DUDU_BRIDGE=true MDC_ANDROID_VERSION_CODE=40 pnpm --filter @mdc/mobile android:release
```

The main APK keeps its standard package ID and version with this option. The
companion APK is `apps/mobile/android/voice-toggle/build/outputs/apk/release/voice-toggle-release.apk`.
Its launcher package is `com.multidevicecontext.mobile.voicetoggle`.

1. In MDC, sign in, select the chat that should receive the note, and grant
   microphone access by making a manual recording.
2. In **Voice notes**, enable **Allow hands-free recording with the DUDU button**.
   On Android 13 or later, choose **Allow recording notification** to keep the
   recording status and stop action available in the notification shade.
3. Assign **MDC Voice Toggle** to APP1. With the head unit unlocked, press once
   to open the recording screen on the main display. The elapsed time and
   microphone level appear when recording starts. Press again to save. Once the
   local outbox confirms the save, MDC immediately opens the chat containing
   that note and leaves it on screen. When online,
   verify playback in the expected chat. Test from both the home screen and the
   navigation app that will be in front while driving.

The companion launcher requires Android's privileged
`android.permission.START_TASKS_FROM_RECENTS` from its caller. The companion
then calls MDC through a signature-protected activity. If the head unit's
mapper does not hold that permission, use the launcher shortcut or the **Voice
notes** controls described above. Installing the companion leaves DUDU recording
disabled until the user enables it in MDC.

See [Voice notes](voice-notes.md) for sync, transcription and dictionary settings.

## Production configuration prerequisites

The source changes alone do not configure live infrastructure. Follow the
[deployment procedure](operations/deployment.md) and
[infrastructure guide](../infra/terraform/README.md) using the existing private
state and an authorized provisioning identity. Review a narrow plan before
applying; preserve unrelated resources and the desktop settings.

1. Set the Auth0 module's optional `android_auth0_domain` to the existing public
   Auth0 hostname. Append
   `com.multidevicecontext.mobile://AUTH0_DOMAIN/android/com.multidevicecontext.mobile/callback`
   to the existing native client's callbacks, retaining
   `multi-device-context://auth/callback`. Keep Google-only login and the existing
   native client ID. Native sign-out clears local credentials; no new web logout
   callback is required.
2. Add `localhost` to Firebase authorized domains and `https://localhost/*` to
   the existing Firebase browser API key's allowed referrers. Preserve its
   service restrictions and hosted referrer.
3. Add `https://localhost` to the existing attachments bucket CORS origins,
   preserving the hosted origin and method/header restrictions.
4. Deploy the server's narrow `/api/` CORS hook. It accepts only the configured
   hosted origin and `https://localhost`, GET/POST/PATCH/DELETE preflights, and
   the Authorization/Content-Type headers. It exposes Retry-After for rate-limit
   backoff, keeps preflights behind the existing request limits, and does not
   use CORS cookies or remove bearer authentication from actual requests.

Verify the deployed endpoint:

```sh
curl -i -X OPTIONS "$MDC_APP_ORIGIN/api/session" \
  -H 'Origin: https://localhost' \
  -H 'Access-Control-Request-Method: POST' \
  -H 'Access-Control-Request-Headers: authorization,content-type'
curl -i -X POST "$MDC_APP_ORIGIN/api/session" -H 'Origin: https://localhost'
```

Expected: preflight 204 with the exact allowed origin; unauthenticated POST 401
with that same CORS origin. An unrelated origin receives no permissive CORS
header. Readiness checks must be repeated after deployment; a successful local
test does not establish live readiness.

## Verification and CI

```sh
pnpm test
pnpm typecheck
pnpm build:web
pnpm --filter @mdc/server build
pnpm test:rules
pnpm --filter @mdc/mobile android:debug
pnpm --filter @mdc/mobile android:test
pnpm --filter @mdc/mobile android:lint
pnpm --filter @mdc/mobile android:guards
```

`pnpm test` includes the mobile Node configuration tests. Android unit tests and
lint need generated configuration/assets, so run `android:debug` first on a fresh
checkout. Instrumentation execution requires a connected authorized phone or
test emulator; compiling its APK is not a device test.

[Android CI](../.github/workflows/android.yml) uses `CI=true`, the checked-in
synthetic fixture and its matching `https://context.example.com` origin. It has
no production configuration or signing secrets and publishes no APK. Both the
configuration generator and Gradle reject fixture release builds, and fixture
builds reject private signing. For local reproduction of CI only, set
`MDC_MOBILE_CONFIG_FIXTURE` to the absolute fixture path and
`MDC_ANDROID_SIGNING_CONFIG` to a nonexistent file before running `android:debug`;
unset those overrides for every personal-device build.

The updater-specific fixture commands used by CI should set all three guards on
the same invocation so Gradle cannot discover a private signing configuration:

```sh
CI=true \
MDC_APP_ORIGIN=https://context.example.com \
MDC_MOBILE_CONFIG_FIXTURE="$PWD/apps/mobile/tests/fixtures/runtime-config.json" \
MDC_ANDROID_SIGNING_CONFIG=/tmp/mdc-no-private-signing.json \
pnpm --filter @mdc/mobile android:debug

CI=true \
MDC_MOBILE_CONFIG_FIXTURE="$PWD/apps/mobile/tests/fixtures/runtime-config.json" \
MDC_ANDROID_SIGNING_CONFIG=/tmp/mdc-no-private-signing.json \
pnpm --filter @mdc/mobile android:test

CI=true \
MDC_MOBILE_CONFIG_FIXTURE="$PWD/apps/mobile/tests/fixtures/runtime-config.json" \
MDC_ANDROID_SIGNING_CONFIG=/tmp/mdc-no-private-signing.json \
pnpm --filter @mdc/mobile android:lint
```

On a clean API 37 emulator, updater instrumentation can be run with an explicit
serial after the fixture debug build:

```sh
CI=true \
MDC_MOBILE_CONFIG_FIXTURE="$PWD/apps/mobile/tests/fixtures/runtime-config.json" \
MDC_ANDROID_SIGNING_CONFIG=/tmp/mdc-no-private-signing.json \
ANDROID_SERIAL=emulator-5580 \
apps/mobile/android/gradlew -p apps/mobile/android connectedDebugAndroidTest \
  -Pandroid.testInstrumentationRunnerArguments.class=com.multidevicecontext.mobile.UpdateSecurityTest
```

The full synthetic updater acceptance builds versions A and B with Android's
generic debug key, serves B from an isolated loopback HTTPS feed, and drives the
native manager through catalog download, verification, unknown-source refusal,
system-confirmation cancellation, retry, and successful `PackageInstaller`
replacement. It verifies the exact installed B bytes and preserved private test
data. The command intentionally uninstalls this package first and is restricted
to an API 37 emulator:

```sh
CI=true \
MDC_MOBILE_CONFIG_FIXTURE="$PWD/apps/mobile/tests/fixtures/runtime-config.json" \
MDC_ANDROID_SIGNING_CONFIG=/tmp/mdc-no-private-signing.json \
ANDROID_SERIAL=emulator-5580 \
JAVA_HOME=/absolute/path/to/jdk-21 \
ANDROID_HOME=/absolute/path/to/android-sdk \
pnpm --filter @mdc/mobile android:update-acceptance
```

The acceptance variant and its fixed loopback feed are compiled for this
guarded command. Release task graphs reject the acceptance configuration. The
test uses synthetic configuration and the generic debug key. Android CI also
smoke-tests launch, sharing, and updater instrumentation on API 36.

## Device support boundaries

The following behavior depends on real devices or external applications and is
not established by source, unit, lint, or synthetic CI checks alone:

- fresh Google login and real-account sign-out on Android;
- rotation, Back/keyboard behavior, and process recreation with drafts, queued
  content, and the authenticated session;
- Android external-share delivery and delivery to a second signed-in device;
- microphone permission, voice playback and background upload, and pinned
  shortcut behavior on the intended device or head unit;
- private-signed in-place updater handoff, unknown-source refusal,
  system-confirmation cancellation, and offline recovery on the intended
  physical phone (the generic-debug-key API 37 emulator path is covered by the
  synthetic acceptance above);
- first launch, login launch, and sharing on the intended Windows and macOS
  target machines; and
- DUDU 7 installation and behavior.

## Account lookup diagnostics

Account details use `GET /api/profile` with the Auth0 access token after the
installation-bound backend session and Firebase sign-in. Android fetches these
details in the WebView; a completed browser sign-in does not prove that this
separate request succeeded. New installations still have `own` context access.
An empty list is not evidence that contexts were deleted.

Version 0.5.7 removes the profile request's dependency on `AbortSignal.any()` and
`AbortSignal.timeout()`. Older WebViews can otherwise throw before issuing the
HTTP request, producing the same generic account-details error as a network
failure. The request retains cancellation and a bounded deadline.

Version 0.6.0 also wraps native `fetch` calls so that account and interface-update
requests use the browser's required receiver. Calling a stored native `fetch`
as an object method could throw **Illegal invocation** in Android WebView
before any HTTP request. This fix needs no OAuth, CORS or permission changes.

If lookup fails, use **Retry account details** and retain only the displayed
safe diagnostic category, HTTP status when available, and local attempt
reference. The reference identifies a client lookup attempt, not a server trace.
Do not collect or publish tokens, account fields, context contents, or raw logs.
A missing HTTP status means that no HTTP response was available; it does not by
itself identify a server error. Account lookup errors keep the workspace status
from claiming **Synced**, while existing drafts and device restrictions remain.

Physical DUDU7 confirmation requires its actual WebView version and authenticated
lookup result, then an in-place signed upgrade with draft retention and a
separate synthetic-context synchronization check. Capability regression tests
and emulator checks are not a substitute for that physical acceptance.
