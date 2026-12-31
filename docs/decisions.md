# Decision register

Dates refer to integration on `main` (Europe/Warsaw) in the linked Git history. “Active” means
implemented in this tree. Installation, feature activation and release still
need their own evidence. Keep IDs stable. When replacing a decision, add an
entry and mark the old one with the replacement ID. For current flows see
[architecture](architecture.md).

## Sharing and authority

| ID and source | Status | Decision, reason and consequence |
| --- | --- | --- |
| MDC-001 · [2026-09-30 · #1](https://github.com/pbuchman/multi-device-context/pull/1) | Active | Make sharing explicit so a remote message cannot overwrite the user's clipboard. Choosing **Share clipboard** in the tray takes a snapshot of the clipboard. A recipient chooses when to copy or save an item. See [clipboard handling](../apps/desktop/src/clipboard.ts). |
| MDC-002 · [2026-09-30 · #1](https://github.com/pbuchman/multi-device-context/pull/1) | Superseded by MDC-005 | The original account boundary let an owner use the same chats and access Storage directly on every signed-in installation. It could not restrict one installation to its own chats. |
| MDC-003 · [2026-09-30 · #2](https://github.com/pbuchman/multi-device-context/pull/2) | Active with MDC-005 | Give automation a revocable [agent key](agent-api.md) so it can work on saved chats without a browser session. Each key can read, write and permanently delete across the account. Device restrictions do not narrow it. |
| MDC-004 · [2026-10-01 · #3](https://github.com/pbuchman/multi-device-context/pull/3) | Active | Replace persistent Firestore history in the web workspace with a memory cache to avoid retaining synchronized content after restart. Preserve pending work independently. [Legacy profiles](../apps/web/e2e/history_migration.py) need connectivity to finish migration. |
| MDC-005 · [2026-10-02 · #12](https://github.com/pbuchman/multi-device-context/pull/12) | Active, replaces MDC-002 | Bind access to the installation so one signed-in device can remain restricted. Enforce grants in Firestore and serve files through the API. Passkey confirmation protects changes. [Migrating old origins](operations/device-access.md) requires verified IDs. |
| MDC-006 · [2026-10-19 · #45](https://github.com/pbuchman/multi-device-context/pull/45) | Active | Store pin time separately so a shared pin can reorder navigation without changing chat activity. [Repeated pinning](../apps/web/src/cloud.pinning.test.ts) preserves the timestamp. CLI `latest` still uses creation time. |

## Recovery and external processing

| ID and source | Status | Decision, reason and consequence |
| --- | --- | --- |
| MDC-007 · [2026-10-01 · #3](https://github.com/pbuchman/multi-device-context/pull/3) and [2026-11-18 · #62](https://github.com/pbuchman/multi-device-context/pull/62) | Active | Retain IDs for interrupted deletes and reconcile server markers before replay so delayed writes cannot resurrect removed messages. [Cleanup can resume](../apps/server/src/deletion-recovery.rules.test.ts). There is no application undo. |
| MDC-008 · [2026-10-01 · #3](https://github.com/pbuchman/multi-device-context/pull/3) | Active | Start new accounts with AI titles off to avoid sending material to a title provider without opt-in. The [data sent when enabled](privacy.md#optional-ai-titles) expanded to eligible images in [#19](https://github.com/pbuchman/multi-device-context/pull/19) and opening voice transcripts in [#74](https://github.com/pbuchman/multi-device-context/pull/74). |
| MDC-009 · [2026-10-06 · #21](https://github.com/pbuchman/multi-device-context/pull/21) | Active | Publish a Preview catalog so native clients can discover releases without GitHub credentials. A user initiates download. [Verification and installation](updates.md) differ by platform and the hosted UI has its own build check. |
| MDC-010 · [2026-11-18 · #62](https://github.com/pbuchman/multi-device-context/pull/62) | Active | A stalled dependency can leave a live process unable to finish work. A guarded deadline makes that process unavailable and requests shutdown. [Recovery](operations/deployment.md#stalled-dependency-recovery) replaces the affected process and preserves pending deletion work. |
| MDC-011 · [2026-12-11 · #115](https://github.com/pbuchman/multi-device-context/pull/115) | Active, optional | Limit [SentryBox reports](../apps/server/src/error-reporting.ts) to controlled backend events to avoid collecting private requests and raw exceptions. Check ingestion independently of API health. |
| MDC-018 · [2026-11-18 · #62](https://github.com/pbuchman/multi-device-context/pull/62) | Active | Separate [configuration provisioning](../scripts/runtime/provision.mjs) from startup so a cloud retrieval failure cannot strand a restart. The launcher checks the local package against the selected pin. [Recovery](operations/deployment.md#prepare-private-configuration) must preserve both together. |

## Recording and clients

| ID and source | Status | Decision, reason and consequence |
| --- | --- | --- |
| MDC-012 · [2026-10-16 · #40](https://github.com/pbuchman/multi-device-context/pull/40) | Retired by MDC-013 | An Android dictation bridge let an approved adapter drive text entry in the local composer. Its service and integration hooks were removed. The old setup cannot enable voice notes. |
| MDC-013 · [2026-12-05 · #66](https://github.com/pbuchman/multi-device-context/pull/66) | Active, replaces MDC-012 | Save the recording before transcription so capture works offline and a provider failure leaves playable audio. [#72](https://github.com/pbuchman/multi-device-context/pull/72) replaced the separate transcript note with [state on the audio item](voice-notes.md). |
| MDC-014 · [2026-12-11 · #117](https://github.com/pbuchman/multi-device-context/pull/117) | Active for the pilot | Limit native iPad sign-in trials to a bound, own-only read-only installation. [Retirement](operations/ipad-pilot-operator.md) must prevent old enrollment proof from regaining access. |
| MDC-015 · [2026-12-12 · #121](https://github.com/pbuchman/multi-device-context/pull/121) | Active, separate from MDC-014 | Permit writes on one explicitly approved iPad without promoting the read-only pilot. [Workspace approval](operations/ipad-workspace.md) binds the installation to a generation so revocation invalidates existing workspace tokens. |
| MDC-016 · [2026-12-21 · #148](https://github.com/pbuchman/multi-device-context/pull/148) | Active | Select the hands-free destination at recording start to keep a live chat usable in the background without reusing a stale choice. With no live chat, start a new one. The separate [Record note shortcut](android.md) still starts a fresh chat when idle. |
| MDC-017 · [2026-12-26 · #149](https://github.com/pbuchman/multi-device-context/pull/149) | Active | Share Material 3 control and layout conventions across clients while retaining platform-specific controls. Start from the [view inventory and templates](material.md) and check both color schemes. |
| MDC-019 · [Compact Material 3 Expressive](material.md#compact-conversations) | Active, extends MDC-017 | Use emphasis, connected shapes and motion to distinguish selection and the primary action. Keep the existing renderers, navigation, touch bounds and visible content. Compare both schemes at the same text size and scroll position against the prior release. |
