# Data handling

Google sign-in is handled through Auth0. The API derives the account namespace
from the verified identity; request bodies cannot choose another owner. Contexts
and original attachments are stored in the deployment's Firestore database and
private Cloud Storage bucket. Other accounts cannot access them. This is **not
end-to-end encryption**: the operator and infrastructure providers process data.

New installations default to their own contexts, including replies added there
by other devices. Full access is an explicit per-installation grant. The server,
Firestore rules, and authenticated attachment API enforce the current grant;
changing a local device name or ID does not grant access. The separate `/access`
panel requires an action-bound passkey with user verification for grant changes.
Native installation credentials stay in protected native storage. Browser
installation credentials use a Secure, HttpOnly, SameSite cookie. Credential
hashes and passkey public keys are stored server-side, while private passkeys
remain with the passkey provider.

When the browser, desktop or Android web interface receives a change from
`all` to `own` on the same installation, it [prunes local work](../apps/web/src/local-access.ts)
for other origins from its IndexedDB drafts and queue. During initial enrollment,
it hides unconfirmed work until ownership can be established. Neither operation
deletes synchronized cloud contexts. The [iPad workspace](#ipad-workspace) keeps
separate local partitions. Exported files and offline copies cannot be recalled
remotely.

## Optional AI titles

New accounts default to AI titles off. A deployment can preserve a previously
opted-in owner's preference when no settings document exists. Changing
**Settings → AI context titles** requires a write-enabled installation with
access to all contexts. The account preference also applies to contexts created
through the agent API. Disabling prevents new provider requests; it cannot recall a request already
sent. Enabling does not regenerate historical contexts.

With AI enabled, OpenRouter receives at most the first 8,000 JavaScript UTF-16
code units of the first text/code item or the completed transcript of a voice
note that starts a chat. For a first PNG, JPEG, WebP or GIF image up to 5 MiB, it
receives the filename, MIME type and image bytes so it can use the language of
visible text; if that language is unclear, the title is English.
Other attachments send only their filename and MIME type. The server requests
ZDR routing; that limits retention at supported providers, not the fact of
external processing. Provider credentials stay server-side. Failures leave a
fallback title; a manual rename wins over delayed model results.
Prompts/responses are not logged.

## Update checks

Desktop and Android apps check the public GitHub Pages catalog automatically. They
download installers from GitHub Releases only after a user action. Requests send ordinary
network metadata, such as the IP address and user agent, but no context content,
account credentials, agent keys, or GitHub token. The hosted interface checks its
own server for a build identifier. See [application updates](updates.md) for the
schedule, verification, and installation behavior.

## Local storage and offline use

### Browser, desktop and Android

After the one-time migration, the shared web interface keeps Firestore history
in memory. A restart requires a connection to reopen synchronized history.
Unsent drafts, upload bytes and ID-only deletion intents persist in IndexedDB.
Local storage also holds preferences and metadata such as read positions and
confirmed chat IDs. Web storage is not application-encrypted. The desktop tray
queue and desktop credentials use the OS-backed encrypted store. Shares
transferred to the web outbox have the browser storage properties. Use a
protected OS account and disk encryption.

Draft migration uses transactions; concurrent edits are preserved as a separate
local Recovered draft and are never automatically sent. A blocked storage upgrade
requires closing older app tabs. Migration of old Firestore persistence requires
a connection to acknowledge existing SDK writes before removing the old cache.
An incomplete migration is reported rather than claimed successful.

### iPad workspace

The native Firestore SDK uses an in-memory cache. The approved workspace also
saves chat lists, timeline entries, drafts and pending operations in a
[protected SQLite store](../apps/mobile/ios/SessionCore/Sources/MdcSessionCore/NativeIpadWorkspaceStore.swift).
It stages imports and queued recordings as files. The app excludes the workspace
directory from device backup. Keep the installation intact until work syncs.

[Local partitions](../apps/mobile/ios/SessionCore/Sources/MdcSessionCore/NativeIpadSessionCoordinator.swift)
separate server origin, owner, installation and access mode. Restoring a previous
mode can make its drafts and pending operations available again. Cached lists and
timelines also depend on the grant version. Revoking [workspace approval](operations/ipad-workspace.md)
blocks use of that authorization on the server. It does not wipe the device.

An interrupted recording can leave a protected [recovery journal](../apps/mobile/ios/SessionCore/Sources/MdcSessionCore/NativeIpadVoiceRecovery.swift).
On review the app checks the installation and grant, validates the audio and
rejects takes older than seven days. Choose whether to send a recovered note
to its original chat, discard it or review it later. The age check runs in the
app and does not guarantee erasure while the app is closed.

## Permanent deletion

In the shared web outbox a local cancellation removes queued text/file bytes
and records IDs needed to retry deletion. A local cancellation alone does not
confirm server deletion.
The [server](../apps/server/src/firebase.ts) retains markers keyed by context
and item IDs, with a deletion flag and the origin device ID when available.
These block delayed clients from recreating deleted data. [Firestore rules](../infra/firestore.rules)
scope marker reads to the account and installation grant and deny client writes.
Cleanup removes records and original object generations. There is no application
trash, backup or restore function. The shared web client reconciles deletion
markers when it reconnects. A disconnected or outdated client cannot be
remotely scrubbed instantly.

Deleting IndexedDB data is logical deletion, not forensic secure disk erasure.
Firestore may retain technical versions after deletion. [Self-hosters](self-hosting.md)
should verify that point-in-time recovery, managed backups, bucket soft delete
and object versioning are disabled before offering these deletion semantics.

Files explicitly saved by the user and OS clipboard copies are independent.
Desktop **Copy file** creates an app-owned temporary export: it is retained while it
is the clipboard file or is younger than 24 hours, pruned on subsequent copy or
startup, and cleared on sign-out. Context deletion does not overwrite the system
clipboard or remove files saved to a user-selected destination.

## Agent access and diagnostics

An agent key grants full access to its owner's data, including permanent deletion.
The server stores a hash of the secret along with key metadata. The browser's
**Device access** page requires Google sign-in and passkey confirmation to
create or revoke keys.
Keep keys in private configuration. Revocation is effective on
subsequent API authentication. `watch` observes newly created contexts and runs
only when explicitly started.

Server diagnostics use operation and reason codes. Optional [SentryBox reporting](operations/deployment.md#backend-error-reporting-to-sentrybox)
sends a generated event ID, time, environment, release, API surface, status and
fixed error classification for selected backend failures. It omits stack traces,
request content, account identifiers and attachments. Treat local device reports
as private. For example, iPad diagnostics can include enrollment fingerprints,
session status and counts of queued items and drafts.

## API limits

[Server limits](../apps/server/src/server.ts) use fixed one-minute windows per
process. On HTTP 429 wait for `Retry-After` before retrying.

| Request | Limit |
| --- | --- |
| `/api/*` except `/api/config` and `/api/version`, before authentication | 60 per IP and 600 total |
| Authenticated requests under the owner limiter, including agent keys | 120 shared per owner |
| Session attempts | 30 per IP |
| Device enrollment | 5 per owner |
| [Access panel POSTs](../apps/server/src/access-routes.ts) including registration, challenge and completion | 10 shared per owner |

A passkey action normally takes two POSTs. [Key creation](../apps/server/src/access.ts)
refuses an eleventh active key. API rate limits do not cap total billing or storage.
Authorized installations can also write directly to Firestore under its rules.
[Storage rules](../infra/storage.rules) deny all direct client access to attachments.
The authenticated API streams their bytes.

## Voice notes and personal vocabulary

In [builds with voice recording](voice-notes.md), the app requests microphone
access when you start recording. Stopping saves the audio on the originating
device. Browser and desktop use the local outbox. Android uses app-private files
for its recording queue. iPad uses its [native workspace](#ipad-workspace).
Once synchronized, recordings use the same private storage and device access
rules as other attachments.

When transcription is enabled, the server sends uploaded voice notes and the
account's dictionary hints to Speechmatics Batch in the EU for Polish
transcription. MDC stores the result on the original audio message. The live
input meter uses local level samples and discards them after recording. The
workflow applies to voice notes, including recordings from native shortcuts.
Ordinary audio file attachments do not start a transcription job. Turning off AI
titles does not turn off transcription. Already submitted audio cannot be
recalled simply by deleting the message.

The dictionary belongs to the account. Devices with access to all contexts can
view and edit its spelling and pronunciation hints. The provider credential
stays on the server. Transcription worker logs record stages, reason categories,
queue counts, and timings.
