# Multi Device Context

Keep a private chat with yourself across devices. Send a project brief from a
laptop, record a thought on your phone and pick up the conversation in a browser.
You can also let a local agent read the chat and write back to it.

[Try the demo](#quick-start) · [Install a Preview](#download-a-preview-build) · [Documentation](docs/README.md) · [Contribute](CONTRIBUTING.md)

![Project notes with a checklist, code, a link and a PDF from three devices](docs/showcase/hero-desktop.png)

## Quick start

Use Git, Node.js [24.23.0](.node-version) and [pnpm 10.29.3](package.json).
From a fresh checkout, run these commands at the repository root.

```sh
pnpm install --frozen-lockfile
pnpm --filter @mdc/web dev --port 4187 --strictPort
```

Open [the local demo](http://127.0.0.1:4187/e2e.html?showcase). On a narrow
screen, open the chats menu first. Select **Project notes**. You should see
**Handoff checklist** and `project-brief.pdf` in the same chat. Open
**Design references** and select the image to enlarge it. Stop Vite with Ctrl+C.

This runs the real chat UI with fictional data, including the files and code
sample. It needs no account or cloud credentials. The fixture simulates sync.
For browser tests, other ports and troubleshooting, see
[local development](docs/development.md).

## Download a Preview build

Open the [Preview releases](https://github.com/pbuchman/multi-device-context/releases)
and choose the newest published Preview with installers. Under **Assets**,
download the file for your platform and the `SHA256SUMS` file from that same
release. Match the checksum to the installer's full filename.

| Platform | Installer filename | Requirements and signing |
| --- | --- | --- |
| macOS | `Multi-Device-Context-VERSION-mac-arm64.dmg` | Apple Silicon, macOS 13+. Ad-hoc signed; not notarized. |
| Windows | `Multi-Device-Context-VERSION-win-x64.exe` | Windows x64. Unsigned. |
| Android | `Multi-Device-Context-VERSION-android-vCODE-release.apk` | Android 8/API 26+. Privately signed APK. |

`VERSION` is the release version. On Android, `CODE` is the numeric version
code shown in the release assets. See the [desktop installation guide](docs/installation.md)
or the [Android installation guide](docs/android.md#install-the-preview-apk).

The installers require access to the configured service. For your own service,
follow [self-hosting](docs/self-hosting.md). The desktop app loads the hosted
interface. Android ships its interface inside the APK. For an existing installation,
[update in place](docs/updates.md) to preserve drafts and pending work.
The [private iPad workspace](docs/operations/ipad-workspace.md) requires separate
installation and approval. It has no public Preview installer.

## Continue on another device

Sign in with the same Google account. A new installation starts with access
to chats it creates. To see the laptop's chat on the phone, use
**Settings → Manage device access…** and confirm the phone's
[account-wide access](docs/operations/device-access.md) with a passkey.

<p align="center">
  <img src="docs/showcase/mobile-weekend-trip.png" alt="Weekend trip on a narrow screen with train times, a map link and a packing list" width="390">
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
- [Record a voice note](docs/voice-notes.md) offline. Keep the web or desktop
  app open when you reconnect. Android can upload in the background. If the
  operator enables transcription, Speechmatics processes the audio and the
  Polish transcript appears with the recording.

[See all screenshots and how to reproduce them](docs/showcase/README.md).
The gallery uses synthetic accounts and messages throughout.

## Hand a chat to an agent

The [portable CLI](docs/agent-api.md) can read a saved chat, download an
attachment and append a reply. `latest` selects the most recently created chat.
Use `list --pinned` for the ones you pinned. Try the help command without a key.

```sh
node skills/multi-device-context/scripts/mdc.mjs help
```

The first line reads `MDC agent CLI (Node.js 22+)`. Before connecting it,
review **Agent access** in the device panel. Each key can read, write and
permanently delete **all** of the owner's saved chats. Choosing a chat in a
command only limits that request.

## Where the data goes

The service uses Firestore and private Cloud Storage. The operator and
infrastructure providers can process the data. There is **no end-to-end
encryption** and **no trash or restore** after deletion. AI titles are optional
and off for new accounts. Check [data handling](docs/privacy.md) before sharing.

[Architecture](docs/architecture.md) · [Decisions](docs/decisions.md) · [Security](SECURITY.md) · [Changelog](CHANGELOG.md) · [MIT license](LICENSE)
