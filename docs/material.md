# Building a Material 3 Expressive view in Multi Device Context

Find the object and entry in the [inventory](material-inventory.json). Each entry names its source and test relative to `apps/`, template, trigger, states, recovery and journey. Follow the actual route in [App](../apps/web/src/App.tsx) or [iPad workspace](../apps/web/src/IosWorkspace.tsx). Keep one account, device and chat ID across navigation. Titles are mutable display text. A new task needs an entry, return path, persistence policy and test. For edits retain the existing parent and order. Append after the last peer in that section unless the brief specifies a position. Remove a row only after checking saved settings, shortcuts, deep links, focus and pending work.

## First matching template

Use named exports from [material.tsx](../apps/web/src/material.tsx) and [the chat components](../apps/web/src/workspace-view.tsx). Keep these slots in reading order.

| Purpose | Root and ordered content |
| --- | --- |
| Confirm a consequential action | [WorkspaceDialog](../apps/web/src/workspace-overlay.tsx) with title, scope and identity, consequences, feedback, DialogActions with cancel then destroy or confirm. Change chat and message deletion copy in the corresponding panel in App.tsx and check the matching iPad dialog in IosWorkspace.tsx. Sign-out has separate consequences and local data counts. |
| Choose an immediate action | WorkspaceDialog, object details, Command intent option in priority order, removeOption last. Keep keyboard context menus in ChatContextMenu. Selection with an explicit commit uses Choice then DialogActions. |
| Enter or recover | Gate with brand, heading, explanation or alert, Command intent enter. AccessPanel owns device access and passkeys. Preserve platform and provider handoffs. |
| Independent preferences | Standalone SettingsScreen title, then one SettingsSection title per named group. Inside the existing Settings dialog keep WorkspaceDialog and insert rows in place. Use SettingSwitch for immediate booleans, SettingValue for read-only label and plain string value, Choice for a finite selection. No extra header, icon, description, status, badge, save or back action unless required. |
| Edit one record | Native form, labeled Field or Multiline, validation near the field, DialogActions with ordinary Cancel then Command intent submit. See [DeviceNameEditor](../apps/web/src/device-name-editor.tsx). Keep the existing rename form and field IDs for chat titles. |
| Find and inspect | ChatSidebar with search, list and account, ChatTopbar with identity and sync, scrollable timeline of ChatMessage, ChatComposer. Preserve the single sidebar and selection through the 839px drawer breakpoint. Narrow screens dismiss the drawer first. Devices use AccessPanel with AccessPage and AgentKeys. Technical details use the existing iPad diagnostics list. |

For a chat-only warning, edit the `delete-context` branch in App. Leave the
shared message-deletion suffix unchanged. Compare `deleteChat` in IosWorkspace.
Update both when the scope or consequence applies to both clients. A change to
one platform's handoff should describe only that platform.

Real URLs remain anchors. Use Command with no intent for a secondary command. Only submit submits a form. For a non-form primary action use confirm. Reserve destroy for the destructive confirmation. Icon commands require a stable accessible name. Storage, pending flags, errors and retries belong to the controller. Keep native controls for file selection and playback behind their existing owners.

## Compact conversations

Keep the heading and sync status in one bar. The selected row has a leading
mark, a rounded trailing edge and heavier type. Its device tint still describes
the source. Do not reuse the tint to indicate permission or connectivity.
An offline connection uses a diamond, a label and the warning pair.

Use **CommandGroup** for adjacent icon commands with one purpose. It labels a
group, leaves Tab order unchanged and connects only the buttons that are
present. Omit an unavailable action from the children. Keep a temporarily
disabled action mounted. Do not add a click handler or tab stop to the group.
In [ChatTopbar](../apps/web/src/workspace-view.tsx) the group is Refresh then
Chat options. In ChatComposer it is Record or Stop, if available, then Send.
Keep Add files and Paste outside that group. Use **DialogActions** for explicit
confirmation after an edit or a destructive choice.

```tsx
<CommandGroup label="Message actions">
  {canRecord && <Command intent="mic" aria-label="Record voice note" onClick={record}><WorkspaceIcon name="mic" /></Command>}
  <Command intent="send" disabled={!draft} aria-label="Send" onClick={send}><WorkspaceIcon name="send" /></Command>
</CommandGroup>
```

In the [iPad workspace](../apps/web/src/IosWorkspace.tsx) keep a visible
character and its vertical position while reflowing a long transcript.
Fall back to the message offset when the browser cannot locate a character.
Following new messages still takes priority at the bottom. Never persist
transcript contents to restore a reading position.

## Controls and status

Use the existing component for the job. Keep the order of actions, especially
Cancel before a destructive confirmation. A press can change corner radii
without moving the target. Avoid starting an animation just to show a dialog.
Use the effects timing for color, spatial timing for shape and emphasis timing
for switching state. Reduced motion keeps the final shape.

| Surface | Presentation | Recovery check |
| --- | --- | --- |
| Menus and dialogs | Connect neighboring options vertically. Separate destructive actions. Keep a visible focus ring over media. | Escape restores the opener. Cancellation keeps the destination and draft. |
| Voice | Keep the elapsed time aligned with Stop. Use the playback state to shape the Play button and a labeled slider with a 48 px minimum. Let long time codes wrap. | Failed transcription keeps the error color and wording. Retry the original item. Avoid repeated announcements on every level change. |
| Access and settings | Use the saved light, dark or system choice across entry points. Highlight the target device. Group related setting rows with short inner corners. | The label and switch remain one target. Keep the passkey and confirmation steps independent of the theme. |
| Update | Place progress and any retry beside the installed version. Keep the update notice scrollable at large type. | Check that Stop is available while an update is offered and the keyboard is open. |
| Local surfaces | Follow the platform guides. Electron recovery can render without the hosted UI. The Android recorder uses Views and the iPad import sheet uses UIKit. | Retain OS-owned permission, preview, notification, sharing and installer behavior. |

## Runnable settings example

Run `pnpm vitest run apps/web/src/material.ui.test.tsx` for the [complete example and keyboard test](../apps/web/src/material.ui.test.tsx). For a single isolated view put **one** file `apps/web/examples/View.tsx` in the repository, outside production. Use a default export named View, no props, no additional wrapper or providers. Preserve supplied English capitalization. Store each temporary boolean with useState in View, pass the setter directly, and let unmount reset it. Never add a route, service, dependency or production inventory entry for an exercise. The shared import supplies styles. Use this exact structure.

```tsx
import { useState } from "react";
import { SettingsScreen, SettingsSection, SettingSwitch, SettingValue } from "../src/material.js";

export default function View() {
  const [preview, setPreview] = useState(true);
  return <SettingsScreen title="Messages">
    <SettingsSection title="Display">
      <SettingSwitch label="Show previews" checked={preview} onChange={setPreview} />
      <SettingValue label="Device" value="Work laptop" />
    </SettingsSection>
  </SettingsScreen>;
}
```

A rename retains the state owner, position and default. An additional current value is a sibling, including for device, folder, network and location names. If a value is absent display Unknown. Never infer a permission from it.

```diff
-      <SettingSwitch label="Show previews" checked={preview} onChange={setPreview} />
+      <SettingSwitch label="Preview messages" checked={preview} onChange={setPreview} />
       <SettingValue label="Device" value="Work laptop" />
+      <SettingValue label="Location" value="Office" />
```

Run `MDC_UI_EXAMPLE="$PWD/apps/web/examples/View.tsx" node --test scripts/ci/material-source.test.mjs` for that file. For any missing control or default, extend the smallest shared owner, add the role to this table, runnable example and positive and negative tests together, then use it. Resolve genuine product conflicts before choosing an exception.

## Roles and transitions

[material.css](../apps/web/src/material.css) defines every role and numeric scale. [theme.css](../apps/web/src/theme.css) owns the shared layout. Honor explicit light or dark and follow OS appearance in system mode. Pair bg, side, surface and soft with ink or muted, accent with on-accent, selected with on-selected, danger with on-danger, error-container with on-error-container. Use outline for fields and line for separators. Origin tints stay in [the account palette](../apps/web/src/context-origins.ts). A missing origin gets neutral treatment. Never use device color for authorization.

Use headline for entry, title for dialog and conversation, row for compact titles, body for content, body-small for lists, label for commands, support for metadata, code for monospace. Use the system fallback if Inter is unavailable. Related text, icons, rows, insets, sections and groups use 4/8/12/16/24/32 CSS px. Fields, panels, sheets and pill controls use field, panel, sheet and full radii. Flat rows, raised composer and floating overlays are distinct. Hover and pressed layers, visible keyboard focus, selected weight and disabled opacity stay in theme.css. Reduced motion removes transitions. Keep 48px touch targets, 32px fine pointer rows, safe insets and one timeline scroller. The measured position, progress, audio, resize and origin exceptions are bound in [the source check](../scripts/ci/material-source.test.mjs). Remove an exception with its last use.

Keep loaded data during refresh. Distinguish loading, no matches and denial. Do not retry a non-idempotent request on uncertain receipt. Reconcile ID and revision first. Disable duplicate submits while pending, retain drafts on failure, announce successful writes once. Cancel, Escape and platform Back close the top layer without writing. Restore opener focus and scroll, or focus a remaining neighbor or empty state after deletion. Keep failed sync visible with the valid retry. Follow per-client recovery in the inventory.

The Expressive roles preserve line heights. Use title-emphasis for the active
conversation and row-emphasis at the narrow breakpoint. Use label-emphasis
for selected controls and tabular digits for elapsed time. The tonal and
on-tonal pair groups the chat tools. Selected and on-selected distinguish
recording readiness. Stop has a red square on the error container.
Use connected corners inside a group and the bubble radius outside.
An isolated command has two rounded ends. A press changes the corners
without changing the hit area. Use motion-effects for paint, motion-spatial
for shape and motion-emphasis for a change of mode. Do not wait for motion
to finish before restoring focus or saving. Supply a static equivalent for
reduced motion and test forced colors.

## Verify from the repository root

Use Node 24.23.0 and pnpm 10.29.3. Commands below target synthetic data on loopback. Install Python Playwright 1.58.0 and its Chromium in a test environment.

```sh
pnpm install --frozen-lockfile
node --test scripts/ci/material*.test.mjs
pnpm check:fast:android
pnpm test:web
pnpm test:mobile
pnpm build:web
pnpm --filter @mdc/web dev --port 4173 --strictPort
# in another terminal
python3 apps/web/e2e/context_ui.py
python3 apps/web/e2e/expressive_controls.py
python3 apps/web/e2e/pinning.py
python3 apps/web/e2e/device_names.py
python3 apps/web/e2e/showcase.py
```

Open /e2e.html?pins on that server. Select Website handoff, type a draft, use Shift+F10 on Meeting notes, rename and cancel, then save. Verify focus, draft and selection. Repeat with failed pin, retry, refresh and Escape on deletion. Check narrow, desktop, 200% text and both themes. /e2e.html?showcase uses fictional files, ?voice&android simulates recording and ?deviceNames&access simulates device management. The production Vite build starts at index.html and excludes these fixtures. Review intended screenshot changes outside CI.

See [Android](material-android.md), [UIKit](material-uikit.md), [Electron recovery](material-recovery.md), [deployment](operations/deployment.md) and [distribution](updates.md). Preserve OS menus, dialogs, sharing, keyboard, permissions and provider screens. A browser fixture cannot certify installed behavior.

## Compare a change with its baseline

Use the [density comparison](../apps/web/e2e/expressive.py) with the same
Chrome, axe-core script, fixed fixture clock, language, viewport and root
text scale on both revisions. Serve each revision on a separate loopback
port. The following example uses 4195 and 4196. Store the outputs outside
the checkout. Use the locked axe-core dependency for both runs.

```sh
out="$(mktemp -d)"
axe="$PWD/node_modules/axe-core/axe.min.js"
python3 apps/web/e2e/expressive.py --url http://127.0.0.1:4195 --axe "$axe" --out "$out/before" --baseline
python3 apps/web/e2e/expressive.py --url http://127.0.0.1:4196 --axe "$axe" --out "$out/after" --before "$out/before"
```

Open the generated comparison in `after/index.html`. Compare each case with
its own baseline, including the first and last scroll positions. Reject fewer
complete messages or chat rows, a shorter readable fragment, smaller type or
targets, unreachable actions, lost drafts and serious or critical axe results.
The count of painted characters is a geometry estimate. Read the matching
screenshots to check meaning, clipping and layout. The [iPad rotation test](../apps/web/e2e/ipad_reading.py)
uses the synthetic bridge, a mobile web build and WebKit. It covers portrait,
landscape, split view and keyboard changes separately from the UIKit probe.

## 0.12.0 comparison

The reference was Preview 0.11.1 (`178f2e4`). The [Quality job](../.github/workflows/quality.yml)
uses the [same test](../scripts/ci/expressive-comparison.sh) on both sides
of a PR. Download `expressive-comparison` and open `after/index.html`.
The 48 pairs include 320 × 640 touch and 1440 × 920 desktop at normal and
doubled text size in light and dark. They cover different states from
the initial 0.11.0 exercise below.

| Compact fixture | Reference | Expressive |
| --- | --- | --- |
| Complete chats at 100%, desktop / phone | 5 / 5 | 5 / 5 |
| Complete chats at 200%, desktop / phone | 5 / 4 | 5 / 4 |
| Complete messages at the bottom at 100%, desktop / phone | 2 / 1 | 2 / 1 |
| Complete messages at the bottom at 200%, desktop / phone | 1 / 1 | 1 / 1 |

These are measurements from Chrome on macOS with the seeded fixture.
Compare each platform with its own baseline. Check the [iPad import](../apps/web/e2e/ipad_import.py)
and [voice](../apps/web/e2e/ipad_voice.py) probes on the mobile build as well.
The [owner inventory](material-inventory.json) maps controls and OS boundaries
to tests. A passing unit test alone cannot establish visual or device coverage.

## 0.11.0 migration evidence

We used the documented chat task because usage telemetry was unavailable. The baseline was f7a7144 with a clean tracked tree. The gates were no extra commands, no loss of full rows or messages at the same text size, no lost selection or draft, one write per action, and no serious or critical axe results. We preserved React, Electron, Capacitor, Android Views, UIKit and system-owned handoffs. The only server page is the static entry document.

| Synthetic task | Before | Migrated |
| --- | --- | --- |
| Desktop 1440 × 920, search and select, both themes | 5 chats at 32 px, 3 complete messages | 5 at 32 px, 3 messages. The first pilot lost one message, so code and attachment insets were adjusted. |
| Shift+F10, Rename chat, edit, Cancel or Save | Four actions | Four actions. Cancel restores the original row. Pin failure, retry, repeated input, refresh and delete dismissal preserve the draft. |
| 320 × 640 touch drawer and timeline | 5 chats at 48 px, 1 complete message | Same. Enlarged text uses a focusable timeline and internal scrolling. |
| Voice recorder, Android API 36 at 360 × 720 dp | 5 launcher controls, 3 recording actions, 35.5 dp preference | Same counts, 64.5 dp preference, one action to save |
| Electron 45.7.0 recovery at 360 × 520 | 43 px retry | 48 px retry, one invocation, focus restored |
| UIKit drop sheet at 320 × 360 pt with doubled text | Heading and Cancel clipped | Both reachable by scrolling in Mac Catalyst |

The browser comparison used Chrome 159, en-US, Europe/Warsaw, reduced motion and a fixed fixture clock of 2026-12-26 14:30 CET. It covered both schemes, 100% and 200% root text, selection, editing, errors, account, access, phone voice controls, iPad bridge simulation and login recovery. The synthetic access API deliberately falls back to its legacy devices response after a 404. See [the rendered examples](showcase/hero-desktop.png) and the [browser suite](../apps/web/e2e/). CI includes the narrow text and recording with update cases. The source checks protect roles, geometry exceptions and inventory ownership. They do not prove every state renders correctly.

Two independent readers in isolated copies implemented a temporary Downloads section in Transfers, then renamed one setting and appended a read-only folder. The two stages produced identical accessibility trees and PNGs at 320 and 1280 px in each theme. Label click, Tab, Space and remount passed. Both readers identified the shared warning suffix and iPad counterpart. Keep chat-specific warning changes inside the delete-context branch. The final sentence also applies to message deletion. The test did not mount an exercise in the shipping app.

Physical hardware, provider authentication, real microphones, screen-reader speech and production data were outside these synthetic exercises. Keep those results distinct from CI and [release evidence](updates.md).
