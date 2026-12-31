# A handoff across devices

These screenshots show the compact [Material 3 Expressive interface](../material.md)
with fictional accounts, chats and files. The leading mark identifies the selected
chat. The two buttons in the header remain separate keyboard actions.
Chrome rendered the desktop and touch layouts. The phone and iPad examples use simulated
platform services. They do not verify device installation, real sync, recording or transcription.

## Pick up a project

Open **Project notes**. Each message identifies the device that sent it. A checklist
and code from one computer sit beside a link from the browser and a PDF from another computer.
The code in the chat is sample content. For a working integration, see the [agent API](../agent-api.md).

![Project notes with a checklist, code, a project link, and a PDF from three devices](hero-desktop.png)

## Take the trip offline

Open **Weekend trip** on a phone to find the train time, map and packing list. In a separate
chat, the offline banner and the status below each voice note show that the recordings
are still on the device. Wait for sync before clearing local data.

| Weekend trip | Voice notes waiting for a connection |
| --- | --- |
| ![Phone showing the train time, a map link and the packing list](mobile-weekend-trip.png) | ![Dark phone layout with two locally saved voice notes and the latest one highlighted](mobile-offline.png) |

When transcription succeeds, the text appears in the recording card.
This iPad example uses a Polish transcript supplied by the [test bridge](../../apps/web/e2e/ipad_voice.py).
See [voice notes](../voice-notes.md) for recording, sync and retry behavior.

![Weekend trip on an iPad layout with a 12-second voice note and a Polish transcript about train times](voice-notes.png)

## Find and inspect an image

Search for `design` in the sidebar. Open the image in **Design references**.
Use **Copy image** to copy it or Escape to return to the chat.

![Dark theme with the chat list filtered to Design references and its image attachment](dark-search.png)

![Full-window preview of the Calm workspace image with copy and close controls](image-preview.png)

## Check a device grant

Compare **All contexts** with **Own contexts** before changing a grant.
The [device access guide](../operations/device-access.md) explains what happens to local
work when you restrict access. Agent keys belong to a separate section on the same page.

![Device access with one unrestricted computer, two limited installations, and an empty agent key form](device-access.png)

## Reproduce the screenshots

Use the [development setup](../development.md) and a fresh local Vite server.
Stop any other Vite process for this checkout first. From the repository root, after
`pnpm install --frozen-lockfile`, start the server with the mobile flag for the iPad route.

```sh
VITE_MDC_MOBILE=true pnpm --filter @mdc/web dev --port 4173 --strictPort
```

In a second terminal at the root, use installed Google Chrome. Check
`python3 --version` and use Python 3.12 for parity with CI.

```sh
gallery_env="$(mktemp -d)"
python3 -m venv "$gallery_env"
. "$gallery_env/bin/activate"
python -m pip install playwright==1.58.0
MDC_SHOWCASE_CHANNEL=chrome python -B apps/web/e2e/showcase.py --ipad
```

The [capture script](../../apps/web/e2e/showcase.py) writes seven PNGs here and prints
`PASS`. For a preview, set `MDC_SHOWCASE_DIR` to an empty temporary directory.
Without Chrome, run `python -m playwright install chromium` and omit
`MDC_SHOWCASE_CHANNEL=chrome`. On the ordinary development server omit `--ipad` as
well. That run leaves the iPad PNG untouched. Stop the server with Ctrl+C.

The script uses fresh browser contexts, a fixed clock, reduced motion and loopback HTTP.
It resets the [synthetic device list](../../apps/web/e2e-device-api.ts) before the access
capture. Run it separately from tests that rename devices. Never supply credentials,
grant microphone access or use a live account for these shots.

Review each changed PNG at full size and in the rendered [project README](../../README.md)
or this gallery. Check the visible controls, text wrapping, light and dark colors, names,
links, file sizes and alt text. Browser versions and system fonts can affect pixels.
Keep the original captures free of overlays and private data.
