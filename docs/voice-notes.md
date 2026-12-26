# Voice notes

Record audio as a message in a chat. When transcription is enabled, the
transcript appears below the saved recording. Recording leaves your typed
draft intact. Use a current [Preview installer](installation.md) for the
desktop microphone permission or Android recorder. The browser uses the
hosted interface. For iPad's local review before sending, see
[private iPad recording](ipad-development-install.md#record-and-review-on-ipad).

## Record and sync

1. Open a chat you can access and select **Record voice note**, the microphone
   beside **Send**. On the first use, choose **Continue to microphone** and allow
   microphone access when asked.
   While recording, the microphone glow and bars follow your input. During silence
   the bars settle to dots while the recording timer continues.
2. Select the red square (**Stop and save recording**) to save an audio message in that
   chat. The app stops and saves automatically at
   two hours. To leave without saving the audio, select **Cancel recording**,
   then **Discard**. The microphone stays on while you decide. Choose **Keep
   recording** to continue.
3. Select the play button to listen. A saved recording is playable on the device
   that made it while it is waiting to upload. On Android, a pending voice chat
   is listed below pinned chats. When online, select **Retry upload** on the
   recording to request another upload attempt.

Offline recordings stay with the account and device that made them. Reconnect
with the workspace open to resume uploads in the browser or desktop app.
Android can upload saved recordings in the background when it reconnects.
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

Use **Copy → Copy transcript** for the text. Once the audio has synced,
desktop and Android also offer **Copy voice note**. In the browser, choose
**Save audio file** for the recording.

If **Retry transcription** is available, it reuses the saved audio and updates
the same recording. The CLI exposes the completed text in
`items[].transcription.text` in the output of `get` and `latest`. The recording remains playable if
transcription fails. See [how audio and dictionary hints are handled](privacy.md#voice-notes-and-personal-vocabulary).

## Dictionary

While online on a device with access to all contexts, open **Settings → My voice
dictionary** (**Voice dictionary** on iPad). Choose **Add entry**, enter how a word or phrase should be spelled,
and add optional pronunciation hints one per line. You can edit, search, or
remove entries here. The dictionary applies to future transcription submissions
from every installation on your account, including devices limited to their own
contexts.

## Operator-assisted dictionary import

For an operator-assisted initial import, set `MDC_VOICE_HANDOFF` to the absolute
path of a mode `0600` JSON handoff in an owned mode `0700` directory outside
Git. Use a canonical path without symlinks. The
[importer](../scripts/operations/voice-dictionary.mjs) expects `schemaVersion`
1, `speechmatics.apiKey`, `dictionary.format` set to `json` and
`dictionary.payloadBase64` encoding a UTF-8 array of entries with `phrase` and
optional `replacement`. Protect the handoff as a credential. Dry-run first.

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
