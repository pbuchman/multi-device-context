# Deployment

This procedure deploys the current server and shared interface to a Linux host.
The server listens on loopback, its dedicated PM2 instance is owned by
`multi-device-context.service`, and Caddy imports only the generated application
fragment. Firestore and the private attachment bucket live in a dedicated GCP
project. Keep any shared tunnel, unrelated Caddy sites, and other services outside
this deployment's ownership.

Agents should also follow the [Multi Device Context deployment skill](../../.agents/skills/mdc-deployment/SKILL.md).
For a hosted UI rollout, match the live `uiBuild` and asset bytes to the
reviewed commit. Check the reported behavior after reload when possible.
A native installer version alone is not proof.

## Choose the changed layers

Compare the reviewed SHA to the installed revision and the served UI build.
Require green [Quality](../../.github/workflows/quality.yml) and applicable platform
checks on the exact candidate. A merge does not deploy this service. A docs-only
change needs no application rollout.

| Changed inputs | Procedure |
| --- | --- |
| Rules or indexes | [Deploy the reviewed changes](#deploy-rules-and-indexes-first) before relying on them. Verify old clients remain compatible. |
| Server or shared runtime dependencies | [Build separately](#build-and-preflight) and test the server with the retained UI. Check whether lockfile changes affect both bundles. |
| Hosted UI | [Switch web bundles](#roll-out-the-server-before-the-interface). Skip server installation if its inputs are unchanged. |
| Launcher only | Use [runtime qualification](#runtime-only-hotfix-qualification) with the existing outputs. |
| Desktop shell or Android bundle | Follow [native distribution](../updates.md). For private iPad builds see [installation](../ipad-development-install.md) and [workspace authorization](ipad-workspace.md). |

For mixed changes apply every relevant row. Preserve the existing revision,
locked dependencies, complete build outputs and app-specific host files outside
the checkout **before** any switch. Record which runtime pin goes with them.
Use private storage for these copies.

## Prepare private configuration

Provision the cloud resources with the [infrastructure guide](../../infra/terraform/README.md).
Keep Terraform state, plans, provisioning tokens, service-account credentials,
runtime packages, and command logs outside the repository in private directories.

Use the [runtime validator](../../scripts/runtime/config.mjs) as the schema.
The Secret Manager secret contains one JSON object with exactly the top-level
fields `schemaVersion`, `environment`, and `serviceAccount`.
`schemaVersion` is `1`; `serviceAccount` contains the runtime identity credential
JSON. The `environment` object requires these string keys:

```text
MDC_APP_ORIGIN
MDC_AUTH0_DOMAIN
MDC_AUTH0_AUDIENCE
MDC_AUTH0_WEB_CLIENT_ID
MDC_AUTH0_NATIVE_CLIENT_ID
MDC_FIREBASE_API_KEY
MDC_FIREBASE_AUTH_DOMAIN
MDC_GCP_PROJECT_ID
MDC_STORAGE_BUCKET
MDC_HOST
MDC_PORT
```

`MDC_HOST` must be `127.0.0.1`. The optional title settings are
`MDC_OPENROUTER_API_KEY`, `MDC_TITLE_MODEL`, and `MDC_AI_EXISTING_OWNER_UID`.
Voice transcription accepts `MDC_SPEECHMATICS_API_KEY` and the optional
`MDC_TRANSCRIPTION_PAUSED` switch. See [Voice transcription rollout](#voice-transcription-rollout).
Additional settings are optional for [iPad authentication](ipad-native-auth.md)
and [backend error reporting](#backend-error-reporting-to-sentrybox). Keep
these disabled unless separately configured and verified.
Provision `MDC_OPENROUTER_API_KEY` as a dedicated inference key rather than an
OpenRouter management key, with `limit: 1`, `limit_reset: monthly`, and
`include_byok_in_limit: true`. The title worker limits attempts but does not
enforce provider spending, so the provider-side USD 1 monthly cap is required.
New or missing account settings keep AI titles disabled; the existing-owner
variable may preserve one previously opted-in account and must never enable every
account.

The title worker defaults to `google/gemini-3.1-flash-lite`. An explicit `MDC_TITLE_MODEL`
overrides that default, so a pinned runtime package containing an older model
must be updated to use Gemini Flash Lite. For exactly `google/gemini-3.1-flash-lite`,
requests send `reasoning: { enabled: false }` and pin the provider to
`{ zdr: true, only: ["google-vertex/global"], allow_fallbacks: false }`.
Other model overrides use `provider: { zdr: true }` and omit the Gemini-specific
reasoning and routing options. Every title request uses `temperature: 0.2`, allows
at most 80 output tokens, and times out after 8 seconds. Transient failures receive
at most three total attempts; exhausted attempts or rejected output retain the
fallback title.

See [AI title data flow](../privacy.md#optional-ai-titles) for the disclosure.
The [title worker](../../apps/server/src/titles.ts) requests a plain title of
2–6 words and at most 60 characters. Confirm manual titles survive delayed jobs.

Create a mode-0600 bootstrap file in a mode-0700 directory:

```json
{
  "schemaVersion": 1,
  "projectId": "example-mdc-project",
  "secretId": "mdc-runtime-config",
  "secretVersion": "1",
  "bootstrapCredentialFile": "/private/bootstrap-key.json",
  "runtimeDirectory": "/private/mdc-runtime",
  "runtimeServiceAccount": "mdc-runtime@example-mdc-project.iam.gserviceaccount.com"
}
```

Pin a positive secret version; never use `latest`. Preserve the version selected
in the approved current bootstrap rather than restoring a historical example.
The bootstrap identity may read only this secret. Its owned mode-0600 credential
file does not enter the server environment.

Provisioning and startup are separate operations. Set the paths and build the
[separate candidate](#build-and-preflight) first. Provision as the application
user on initial setup, migration to local packages or an approved configuration
change. Reuse an existing valid local package on ordinary source updates. For a
change of pin, preserve the current bootstrap and package pair first and prepare
the replacement in an isolated runtime directory. A preflight writes the
runtime credential in the selected directory.

```sh
node "$MDC_CANDIDATE/scripts/runtime/provision.mjs" "$MDC_BOOTSTRAP" --from-cloud
```

This is the only runtime command that retrieves Secret Manager. It selects the
bootstrap's numeric version, validates the package schema and runtime identity,
and atomically writes `runtimeDirectory/runtime-package.json` with mode 0600 in
the owned mode-0700 runtime directory. The local envelope binds the payload to
the exact bootstrap project, secret, version, and runtime service-account email.
It never stores the bootstrap credential. The command does not restart a service
or replace `runtime-key.json`. A denied request or invalid candidate leaves an
existing local package and runtime key unchanged; stop that provisioning step
and report the bounded error. Do not switch source, use another identity, select
an older version, or fall back to a cached package after a failed retrieval.

An explicitly owner-selected protected package can be imported without cloud
access. This input has the original Secret Manager payload shape, not the
local envelope:

```sh
node "$MDC_CANDIDATE/scripts/runtime/provision.mjs" "$MDC_BOOTSTRAP" --from-file "$MDC_PRIVATE_PACKAGE"
```

The import validates schema and identity and binds the package to the selected
bootstrap version. It does not prove that the input bytes came from that remote
version; the owner must establish that provenance before selecting the file.
Imports are separate authorized provisioning operations, never an automatic
fallback after denial. Never paste package contents into a shell command.

After provisioning, run the candidate's local preflight before source promotion:

```sh
MDC_BOOTSTRAP_FILE="$MDC_BOOTSTRAP" node "$MDC_CANDIDATE/scripts/runtime/start.mjs" --check-config
```

Startup, preflight and host rendering read only the protected local package,
revalidate its schema and pinned bootstrap identity, and atomically project
the mode-0600 `runtime-key.json` for the server. They do not read the bootstrap
credential or invoke gcloud. Missing, mismatched or unsafe local files fail
closed without cloud fallback. Files require the application owner, mode 0600,
a single hard link and no symlink path components; private runtime directories
require mode 0700. Use canonical absolute paths, including on macOS where
`/var` may be a symlink to `/private/var`.

Ordinary restarts and retained-child recovery therefore use the selected local
runtime source even while cloud retrieval is unavailable. Cloud capture,
publishing, IAM and network access are not runtime-configuration startup
prerequisites. Application operations and readiness still depend on their
network services. Readiness covers Firestore, bucket metadata and cleanup.
Test Auth0 login and any enabled provider separately.
Keep the package and matching bootstrap together during [rotation and rollback](#update-rollback-and-credential-rotation).

## Stalled dependency recovery

Readiness runs in the background every 30 seconds and keeps a positive result for
45 seconds using a monotonic clock. Firestore and Storage readiness probes each
have their own 10-second deadline. Cleanup and deletion guard each Firestore or
Storage operation for 30 seconds; a large deletion can continue as long as its
individual calls make progress. Persisted tombstones retain retry intent.

A settled dependency error makes readiness unavailable and retries on the next
scheduled pass. A deadline permanently latches this process unavailable and
requests exactly one shutdown. Late SDK results cannot restore readiness or
advance deletion work. Shutdown allows 10 seconds of graceful disposal, closes
remaining HTTP connections, and exits with recovery code 75 by 15 seconds even
if an SDK or close hook remains pending. This also covers startup cleanup.

The runtime launcher reads and validates its local pinned package once. On child
exit 75 it starts only a new MDC child using the retained environment and private
runtime credential path, without another Secret Manager request. Repeated
recovery waits 1, 2, 4, 8, 16, then 30 seconds, capped at 30; five minutes of child
uptime resets the delay. Ordinary startup/configuration failures retain the
existing PM2/systemd path. A configuration failure or ordinary child exit
explicitly terminates the launcher, including PM2's referenced IPC channel, so
PM2 can restart it instead of retaining an empty supervisor. SIGTERM or SIGINT
to the launcher cancels pending recovery and shuts down its child. Other services and shared infrastructure stay
outside this recovery boundary.

Recovery diagnostics use enumerated operation, outcome and reason fields with
monotonic durations. They omit SDK error objects, resource names, credentials,
configuration values and request payloads. Public health response schemas stay
unchanged.

## Build and preflight

Use the Node.js 24 release pinned in [`.node-version`](../../.node-version),
pnpm 10.29.3, Java 21 for rules tests, and the Google Cloud CLI for explicit
cloud provisioning. Select a separate clean checkout at the reviewed full SHA.
Never run a web build in the currently served directory. Set these non-secret
variables to canonical absolute paths and the reviewed revision.

```sh
MDC_CANDIDATE=/absolute/new-release/multi-device-context
MDC_BOOTSTRAP=/absolute/private/bootstrap.json
MDC_HOST_FILES=/absolute/private/new-host-files
MDC_REVISION=reviewed-full-commit-sha
```

For a complete build, stop on any failure. A clean status includes no untracked
files. Run missing qualification checks from the [development guide](../development.md)
and reproduce the intended change using the synthetic fixture.

```sh
(
  set -eu
  cd "$MDC_CANDIDATE"
  test -z "$(git status --porcelain)"
  test "$(git rev-parse HEAD)" = "$MDC_REVISION"
  pnpm install --frozen-lockfile
  pnpm --filter @mdc/web build
  pnpm --filter @mdc/server build
)
```

[Provision if needed](#prepare-private-configuration), then run the
`--check-config` command there against the candidate. It checks the local
package and required build files, without starting the server or proving provider
access. A retained `runtime-key.json` alone is insufficient.

For a new installation or a path, runtime directory, origin or port change,
set `MDC_DEPLOY` to the final built release directory. For an update, prepare the retained bundle
[before starting the new service](#roll-out-the-server-before-the-interface).
Render the unit with the intended service user's Node binary.

```sh
MDC_DEPLOY="$MDC_CANDIDATE"
node "$MDC_DEPLOY/scripts/runtime/render-host.mjs" "$MDC_BOOTSTRAP" "$MDC_DEPLOY" "$MDC_HOST_FILES"
```

The [renderer](../../scripts/runtime/render-host.mjs) writes to a new private
directory without changing the running service. Check the deployment path,
dedicated PM2 home, loopback binding and proxy. Trust `CF-Connecting-IP` only
from the local tunnel connector. Production web and desktop bundles must
contain no source maps.

### Runtime-only hotfix qualification

For a runtime-only release, compare the exact candidate against the recorded
deployed source. If only `scripts/runtime` and deployment documentation changed,
retain the deployed server/web build outputs and unchanged native artifacts.
Do not rebuild or publish an installer, Android APK, or update feed for this
scope. Qualify the exact candidate SHA with the Quality workflow and runtime
regressions, including real PM2 fork/IPC startup failure, ordinary child exit,
and local startup/restart without the cloud CLI or bootstrap credential.

Preflight the clean candidate against the selected local package before promotion.
For the preflight, retain complete copies of the deployed server/web outputs
at the candidate's expected build paths; runtime-only changes do not require
rebuilding those outputs. Preserve the previous launcher source and current
application outputs outside the checkout. Promote only the reviewed runtime and
documentation changes onto the recorded deployed source, then restart only
`multi-device-context.service` and perform the loopback/public checks below.
The UI build remains the retained deployed UI SHA; unchanged UI bytes do not
need a new `uiBuild`.

## Deploy rules and indexes first

On first setup deploy [Firestore rules](../../infra/firestore.rules),
[indexes](../../infra/firestore.indexes.json) and [Storage rules](../../infra/storage.rules)
with an authorized provisioning identity. For updates deploy only the changed
inputs, narrowing the example's `--only` list accordingly. Wait for index
readiness. Verify scoped deletion marker reads, denied client settings writes
and denial of all direct Storage access. Preserve the [iPad revocation rules](ipad-workspace.md#revoke-or-roll-back).
Do not use the runtime service-account key for provisioning.

The bucket may have a custom name, so generate a private Firebase configuration
that names it explicitly. Export `MDC_PROJECT`, `MDC_BUCKET`, `MDC_GOOGLE_ACCOUNT`
and a new absolute `MDC_RULES_WORK` directory outside Git. Run from the
candidate checkout with the pinned Firebase CLI installed.

```sh
python3 - <<'PY'
import json, os, pathlib, subprocess
work = pathlib.Path(os.environ['MDC_RULES_WORK'])
work.mkdir(mode=0o700)
repo = pathlib.Path.cwd()
config = {
  'firestore': {'rules': str(repo / 'infra/firestore.rules'),
                'indexes': str(repo / 'infra/firestore.indexes.json')},
  'storage': [{'bucket': os.environ['MDC_BUCKET'],
               'rules': str(repo / 'infra/storage.rules')}]
}
path = work / 'firebase-deploy.json'
with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
    json.dump(config, f)
env = os.environ.copy()
env.pop('GOOGLE_APPLICATION_CREDENTIALS', None)
env['FIREBASE_TOKEN'] = subprocess.check_output([
  'gcloud', 'auth', 'print-access-token',
  '--account=' + os.environ['MDC_GOOGLE_ACCOUNT']
], text=True).strip()
env['GOOGLE_CLOUD_QUOTA_PROJECT'] = os.environ['MDC_PROJECT']
log = work / 'firebase-deploy.log'
with os.fdopen(os.open(log, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'w') as f:
    result = subprocess.run([
      'node', str(repo / 'node_modules/firebase-tools/lib/bin/firebase.js'),
      '--config', str(path), 'deploy', '--only',
      'firestore:rules,firestore:indexes,storage',
      '--project', os.environ['MDC_PROJECT'], '--non-interactive'
    ], cwd=work, env=env, stdout=f, stderr=subprocess.STDOUT)
print('Firebase deployment exit:', result.returncode, 'Private log:', log)
raise SystemExit(result.returncode)
PY
```

The pinned Firebase CLI may warn that `FIREBASE_TOKEN` is deprecated. The token
remains short-lived, absent from command arguments, and confined to the child
process. Keep diagnostics private because SDK errors can contain authorization
headers. Verify owner access, cross-owner denial, deletion behavior, and index
readiness against the deployed project; emulator results do not prove production
index readiness.

## Install the service and route

Use this only for reviewed host file changes after preflight. For an upgrade
stage the old UI at the new service path first. Check that the host's Caddyfile
already imports the app fragment directory. The [installer](../../scripts/runtime/install-host.sh)
expects Linux, systemd, Caddy, curl and an authorized administrator.

```sh
sudo bash "$MDC_DEPLOY/scripts/runtime/install-host.sh" "$MDC_HOST_FILES"
```

The installer validates the complete Caddy configuration, backs up only this
application's existing unit and fragment, installs the replacements, enables and
restarts only `multi-device-context.service`, checks loopback readiness, reloads
Caddy, and verifies the host route. If a step fails, inspect every reported
recovery action and the printed app-specific backup path before making another
host change. Never run global `pm2 save` or `pm2 kill`, restart another app, or
replace the shared Caddyfile or tunnel configuration.

Publish or update the hostname through the separately managed tunnel only after
the local Caddy origin is healthy. Preserve all unrelated routes and access
policies.

## Roll out the server before the interface

Desktop loads the hosted interface. Android and iPad bundle their interfaces.
On first installation there is no earlier bundle to retain. Start the reviewed
build and proceed directly to [verification](#verify-the-deployment).

For server-only updates retain the current UI throughout. For UI-only updates
skip the new server steps and verify compatibility with the current API.
For combined changes build both outputs from the same reviewed commit.

Before changing the service, retain a complete copy of the served `apps/web/dist`
outside the checkout, including its hashed assets. Keep the new web build
separately as well. Serve the retained old web build while installing and
restarting the new server. The runtime launcher fixes this web path; changing
`MDC_WEB_DIST` alone does not override it.

Verify the new server with the old web bundle first. Existing clients must keep
working, and `/api/session` must retain its current request and response schema.
Confirm that unauthenticated `GET /api/version` returns HTTP 200,
`Cache-Control: no-store`, and the `uiBuild` from the currently served bundle.
Older bundles may not contain `version.json`; the new server reports the clear
`dev` fallback until the new bundle is installed. Do not treat that fallback as
a production source revision.

Copy the previous hashed assets into the staged candidate without overwriting
new files. Keep them available during the rollout so existing tabs can still
load deferred modules. After the compatibility check, atomically switch the
served web directory to the prepared build and restart this application's service so
static routes are registered for the new hashed assets. Verify `/api/version`
now matches the full commit in `apps/web/dist/version.json`. Open both a browser
and the desktop interface, confirm Settings shows the UI build separately from
the native app version, and use **Check for updates**. Keep the complete old web
bundle available for rollback and retain server endpoints required by both web
versions. Android continues using its bundled UI and needs no hosted UI rollout.

Preparation and successful CI do not authorize production deployment or release
publication. Record untested physical installations separately from CI results.

## Verify the deployment

Use curl with `%header{name}` support. Set the hostname and port to the
configured values. Pick a current entry asset from the served HTML and a known
old map path to check intermediary caches.

```sh
MDC_VERIFY_PORT=3000
MDC_VERIFY_HOSTNAME=context.example.com
MDC_OLD_MAP_PATH=/assets/known-old-bundle.js.map
MDC_CURRENT_ASSET=/assets/current-entry.js
systemctl is-active multi-device-context.service
systemctl is-enabled multi-device-context.service
for base in "http://127.0.0.1:$MDC_VERIFY_PORT" "https://$MDC_VERIFY_HOSTNAME"; do
  curl -fsS --max-time 10 -w ' %{http_code}\n' "$base/health/live"
  curl -fsS --max-time 10 -w ' %{http_code}\n' "$base/health/ready"
  curl -fsS --max-time 10 -w ' %{http_code} %header{cache-control}\n' "$base/api/version"
  curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' -X POST "$base/api/session"
  for map_path in "$MDC_OLD_MAP_PATH" "$MDC_CURRENT_ASSET.map"; do
    curl -sS --max-time 10 -o /dev/null -w '%{http_code}\n' "$base$map_path"
  done
done
```

The unit must be active and enabled. Require both health responses to return
200 and `{"status":"ok"}`, the anonymous session request to return 401 and
both map checks to return 404 on each route. Purge only affected map URLs if cached.
Require 200 and `Cache-Control: no-store` on the version response and match
`uiBuild` to the intended bundle's `version.json`.

Compare entry asset names and SHA-256 digests of fetched, decompressed bytes
with the clean build on both routes. For example, with `MDC_DIST` pointing to
the preserved candidate web output, run this in Bash for each entry asset.
Require successful pipelines and three identical digests.

```bash
(
  set -euo pipefail
  sha256sum "$MDC_DIST$MDC_CURRENT_ASSET"
  for base in "http://127.0.0.1:$MDC_VERIFY_PORT" "https://$MDC_VERIFY_HOSTNAME"; do
    curl -fsS --compressed --max-time 30 "$base$MDC_CURRENT_ASSET" | sha256sum
  done
)
```

Reload in a fresh browser and check the UI build, page and console errors.
Record unavailable browser checks as incomplete. On approved synthetic
accounts verify Google login, isolation, deletion, [attachment transfer](device-access.md#attachment-ingress-acceptance)
and agent-key revocation. Check [rate limits](../privacy.md#api-limits) in a
controlled test and preserve `Retry-After` through Caddy.

Existing clients migrating away from persistent synchronized history must
reconnect and close older tabs. Wait for the migration to acknowledge existing
SDK writes before the old cache is removed. Do not interpret a blocked or
incomplete migration as success, and do not roll back to a client that recreates
the persistent history cache after migration.

## Monitor and recover

| Observation | Next check |
| --- | --- |
| Public route fails, loopback passes | Check this app's hostname, Caddy route and connector. Leave unrelated routes and services untouched. |
| Live returns 200, ready returns 503 | Check [background readiness](../../apps/server/src/limits.ts), Firestore, bucket metadata and [cleanup](../../apps/server/src/firebase.ts). Look for repeated failures or [child recovery](#stalled-dependency-recovery). Never remove tombstones to clear an alarm. |
| Version or hashes differ | Check the active unit path, retained bundle and intermediary caches. Treat the UI rollout as incomplete. |
| Voice queue grows despite healthy HTTP | Inspect the [worker's](../../apps/server/src/voice-worker.ts) queue count, oldest age, paused flag and reason categories. Resolve configuration or provider trouble before retrying. Preserve job IDs for reconciliation. |

Monitor both routes. Keep raw logs private. Share only bounded operation,
outcome, reason, timing and count fields. A healthy service can still have an
unavailable sign-in provider or paused transcription.

## Update, rollback, and credential rotation

Use the [changed layers](#choose-the-changed-layers) table on every update.
If a rollout fails, pause further promotion. The installer can restore its own
unit and proxy fragment but does not restore application files. Restore only
the affected compatible revision, locked dependencies, launcher, complete web
bundle and app-owned host files. Recheck both routes and asset digests. Preserve
settings, scoped deletion markers and iPad revocation records. Prefer a forward
fix if older software would reopen access or recreate persistent history.
Never restore deleted user data or overwrite unrelated routes.

Deployment backups cover software and private configuration. They do not
recover user content, pending local work, provider sessions or signing keys.
Keep provider state separately as described in [infrastructure recovery](../../infra/terraform/README.md#recovery).
For a lost host, establish the authorized runtime identity and approved
bootstrap first. Rebuild the recorded revision, provision the exact approved
package, preflight, then install and verify as for a new host against the
existing data services. Stop on mismatched provenance or denied access.

For authorized rotation, publish the reviewed replacement as a new numeric
version, provision and preflight it before switching the service, then repeat
verification. Revoke credentials or disable old versions only with explicit
authorization after considering rollback. A disabled version or revoked key
cannot support recovery. A compromised bootstrap credential can expose the
runtime package too. Escalate both to the owner.

## Voice transcription rollout

The worker ships with the MDC server. Add the optional private field
`MDC_SPEECHMATICS_API_KEY` to the application runtime package. Set
`MDC_TRANSCRIPTION_PAUSED=true` to suspend new processing while retaining
recordings and jobs. Omitting the provider key leaves the rest of MDC usable.
Use the numeric provisioning and local preflight procedure above. Keep the
provider key in the MDC-specific secret. Keep dictionary contents in
the owner's private database, outside the secret and outside source control.

Deploy changed indexes before the backend. Verify existing attachment and
message clients. Deploy hosted assets and publish matching native Preview
builds only for separately authorized changes to those layers.
Check one synthetic recording on an authorized test account. Observe upload completion,
then queued, processing and completed transcription on the original audio item.
Check the same item on a second authorized installation and through the agent CLI.
While receiving a result, delete a synthetic source and check that cleanup
cannot republish it. Verify the idle worker without a key and the pause switch
before enabling paid processing.

For rollback, pause the worker first, retain existing jobs, provider identifiers
and audio, then restore compatible application code, web assets and a matching
pinned private runtime package. Keep completed and deleted user data intact.

## Backend error reporting to SentryBox

Reporting is off unless all five fields below are configured in the protected
MDC runtime package. Never put the ingest key, a complete DSN, local paths or
other private Home Dev values in Git, release notes, shell arguments or shared
logs. Do not copy a DSN from an unrelated project.

| Protected runtime field | Required value |
| --- | --- |
| `MDC_SENTRYBOX_DSN` | HTTPS DSN from the dedicated MDC backend project's key, with no password, suffix, query or fragment |
| `MDC_SENTRYBOX_ORIGIN` | Independently approved HTTPS ingest origin, without trailing slash; never the private operator URL |
| `MDC_SENTRYBOX_PROJECT_ID` | Independently approved positive numeric project ID, matching the DSN path |
| `MDC_SENTRYBOX_ENVIRONMENT` | `dev`, `staging` or `prod`, exactly matching the key's SentryBox binding |
| `MDC_SENTRYBOX_RELEASE` | Full lowercase 40-character commit SHA of the candidate backend build; refresh when qualifying a new build |

1. On the SentryBox side, follow its root README's route for adding an
   application to an existing installation. Require the compatible Home Dev
   mixed-project profile first, with existing reference projects and forwarding
   retained. Use a distinct project and key; no browser origins, forwarding or
   webhook for MDC. Check no dispatchable delivery/outbound call even after a
   redrive or a reference-project transition. A suppressed audit row is a
   record of non-delivery, not an active destination. Confirm the operator
   endpoint and its approved audience
   privately. A public ingest URL is not the operator URL.
2. On the MDC side, qualify the exact build and deploy it using this page's
   normal server procedures. Apply the fields atomically via a new **pinned**
   version of the app-owned runtime package only after the staging proof. Prefer
   the local protected runtime path for restarts; cloud access is not needed at
   start. No infrastructure, shared ingress, web or mobile package change is
   needed for this sender. Verify loopback/public health and existing auth/user
   flow with synthetic or otherwise approved fixtures.
3. In an isolated populated staging replica, feed the candidate a synthetic
   failed backend operation through an actual error handler, not a public test
   crash route. In the disposable harness, observe the return value of the
   real SDK client's `captureEvent`: wrap the method to call the original
   unchanged, retain only the returned ID, and keep the observer out of the
   deployable build. Never add a request-to-ID log in the application or
   print the DSN. Filter the private view for the
   MDC project and staging environment, find that exact ID (not the first
   issue), and verify the corresponding download. Evidence must include the
   candidate SHA and no request data, stack, user, audio or attachment fields.
   Verify a mismatched environment is rejected by SentryBox and does not
   create a record. SDK flush, HTTP 200 and service health alone do not prove
   storage. Do not deliberately create errors in a live user workflow.
4. To roll back, first remove the five settings from a known-good pinned
   package, then select and provision that protected local version and restart
   only MDC. Verify health, and revoke/disable only the MDC key with the
   SentryBox operator procedure when authorized. Never restore an unrelated
   data snapshot to remove a project or force downgrade to an incompatible
   SentryBox image. Existing records remain subject to normal retention.

This integration sends only unexpectedly classified 500/503 exceptions at the
general and agent Fastify error handlers. Expected 4xx responses and readiness
checks are excluded. Explicit response branches, startup, background workers,
native/client crashes and transcription results are not covered. Apps should
not depend on error ingest or DNS availability; transport is bounded and does
not retry queued events. SDK tracing, sessions, replay and automatic forwarding
are not enabled. In particular, MDC's agent API classification is not permission
to create actions or dispatch Code Agents.
