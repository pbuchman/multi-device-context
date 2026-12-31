# Material 3 Expressive in native voice screens

Keep the existing AppCompat Views renderer. The Capacitor workspace uses the web components.
Android owns permission sheets, shortcut pinning, installation, notification layout and system settings.
The app owns their entry actions, copy, callbacks and return states. Do not duplicate those sheets.

## Build a screen or change a default

Start under [app/src/main](../apps/mobile/android/app/src/main/).
Use the live [launcher](../apps/mobile/android/app/src/main/res/layout/activity_voice_launcher.xml)
for independent preferences, the [recorder](../apps/mobile/android/app/src/main/res/layout/activity_voice_record.xml)
for the current operation, and its [saved pane](../apps/mobile/android/app/src/main/res/layout/voice_record_saved.xml)
for completion. Keep one ScrollView and call `fitVoiceWindow` once. It owns safe insets and system
bar contrast. Let the title, status and actions wrap. Only the single time readout shrinks to fit.
Set a heading with ViewCompat and mark changing status as a polite live region. Keep transient
graphics out of the accessibility tree.

| Need | Use |
| --- | --- |
| Heading and explanation | MdcHeading and MdcBody |
| Recording time and input level | MdcReadout around MdcDuration and the existing meter, in that order |
| Start, Stop and save, sole recovery action | MdcAction.Filled with showStopState for an active recording |
| Secondary navigation or early exit from the countdown | MdcAction.Outlined |
| Cancel recording or keep recording in the confirmation | MdcAction.Tonal |
| Notification warning and its settings action | MdcBody.Warning followed by MdcAction.Warning |
| Hands-free shortcut and pin action | SwitchCompat with MdcPreference.Pinned followed by MdcAction.Pin |
| Independent hardware preference | One labeled SwitchCompat with MdcPreference. Read back the runtime value after a failure and guard programmatic changes |
| Discard audio | Include voice_record_cancel. Bind VoiceRecordingDiscard to the active item. Edit consequences in voice_record_strings.xml in values and values-pl |

Styles and dimensions live in [voice_material.xml](../apps/mobile/android/app/src/main/res/values/voice_material.xml).
Use 24sp headings, 16sp body and action text, 20–40sp timer, 48dp minimum targets, 56dp primary action,
and 8/12/16/24dp icon, row, panel and section gaps. Preserve platform text metrics and reduced motion.
The background, surface, primary, outline and error roles have paired day/night resources in
`values{,-night}/voice_record_colors.xml`. Keep the white notification mask on the fixed green shortcut
backdrop. Change roles there and state selectors in res/color and res/drawable. A new component needs
a shared style, a working layout example, a mapping here and a VoiceMaterialTest rule with a failing
example before feature use.

## Recording emphasis

The title announces Recording. Its dot is decorative. Show the green readout only when
the runtime supplies a start time. Use bold monospace digits on the primary container,
with larger top corners and smaller corners towards the action. Keep the 8dp gap above
and 8dp vertical padding inside the readout. Together these use the same space as the
two former 12dp gaps. Stop the clock and hide the meter during saving.

Both activities use [showStopState](../apps/mobile/android/app/src/main/java/com/multidevicecontext/mobile/VoiceWindow.kt).
Only an active recording gets the red square and error container. Keep the existing
localized button label as its accessible name. Clear the active state on return to
Start or recovery. Disabled colors take precedence over active colors.

Use the tonal pair for related settings. The pinned switch and its action have
24dp outside corners, 4dp inside corners and a 2dp gap. Keep the DUDU switch
separate because its grant and availability are independent. Pair each warning
with its own settings action on the amber background. Show and hide both together.

Pressing the enabled primary action changes its pill corners to 12dp immediately.
Releasing restores the resting shape. Keyboard focus adds an inset stroke. These
states use a drawable selector without animation, translation or changes to hit bounds.
When system animation is off, the meter uses opacity alone to represent level
and saved progress steps with the seconds label. The three-second deadline,
pause on focus loss and immediate open action are unchanged.

## State and recovery

The launcher and pinned shortcut share VoiceLauncherActivity. Authorization and the DUDU
signature check decide which controls are available. Opening the panel alone never records.
On microphone denial keep the existing choice and explain recovery. Unavailable notifications
show a warning with the appropriate settings link. Return rechecks availability without restarting audio.
VoiceRecordActivity also hosts HardwareVoiceToggleActivity. Keep the existing fresh-chat and
hardware routing. While starting or saving, block repeat submission. Cancel opens one dialog.
Keep recording or Back resumes the same item. Only Discard stops without saving. Save failure
offers retry. Success opens the saved chat after three seconds or on explicit activation.
Back cancels that navigation. Hardware success opens immediately.

## Verify

Use the [Android checks](../.github/workflows/android.yml) fixture environment and a clean, disposable
checkout with JDK 21, the pinned Node and pnpm, and the Android SDK. Never sync a fixture over
an installation build. From the repository root run

```sh
pnpm install --frozen-lockfile
export CI=true MDC_APP_ORIGIN=https://context.example.com
export MDC_MOBILE_CONFIG_FIXTURE="$PWD/apps/mobile/tests/fixtures/runtime-config.json"
export MDC_ANDROID_SIGNING_CONFIG="$PWD/.local/android-ci-no-private-signing.json"
test ! -e "$MDC_ANDROID_SIGNING_CONFIG" || exit 1
pnpm --filter @mdc/mobile android:debug
pnpm --filter @mdc/mobile android:test
pnpm --filter @mdc/mobile android:lint
```

With only the dedicated test emulator attached, run

```sh
cd apps/mobile/android
./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.multidevicecontext.mobile.RecordingWindowInstrumentedTest
./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.multidevicecontext.mobile.VoiceCaptureTest
./gradlew :app:connectedDebugAndroidTest -Pandroid.testInstrumentationRunnerArguments.class=com.multidevicecontext.mobile.VoiceBackgroundSyncTest
```

VoiceMaterialTest checks style ownership, rejected inline padding, readout contents,
press and keyboard states and theme parity. RecordingWindowInstrumentedTest checks
installed activity themes, touch bounds, pressed shape, removal of Stop on access loss
and readout visibility across recreation. Run VoiceBackgroundSyncTest separately on API 37.
It restores offline work after closing the launcher. A correct first receipt requires one
upload. A mismatched receipt keeps the audio available for a byte-identical retry.
Both paths require one accepted item with the original chat, item and duration.
Verify both themes, large text, narrow landscape, keyboard and TalkBack separately. Capture only
synthetic records. A successful emulator run does not verify physical microphones or hardware shortcuts.
