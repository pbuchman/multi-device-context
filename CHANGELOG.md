# Changelog

[Published releases and assets](https://github.com/pbuchman/multi-device-context/releases)

## 0.12.0 — Compact Material 3 Expressive

- Find the active chat by its shape and edge marker. Related actions share a
  control group. Message text keeps the same space and the recording timer
  stays aligned when its digits change.
- On iPad the conversation follows the visible line while the window changes
  width. Drafts and selections stay in the current chat.
- Reload the hosted page for browser and desktop changes. Update the desktop
  app for offline recovery and the Android app for the bundled interface and
  recording controls. Keep the existing MDC Voice Toggle companion.
- Preview includes macOS arm64, Windows x64 and Android. The private iPad
  build is distributed separately.

## 0.11.1 — Attachment uploads and maintenance

- A confirmed attachment upload now finishes without an extra server request.
  After an interrupted upload, the app still checks whether the file arrived.
- Removed unused dictation and account code and consolidated update handling.
  Keep the existing MDC Voice Toggle companion.

## 0.11.0 — Material 3

- Chats, settings and access screens share the same controls, typography and
  green palette in light and dark themes.
- Reload the browser or desktop interface for the hosted changes. Update the
  desktop installer for offline recovery and the Android app for its bundled
  interface and voice recorder. Keep the existing MDC Voice Toggle companion.

## 0.10.5 — Android hands-free recording

- The DUDU APP1 button and the pinned **Start or stop a voice note** shortcut
  start a new chat when MDC is closed or no chat is open. If you leave a chat
  open while using navigation, recordings continue in that chat until you
  leave it or Android ends the MDC process.
- Update the main Android app. The existing MDC Voice Toggle companion still works.

## 0.10.4 — Native iPad sign-in pilot and desktop updater maintenance

- Includes the native iPad sign-in implementation and the operator procedure
  for a one-owner, read-only pilot. The completed private pilot was installed,
  signed in, refreshed and retired on an iPad 7. iPad sign-in remains disabled
  by default; this Preview does not include an iPad installer or iPad updates.
- The public Preview continues to distribute Mac, Windows and Android
  installers. The optional DUDU companion is unchanged.

## 0.10.3 — Optional backend error reporting

- Self-hosted operators can opt in to SentryBox error reporting for unexpected API failures using the [deployment guide](docs/operations/deployment.md#backend-error-reporting-to-sentrybox). Reporting is off by default and does not include request bodies, account identifiers, files or recordings.
- The Android, desktop and browser applications do not gain telemetry in this release. The optional DUDU companion is unchanged.

## 0.10.2 — Android recording in the foreground and background

- While a voice note is recording and MDC is on screen, the screen stays awake. Locking the phone or switching apps does not stop the recording. The ongoing Android notification shows elapsed time and lets you stop the same recording without reopening the chat.
- If Android hides recording notifications, **Settings → Hands-free recording** links to the relevant system setting. Lock-screen controls still follow your privacy settings. The optional DUDU companion is unchanged.

## 0.10.1 — DUDU voice shortcut and chat access

- On compatible DUDU head units, the optional **MDC Voice Toggle** companion lets APP1 start and stop a voice note in the selected chat. After saving, the main app immediately opens that chat.
- Devices limited to their own chats can edit chats created by the native voice recorder as soon as the server confirms ownership.

## 0.10.0 — Desktop, Android and server runtime update

- Desktop uses Electron 45.6.1. Android uses Capacitor 9 and targets Android 17. Existing Android 8 and newer devices can update in place.
- Self-hosted servers and build environments require Node.js 24.23.0 in the 24.x line. Install the new runtime and update the service interpreter before upgrading.

## 0.9.7 — Cancel a voice recording

- In a chat or the Android shortcut recorder, choose **Cancel recording**, then **Discard** to drop the current take. **Keep recording** returns to the running microphone.

## 0.9.6 — Two-hour voice notes

- Record a single voice note for up to two hours on Android, desktop and web. The recorder saves automatically at the limit.

## 0.9.5 — Recording duration and a clearer voice recorder

- The Android recorder shows a recording heading, a live level meter and a rounded Stop and save button.
- Opening the saved chat briefly highlights the recording. New voice notes show their duration before playback and retain it after sync. Older recordings without a saved duration can read it during playback.
- On compact screens the message menu contains Delete. Chat timestamps omit seconds, and voice file size is available in message details.

## 0.9.4 — Open the saved recording and show feedback in the chat

- After saving a recording from the Android launcher, the recorder shows a three-second countdown and opens the chat containing that recording. Open the chat immediately or press Back to stay out of the chat.
- Copy confirmation appears at the copied message. Pending sends and upload failures show their status in the message, with retry available when appropriate.

## 0.9.3 — Record a new note from the Android launcher

- Touch and hold the Multi Device Context app icon and choose **Record note**, or drag the shortcut to your home screen. It starts recording in a new chat. Opening it again during a recording returns to the recorder.

## 0.9.2 — AI titles for voice conversations

- Chats started with a voice note can use its completed transcript for a short AI title. Manual names take precedence. When AI titles are off or generation fails, the opening line of the transcript remains visible.

## 0.9.1 — Voice note playback and copying

- Play, pause, replay, and seek within the voice note card.
- Once a transcript is ready, use **Copy** beside the delete button to choose the transcript or recording. Desktop and Android can copy the audio file. The browser offers **Save audio file**.

## 0.9.0 — Live microphone level and inline transcripts

- See the microphone input level while recording in the browser, desktop apps,
  Android chat and Android recorder controls.
- Read the transcript below its recording. The agent CLI returns completed text
  in `items[].transcription.text`; the same item ID downloads the original audio.

## 0.8.1 — Voice note recovery

- Resume queued Android voice uploads when the app returns to the foreground or
  reconnects. Validate the account and device from the Firebase ID token after
  custom-token sign-in so background uploads proceed. An interrupted upload can
  retry, and pending voice chats stay visible below pinned chats.
- Keep text and voice sent from a new chat together when they reach the server
  at different times. When a recording starts a chat, give it the initial title
  **Voice note** and use the beginning of the first transcript once processing
  finishes. Preserve titles set by the user.
- Add padding to the audio card and show a red square in the microphone button
  while recording. Its accessible name is **Stop recording**.

## 0.8.0 — Voice notes

- Save recorded audio in the conversation, including offline. After upload, a
  separate text note shows transcription progress, then the result or error.
- Configure spelling and pronunciations per account. Android schedules saved
  recordings for background upload, and the desktop shell supports microphone
  permission for the trusted application window.

## 0.7.4 — Draft, synchronization and attachment recovery

- Preserve newer drafts during retries and keep queued chats accessible during realtime updates.
- Scope message deletion to its conversation, remove empty chats after confirmation, and recover interrupted first-message deletion.
- Release temporary Android save files, isolate unreadable incoming attachments, and review incoming desktop shares before committing sign-out.
- Accept mixed-case attachment media types, schedule ready title jobs fairly, and preserve title attempts during uploads.
- CLI downloads finish transferring before publishing the file, preserve existing files, and support retrying the same path after interruption. Update the portable CLI by copying the released `skills/multi-device-context` directory.

## 0.7.3 — Desktop sign-in recovery

- macOS and Windows clear an expired refresh credential when the sign-in
  service rejects it with HTTP 400 or 403 and `invalid_grant`. This fixes the
  retry loop that reported an expired session without opening the browser.
- An interactive sign-in continues into browser-based Google sign-in with PKCE
  in the same attempt. Background session restoration never opens the browser;
  transient failures retain the saved session.
- Recovery retains the local account owner, device identity, installation proof
  and queued shares. A late rejection cannot clear a newer sign-in generation.
- Desktop and Android package versions are 0.7.3; Android uses code 25 solely
  to align the shared Preview catalog. Android behavior is unchanged. Source
  and CI checks do not establish physical installation or update acceptance.

## 0.7.2 — Compact macOS menu bar icon

- macOS uses a compact native menu bar icon with Retina representations and
  template rendering for light and dark menu bars.
- Desktop and Android package versions are 0.7.2; Android uses code 24 to keep
  the shared Preview update catalog aligned. Android behavior is unchanged.
- Source and CI checks are separate from physical macOS appearance,
  installation and update acceptance; physical Mac validation remains pending.

## 0.7.1 — Context origin colors

- Saved-chat rows use subtle pastel backgrounds based on the original source
  device, with colors tailored to light and dark themes. Device colors are
  automatic and stable across the account; unknown origins stay neutral.
- The list keeps its compact appearance. The origin name appears when hovering
  or focusing the row's options button and in the opened context options,
  including on touch devices. There are no manual color settings.
- Desktop and Android package versions are 0.7.1; Android uses code 23 with the
  existing package and signing configuration. Account-wide pins and all prior
  update corrections remain included. Source and CI checks are
  separate from physical installation, update and radio acceptance.

## 0.7.0 — Pinned saved chats

- Pin saved chats across the account, show the most recently pinned first, and
  filter the list to pinned chats while preserving search and device access.
  A local Draft becomes pinnable after saving online.
- Agent metadata includes pin state. The portable CLI lists pins first, supports
  `list --pinned` with device filters, and explicitly sets state through `pin`
  and `unpin`. `latest` still retrieves the newest creation and all messages;
  `watch` still observes creations in chronological order.
- Desktop and Android package versions are 0.7.0; Android uses code 22 with the
  existing package and signing configuration. Earlier 0.6.x updater
  corrections remain included. Physical installation, update and radio behavior
  require separate acceptance; source and CI checks do not establish those results.

## 0.6.4 — OEM Android APK signing metadata compatibility

- Some OEM frameworks parse an update APK but omit its modern `SigningInfo`.
  The updater now requeries that same canonical file through `GET_SIGNATURES`
  only in this case. It requires unchanged package metadata and exact equality
  with the installed application's modern current signer set; missing, empty
  or different certificates still reject the update.
- Missing APK/signing metadata reports a verification error rather than a
  misleading connection error. Hash, size, package, version, private-cache and
  pre-install verification remain enforced.
- Android code 21 retains the package, signing key and local data. Existing
  affected installers need an in-place system-installer bootstrap; a real OEM
  update from the corrected version remains a separate acceptance check.

## 0.6.3 — Android update retries

- Update checks and downloads release their busy controls when they finish while
  Android is inactive, so a failed download can be retried after returning to the app.
- A download completed in the background requires a new foreground action before
  installation. Completion from an old account session cannot unlock a new session.
- Android version code is 20, preserving the existing application ID, signing
  identity and local data. This change does not establish why a download failed.

## 0.6.0 — Android account lookup and composer focus

- Account and interface-update requests preserve the browser's native `fetch`
  receiver, avoiding Android WebView's **Illegal invocation** failure before an
  HTTP request is sent.
- In the shared composer, the first primary mouse click, touch or pen contact
  on an unfocused field places the cursor at the end of the draft. Once focused,
  the field supports normal cursor movement and selection gestures.
- Desktop and Android package versions are 0.6.0; Android uses version code 17
  with the existing application ID and release signing identity.

## 0.5.9 — Device names and agent lookup

- Name the current installation in Settings, or rename a registered installation
  through passkey-confirmed access administration. Names persist on the account
  without changing device access or historical message metadata.
- Agent tools can list device names and find contexts by installation name or ID.
  `latest` retrieves the newest context created on that installation, including
  every message; ambiguous names require an explicit device ID.
- The portable MDC skill documents named-device lookup, complete conversation
  retrieval, refresh instructions and retries using stable item UUIDs.
- Android bundles the updated interface under the existing package and signing
  identity, with version code 15.

## 0.5.7 — Android account lookup compatibility

- Account lookup no longer depends on newer WebView AbortSignal static methods;
  cancellation and timeout remain enforced through AbortController.
- Account failures distinguish network, timeout, session, authorization and API
  response errors, with a safe local attempt reference and HTTP status when available.
- The workspace no longer reports **Synced** while account details are unavailable
  or still loading. Retry does not require signing out or discarding local work.
- Android retains the package and release signing identity, with version code 12.
  New installations retain their restricted device access.

## 0.5.6 — Desktop system certificate trust

- Desktop configuration, sign-in, session requests and update downloads now use Electron's Chromium network stack, including system certificate trust and proxy settings. This fixes connections intercepted by a trusted corporate CA such as Zscaler.
- The reconnect screen shows a bounded error code. A private local diagnostic records only fixed messages, connection stage, application version and time, without tokens, URLs or account details.
- Recovery retries report a failed connection accurately. TLS verification, installer checksums and redirect restrictions remain enforced.
- Windows CI verifies rejection before a synthetic CA is trusted, successful access after adding it to the system store, and continued rejection of a wrong-host certificate.
- Build tooling updates `source-map-js` and the Electron proxy dependency to remove newly reported denial-of-service vulnerabilities.
- Confirm rename and delete dialogs with Enter. Drop files into a chat, or paste files when clipboard text is empty.

## 0.5.5 — Preview updates

- GitHub Preview updates with explicit downloads, verified installers, progress,
  and retries: Windows NSIS restart, macOS DMG replacement, and Android's system
  installer with package and signing-certificate validation.
- Hosted interface build detection and a separate **Reload to update** action
  that preserves local drafts and waits for pending local work.
- Public README showcase using only synthetic data, direct platform downloads,
  and isolated pull-request builds without publication or signing credentials.
- Complete update catalogs are promoted only after release assets and required
  checks for their exact source revision have been verified.
- Clicking an image opens an in-app enlarged preview; right-click and
  Control-click expose a direct **Copy image** action, with non-PNG formats
  decoded to PNG for reliable clipboard support.
- AI titles can inspect supported first images up to 5 MiB, use the language of
  meaningful visible text, and default to English when the language is unclear.

## 0.5.4 — interface polish (2026-10-05)

- Empty new-chat drafts stay out of the chat list until they contain content or
  receive a name.
- Every message has a direct, confirmed delete action; deleting the final
  message also permanently deletes its empty context.
- Desktop account details load the verified Google profile image in memory, with
  a bounded image fetch and the existing initial fallback.
- Search has one aligned clear control and a field-level focus state; refresh and
  chat action controls share the same alignment.
- Theme and checkbox controls use compact desktop sizing while keeping usable
  interaction targets.

## 0.5.3 — account and deletion recovery (2026-10-05)

- Desktop 0.5.3 uses verified sign-in profile claims in memory, avoiding an
  unnecessary dependency on a second Auth0 lookup for account details.
- Account lookup now supports bounded recovery and an explicit retry in Settings;
  provider failures expose a diagnostic category without personal data or tokens.
- Pending deletion shows “Deleting…”; retry warnings appear only after a failed
  attempt, and disappear after confirmation.

- Desktop 0.5.2: native File menu and macOS/Windows shortcuts for new chat,
  confirmed deletion, reload and quit, with local-save checks before leaving.
- Clear refresh arrows, visible progress throughout access checks and fetching,
  and explicit completion or failure feedback.

- Guarded transitive dependency patches for deeply nested brace patterns and
  shared-cache stale response handling, with exploit regression tests.

- Account name and email across desktop, Android and browser, with a separate
  authenticated profile endpoint and non-blocking fallback.
- Compact 32 px chat rows for mouse and trackpad, retaining 48 px touch targets.
- Keyboard-accessible sidebar resizing with a saved width for each local account.
- Chat context menus with rename, copy link and confirmed deletion, without
  switching conversations or replacing drafts.

## 0.5.0 — device access (2026-10-02)

- Per-installation context access with passkey-confirmed grants and revocation.
- Desktop and Android installation-session exchange for the hosted authorization
  policy.
- Authenticated attachment streaming and installation-aware Firebase rules.
- Existing-phone identity migration tooling and current operating guidance.

## 0.4.2 — Android and compact chat (2026-10-02)

- Private Android support with bundled Capacitor assets, system sharing, durable
  native intake, secure authentication storage, and signed local APK builds.
- Compact chat navigation and responsive controls for narrow windows and phones.
- Dependency updates plus expanded quality, native-installer, and Android CI
  maintenance.

## 0.3.0 — review remediation (2026-10-01)

- Memory-only synchronized history with migration of existing persistent caches.
- Transactional drafts, preserved concurrent edits and durable ID-only deletion retries.
- Cancellation of queued items and repair of the first-item readiness state.
- Bounded anonymous/API-key work, owner limits and background readiness checks.
- Stable attachment previews, preflight batch limits and bounded existence queries.
- Account-scoped AI title preferences and in-product data-processing disclosure.
- Production source-map denial, full PR/main CI and dependency/security checks.
- Isolated desktop packaging, patched dependencies and MIT license.

## 0.2.0 — 2026-09-30

Automatic context titles, permanent deletion, context URLs, new-context default,
remote context selection and the owner-scoped agent API/portable CLI.

## 0.1.0 — 2026-09-30

Initial private sharing UI and Windows/macOS tray applications.
