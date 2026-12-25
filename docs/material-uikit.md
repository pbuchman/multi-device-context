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
supporting text, action and outline. Its light/dark pair values follow
[material.css](../apps/web/src/material.css). UIKit uses system appearance,
independent of an explicit web theme. The 24 pt semibold heading scales with
Dynamic Type title2 metrics. Instructions and Cancel keep platform text styles.
The vertical scroll view owns the safe area, a 24 pt inset and a 12 pt label
gap. Leave at least 48 pt for Cancel. Keep any new behavior in the same
controller and update [the isolated executable](../apps/mobile/tests/DropProbe.swift)
when the slot order or transitions change.

From the repository root with the pinned Node and pnpm versions, run

```sh
node --test apps/mobile/tests/ios-drop.test.mjs
pnpm vitest run apps/web/src/IosWorkspace.ui.test.tsx -t 'stages Drop a file'
```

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
