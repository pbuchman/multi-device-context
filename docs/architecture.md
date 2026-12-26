# How a share reaches another device

A **context** is the chat. Each **item** is one message in that chat. Suppose you
send a file on a laptop, open it on a phone and add a reply. The laptop created
the context, so it remains the origin even after the phone replies. The phone
needs access to the laptop's context. Signing in to the same account alone
doesn't grant that access.

## Where the code runs

| Entry point | Responsibilities | Boundary to check |
| --- | --- | --- |
| [Web workspace](../apps/web/src/App.tsx) | React views, drafts, outbox, live queries and foreground refresh | The [synthetic fixture](../apps/web/src/e2e.tsx) exercises the UI without proving cloud delivery. |
| [Electron](../apps/desktop/src/main.ts) | Loads the hosted UI, handles tray shares, native login, clipboard, files and updates | The [preload bridge](../apps/desktop/src/preload.ts) exposes specific operations. Check [IPC authorization](../apps/desktop/src/desktop-ipc.ts) before adding one. |
| [Android](android.md) | Capacitor packages the web UI. Native code handles incoming shares, recording and background voice uploads. | The APK determines the installed UI. Check both the [web adapter](../apps/web/src/android.ts) and [native implementation](../apps/mobile/android/app/src/main/java/com/multidevicecontext/mobile). |
| [Private iPad workspace](operations/ipad-workspace.md) | A [separate renderer contract](../apps/web/src/ios-workspace.ts) sends requests to [Swift](../apps/mobile/ios/App/App/NativeIpadWorkspace.swift). Native code manages Firebase access, scoped cached views, drafts, queued work and recording recovery. | An approved installation needs a current workspace generation and live grant. The [read-only pilot](operations/ipad-native-auth.md) has its own enrollment and retirement path. |
| [Server](../apps/server/src/index.ts) | Fastify serves the built UI and API. Firebase Admin accesses Firestore and private Cloud Storage. Cleanup, transcription and title workers run in the server process. | Admin operations need explicit authorization in server code. Client rules alone cannot protect these paths. |
| [Portable CLI](agent-api.md) | Reads and writes saved chats via [agent routes](../apps/server/src/agent-routes.ts) under `/api/agent/v1`. | An agent key grants owner-wide access including deletion. It cannot see local drafts. |

## Identify the caller

1. Google sign-in through Auth0 identifies the account. The [verifier](../apps/server/src/auth.ts)
   validates the token and derives the Firebase UID from issuer and subject.
   Profile names and email addresses are display data.
2. The [browser](../apps/web/src/auth.ts) calls `POST /api/session`. On HTTP 428
   it enrolls at `POST /api/devices/enroll` and retries with the installation
   cookie. Native clients manage their own installation proof. The
   [server](../apps/server/src/server.ts) exchanges verified identity and proof
   for a device-bound Firebase custom token.
3. Firebase sign-in yields the ID token for device API calls. The
   [Firestore rules](../infra/firestore.rules) and [device checks](../apps/server/src/device-access.ts)
   consult the current grant. In `own` mode, query by `originDeviceId`.
   In `all` mode, the installation can also see chats from other origins.
   [Device names and colors](context-origins.md) confer no permission.
4. The browser's [access panel](operations/device-access.md) uses action-bound
   passkey confirmation for grant changes and agent-key creation or revocation.
   The [local policy](../apps/web/src/local-access.ts) distinguishes first
   registration from a downgrade that removes inaccessible work.

## Trace a file from the web workspace

1. **Queue.** [The outbox](../apps/web/src/outbox.ts) persists the share,
   including its bytes and stable context and item IDs, under the Firebase
   project and account. A draft can still be edited before sending. A queued
   share can be waiting for connectivity even though it appears in the chat.
2. **Publish metadata.** [FirebaseCloud](../apps/web/src/cloud.ts) writes
   `users/{uid}/contexts/{contextId}` and its first `items/{itemId}` together
   in a Firestore batch. An append updates the parent timestamp and adds the
   item. Text and code are ready immediately. A file starts with `ready: false`.
3. **Transfer.** Under `/api/contexts/{contextId}/items/{itemId}`, the client
   tries `POST /complete` first. A previous attempt may already have stored
   the object. If missing, it streams bytes with `PUT /content`. The server
   finalizes the item before returning HTTP 204. If the upload fails or the
   client misses that confirmation, it retries `POST /complete` before
   resending any bytes. Only HTTP 204 confirms success for either request.
   The [attachment store](../apps/server/src/attachments.ts)
   checks size and prevents overwriting an existing object. A reader uses
   `GET /content` for the ready item. [Storage rules](../infra/storage.rules)
   deny direct client access.
4. **Observe.** Firestore listeners deliver authorized changes. On a retry,
   the publisher recognizes an existing matching item and rejects conflicting
   data under the same ID. An append cannot recreate a missing chat.
   [Cloud tests](../apps/web/src/cloud.test.ts) exercise lost responses and
   interrupted uploads.

The [shared schemas](../packages/contracts/src/index.ts) limit text and code
to 262,144 UTF-8 bytes and attachments to 104,857,600 bytes. Verify the
[public upload boundary](operations/device-access.md#attachment-ingress-acceptance)
separately. When changing a query, check the [indexes](../infra/firestore.indexes.json)
and [rules tests](../infra/firebase.rules.test.ts). For example,
[the single-ID query](../apps/web/src/queries.ts) uses a closed range with
`limit(1)` so an absent live record can yield an empty result under list rules.

## Reconnect or delete

The web workspace keeps synchronized history in memory. [Migration](../apps/web/src/history.ts)
waits for legacy SDK writes before removing the old cache. Closing older tabs
can unblock an upgrade. Clearing site data can destroy [drafts](../apps/web/src/drafts.ts)
and pending uploads.

[ContextOperations](../apps/web/src/operations.ts) stages a local cancellation
before contacting the server. It reconciles remote deletion markers before
replaying shares. An unconfirmed delete retains IDs for retry. A confirmed
delete prevents a delayed client from recreating the same record.
[Server cleanup](../apps/server/src/firebase.ts) can resume after interruption.
See the [restart tests](../apps/web/src/operations.test.ts) and
[limits of deletion](privacy.md#permanent-deletion).

## Follow work after upload

- A [voice note](voice-notes.md) uses a dedicated
  [upload route](../apps/server/src/voice-routes.ts). The web client checks
  both IDs in the receipt. Android uses a native [WorkManager job](../apps/mobile/android/app/src/main/java/com/multidevicecontext/mobile/VoiceUploadWorker.kt).
  When configured, the [worker](../apps/server/src/voice-worker.ts) submits
  audio and dictionary hints to Speechmatics and updates the same item.
  Check upload acceptance before investigating a missing transcript. If a
  paid submission might have succeeded, the worker [looks up the original
  submission](../apps/server/src/voice-transcription.rules.test.ts) to avoid a
  duplicate charge.
- The [title worker](../apps/server/src/titles.ts) checks account preferences
  before using OpenRouter. A manual rename takes precedence. Review the
  [provider data boundaries](privacy.md) before extending either integration.
- For service failures, distinguish process liveness, dependency readiness
  and hosted build identity. Follow the [deployment checks](operations/deployment.md)
  for recovery and optional backend-only SentryBox reporting. Installer
  publication follows a [separate update process](updates.md).

See the [decision register](decisions.md) for the history of these boundaries
and [documentation map](README.md) for related tasks.
