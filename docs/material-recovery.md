# Electron recovery

[Inventory](material-inventory.json) · [Local document](../apps/desktop/resources/recovery.html) · [Behavior](../apps/desktop/resources/recovery.js) · [Layout](../apps/desktop/resources/recovery.css) · [Regression tests](../apps/desktop/src/recovery-ui.test.ts)

When configuration, workspace navigation or the renderer fails, [showRecovery](../apps/desktop/src/main.ts) loads a packaged file in the existing window. The hosted app and its preferences can be unavailable. The local document therefore follows the system scheme. Electron and the operating system still render the tray, menus and permission prompts. The server serves the web entry point for browser navigation.

Keep the local gate in reading order. Show the mark, one heading, explanation and recovery instructions, optional diagnostic, **Try again**, live status and tray hint. The whole document scrolls. A narrow or short window uses smaller insets. Keep one keyboard action at least 48 CSS px high. Let technical codes wrap.

Use the existing preload bridge. Render only bounded text and hide the diagnostic if unavailable. Retry disables the button and announces progress. On rejection in the same document, update the diagnostic, enable retry and restore keyboard focus if it was lost. A replacement recovery document starts fresh. Success navigates to the trusted workspace. There is no edit to cancel or queue to clear. Preserve CSP, file identity, the bridge and the native trust checks.

Keep the asymmetric brand mark, emphasized heading and tonal diagnostic
in the packaged stylesheet. Try again changes shape on press and while
pending without moving the button. Reduced motion skips the transition.
Check the keyboard focus ring on return, long diagnostics at 200% text and
the local document in each system scheme without a network connection.

## Update and verify

The [role source](../apps/web/src/material.css) supplies both schemes and typography. The isolated desktop update fixture builds from desktop and contracts alone. Its [offline copy](../apps/desktop/resources/recovery-theme.css) is a Vitest file snapshot. Change shared values in the source and regenerate the copy locally with the first command only for an intentional theme change. Review the diff. Ordinary checks use the remaining commands from the repository root.

```sh
pnpm vitest run apps/desktop/src/recovery-ui.test.ts -u
pnpm vitest run apps/desktop/src/recovery-ui.test.ts apps/desktop/src/recovery-diagnostics.test.ts apps/desktop/src/desktop-ipc.test.ts
pnpm --filter @mdc/desktop typecheck
MDC_APP_ORIGIN=https://example.invalid pnpm --filter @mdc/desktop build
pnpm --filter @mdc/desktop exec node scripts/check-package.mjs
```

Open `apps/desktop/bundle/dist/resources/recovery.html` in an isolated browser to inspect the generic fallback. A plain browser lacks the Electron bridge. To exercise the diagnostic and retry branches use the synthetic bridge in the regression tests. Never add a development bridge to the packaged page.

## Migration evidence

Desktop baseline `f7a7144` and the built candidate ran in isolated Electron 45.7.0 on macOS, with a synthetic preload, English text, reduced motion and a fixed certificate error. The scenario has no clock dependency. Tab to **Try again**, press Enter, attempt a second activation while pending, reject the request. In both themes one action produced one retry before and after the change.

| Measurement | Before | After |
| --- | --- | --- |
| 1180 × 800 at 100%, retry height | 43 px | 48 px |
| 360 × 520 at 100%, ready document height | 668 px | 520 px |
| 320 × 520 at 200%, failed document height | 1628 px | 1532 px |
| Keyboard focus after a rejected retry | Lost | Try again |
| axe-core 4.14.1 on failure, six size/scheme pairs | Serious contrast finding on two light views | No findings |

The synthetic flow checked keyboard input, visible focus, accessibility trees, horizontal fit and console errors. It did not establish screen-reader speech, live authentication, Windows rendering or an installed upgrade. The recovery assets require a desktop release.
