# iPad native authentication rollout

Follow the [implementation plan](../superpowers/plans/2026-12-11-ipad-native-auth.md) for the application boundaries and parity checks. This runbook is a checklist, not evidence that the iPad is ready to sign in.

- Keep iPad authorization off in existing environments. Prepare and independently review local commits against the latest `origin/main`; open one pull request only after the combined local implementation/review loop passes. Treat CI, merge, publishing, staged provider qualification, and private physical installation as distinct gates. Do not publish an unsigned simulator product as an installer.
- Reuse the existing identity scheme, Google connection and audience, not the existing web or Desktop/Android client IDs. Use one iPad-specific public native Auth0 client with exact iPad redirect, authorization-code S256 and no client secret. Do not change any existing clients or grant scopes. Keep provider creation and enablement in the explicitly approved environment only.
- After local tests, provision the app-specific configuration in an isolated staging deployment through its existing protected runtime package workflow. `MDC_IOS_AUTH_ENABLED` defaults off; `MDC_AUTH0_IOS_CLIENT_ID` and `MDC_AUTH0_IOS_REDIRECT_URI` have to match the native iPad build exactly; `MDC_IOS_TEST_OWNER_UIDS` is a private allowlist of approved opaque synthetic owner IDs, not emails. Never put allowlists, credentials, proofs or tokens in the bundle or test evidence. Start only with an approved synthetic identity and a suitably restricted native Firebase configuration; the regular web and Android public config schema is unchanged.
- Build shippable renderer assets with `pnpm --filter @mdc/mobile ios:sync --release` before an Xcode archive. This refuses fixture configuration and the renderer contains no `mobile-config.json`; its network and subframes are disabled. The native `MdcNativeIpadAuth` bundle dictionary is the only control-plane source (`origin`, `issuer`, `clientID`, `audience`, `redirect`). Add the app-specific `MdcNativeFirebaseProjectID`, `MdcNativeFirebaseAppID` and matching `MdcNativeFirebase-Info.plist` only via the approved staging/signing workflow. Never substitute web configuration, a private key, a test fixture or a user's credentials.
- Verify callback/cancel, one installation across lost-response recovery and relaunch, owner- and device-bound Firebase identity, cross-device same-owner sync, denial for a different owner, token refresh, account switch and reconnect, and payload/file integrity. Repeat legacy web, Desktop and Android access. A healthy API or unsigned generic build alone does not establish provider acceptance.
- Before enabling iPad writes, verify an already-authenticated synthetic iPad installation can be fenced without affecting a second installation on the same account. Disabling the iPad API option stops new iPad requests to that API; it does not by itself revoke access using already-issued native Firebase credentials. Reversibility requires a tested per-installation grant/proof recovery or revocation and no automatic recreation after revoke. Do not revoke an entire Firebase user session as an iPad-only rollback.
- For local and staging work, use a dedicated synthetic simulator rather than an existing simulator someone is viewing. Record the exact runtime and test results. The iPadOS 18/device run and signed private installation are separate; obtain approval before registering a physical device, using a paid program, or distributing a signed build.

## Read-only pilot boundary

- The server's installation platform is authoritative, not the bundle flags,
  token hints, or a test write-admission receipt. App-layer device mutations
  and direct Firestore context/item mutations are unavailable for every iPad
  installation during this pilot. Existing browser/Desktop/Android device
  routes and scoped reads remain unchanged. The separate operator/agent
  credentials and lifecycle actions are not iPad write permissions. The legacy
  context-origins lookup is also unavailable to iPads: it can allocate palette
  records, and the native iPad UI does not call it.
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
  alone is not a Firebase revocation. An editor grant and its independently
  tested runtime revocation remain distinct future work.

### Own-only read-only pilot selector

- The protected runtime package may select exactly one opaque canonical UID with
  MDC_IOS_READONLY_PILOT_OWNER_UID. It must also appear in MDC_IOS_TEST_OWNER_UIDS
  and iPad authorization must already be enabled. Absence is the default and does
  not reclassify any existing grant. The pilot takes precedence over write-test
  admission and only allows a new explicitly marked own installation or exact
  replay, never an old unmarked iPad proof or a second different enrollment.
- Protect the private installation/owner slot and epoch; never expose or copy
  them. Use the same signed epoch and currently active durable marker for direct
  Firestore and device-aware API/file reads. If an operator or system writes
  all onto the pilot grant, access fails closed rather than widening or
  silently downgrading. Native pilot account-settings/palette access is unused
  and blocked; browser/desktop/Android and unmarked iPad policies are unchanged.
- Under a separately reviewed and approved operator integration only, retire the
  exact pilot marker and keep its bound slot and prior records. A retained token
  can no longer begin protected reads. No operator endpoint or live invocation
  is shipped by this change; exercise the exact scoped operator procedure and a
  healthy peer before enabling real sign-in. Disabling config alone does not
  retire Firestore access; do not remove the marker to free the slot, revoke an
  entire account, or promise recall of a response already handed off.

## Increment acceptance

- Native attachment export uses the existing scoped download endpoint at the bundle-configured HTTPS origin. Test a known file from a displayed iPad context and compare its checksum with the source after saving through the system share sheet. Test not-ready and newly unauthorized attachments, changing context, sign-out, cancellation before handoff, and removal of private temporary bytes. A file already handed to a selected destination is outside the app's control.
- Do not set `MdcNativeIpadWritesEnabled` yet. Before write enablement, qualify initial provisioning of the this-device-only write receipt state, distinct from a missing or corrupted prior state. Only explicit read-back may reconcile an uncertain write; neither restarting nor repeating a normal submit may resubmit it. Exercise create/reply/rename and lost-response/restart with the actual staged provider before exposing editing.

## What a successful local build proves

Local tests are intended to prove fail-closed startup, native session handling, and legacy compatibility, not real provider entry, signed installation or Mac parity. Check off the parity ledger using the actual UI actions: live sync, editing and deletion, durable offline work, upload/download/share, and audio/transcription. For any unfinished row report the exact limitation rather than shipping a read or text-only preview as a complete iPad version.
