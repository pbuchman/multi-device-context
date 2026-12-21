# Multi Device Context

**A private chat with yourself, across your devices — and with the agents you choose.**

Move text, code, links, images, and files between Android, Windows, macOS, and
the web. Start a context on one device, continue it on another, or hand it to an
agent and receive the result in the same conversation.

<p align="center">
  <img src="docs/showcase/hero-desktop.png" alt="Demo data in the real Multi Device Context desktop interface: the fictional Project notes chat contains a checklist, code snippet, link, and PDF from three devices" width="100%">
</p>

> The screenshots in this README are rendered from the real app with a local,
> synthetic fixture. Every account, message, file, device, and illustration is
> fictional demo data.

## Download a Preview build

On the [GitHub Releases page](https://github.com/pbuchman/multi-device-context/releases),
choose the newest release marked **Pre-release** that lists installers. Under
**Assets**, download your installer and `SHA256SUMS` from the same release.
Compare the installer's SHA-256 with the entry for its exact filename.

| Platform | Installer filename | Requirements and signing |
| --- | --- | --- |
| macOS | `Multi-Device-Context-VERSION-mac-arm64.dmg` | Apple Silicon, macOS 13+. The app is ad-hoc signed and lacks notarization. |
| Windows | `Multi-Device-Context-VERSION-win-x64.exe` | Windows 10+ x64. Unsigned. |
| Android | `Multi-Device-Context-VERSION-android-vCODE-release.apk` | Android 8/API 26+. Privately signed APK. |

`VERSION` is the release version. On Android, `CODE` is the numeric version
code shown in the release assets. See the [desktop installation guide](docs/installation.md)
or the [Android installation guide](docs/android.md#install-the-preview-apk).

Publishing the source and installers does not grant access to the maintainer's
hosted deployment. Hosted access remains subject to its authentication and
device permissions. Run your own deployment with the
[self-hosting guide](docs/self-hosting.md). iPad builds require a separate
development setup.

## One context, wherever the work continues

The same React interface runs in the web app, Electron desktop clients, and the
Capacitor Android app. Sign in with the same Google account, then explicitly
grant each installation the access it needs. Realtime updates run while a client
is active; drafts and queued shares survive ordinary restarts and reconnect when
the service is available.

<p align="center">
  <img src="docs/showcase/mobile-weekend-trip.png" alt="Demo data in the real Multi Device Context mobile interface: the fictional Weekend trip chat contains travel text, a map link, and a packing-list file" width="390">
</p>

- Send text, code blocks, HTTPS links, screenshots, and files up to 100 MiB.
- Copy or save incoming items only when you choose; receiving content never
  replaces the clipboard automatically.
- Pin a saved chat to keep it at the top of the list across your account.
  You can pin a local draft once it has been saved online.
- Search chats, resize the desktop sidebar, use light or dark themes, and enlarge
  browser-renderable images inside the app.
- Keep working through temporary disconnects with local drafts and an outbox;
  the UI distinguishes pending, offline, incomplete, and synchronized state.
- Permanently delete messages or whole contexts after confirmation. There is no
  application trash or restore.

## Voice notes

In an open chat, select the microphone beside **Send**, then select the red
square to save the recording on this device, even offline. The microphone glow
and level meter follow your input. Your typed draft stays in the composer.
Web and desktop upload queued notes after reconnecting with the workspace open.
Android schedules background uploads for saved recordings and requires the
account that made the recording to stay signed in.

After the note syncs, a compatible server with transcription enabled sends the
audio to Speechmatics for Polish transcription. The completed transcript appears
below the player in the same message. An agent can read it from
`items[].transcription.text` by running `get CONTEXT_UUID` in the
[agent CLI](docs/agent-api.md#portable-skill-and-cli).

See the [voice notes guide](docs/voice-notes.md) for supported builds, retries,
and dictionary settings, and the [privacy guide](docs/privacy.md#voice-notes-and-personal-vocabulary)
for what the transcription service receives.

![Earlier Preview interface showing a synthetic voice note and its Polish transcript](docs/showcase/voice-notes.png)

## Agent handoff

Open **Settings → Manage device access…**, then **Agent access**, to create a
named key. You can share a context with a local agent and have it return text,
code, or files to that conversation.
The portable CLI can list and watch contexts, append results, upload or download
attachments, rename contexts, pin or unpin saved contexts, and delete data.
Use `list --pinned` for pinned chats, optionally scoped to an origin device;
`latest` still selects by creation time and retrieves every message.

Agent keys have full read, write, and permanent-delete access to their owner's
contexts. Store them outside the repository and revoke them when the handoff is
complete. The [agent API and portable skill guide](docs/agent-api.md) documents
the commands, HTTP contract, retry rules, and key handling.

## Real interface, synthetic showcase

Playwright captured the shared interface at desktop and mobile viewport sizes.
In the app, clicking an image opens the full-window preview. You can try the
[local synthetic fixture](docs/self-hosting.md#local-demonstration-without-cloud-credentials)
without a cloud account. The fixture uses sample data and stubbed services.
Use the platform guides for [desktop installation](docs/installation.md) and
[Android hardware checks](docs/android.md#use-a-steering-wheel-button).

<table>
  <tr>
    <td width="50%"><img src="docs/showcase/image-preview.png" alt="Demo data in the real image preview: an enlarged fictional Calm workspace illustration with Copy image and close controls"></td>
    <td width="50%"><img src="docs/showcase/dark-search.png" alt="Demo data in the real dark theme: chat search is filtered to the fictional Design references conversation and shows an image attachment"></td>
  </tr>
  <tr>
    <td align="center"><sub>Enlarged image preview</sub></td>
    <td align="center"><sub>Dark theme and chat search</sub></td>
  </tr>
</table>

## Privacy and operating model

Contexts and original attachments live in the configured deployment's Firestore
database and private Cloud Storage bucket. The API derives the owner namespace
from verified identity, and installation grants limit which contexts a device
can open. Incoming attachments stream through the authenticated API rather than
public object URLs.

The service is **not end-to-end encrypted**: the deployment operator and its
infrastructure providers process the data. Optional AI-generated titles are off
for new accounts and make no provider request until enabled. Read the complete
[data handling and privacy guide](docs/privacy.md), including local storage,
deletion, AI-title, and agent-key behavior. Device access and passkey-confirmed
grant changes are described in [device access operations](docs/operations/device-access.md).

## Updating

Install the current version manually if your application predates 0.5.5, or if a corporate TLS certificate prevents the old application from checking for updates.
It checks the public **Preview** channel at startup and every six hours, with
**Check for updates** also available in Settings and the desktop menu.
Downloads start only when you choose them and show progress.

- **Windows:** choose **Update and restart** to download, verify, install, and
  restart in the existing installation.
- **macOS:** download and open the verified DMG, quit the app, then replace it
  in Applications. The ad-hoc signature still requires this manual replacement.
- **Android:** download the APK and confirm the update in Android's installer;
  permission to install unknown apps may be required. The signing key is preserved.
- **Web and hosted desktop UI:** choose **Reload to update** when a new interface
  build is available. The Android interface updates with its APK.

Updates preserve local drafts and queued shares. Do not uninstall or clear app
data to resolve an update failure. See the [update guide](docs/updates.md) for
validation, platform limitations, release procedures, and recovery.

## Development

Follow the [agent verification procedure](AGENTS.md) before pushing and when checking a PR.

Use the Node.js 24 release pinned in [`.node-version`](.node-version) and pnpm 10.29.3.
Firebase rules tests also require Java 21.
The local UI fixture uses synthetic data and does not require cloud credentials.

```sh
pnpm install --frozen-lockfile
pnpm test
pnpm typecheck
pnpm build:web
pnpm --filter @mdc/server build
pnpm test:rules
```

Start the fixture with `pnpm --filter @mdc/web dev --port 4173 --strictPort`, then
open `http://127.0.0.1:4173/e2e.html`. The [self-hosting guide](docs/self-hosting.md)
covers production configuration and deployment. Repository automation is visible
on the [GitHub Actions page](https://github.com/pbuchman/multi-device-context/actions):
the checked-in workflows run source, type, web/server, rules, security, desktop,
and Android checks without production secrets. Dependabot patches, minor updates, and
verified security fixes (including major updates) qualify for automatic merging
after the required checks pass. Other major updates require manual review. The [dependency policy](scripts/dependencies/README.md)
describes which changes still need review.

See the [security policy](SECURITY.md), [release history](CHANGELOG.md), and
[MIT license](LICENSE).
