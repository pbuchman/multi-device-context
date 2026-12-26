# iPad workspace activation and rollback

Follow [native authentication](ipad-native-auth.md) for the private build and provider requirements. The workspace starts disabled. One Firestore approval can authorize one account and one enrolled iPad at a time. The native Auth0 allowlist still governs which accounts can enroll and exchange their proof. Use a workspace owner from that allowlist outside the configured read-only pilot cohort.

Deploy the Firestore indexes (including descending item creation time and pinned contexts) and wait for them to become ready. Deploy the new rules and server before activation. After retiring the previous pilot, remove its owner from `MDC_IOS_READONLY_PILOT_OWNER_UID` while keeping the approved UID in `MDC_IOS_TEST_OWNER_UIDS`. Enable iOS auth only with the verified native client and redirect. `GET /api/ios/workspace-version` returns `{"version":1}` when the iPad session endpoint supports this protocol. The response describes server compatibility. The installation still needs a separate approval.

The [private installer](../../.agents/skills/mdc-ipad-reinstall/scripts/reinstall.py)
sets `MdcNativeIpadWorkspace` and `MdcNativeIpadWritesEnabled` in the
disposable workspace build. The [native bridge](../../apps/mobile/ios/App/App/CapacitorView.swift)
selects the workspace on iPad and skips the legacy write driver. Neither flag
substitutes for server approval.

## Activate the exact installation

1. Enroll the workspace-capable build on the intended iPad. Read **Settings → iPad diagnostics → Installation ID**. The browser's [device list](../../apps/web/src/AccessPage.tsx) only displays the first eight characters. Confirm the full UUID against an independently authorized owner device record. A name or prefix alone cannot identify the target.
2. With the authorized operator identity for the intended Firebase project, create an owned mode `0600` JSON file inside an owned mode `0700` directory outside the checkout. Include only `project` (exact project ID), `uid` (canonical Auth0-derived Firebase UID) and `deviceId` (verified UUID). The [operator](../../apps/server/src/ios-workspace-operator.mjs) refuses demo projects and emulator settings.
3. Build the operator from the same revision as the server. Select the same Firebase project in the environment and in the approval file.

   ```sh
   pnpm --filter @mdc/server build:ipad-workspace-operator
   MDC_IOS_OPERATOR_PROJECT="<project>" node apps/server/dist/ios-workspace-operator.js status /absolute/private/approval.json
   MDC_IOS_OPERATOR_PROJECT="<project>" node apps/server/dist/ios-workspace-operator.js approve /absolute/private/approval.json
   ```

4. While online, choose **Settings → Check editing access** on the iPad and verify **Editing** in **iPad diagnostics**. The new app sends `x-mdc-ios-workspace: 1` on its Auth0 and installation-proof exchange. The server includes `"workspace":true` only for the exact active approval and issues a Firebase token bound to its generation. Verify that the iPad can create a context, attach a file, and record a voice note.
5. To grant all-device access, use the existing hosted Access passkey flow for that exact UUID. An `own` installation can write to its own contexts. An `all` installation can also access other devices' contexts and change account settings and the voice dictionary. Changing the mode takes effect against existing workspace tokens.

The operator reports `approved`, `inactive`, `unavailable` for a different selected target, or `refused` for an invalid or failed command. Only the exact active target can be revoked. Repeat approval for an active target retains its generation. Commands use the operator's authorized Application Default Credentials and print only status.

## Revoke or roll back

Run the same operator with `revoke` and the same approval file.

```sh
MDC_IOS_OPERATOR_PROJECT="<project>" node apps/server/dist/ios-workspace-operator.js revoke /absolute/private/approval.json
MDC_IOS_OPERATOR_PROJECT="<project>" node apps/server/dist/ios-workspace-operator.js status /absolute/private/approval.json
```

Verify `revoked` followed by `inactive`. A previously issued workspace token now fails both Firestore authorization and the workspace API. A fresh exchange can resume read-only access to the iPad's own contexts. Older read-only Firebase tokens for that installation also stay own-only after passkey promotion or revocation. A new approval creates a new generation and the older workspace tokens stay invalid.

Revoke the approval before rolling back server or rules. The retained per-installation record enforces the own-only fallback for older tokens. Keep it when removing live approval, and keep the fallback rule when rolling back the application.

## Pilot installations

The read-only pilot has its own [operator and retirement procedure](ipad-pilot-operator.md). Its installation proof remains bound to its original pilot slot and epoch. Retired pilot proof fails session exchange, and replaying its enrollment operation fails. The workspace operator refuses any installation that has a pilot marker. An owner with a prior pilot slot can enroll a different workspace installation only after the exact prior pilot marker has been retired. Keep both the slot and the tombstone. For a workspace rollout, enroll a separate eligible installation under the configured workspace owner's native iOS identity.
