# Assemble an unsigned private iPad pilot

This is an offline, local packaging step for the one-owner, own-only
[read-only pilot](ipad-native-auth.md#read-only-pilot-boundary).
It does not sign, export, install, register a device, contact a provider, operate
on production records, or grant access. It is not part of `ios:sync --release`;
normal builds remain unconfigured and cannot sign in. Use only separately
approved public native metadata. Do not copy native web/Desktop/Android client
settings, service accounts, tokens, private keys or provisioning profiles.

## Fixed local input layout

Use a new private workspace at a canonical absolute path outside source control,
with no symlink path components or granting ACLs. Use an operator-private cache
whose ancestors are owned by this operator or root and not writable by other
users. Only the exact OS `/tmp` or `/private/tmp` root may be shared, and only
when it is root-owned and sticky. The current operator must own the workspace
and its `candidate`, `binding`, and `approval` directories, each mode `0700`.
The path checks assume root and the current UID are trusted; do not allow
another same-UID process to mutate the workspace during assembly. All four configuration/approval files
below must be regular, single-link, mode `0600`.

| Relative path | Required contents |
| --- | --- |
| `candidate/App.app` | The exact reviewed **unsigned device** app copied from `Products/Applications/App.app` in a generic iOS Release archive. Build the renderer with `ios:sync --release`. Do not use a simulator, signed app, configured app, or an app containing a provisioning profile. |
| `binding/oauth.json` | Exact JSON object with `profile: "mdc-ipad-readonly-pilot-v1"` and `auth` containing only `origin`, `issuer`, `clientID`, `audience`, and `redirect`. `issuer` is a bare HTTPS origin with a trailing slash; `origin` has no trailing slash; `redirect` uses the independently approved iPad scheme and issuer host. |
| `binding/firebase-options.plist` | Minimal reviewed public Apple-app plist. Exact required string keys: `API_KEY`, `GOOGLE_APP_ID`, `PROJECT_ID`, `BUNDLE_ID`. Optional string keys: `PLIST_VERSION` (`1`) and `GCM_SENDER_ID` matching the app ID. No other keys are accepted. Use only the dedicated iPad app metadata, not a copied full settings file. |
| `approval/metadata.json` | Independently approved existing validator manifest, exactly `auth`, `firebase`, and `publicAssets`. `firebase` has `projectID`, `appID`, `apiKeySHA256` (hash of the literal public API key's UTF-8 bytes), and `optionsSHA256` (hash of the exact minimal input plist bytes). `publicAssets` maps every rendered file's path relative to `public/` to its lowercase SHA-256. |
| `approval/source.json` | Exact JSON object containing `profile` (same fixed string), `sourceCommit` (full reviewed 40-character lowercase Git SHA), `marketingVersion`, `buildNumber`, and `minimumOS` (strings matching the reviewed device archive), and `bundleFiles`. `bundleFiles` maps each regular file's exact relative POSIX path under the original `App.app` to its lowercase SHA-256, including `Info.plist`, the Mach-O executable and every resource. |

Obtain the two approvals from independently reviewed originals and a trusted
record of the actual build, **before** placing candidates in the workspace.
Never generate an approval from the candidate under test or from the assembler's
output. Freeze the reviewed minimal plist bytes before obtaining their hash.
The script does not authenticate the reviewer or prove that a named commit built
a binary. Production identity, key restrictions, dedicated-client status and
build provenance must be verified by the authorized operators. Matching two
unverified files does not establish approval.

## Run and inspect

Use the reviewed checkout. Only a local workspace path is passed on the command
line; never pass configuration values, secrets or device identifiers.

```sh
umask 077
python3 -I -B apps/mobile/scripts/assemble-ipad-readonly-pilot.py "$WORKSPACE"
python3 -I -B apps/mobile/scripts/verify-ipad-readonly-pilot.py \
  "$WORKSPACE/assembled/App.app" "$WORKSPACE/approval/metadata.json"
```

The assembler checks the pinned byte inventory, the unsigned arm64 iPhoneOS
executable, the iPad-only Info.plist and exact OAuth/Firebase pins. It rejects
known fixture settings/hosts, provisioned and preconfigured inputs, extra plist
keys and links. It copies into private temporary staging, adds only the three
approved native Info.plist entries and the exact native Firebase options plist,
then calls the existing read-only verifier. It never writes to the original app,
renderer bytes or approval files. A successful run publishes only the unsigned
`assembled/App.app` in a new private directory and never overwrites an earlier
output. After an interruption inspect the private workspace before attempting
anything further; missing or ambiguous output is not approval. Keep the
workspace and output private and outside Git. Do not use this as a comprehensive
secret scan or a substitute for trusted build and provider provenance.

Keep writes disabled. The assembler rejects preconfigured workspace inputs.
The standalone verifier checks `MdcNativeIpadWritesEnabled` but does not check
`MdcNativeIpadWorkspace`. Independently verify the workspace flag is absent
before signing a read-only candidate. Signed packaging, device-profile eligibility, verifying
the final signed artifact, physically installing it, the owner's personal
Google sign-in, and publication are all separate gates. Do not edit the final
signed app, use an unsigned build as an installer, or put private profiles or
approved input files in a public release. The reproducible offline checks are:

```sh
python3 -I -B -m unittest discover -s apps/mobile/tests -p '*_ipad_readonly_pilot_test.py'
```
