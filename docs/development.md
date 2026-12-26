# Local development

Clone the [repository](https://github.com/pbuchman/multi-device-context), switch
to its root and follow the [quick start](../README.md#quick-start). Check
`node --version` and `pnpm --version` against [.node-version](../.node-version)
and `packageManager` in [package.json](../package.json). Use a Git checkout
so Vite can stamp the UI build. No production configuration is needed.

## Reproduce a problem with pinned chats

1. On the quick-start server, open [the pin fixture](http://127.0.0.1:4187/e2e.html?pins)
   at desktop width. Choose **Website handoff** and type a draft without sending.
2. Open **Options for Website handoff** and choose **Pin chat**. The chat
   should move into the pinned group and the unsent text should stay in place.
   Unpin it. The draft should still be there.
3. Find the pin handlers in [App.tsx](../apps/web/src/App.tsx) and compare
   the fixture's behavior with the [browser assertions](../apps/web/e2e/pinning.py).
   For a change to the row itself start with [Material 3](material.md).
   For changes to shared pin state also check [ordering in the API](agent-api.md#http-contract).

Run the smallest relevant test during editing. For example, run
`pnpm vitest run apps/web/src/material.ui.test.tsx` for the settings controls
or `pnpm test:agent` for CLI pagination and retries. The latter runs the shipped
CLI against synthetic responses. It never needs a saved agent key.

For the pin regression keep Vite running. In another terminal at the root,
use a disposable virtual environment. Check `python3 --version` and use the
Python 3.12 executable for parity with Quality.

```sh
test_env="$(mktemp -d)"
python3 -m venv "$test_env"
. "$test_env/bin/activate"
python -m pip install playwright==1.58.0
python -m playwright install chromium
MDC_E2E_URL='http://127.0.0.1:4187/e2e.html?pins' python apps/web/e2e/pinning.py
```

The browser test checks acknowledgment, reordering and draft preservation
on desktop and touch layouts. Expect exit code zero. Run
`pnpm vitest run apps/web/src/pinning.ui.test.tsx` to test a failed
write, blocked duplicate input and retry. Browser tests in [Quality](../.github/workflows/quality.yml) default to port
4173. If a port is busy, leave the existing process alone, pick a free port and
match it in the server command, browser URL and test override. Run one Vite
process per checkout. For iPad captures use the [gallery setup](showcase/README.md).

## Check a branch

Stop the fixture before switching builds. On macOS, resolve the temporary
directory for this shell before running the suites. The protected vocabulary
import rejects symlinked paths, including paths through `/var` on macOS.

```sh
export TMPDIR="$(node -p 'require("node:fs").realpathSync(require("node:os").tmpdir())')"
```

From the root, run the [branch checks](../AGENTS.md#before-pushing) and the
affected tests from the [matrix](maintenance.md#change-matrix). To exercise the
main local suites and builds, use the following commands. Install JDK 21 for
the last command and check `java -version` in the same shell.

```sh
node --test scripts/ci/*.test.mjs
pnpm test
pnpm build:web
pnpm --filter @mdc/server build
pnpm test:rules
```

The rules suite starts local Firestore and Storage emulators on ports 18080
and 19199 using [demo settings](../firebase.json), then shuts them down. The
first run needs network access to download emulator binaries. Keep other
emulator runs separate. Use the [Quality workflow](../.github/workflows/quality.yml)
for the remaining browser, migration, packaging, audit and secret scan steps.

On a Mac with full Xcode installed but Command Line Tools selected, run
`DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer xcrun swift test --package-path apps/mobile/ios/SessionCore`
to use XCTest without changing the system selection.

## Diagnose the boundary

| Symptom | First check |
| --- | --- |
| The demo asks for login or shows an empty workspace | Use the complete `/e2e.html?showcase` path on the Vite dev server. The production build excludes the fixture. |
| Playwright cannot launch | Install the matching browser from the same Python environment that runs the test. |
| Rules or operations tests report import failure or an unsafe private directory | Resolve the temporary path above and rerun. Keep the file ownership and mode checks intact. |
| A chat appears locally but an agent cannot find it | Confirm it has synced. Verify the origin and filter, then follow [agent lookup](agent-api.md). |
| An upload is pending or the response was lost | Preserve the local queue and original IDs. [Trace the upload](architecture.md) before retrying. |
| A real client shows stale UI or fails to connect | Check the [installed and hosted layers](updates.md) and [service verification](operations/deployment.md#verify-the-deployment) separately. |

Record the commit, platform, steps, expected and actual results. Use fictional
data for reproductions. Never attach credentials, private messages or raw logs
to a public report.
