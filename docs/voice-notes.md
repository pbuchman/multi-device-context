# Voice notes

Voice recording shipped in
[Preview v0.8.0](https://github.com/pbuchman/multi-device-context/releases/tag/v0.8.0).
[Preview v0.9.0](https://github.com/pbuchman/multi-device-context/releases/tag/v0.9.0)
put the transcript under the player and exposed it in the agent CLI. This guide
describes the current [Preview](https://github.com/pbuchman/multi-device-context/releases).
Browser and desktop need a compatible web interface, and desktop also needs a
shell with microphone permission support. Android bundles its interface and
recorder in the APK. Upload requires a compatible server. Transcription runs
only when enabled on that server.

## Record and sync

1. Open a chat you can access and select **Record voice note**, the microphone
   beside **Send**. On the first use, choose **Continue to microphone** and allow
   microphone access when asked.
   While recording, the microphone glow and bars follow your input. During silence
   the bars settle to dots while the recording timer continues.
2. Select the red square (**Stop and save recording**) to save an audio message in that
   chat. Your text draft stays in place. The app stops and saves automatically at
   two hours. To leave without saving the audio, select **Cancel recording**,
   then **Discard**. The microphone stays on while you decide. Choose **Keep
   recording** to continue. Your typed draft stays in the composer.
3. Use **Play recording** to listen. A saved recording is playable on the device
   that made it while it is waiting to upload. On Android, a pending voice chat
   is listed below pinned chats. When online, select **Retry upload** on the
   recording to request another upload attempt.

Offline recordings stay with the account and device that made them. Reconnect
with the workspace open to resume uploads in the browser or desktop app.
Android can upload saved recordings in the background when it reconnects.
Keep the account that made the recording signed in.
On Android, touch and hold the Multi Device Context icon and choose **Record note**
to start a new chat by voice. You can also drag this shortcut onto your home screen.
See the [Android recording setup](android.md#record-a-new-note-from-the-home-screen). If the browser or desktop app offers **Retry saving**, keep
it open and retry the local save before closing it.

## Follow the transcription

On a deployment with transcription enabled, uploaded voice notes queue for
Polish transcription through Speechmatics. The audio is available once it syncs.
The recording shows **Transcription queued** below the player. When processing
begins, its status changes to **Transcription in progress**. That same recording
then shows the text or the reason transcription failed. Other
authorized devices see the latest saved state when they reconnect.

When a recording starts a chat, its initial title is **Voice note**. Once the first
transcript is ready, its opening line supplies a fallback title. With **AI context
titles** enabled, the server uses the transcript to create a short title in its
language. If AI titles are off or generation fails, the fallback stays visible.
A name you choose takes precedence, including one set while offline. Later voice
notes in the same chat keep the existing title.

If **Retry transcription** is available, it reuses the saved audio and updates
the same recording. The recording remains playable if transcription fails.
See [how audio and dictionary hints are handled](privacy.md#voice-notes-and-personal-vocabulary).

## Read the transcript through the CLI

After the note syncs and transcription completes, use
`get CONTEXT_UUID` in the [agent CLI](agent-api.md#portable-skill-and-cli).
Read `items[].transcription.text` on the item that contains the recording.
Use `latest` when you want the most recently created chat. Use `get` with that
chat's UUID when you add a recording to an older chat.

## Dictionary

While online on a device with access to all contexts, open **Settings → My voice
dictionary**. Choose **Add entry**, enter how a word or phrase should be spelled,
and add optional pronunciation hints one per line. You can edit, search, or
remove entries here. The dictionary applies to future transcription submissions
from every installation on your account, including devices limited to their own
contexts.

## Operator-assisted dictionary import

For an operator-assisted initial import, supply the absolute path of an
owner-only JSON handoff in a private directory outside Git. Dry-run first:

```sh
node --experimental-strip-types scripts/operations/voice-dictionary.mjs --handoff "$MDC_VOICE_HANDOFF"
```

The importer prints counts. A correction contributes its preferred spelling.
To inspect ambiguous source-to-target pairs, add `--review-output` followed
by a new absolute file path in a private directory outside Git. Only add a
pronunciation hint after verifying how the user says the word. To apply,
supply `--apply --project PROJECT_ID --owner MDC_UID` using the existing
authorized application administration environment. Repeating the import
preserves existing spellings and user-created hints. The importer never
persists the Speechmatics key.
