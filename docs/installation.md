# Installing Multi Device Context

## Choose your installer

| Platform | Preview installer | Requirements |
| --- | --- | --- |
| Windows | `Multi-Device-Context-VERSION-win-x64.exe` | Windows 10+ x64 |
| macOS | `Multi-Device-Context-VERSION-mac-arm64.dmg` | Apple Silicon, macOS 13+ |

Download the installer and `SHA256SUMS` from the same versioned
[Preview release](https://github.com/pbuchman/multi-device-context/releases).
Check an installer copied between computers against that checksum. See the
[Android guide](android.md) for the APK. The [private iPad installation](ipad-development-install.md)
uses Xcode and has no Preview installer.

The Windows installer has no code-signing identity. The macOS application has an
ad-hoc signature required for its Apple Silicon package; it is not Developer ID
signed or notarized. These are Preview builds. Neither platform should be
presented as having a verified publisher.

## Windows

Open the `.exe` installer and follow its per-user installation wizard. Launch
**Multi Device Context** from the Start menu. If Windows presents a reputation
warning, review the exact file and source before choosing the available per-app
exception. Organization policy or Smart App Control can prevent unsigned apps;
record that as a blocked installation instead of disabling system protections.

The app starts at login by default and stays in the system tray when its window
is closed. Its startup setting reports the operating system's effective setting;
Task Manager may disable an otherwise registered startup entry.

## macOS

Open the `.dmg`, drag **Multi Device Context** into **Applications**, then eject
the disk image. Open the installed app from Applications. Do not run it from the
disk image if you want a stable login item and update location.

macOS may block the first launch because the app is not notarized. After trying
to open this specific app, use **System Settings → Privacy & Security → Open
Anyway**, then confirm the application name. This is Apple's documented per-app
exception; a device-management policy can disallow it. See
[Apple's instructions](https://support.apple.com/102445).

After replacing an ad-hoc signed build, macOS may ask again to let **Multi Device
Context** access its **Safe Storage** item in Keychain. Approve that application's
request and enter your Mac login password if macOS asks for it. The existing
encrypted local data needs this access to open. [Electron documents this
permission prompt](https://www.electronjs.org/docs/latest/api/safe-storage) for
builds without a consistent signing identity.

The app remains in the menu bar when the window closes. Check **Launch at login**
in the app's tray menu or settings, then verify the app starts after a real
logout/login cycle.

## Sign in and share

1. Choose **Continue with Google** and use the same Google account on each
   device. Allow the system browser to return to the installed app when prompted.
2. Grant each installation the access it needs. New installations start with
   their own chats. See [Device access](#device-access) to share across devices.
3. Open or create a context. Paste text, a link, code, a screenshot or copied files.
   Ordinary text paste edits the draft. Use **Send**, or Enter in desktop text
   mode, to share. Desktop code mode and Android use Enter for a new line;
   Ctrl/Cmd+Enter sends in either mode. Pasted files show a confirmation with
   their captured target chat. Press Enter in the confirmation to send, or Escape
   to cancel. You can also drag files into the chat to review and confirm them
   the same way; your typed draft stays unchanged. **Paste and send** sends the current clipboard
   immediately while preserving your typed draft.
4. On another active installation with access, a new incoming chat can open
   automatically. Your draft stays in its chat. Choose **Copy** or **Save to
   this device** to take an item out of the app.

**Share clipboard** in the tray captures the clipboard at that moment and queues
it into a new context. The app does not monitor every clipboard change. Closing
its window keeps it running; **Quit** ends it.

See [voice notes](voice-notes.md) to record audio, play it back and copy
a transcript when transcription is enabled.

Text is limited to 262,144 UTF-8 bytes. Each file may be up to 100 MiB; a native
clipboard capture may contain at most 32 files totaling 100 MiB. Local queued
clipboard captures have a 256 MiB total limit. Folders, network file locations,
links to local files, empty files and unsupported application-specific clipboard
formats produce an explanation. Rich content with a plain-text representation is
shared as text. Files retain their original bytes.

The shared message field places the cursor at the end of the draft on the first
primary mouse click, touch or pen contact while it is unfocused. Once the field
has focus, later gestures move the cursor and select text normally. Clicking
elsewhere and returning to the field places the cursor at the end again.

Below 840 CSS pixels, **Open chats menu** reveals the searchable chat list,
**New chat**, refresh, and Settings. Wider windows keep that same sidebar open.
An empty new chat stays out of the list until it has content or a name. Search
shows a single clear control only while a query is present. On compact screens, open the message options to find **Delete message…**.
Deleting the last message also deletes its empty context after confirmation.
Click an image message to open a full-window preview inside the application.
Right-click or Control-click the thumbnail or enlarged image and choose **Copy
image**. PNG images keep their bytes; other browser-renderable image formats are
decoded to PNG for consistent clipboard support. Saving still preserves the
original file.
With a mouse or trackpad, chat rows are 32 px high; touch devices retain 48 px
hit targets. In wide windows, drag the separator beside the sidebar to resize it
between 220 and 480 px. The main panel keeps at least 360 px. Focus the separator
and use Left/Right arrows for 10 px steps or Home/End for its limits; double-click
it to restore 274 px. The preferred width is saved locally for each account.
Narrowing the window does not replace that preference.

The sidebar footer shows your account name and email. Open Settings to see the
full values. If the identity provider is unavailable, sharing remains usable and
the account area displays **Signed in / Account details unavailable**. Profile
details are kept only for the current session. The desktop uses the signed
profile already verified during sign-in and loads a bounded Google profile image
without saving it to the account store. The browser uses its Auth0 SDK profile,
and the server lookup is a fallback. Temporary lookup failures retry in the
background; **Settings → Retry account details** retries without signing out.
The settings panel explains a failed lookup while chats remain usable.

Right-click a chat, Control-click on macOS, or focus it and press Shift+F10 or the
Menu key to open its menu. The row's **…** button opens the same desktop menu:
**Rename chat**, **Pin chat** or **Unpin chat**, **Copy link**, and **Delete chat…**.
Opening the menu leaves the
current conversation and its draft unchanged. Unsent local chats have no copyable
link. Use arrow keys and Enter to choose an action, or Escape to close the menu.
Phones retain the chat options sheet.

Pin a saved chat while online to move it to the top of the list across devices
that can access it. Local drafts become pinnable after they sync. Saved chat row
colors identify the original device. Hover or focus the row’s options button,
or open **Chat options**, to see the device name.

Both refresh controls update chats, messages, and deletions. Circular arrows and
**Refreshing…** show the operation in progress, including the access check. A
manual refresh finishes with **Refresh complete**, or an error explaining why it
failed. Pending sends and offline status remain visible independently. Message
**Copy** and **Message options** remain reachable without hovering.

## Desktop keyboard shortcuts

These commands are in the native desktop application menu.

| Action | macOS | Windows |
| --- | --- | --- |
| New chat | Cmd+N | Ctrl+N |
| Reload interface | Cmd+R | Ctrl+R or F5 |
| Delete current chat, with confirmation | Cmd+Shift+Backspace | Ctrl+Shift+Backspace |
| Check for updates | File → Check for updates… | File → Check for updates… |
| Quit application | Cmd+Q | Ctrl+Q |

New chat preserves the previous chat's draft. Delete opens the existing
confirmation dialog. Normal text-editing deletion shortcuts remain unchanged.
Reload and Quit wait for local draft and pending-send writes; if a local save
fails, the app stays open and displays the error. They do not wait for queued
uploads to finish over the network. Closing the window (including Alt+F4 on
Windows) keeps the app running in its tray/menu bar; use Quit to exit.

## Context links, names and agents

Use **New chat** to start a fresh context. Unsent drafts remain accessible in the
sidebar. Open an existing chat from its copied HTTPS link. In the browser, use
**Chat options → Open in app** to open the chat in the installed desktop app.
Sign-in preserves the target and your installation still needs access to the chat.

Every context starts with a fallback name. AI-generated names require the
account-level **Settings → AI context titles** setting and are not requested when
that setting is disabled. Read [what the model receives](privacy.md#optional-ai-titles)
before enabling it.
Rename a context from its menu to choose your own title. Use **Chat options → Delete chat** to delete it
permanently after confirmation; there is no trash or restore. **Deleting…** means
the operation is waiting for confirmation. A failed attempt shows **Deletion
needs retry** and a retry warning; a pending request by itself is not an error.

For agent access, open **Settings → Manage device access…** and find
**Agent access** on the browser page. Your passkey confirms key creation and
revocation. The [agent API and portable skill guide](agent-api.md) explains how
to store the key, watch for new contexts, and return results.

## Device access

A new installation can create chats and read the full conversation in those
chats, including replies sent from other devices. To open chats created elsewhere:

1. On the installation you want to grant access to, open **Settings → Manage
   device access…**. The browser opens the **Device access** page for that device.
2. Sign in with the same Google account if prompted. Choose **Create passkey**
   if this is your first time administering access.
3. Under **Your devices**, select **Allow all contexts** for that device. Confirm
   with your passkey, then return to the app and choose **Refresh**.

Choose **Limit to own contexts** to restrict an installation again. Sync or
save any work in other devices’ chats before confirming. The app
clears pending local work for other devices’ chats when it receives the change.
Saved chats remain available to installations with access. If the hosted workspace
requires account approval, downloading an installer leaves that requirement in place.

## Connection, updates and removal

If the hosted interface cannot load, the installed app shows a reconnect screen.
Already captured native shares remain encrypted on the computer. Open the app
and choose **Try again** when the connection returns. Pending web shares use the
account's local outbox and retry when the connection returns. Sign-out explains
pending local data before it is discarded.

If the app requests the one-time local history migration, reconnect and close
older app tabs. The migration preserves your drafts and outbox. Synchronized
history is held in memory and needs a connection after an app restart.

### Troubleshoot a desktop connection

Version 0.5.6 uses the operating system's trusted certificates and Chromium's
proxy handling for native requests, including configuration, sign-in and updates.
If 0.5.5 shows the reconnect screen on a corporate network while the workspace
opens in a browser, install the current EXE manually. Its old update check may
fail for the same reason. Keep the existing application data.

The reconnect screen shows a short connection code when the desktop can identify
the failure. `UNABLE_TO_GET_ISSUER_CERT_LOCALLY` or an `ERR_CERT_*` code means the
secure connection certificate could not be verified. On an organization-managed
computer, confirm with IT that the organization's TLS inspection certificate is
installed in the operating system trust store and that Multi Device Context is
allowed to use the network. Do not disable certificate verification or bypass
device policy. `ENOTFOUND`, `EAI_AGAIN`, or `ERR_NAME_NOT_RESOLVED` points to DNS;
check that the computer can resolve the workspace address on its current network.
Timeout, refused, unreachable, and offline codes usually warrant checking the
connection, VPN, proxy, or firewall before choosing **Try again**.

`HTTP_ERROR` includes only the response status. Retry a temporary 5xx response;
for a persistent response, record the status, app version, and connection code.
`CONFIGURATION_INVALID` or `ORIGIN_MISMATCH` indicates that the installed build
does not match the configured workspace; install the current release supplied for
that workspace. The latest diagnostic is stored in `private/connection-diagnostic.json`
inside the app's user-data directory (`%APPDATA%/Multi Device Context` on Windows,
`~/Library/Application Support/Multi Device Context` on macOS). It keeps only the latest stage, fixed
message, code, time, app version, and optional HTTP status. It does not store the
failed URL, tokens, paths, or raw error text. Share those bounded fields when
asking for help, never credentials or diagnostic credential objects.

If sign-in does not return from the browser, reopen the installed app and retry.
If the callback handler is missing, reinstall the current release. If the app
reports unavailable secure encryption, unlock the system keychain and restart.
Never paste Google codes, access tokens, service-account files or diagnostic
credential objects into an issue or chat.

An expired refresh credential rejected with HTTP 400 or 403 and `invalid_grant`
requires a new browser sign-in. Background recovery does not open the browser.
Choose **Continue with Google**. A transient failure leaves the stored session
available for retry. Keep the existing installation and queued shares. See the
[desktop session tests](../apps/desktop/src/auth.test.ts).

### Update the desktop app

The desktop app checks the fixed Preview release catalog when it starts and every
six hours while it is running. **File → Check for updates…** checks immediately.
Checks do not download or install anything. Availability, download progress and
the result appear in the app's update banner and Settings. The updater does not
send a GitHub token or other account credential with its public catalog and
release downloads.

On Windows, choose **Update and restart**. The app downloads and verifies the
installer, then waits for local draft and pending-send writes,
then runs the verified per-user NSIS update in the existing installation location.
Closing the window or using ordinary Quit never installs a downloaded update.
The protected login, startup preference and retained application data stay in
place. If the update is cancelled or fails verification, the installed version
continues to run and can be retried. If Windows refuses to start the verified
installer, the app stays open, reports the failure and keeps the verified update
ready for another attempt.

On macOS, choose **Download DMG**. The app downloads, verifies, and opens the
DMG; **Open DMG** reopens an already verified download. Quit Multi Device Context, drag the new app
over **Multi Device Context** in Applications, eject the disk image and reopen the
app. This manual replacement is required because the macOS build is
ad-hoc signed and not notarized. Keep using the per-app Gatekeeper steps above;
the updater does not remove quarantine attributes or bypass Gatekeeper.

Install the first updater-enabled desktop release manually using the instructions
at the top of this page. Older releases cannot discover the new catalog. A manual
download from the versioned release remains the recovery path on either platform.
Compare `SHA256SUMS` before installing it. Updating preserves app data.

### Test a desktop upgrade

Maintainers run the native A→B updater acceptance only on ephemeral Windows x64
and Apple Silicon macOS CI runners with an interactive desktop and OS secure
storage available; `openssl` must be on `PATH`. First build the normal B
installer, retaining its canonical release filename and exact bytes. Run the
platform-neutral boundary tests with
`pnpm --filter @mdc/desktop test:update-harness`. On the matching native runner,
set `MDC_NATIVE_UPDATE_A_TO_B=1`, `MDC_NATIVE_UPDATE_B_VERSION` to B's numeric
version, and `MDC_NATIVE_UPDATE_B_ARTIFACT` to the canonical B `.exe` or `.dmg`,
then run `pnpm --filter @mdc/desktop test:update-native`. CI already supplies
`CI=true`. The runner writes `apps/desktop/release/native-update-a-to-b.json`.

The harness creates test A in a private temporary source copy, substitutes only
compile-time localhost HTTPS catalog/feed constants in that copy, generates a
short-lived test certificate and pins its SPKI, and forces electron-builder to
`--publish never`. Normal
package checks reject the test marker and local URLs. The production source and
the B artifact are hashed before and after the run. Windows installs A to a
non-default per-user directory, proves ordinary Quit does not install the cached
update, then exercises the acknowledged NSIS restart in place. macOS opens the
verified B DMG, performs the explicit quit/mount/manual application replacement,
and restarts B. Both variants check that the installation path, encrypted native
sentinel, and synthetic draft, outbox, and settings data survive. The report is
native CI evidence; it is not a claim that a physical user device was tested.
Before a later normal B installation, the Windows run disables the test login
item, runs the isolated NSIS uninstaller, and verifies that the executable and
non-default uninstall-registry reference are gone.

For [release acceptance](updates.md#accept-the-candidate), dispatch **Native
installers** on `main` with `require_hosted_ui=true` and set
`previous_preview_version` to the current public Preview version without the
`v` prefix. Each hosted runner repeats the upgrade in a fresh profile using
the unmodified public installer. The desktop updater code checks the fixed
catalog, version, platform, size, SHA-256 and SHA-512 before installation.
The runner closes the old app and installs the exact candidate in place via
NSIS or manual DMG replacement. It checks the encrypted state, device ID and
synthetic browser values after restart without signing in. Check
`native-update-public-to-b.json` for a pass on both platforms and match the
candidate hashes to the installers you will publish. This tests installation
before feed promotion. The synthetic run covers in-app discovery and download.

### Remove the app

Before uninstalling, finish or deliberately discard pending shares, sign out,
turn off **Launch at login**, and quit. Use Windows Installed Apps to uninstall,
or move the macOS application from Applications to Trash. Uninstalling the app
does not delete contexts stored in your account. Delete unwanted contexts inside
the app first. [Deletion markers](privacy.md#permanent-deletion) prevent
delayed offline uploads from restoring deleted content.
The Windows uninstaller retains app data for a later reinstall;
signing out clears the account's local data while the app is running.

Copied files use a private local export directory so other applications can paste
them. Old exports are removed on later launches/copies, preserving the current
clipboard's file while it is still selected; sign-out clears those exports. Files
saved explicitly to a location you choose remain there.
