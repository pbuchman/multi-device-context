# Application updates

Multi Device Context distributes installers through GitHub Releases and checks
a public update catalog on GitHub Pages. Applications need no GitHub token.
The channel is **Preview**. Stable releases are separate and are not selected
automatically. Install the first version containing the updater manually.

Native applications check at startup and every six hours while running. Android
also checks after returning to the foreground when that interval has elapsed.
Use **Check for updates** in Settings, or in the desktop application menu, to
check immediately. Checking does not download an installer. An available update
shows its version and size; downloading starts when you choose it. Progress and
retry errors belong to the update panel, independently of chat synchronization.

On Android, an update check or download that finishes in the background releases
its busy controls. A download completed while the app is inactive waits for a
new update action in the foreground before installation. Replacing the account
session cancels the old operation's authority to install or release the new
session's busy controls.

| Platform | What happens after downloading and verification |
| --- | --- |
| macOS Apple Silicon | The verified DMG opens. Quit the application, replace it in Applications, and reopen it. The app remains ad-hoc signed and not notarized; normal Gatekeeper restrictions still apply. |
| Windows x64 | **Update and restart** saves local work, runs the existing per-user NSIS installer, and restarts the application. Merely quitting the application does not install a downloaded update. The installer remains unsigned. |
| Android | Android requests permission to install unknown apps if needed, then displays its installation confirmation. You can decline or cancel. The APK must have the same package identity and signing certificate and a higher version code. |
| Browser and hosted desktop interface | **Reload to update** saves local drafts and waits for pending local work before reloading the interface. Its build identifier is separate from the native application version. |

Android contains its interface inside the APK. Updating the hosted website does
not update that interface. Desktop uses the hosted interface and a separately
installed native shell. A feature that needs new native permissions also needs
a compatible desktop installer. The v0.8.0 and later installers support
[voice recording](voice-notes.md).
No update requires deleting application data, clearing the keychain, removing
quarantine attributes, or disabling operating-system protections.

On macOS, replacing an ad-hoc signed build may also require approving the app's
Keychain access again. Follow the [macOS installation instructions](installation.md#macos)
to reopen the existing encrypted local data.

Preview v0.7.4 preserves newer drafts when retrying, keeps pending chats visible,
and removes an empty chat when its last message is deleted. Android code 26
cleans up temporary file exports and continues past unreadable incoming files.
On desktop, a clipboard share received during sign-out confirmation prompts a
fresh review. See the [v0.7.4 release notes](https://github.com/pbuchman/multi-device-context/releases/tag/v0.7.4).

Version 0.7.3 fixes desktop sign-in recovery when the service rejects an expired
refresh credential with HTTP 400 or 403 and `invalid_grant`. Interactive sign-in
continues into browser-based Google sign-in with PKCE in the same attempt;
background restoration opens no browser. Transient errors retain the session.
Recovery preserves the local account owner, device identity, installation proof
and queued shares, and a late rejection cannot clear a newer sign-in generation.
Android receives aligned version metadata only (0.7.3/code 25), with no behavior
change. Physical installation and update acceptance require separate results.

Version 0.7.2 added a compact native macOS menu bar icon with Retina
representations and template rendering for light and dark menu bars. Android
receives a version bump to keep the shared Preview update catalog aligned;
its behavior is unchanged. Physical Mac appearance, installation and update
acceptance remain pending.

Version 0.7.1 added subtle pastel saved-chat row backgrounds based on the original
source device. Colors are automatic, stable across the account and tailored to
light and dark themes; unknown origins stay neutral. The origin name appears
when hovering or focusing the row's options button and in the opened context
options, including on touch devices. No extra labels are shown at rest and there
are no manual color settings. Account-wide pins from 0.7.0 remain included.
Source and CI checks do not establish successful installation or updates on
physical devices; record those results separately.

## Trust and validation

The native layer chooses the update source and installer. The renderer cannot
provide an arbitrary download address or installation command. The catalog pins
the release version, source commit, platform, architecture, minimum system
version, installer name, size, and SHA-256/SHA-512 digests. Downloads are bounded
and must match the selected artifact before installation. An invalid catalog,
wrong platform, older version, interrupted transfer, or digest mismatch leaves
the application usable and does not install the file.

The feed and downloads rely on HTTPS and control of the GitHub repository.
Checksums detect mismatched or corrupted files; they are not an independent
publisher signature. Keep repository administration and publication permissions
restricted. Android additionally checks its existing signing certificate.

Some OEM frameworks parse an APK but omit its modern `SigningInfo`. Version
0.6.4 requeries the same canonical archive with `GET_SIGNATURES` only in that
case, requires identical package metadata, and compares the complete nonempty
certificate set with the installed application's modern current signers. Missing
or different certificates reject the update; signing history does not substitute
for current signers. Missing signing metadata reports a verification error.

An older affected installation still uses its old updater. Download the official
APK and open it in Android's system installer to update in place, preserving app
data. This bootstrap does not establish a successful update through the corrected
updater. Verify that path from 0.6.4 to a later approved release separately on the
affected physical device.

## Preparing a release

Use one reviewed commit on `main`, with successful **Quality**, **Native
installers**, and **Android checks** runs for that exact commit. If a workflow's
path filters did not start it, dispatch it on `main` and verify its `head_sha`.
Do not substitute a successful PR merge-ref run for a check of the released
commit. Keep the native workflow's hosted-interface check enabled for release.

Build the macOS DMG and Windows EXE from the native workflow. Build the release
APK from the same clean revision using the private configuration and existing
signing key described in the [Android guide](android.md). Never expose that key
to a pull request, public log, artifact, or release. Fork PRs build against
synthetic configuration and cannot publish installers or update metadata.

Keep the final installers together outside the repository, preserving these
names (replace `VERSION` and `CODE`):

```text
Multi-Device-Context-VERSION-mac-arm64.dmg
Multi-Device-Context-VERSION-win-x64.exe
Multi-Device-Context-VERSION-android-vCODE-release.apk
```

For 0.10.2, build both Android packages using the [DUDU build option](android.md#dudu-app1-package-mapping).
Include `MDC-Voice-Toggle-1.1.0-android-v2-release.apk` in the release assets and
the SHA-256 sums. Users install this optional companion manually. The update
catalog continues to track the three main installers.

After testing the exact bytes, generate the catalog:

```sh
node scripts/updates/catalog.mjs /absolute/release-directory VERSION FULL_COMMIT_SHA CODE
```

The generator requires all three platforms. It writes `update-catalog.json`
with hashes of the actual files. Preserve SHA-256 sums and a release report
identifying the source commit, CI runs, signing status, and device tests. Inspect
unpacked packages, screenshots, logs, manifests, and release text for secrets or
private content before uploading. Do not rebuild after artifact acceptance.

Create a draft release tagged `vVERSION` at the reviewed commit. Upload the
three installers, catalog, sums, and concise installation/release information.
Compare deployed and candidate inputs before following the
[deployment procedure](operations/deployment.md) and
[deployment skill](../.agents/skills/mdc-deployment/SKILL.md). Deploy a changed
server before the hosted interface; when server inputs are identical, record
the server as unchanged and skip reinstallation and restart unless static asset
registration requires one. Verify public `uiBuild` and served asset hashes
against the exact candidate, readiness, and older client compatibility.
Publish the complete release as a **prerelease** only after its additional
acceptance gates below pass.

For 0.11.0, use Android code 45 with the existing signing key. Test the exact
APK over the published 0.10.5/code 44 on a disposable device and verify that
queued work survives. Check the recorder and the bundled interface in both
themes. The DUDU companion stays at 1.1.0/code 2. Exercise both exact desktop candidates
in the isolated native A to B workflow and check offline recovery separately
from the hosted interface. Keep the [iPad development install](ipad-development-install.md)
private and out of the public update catalog.

For 0.10.5, use Android code 44 and verify an in-place upgrade from the
official 0.10.4/code 43 APK with the same signer and queued work preserved.
Verify the macOS and Windows installers against 0.10.4. Keep the existing
MDC Voice Toggle 1.1.0/code 2 installed. The [hands-free recording change](android.md#use-a-steering-wheel-button)
ships in the main APK and requires no companion update.

For 0.10.4, use Android code 43 only if the previous published and intended
installed codes are lower; keep the application ID and existing signer.
Verify an in-place upgrade from the official 0.10.3/code 42 APK with queued
work preserved, and separately verify each desktop candidate against the
previous 0.10.3 Preview installer. The optional DUDU companion is unchanged.
The private Xcode development-signed iPad pilot is not a public release asset
or catalog entry; keep its app, signing profile and private evidence out of
GitHub. The iPad source and operator procedures are included, but iPad sign-in
is not generally available.

For 0.10.3, the release APK uses code 42. Verify an in-place upgrade from the
official 0.10.2/code 41 APK, the same package identity and signer, and retained
queued work. Use the existing signing procedure, not a new identity. Verify
the macOS and Windows candidates against the previous published installers.
The optional DUDU companion is unchanged; 0.10.3 does not ship a new companion
or add telemetry to any client.

The 0.10.3 hosted rollout also requires a working backend integration, not
just passing CI and a Preview draft. Follow the
[SentryBox deployment gate](operations/deployment.md#backend-error-reporting-to-sentrybox).
Require both checks before publishing the public Preview or promoting the
update feed. A private draft can be prepared while these checks are pending:

1. Run the exact release-candidate backend sender in a disposable, approved
   test process. Send a controlled synthetic event with a dedicated staging
   key to the approved deployed ingest service. Match the exact event ID and
   the sanitized download in the private operator interface.
2. Separately verify the live MDC revision and readiness, the enabled intended
   reporting configuration in its protected runtime package, and the approved
   mixed profile without disturbing unrelated projects or destinations.
   Record only redacted status and revision evidence. The staging sender does
   not prove that the live service loaded its protected configuration.

Do not switch the live MDC process to a staging key or induce a failure in a
production user workflow. An isolated fixture, healthy endpoint, draft or SDK
flush alone does not establish that the deployed integration is active.
Both integration checks and the exact installer acceptance must pass before
either publication or feed promotion.

For the 0.10.2 candidate, verify that Android code 41 updates the official
0.10.1/code 40 and earlier locally signed DUDU APKs (codes 38 and 39) in place.
Check that queued work survives. Verify that the optional companion uses the
same certificate and test APP1 on the intended head unit. Record the
certificate digest and verify the exact APK bytes before publication. Verify
the upgrade from the previous desktop installers.

The 0.7.4 release used Android code 26 after 0.7.3/code 25. Earlier compatible
signed codes 15–23 were also eligible for in-place updates. Affected 0.6.3
installations bootstrap through Android's system installer. The corrected
updater test for 0.7.4/code 26 starts on 0.6.4 and uses **Settings → Check
for updates → Download and install**. Record any outstanding physical result separately
from emulator and CI results.

Report physical device tests separately from runner-based checks. If a real Mac,
Windows computer, or Android device was unavailable, say that its physical
installation/update scenario is unverified. CI success is not evidence of a
physical device test. The initial updater release cannot update a pre-updater
application automatically.

## Promoting the public update catalog

GitHub Pages must use **GitHub Actions** as its build source. The repository and
release downloads must be publicly accessible before promotion. The fixed feed
is [Preview metadata](https://pbuchman.github.io/multi-device-context/updates/preview.json).
Self-hosted forks must deliberately configure their own trusted native update
source and publication pipeline; changing a renderer URL is insufficient.

Promote the release only after its assets have been published:

```sh
gh workflow run update-feed.yml --repo pbuchman/multi-device-context --ref main -f tag=vVERSION
```

The workflow verifies the tag and source commit, the latest successful required
main runs, every catalog asset, and anonymous downloads with both digests. Only
then does it deploy the complete Pages catalog and Windows metadata together.
A missing asset, private download, draft release, failed/newer unfinished check,
or digest mismatch prevents promotion. This workflow is separate from builds
and does not grant pull requests publication permissions.

Check the workflow result in [Actions](https://github.com/pbuchman/multi-device-context/actions/workflows/update-feed.yml),
read the public catalog without credentials, and test an application against it.
For an A → B installation test, use isolated test configuration and test user
data; do not repoint production users to a test release.

## Withdrawal and recovery

Withdraw a faulty version from the catalog before offering further updates.
Promoting a previously verified, still-published Preview release restores its
complete catalog; clients that are already newer will not downgrade. A corrected
release must use a higher version and Android version code, with the same
signing identity and compatible local data. Never reuse a released version for
different installer bytes.

If no safe catalog exists, unpublish Pages until a replacement is ready.
Applications continue working and report an update-check error. Withdrawing a
catalog does not revoke an installer already downloaded to a device or undo an
installation already completed. Keep the server and hosted interface compatible
with installed clients; follow the deployment guide's rollback restrictions and
never restore deleted user content as part of a rollback.
