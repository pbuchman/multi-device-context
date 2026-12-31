# iPad import sheet

**Add files or code → Drop a file** opens the only custom UIKit sheet in this
journey. [WorkspaceDropTarget](../apps/mobile/ios/App/App/WorkspacePresentation.swift)
owns the drop interaction. Keep the header, instructions and Cancel button in
that order. The whole sheet accepts exactly one data item. Unsupported or
multiple items receive the forbidden proposal. Cancel returns no selection.
A successful drop stages a file for separate confirmation in
[IosWorkspace](../apps/web/src/IosWorkspace.tsx). Never send it from the sheet.
The Files and Photos pickers, Quick Look, share panel, microphone permission and
system browser retain their system presentation.

Use `WorkspaceSheet` in the same source file for the native surface, content,
supporting text, action, outline and drop feedback. Its light/dark pairs follow
[material.css](../apps/web/src/material.css). UIKit uses system appearance,
independent of an explicit web theme. The 24 pt bold heading scales with
Dynamic Type title2 metrics. Instructions and Cancel keep platform text styles.
The vertical scroll view owns the safe area, a 24 pt inset and a 12 pt label
gap. Leave at least 48 pt for Cancel. Keep any new behavior in the same
controller and update [the isolated executable](../apps/mobile/tests/DropProbe.swift)
when the slot order or transitions change.

The tray symbol is decorative. Hide it when the margin above the text cannot
fit it. The soft panel uses ink and muted text. A single supported drag
changes it to selected and on-selected and tightens its corners from 28 to
16 pt over 260 ms. Reduce Motion applies the final state immediately.
Reset on an unsupported proposal, exit, end or drop. Keep the whole sheet
available to the drop interaction. The panel and symbol have no hit targets.

The renderer keeps the file name, size and captured destination above the
confirmation controls. Cancel discards the staged handle and leaves the
chat and draft intact. **Preview file** requests the system preview with the
existing item identity. Keep these paths separate from sending.

From the repository root with the pinned Node and pnpm versions, run

```sh
node --test apps/mobile/tests/ios-drop.test.mjs
pnpm vitest run apps/web/src/IosWorkspace.ui.test.tsx -t 'stages Drop a file'
```

For the renderer fixtures use Python Playwright 1.58.0 with WebKit. From
the repository root build and serve only the iPad assets on loopback.

```sh
VITE_MDC_MOBILE=true VITE_MDC_APP_ORIGIN='' pnpm --filter @mdc/web exec vite build --outDir dist-ipad
python3 -m http.server 4173 --bind 127.0.0.1 --directory apps/web/dist-ipad
# In a second terminal
python3 apps/web/e2e/ipad_import.py
python3 apps/web/e2e/ipad_reading.py
```

The [import fixture](../apps/web/e2e/ipad_import.py) checks preview,
confirmation, cancellation and diagnostics, including 320 px at 200% text.
The [reading fixture](../apps/web/e2e/ipad_reading.py) follows a sentence
through rotation, keyboard and split-view changes in both schemes. They
simulate the bridge and keyboard. Neither opens a real file or account.
Stop the server after the tests.

On an Apple Silicon Mac with Xcode, run the UIKit probe with no credentials,
profile, physical device or production build. Use a new directory each time.

```sh
out="$(mktemp -d)/frames"
DEVELOPER_DIR=/Applications/Xcode.app/Contents/Developer \
  bash apps/mobile/tests/ios-drop-probe.sh catalyst "$out"
open "$out"
```

The [iPad workflow](../.github/workflows/ipad.yml) runs the same source in a
separate test application on its disposable simulator and records the
`ipad-drop-sheet` artifact. The probe checks the heading trait, unbounded
instructions, horizontal fit, presence of the drop interaction, reachability
of Cancel and exactly one nil callback when activated. It captures both
schemes at 520 × 360 pt and at 320 × 360 pt with the title and instruction
fonts explicitly doubled. This stress case does not change system preferences.
The `-accepting` images exercise the feedback method directly. The probe
also checks that restoring the idle state preserves content size and leaves
the selection callback untouched.

## Expressive comparison

The Mac Catalyst probe before and after the Expressive changes recorded
identical bounds in both schemes. At 520 × 360 pt the heading began at
y = 103 pt and the 472 × 48 pt Cancel button began at y = 210 pt.
With doubled text at 320 × 360 pt the tray disappeared, the heading began
at y = 24 pt and the content remained 461 pt tall. At the end of the scroll
the 272 × 48 pt Cancel button occupied y = 288–336 pt. The probe verified
one cancellation in each case.

## Pilot observations

The original revision `f7a7144` and the migrated sheet were rendered using
Mac Catalyst, Xcode 27.2, English labels and no file. At regular size both
had one 472 × 48 pt Cancel button, activated once. At the narrow size the old
heading started at −18 pt and Cancel ended at 379 pt without scrolling. The new
heading starts at 24 pt. Scrolling the 461 pt content to the end brings the
272 × 48 pt button fully into view at y = 288–336 pt. Both appearances passed.
These measurements cover the custom UIKit panel. Verify actual drag delivery
from Files, interactive dismissal, VoiceOver, system text size changes and
return to the selected chat on a designated test iPad separately.
