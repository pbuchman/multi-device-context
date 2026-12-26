# Install MDC on your own iPad from Xcode

This is temporary Apple development signing for the owner’s iPad. It is not a
public release, a downloadable IPA, TestFlight, or an iPad update feed. Apple’s
[Personal Team rules](https://developer.apple.com/help/account/basics/about-your-developer-account/)
limit free provisioning profiles to seven days. Re-sign/reinstall from Xcode
when necessary; don’t remove the old app just to refresh it. Continuity of the
signer, bundle ID and existing app data still needs physical verification.

## Prepare a known device build

1. Use a disposable working copy of the exact reviewed source commit. Follow
   [project checks](../AGENTS.md); use the pinned Node and pnpm, frozen install,
   and Xcode 27.2 for this target. Record the exact source SHA separately from
   the iPad marketing version and build number.
2. Run `pnpm --filter @mdc/mobile ios:sync --release` with the Android fixture
   variable unset. This builds the bundled renderer only and rejects fixture
   configuration. Follow [native authentication](operations/ipad-native-auth.md)
   to bind an approved installation separately. The unconfigured build can
   test launch but cannot sign in.
3. Pick the version present in `apps/mobile/package.json`, with three numeric
   components. Assign an iPad-only integer build number (1–9999) greater than
   the last build actually issued for this bundle and signer, retaining the
   previous record; use zero as the previous number only for a proven first
   build. The checked-in Xcode `1.0 / 1` defaults are not release metadata.
   Example for that source version and an illustrative prior build 42:

   ```sh
   node apps/mobile/scripts/ios-device-metadata.mjs \
     --version "$(node -p "require('./apps/mobile/package.json').version")" --build 43 --previous-build 42
   ```

   Apply the two reported Xcode settings to the App target for the chosen device
   configuration: either in the disposable Xcode project before pressing Run,
   or as explicit `MARKETING_VERSION=...` and `CURRENT_PROJECT_VERSION=...`
   overrides to an approved device build. Do not edit the canonical project
   just to persist personal signing or one local build number. For release
   behavior, use the Release configuration; do not report a Debug-only smoke
   as a Release verification.
4. Check the **built** device application's Info.plist, not the source template:

   ```sh
   node apps/mobile/scripts/ios-device-metadata.mjs \
     --version "$(node -p "require('./apps/mobile/package.json').version")" --build 43 --previous-build 42 \
     --device-os 18.5 --app-info "$DEVICE_APP/Info.plist"
   ```

   This verifies the bundle ID, version, build, physical iPad platform/family
   and declared minimum OS against the intended iPad. It does not verify the
   executable, signing identity, provisioning, compiled source, actual app
   install, or backend. Separately verify ARM64 Mach-O device code, the signature,
   and the intended team/provisioning in Xcode. Keep team details, profiles,
   device IDs, and logs in the private operator workspace, not Git or the release.

## Install on the owner's physical iPad

1. Open the App project in Xcode. The owner signs into their own Apple Account
   if needed and selects their **Personal Team** in Signing & Capabilities.
   Use the existing bundle ID for this app. If Xcode cannot register it or the
   signer would differ from an existing installed app, stop and investigate.
   Do not silently change the bundle ID or overwrite/delete an existing app.
2. The owner connects and trusts the iPad. Expect a data cable for initial
   pairing unless Device Hub already shows this iPad available over the
   network. Follow Apple’s
   [Developer Mode instructions](https://developer.apple.com/documentation/xcode/enabling-developer-mode-on-a-device/)
   on the iPad, including any required restart and confirmation. No passwords,
   device identifiers, or passcodes in chat or Git.
3. Select the physical iPad, not a simulator, and run from Xcode. Record the
   installed version and build, launch it on the iPad and then reopen it. An
   unconfigured build cannot establish sign-in.
   Real acceptance requires the approved provider/backend configuration, the
   owner’s system-browser login, correct device/owner access and the intended
   feature acceptance on iPadOS 18.5. Verify an in-place update with the same
   signer/bundle ID and existing data intact before treating it as repeatable.
4. For rollback, halt distribution/testing and build a corrected higher-numbered
   compatible candidate. Do not clear Keychain, contexts, drafts or install
   state to make verification pass.

GitHub Preview remains the existing desktop/Android release channel. A local
developer install neither creates nor authorizes a GitHub release or a change
to its installer catalog.

## Repeat an in-place installation from this Mac

The [reinstall skill](../.agents/skills/mdc-ipad-reinstall/SKILL.md) runs only on
request. Install a reviewed copy in the user's global skills directory. Run it
with the repository-pinned Node and pnpm on a Mac with the same Personal Team
and an existing trusted installation. It will refuse a different device, signer,
bundle or unrecognized metadata. Never delete an installation to resolve a failure.

The owner-private directory under Application Support contains an installation
record, the approved native Firebase options and an Xcode package cache. Do not
copy this state between accounts. Seed the record only from independently
verified team, device, approved native auth and Firebase binding, source SHA,
issued build counter and an observed matching signed install. The private
record is intentionally absent from the source distribution.

The [selection script](../.agents/skills/mdc-ipad-reinstall/scripts/reinstall.py)
checks up to 30 first-parent commits on `origin/main` for a newer candidate
with successful **push** runs of Quality, Android checks and iPad checks.
It also requires the workspace API. A main commit that skipped Android can
pass the PR checks and still be ineligible for automatic selection.
Without a compatible candidate it rebuilds the previous accepted revision
or stops if none is recorded. A legacy candidate stays read-only. An upgrade
requires a higher build number. The actual profile expiry may stay unchanged.
A still-pending installation must pass verification before another revision
is tried. If that profile expires, renew its exact source and preserve the
original checks. Diagnostics report counts and readiness, never message bodies.

## Work with drafts and files

Follow [workspace activation](operations/ipad-workspace.md) to enable the full
client separately. A verified native session is required before offline data
can be displayed. The online view pages through older chats and messages. Search filters
the currently loaded page. Only recent projections are cached offline. Drafts and
the outbox are separated by account, device and access mode. Finish queued
work before a planned mode change. Returning to the original mode restores
its local partition. Uploads already started can finish during the system's
limited background execution window. Interrupted transfers retry on resume.
The native Files, Photos, drop and image paste actions require confirmation.
The inspected Personal Team app profile has no App Groups entitlement.
The app does not ship a receiving Share extension. The app profile alone
does not establish the team's eligibility for a separate extension profile.

## Record and review on iPad

Stopping a recording opens a local review. Play uses the protected recording
directly. Send enqueues it, including offline. Discard before sending removes
the take. After a restart only recoverable, fully decodable AAC recordings
from the same account, installation and access policy are offered. A damaged
or unfinalized container may be lost. Once a recording is queued, deletion
from its message menu is unavailable until synchronization completes.

## Verify the workspace on a device

Use synthetic chats and files on authorized test installations. Record the
source SHA, app version, build, model and OS separately from CI evidence.

| Task | Expected result |
| --- | --- |
| Open **Settings → iPad diagnostics** after login and relaunch | The same installation returns. Check editing status and pending counts. Keep identifiers private. |
| Check access before and after a passkey-confirmed grant | An own-only installation cannot see another device's chat. Declining a grant leaves the scope unchanged. Switching accounts exposes no prior drafts. |
| Send a marker and a file with known digest, then reply from a peer | One message per send, identical downloaded bytes and a reply in the same context. Repeat after reconnect and relaunch with a queued send. |
| Rotate the iPad, use touch and a keyboard, cancel an import and reopen a draft | Controls remain reachable, Cancel sends nothing and the draft survives. |
| Record a recognizable synthetic sound, stop, play and send | Check audible playback, a single upload and a transcript if enabled. Check denied microphone access and interruption separately. Do not infer locked-screen continuity from foreground capture. |
| Upgrade in place with a saved draft | Preserve the installation, draft and queued work under the same identity and access policy. |
