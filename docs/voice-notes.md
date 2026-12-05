# Voice notes

The microphone beside Send records into the selected conversation. Stop saves
an audio message and leaves the text draft in place. At five minutes the app
automatically stops and saves the recording. Offline recordings stay
with their originating account and device. An open browser or desktop window
resumes a pending upload after reconnecting. Android schedules saved files for
background transfer.

The audio card and the transcription are separate messages. A successful upload
can be waiting for a worker. When the worker starts, its text note appears.
The same note then displays the transcript or an error. Reconnecting clients
receive the latest state. Use the source link to find the original audio.
For a recoverable error, Retry resumes work on the same note.

## Dictionary

In Settings, open the transcription dictionary on a device with full account
access. Add the preferred spelling and, when needed, pronunciation hints.
The worker uses the owner's vocabulary for the recording. Dictionary entries
are never included in an installer.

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
