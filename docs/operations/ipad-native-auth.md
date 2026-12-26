# iPad native authentication rollout

Choose the installation type before configuring the app. A normal unsigned
[simulator build](../../apps/mobile/README.md#ipados-simulator-development)
can test the unavailable gate without identity metadata. The
[read-only pilot](#read-only-pilot-boundary) binds one enrollment to its owner
and epoch. A [workspace build](ipad-workspace.md) uses a separate enrollment
and a revocable editing approval. Neither installation is a public Preview.

## Native session prerequisites

- Keep iPad authorization off until the corresponding environment and identity
  are approved. CI, provider qualification and a [private device installation](../ipad-development-install.md)
  require separate evidence.
- Reuse the existing identity scheme, Google connection and audience, not the existing web or Desktop/Android client IDs. Use one iPad-specific public native Auth0 client with exact iPad redirect, authorization-code S256 and no client secret. Do not change any existing clients or grant scopes. Keep provider creation and enablement in the explicitly approved environment only.
- After local tests, provision the app-specific configuration in an isolated staging deployment through its existing protected runtime package workflow. `MDC_IOS_AUTH_ENABLED` defaults off; `MDC_AUTH0_IOS_CLIENT_ID` and `MDC_AUTH0_IOS_REDIRECT_URI` have to match the native iPad build exactly; `MDC_IOS_TEST_OWNER_UIDS` is a private allowlist of approved opaque synthetic owner IDs, not emails. Never put allowlists, credentials, proofs or tokens in the bundle or test evidence. Start only with an approved synthetic identity and a suitably restricted native Firebase configuration; the regular web and Android public config schema is unchanged.
- Build shippable renderer assets with `pnpm --filter @mdc/mobile ios:sync --release` before an Xcode archive. This refuses fixture configuration and the renderer contains no `mobile-config.json`; its network and subframes are disabled. The native `MdcNativeIpadAuth` bundle dictionary is the only control-plane source (`origin`, `issuer`, `clientID`, `audience`, `redirect`). Add the app-specific `MdcNativeFirebaseProjectID`, `MdcNativeFirebaseAppID` and matching `MdcNativeFirebase-Info.plist` only via the approved staging/signing workflow. Never substitute web configuration, a private key, a test fixture or a user's credentials.
- Verify callback/cancel, one installation across lost-response recovery and relaunch, owner- and device-bound Firebase identity, cross-device same-owner sync, denial for a different owner, token refresh, account switch and reconnect, and payload/file integrity. Repeat legacy web, Desktop and Android access. A healthy API or unsigned generic build alone does not establish provider acceptance.
- Before enabling iPad writes, verify an already-authenticated synthetic iPad installation can be fenced without affecting a second installation on the same account. Disabling the iPad API option stops new iPad requests to that API; it does not by itself revoke access using already-issued native Firebase credentials. Reversibility requires a tested per-installation grant/proof recovery or revocation and no automatic recreation after revoke. Do not revoke an entire Firebase user session as an iPad-only rollback.
- For local and staging work, use a dedicated synthetic simulator rather than an existing simulator someone is viewing. Record the exact runtime and test results. The iPadOS 18/device run and signed private installation are separate; obtain approval before registering a physical device, using a paid program, or distributing a signed build.

## Read-only pilot boundary

- The server's installation platform is authoritative, not the bundle flags,
  token hints, or a test write-admission receipt. App-layer device mutations
  and direct Firestore context/item mutations are unavailable to the pilot
  installation, including after a client-side flag change. Existing browser/Desktop/Android device
  routes and scoped reads remain unchanged. The separate operator/agent
  credentials and lifecycle actions are not iPad write permissions. The legacy
  context-origins lookup can allocate palette records. The
  [mutation guard](../../apps/server/src/device-access.ts) rejects a pilot
  session on that route. The native iPad UI does not call it.
- Before a separately authorized rollout, use the trusted deployment operator
  to audit device metadata as counts only: total trusted device records and
  counts for each supported platform (browser, desktop, android, ios). Report
  only aggregates, not record contents or identifiers. A nonzero remainder
  means missing or unknown platforms. Stop the rollout and reconcile via a
  separate reviewed owner-approved workflow; do not silently grant writes,
  pick a legacy default, or modify live documents during the audit.
- An approved smoke may enroll one new iPad installation (control-plane
  metadata), confirm own read scope, close/reopen without a second enrollment,
  and sign out. Fresh own installations can only read contexts they originated;
  a previously existing desktop context should not be made visible simply to
  satisfy a production test. Do not edit/delete existing user data or enable
  all or writes to force a positive fixture. Local tests cover positive file
  and content behavior separately.
- A change or loss of the server-side device grant takes effect for Firestore
  on the next authenticated operation regardless of token age. Route disabling
  alone is not a Firebase revocation. Follow [workspace revocation](ipad-workspace.md#revoke-or-roll-back)
  for installations separately approved for editing.

### Own-only read-only pilot selector

- The protected runtime package may select exactly one opaque canonical UID with
  MDC_IOS_READONLY_PILOT_OWNER_UID. It must also appear in MDC_IOS_TEST_OWNER_UIDS
  and iPad authorization must already be enabled. Absence is the default and does
  not reclassify any existing grant. The pilot takes precedence over write-test
  admission and only allows a new explicitly marked own installation or exact
  replay, never an old unmarked iPad proof or a second different enrollment.
- Protect the private installation/owner slot and epoch; never expose or copy
  them. Direct Firestore Rules and device-aware API/file reads require the same
  signed epoch, active durable marker and matching owner slot. The API reads
  that authority in one current Firestore transaction for each protected check;
  the session route issues a token only after a coherent proof/binding read
  returns. A corrected slot does not reopen a retired marker. If an operator or system writes
  all onto the pilot grant, access fails closed rather than widening or
  silently downgrading. Native pilot account-settings/palette access is unused
  and blocked; browser/desktop/Android and unmarked iPad policies are unchanged.
- Under a separately reviewed and approved operator integration only, retire the
  exact pilot marker and keep its bound slot and prior records. A retained token
  can no longer begin protected reads. The [local operator tool](ipad-pilot-operator.md)
  provides count-only preflight and strict normal retirement, with no HTTP endpoint.
  Exercise the exact scoped procedure and a healthy peer before enabling real
  sign-in. Disabling config alone does not
  retire Firestore access; do not remove the marker to free the slot, revoke an
  entire account, or promise recall of a response already handed off.

### Production exception is not rollout authorization

- If the owner explicitly declines staging, document that exact exception for
  the owner-only pilot plus the original scope. Keep independent local emulator
  acceptance, the zero historical iPad preflight, trusted production Auth0 and
  Firebase pin verification, approved assembly/signing and a separately
  reviewed exact operator retirement procedure. No provider changes, paid
  services, account access or rollout are implied by the exception.
- A separately authorized trusted operator must report only aggregate counts
  scoped to the verified owner: zero historical unmarked iPad devices and no
  pre-existing pilot slot or marker, plus the missing/unknown platform audit.
  Stop on a nonzero count. Old direct Firebase grants cannot be retired simply
  by selecting this owner. Do not silently downgrade, migrate, or copy a
  previous grant or remove existing data to pass this preflight.
- Keep `MDC_IOS_AUTH_ENABLED` off and `MDC_IOS_READONLY_PILOT_OWNER_UID`
  unset while applying reviewed Firestore Rules for the initial pilot, then
  verify the deployed Rules release ID/source, compatible Storage rules and
  unaffected browser/Desktop/Android behavior. Deploy the matching API and
  verify the actual service build separately from the UI build. Only then may
  a separately approved exact runtime package select the owner and enable
  the pilot. At exit retire the exact marker first, then withdraw selector and
  iPad access; keep compatible denying Rules and verify already-issued
  credentials on both enforcement layers and an unaffected peer.
- The owner slot binds one logical enrollment/proof, not a physical device or
  hardware attestation. Missing or drifting slot denies reads; a retained
  installation marker prevents accidental new reservation. The independently
  bound exact marker can still be retired while the slot is unavailable, and
  restoring the slot must not restore retired authority.

## Verify the boundary

1. Run the [native session tests](../../apps/mobile/ios/SessionCore/Tests/MdcSessionCoreTests/)
   with `swift test --package-path apps/mobile/ios/SessionCore`. Exercise the
   server's [approval and revocation tests](../../apps/server/src/ios-workspace.rules.test.ts)
   with `pnpm test:rules`. Check one authorized installation and an unaffected peer.
2. For the pilot, follow [unsigned assembly](ipad-pilot-assembly.md) and
   [preflight and retirement](ipad-pilot-operator.md). Keep both
   `MdcNativeIpadWritesEnabled` and `MdcNativeIpadWorkspace` absent or false.
   Never convert a pilot proof into a workspace proof.
3. For an approved workspace, verify the [device acceptance cases](../ipad-development-install.md#verify-the-workspace-on-a-device).
   Authentication alone does not grant writes. Test known synthetic attachment
   export, cancellation before handoff, denial after loss of access and cleanup
   of temporary bytes. A file already handed to a destination is outside the
   application's control.
