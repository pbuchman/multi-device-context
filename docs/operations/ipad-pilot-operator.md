# Preflight and retire one read-only iPad installation

This one-purpose tool is for a separately authorized operator of the
[own-only iPad pilot](ipad-native-auth.md). It neither enables iPad sign-in nor
accepts an account email, Google subject, Auth0 client, raw enrollment operation
ID, device credential, bearer, or private key. There is no app/HTTP endpoint or
browser, Desktop or Android account-management action. Do not start a live
pilot until the operator, production scope, and exact exit procedure have been
independently verified. The emulator tests do not provide that authorization.

## Prepare a protected approval

Use a new current-operator-owned directory outside Git, mode `0700`, with no
granting ACLs or linked path components. The single-link regular approval file
must be mode `0600`. On supported Linux and macOS, the root/operator-owned
ancestors must not allow other users to write; only the exact root-owned sticky
OS temporary root is exempt. Darwin grants are checked separately from mode.
Root and this operator's UID are trusted; do not allow simultaneous same-UID
changes to the approval or its directories. Open it only in a local protected editor. Do not include
its contents or identifiers in command arguments, chat, logs, or shell history.
The format is closed, line-ordered UTF-8 with a final newline. The first four
lines are always required (placeholders below are not valid input):

```text
mdc-ipad-pilot-operator-v1
environment=operator
project=<EXACT_FIREBASE_PROJECT_ID>
owner=<INDEPENDENTLY_APPROVED_CANONICAL_MDC_UID>
```

The owner is the existing canonical MDC issuer/subject UID, not an email or an
unverified identity derived from a screen. Verify the approved owner and Firebase
project independently before running. For an offline test, use
`environment=emulator`, `project=demo-mdc`, and a literal loopback
`FIRESTORE_EMULATOR_HOST=127.0.0.1:<port>`; no ADC is used. Operator mode rejects
any emulator setting and requires `MDC_IOS_OPERATOR_PROJECT` to match the
approved project exactly. Use only separately verified, already authorized
Google Application Default Credentials for the operator. The tool does not
identify the ADC principal or supply or change anyone's permissions. Do not
borrow service/runtime credentials or create a new IAM role to make it work.

For **normal retirement only**, add the following three lines using the exact
new enrollment reference obtained from the independently approved protected
handoff. The digest is the existing lowercase SHA-256 enrollment-document key,
not the raw enrollment secret. Do not guess or rediscover a target using
personal content or copy private identifiers to the command line. If the handoff
cannot supply all three matching pins, the normal retirement procedure is not
ready.

```text
device=<EXACT_NEW_DEVICE_UUID>
epoch=<EXACT_PILOT_EPOCH_UUID>
enrollmentDigest=<EXACT_EXISTING_ENROLLMENT_DIGEST>
```

## Run the count-only preflight by default

```sh
pnpm --filter @mdc/server build:ipad-pilot-operator
node apps/server/dist/ios-pilot-operator.js "$APPROVAL_FILE"
```

The preflight reads a single Firestore transaction with no writes, using server
aggregate counts for the selected owner's trusted device records and retained
pilot markers. The slot is checked for existence, not printed. The output holds
only the status and counts for total devices, browser, Desktop, Android, iOS,
unknown/missing platform, markers, and slots. Exit `0`/`eligible` requires a
known non-iPad installation and zero iOS records, unknown platforms, pilot
markers and slots. Exit `2`/`blocked` means stop. Exit `1`/`refused` is an invalid
scope, configuration or dependency failure; it is not evidence that counts are
zero. Another owner's records are not checked. `eligible` is a point-in-time
observation, not a reservation or permission to enroll.

## Exact enrollment pin handoff (read-only in Firestore)

Use only a four-line approval that already passed the separately authorized
production preflight. Before allowing one enrollment, arrange an independent
operator handoff and review the exit procedure. Immediately after the one
approved enrollment:

```sh
node apps/server/dist/ios-pilot-operator.js "$APPROVAL_FILE" --capture-exact
```

This does not enroll, retire, or change any Firestore data. One read-only
transaction checks the approved owner's exact slot, its matching active marker
and `ios/own` grant, and one projected enrollment record bound to that device
and epoch. It refuses missing, foreign, malformed, retired or ambiguous state;
it does not read the proof, raw operation ID, original device name or user
content. It prints only `{"status":"captured"}` upon success.

The command atomically publishes the approved pins to a new sibling
`$APPROVAL_FILE.retirement` with mode 0600; nothing is appended to the original
file, and an existing destination (including a link) is never replaced. Independently
check the protected sibling before use. An interruption after publication but
before staging cleanup can leave the destination and a hidden staging name
hard-linked. The retirement command refuses that multi-link receipt. Preserve
both names and their contents as evidence; do not edit, remove, or repurpose
them. After re-verifying the exact authorized project, operator principal and
original four-line owner approval, copy that approval unchanged to a new
operator-owned mode-0700 directory as a regular single-link mode-0600 file.
Run the same read-only capture against the fresh approval. Use only a newly
captured, independently verified single-link receipt for any separately
authorized retirement. If the read-only capture cannot verify matching active
state, stop; do not alter the evidence or enroll again. Keep these operator-only
files, their paths and contents out of Git and logs. A captured receipt is not a warrant
to retire and does not prove the installation remains active after the
transaction; the normal retirement command rechecks the exact state.

## Exact normal retirement

Only after separate approval and an exact new enrollment, run:

```sh
node apps/server/dist/ios-pilot-operator.js "$APPROVAL_FILE" --retire-exact
```

The command atomically rechecks the exact owner/device/epoch marker and slot,
original enrollment record, and the trusted grant's iPad/own policy. It checks
the stored proof's UID, epoch and digest shape; it does not prove that the raw
original proof bytes or their original digest are unchanged. Do not fetch them.
Only the marker's state changes from `active` to `retired`. The command
never deletes records, opens other accounts, changes a grant or revokes an
account-wide session. A repeat on the same unchanged exact retired target is
idempotent. Exit `0`/`retired` is a committed marker result, not proof that a
particular device has checked permissions. On ambiguous output, reverify the
same independently approved target; do not change the file or re-enroll.

If the slot, grant, proof or enrollment no longer matches, the normal command
refuses. Do not edit the evidence to force the command or use another identity.
Keep the pilot held and use only a separately reviewed marker-only recovery
procedure if authorized. It is not exposed by this CLI.

After retirement, verify the already-open iPad session cannot begin a new
protected API, Firestore or file read, and a known existing peer is still
healthy. Stop/disconnect the pilot and withdraw only its runtime selector and
flag with the existing protected process. Do not read private content merely to
prove the exit. A file already handed off is not recallable. Offline qualification
uses the serial, dedicated loopback Firestore and Storage rules suite.
