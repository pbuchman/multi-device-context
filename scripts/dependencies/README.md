# Dependency security policy

Quality runs the existing application, migration, security, secret-scan and
packaging checks in `quality`, with an independent `audit` job. The required
`ci` job always runs and passes only when both jobs and the desktop meter matrix succeed. A failed, cancelled
or skipped job therefore blocks merging.

`pnpm security:audit` runs `pnpm audit --audit-level low --json` for the whole
workspace, explicitly including production, development and optional
dependencies. Low and moderate findings remain visible with package, advisory
and dependency paths. High and critical
findings block unless exact patches cover the reported versions. The audit
checks the manifest, lockfile and patch contents and retains the raw counts
and findings. Registry failures, malformed reports and unexplained high or
critical counts fail closed. The pinned local fixes are documented in the
[patched dependency policy](../security/README.md).

Dependabot checks npm and GitHub Actions weekly on Monday at 06:00 Europe/Warsaw.
The npm version-update PR limit is ten. Each ecosystem groups security updates;
GitHub's separate security-update mechanism can open them before the weekly
version-update check. Repository Dependabot alerts/security updates must be
enabled for that mechanism.

Quality also requires [Documentation impact](../../docs/maintenance.md#documentation-impact)
on Dependabot PRs. A maintainer needs to review the matched areas and add the
assessment to the description if missing. The edit triggers Quality again.
Automatic merging can proceed only after the required checks pass.

The Dependabot merge workflow runs from the default branch after Quality,
Native installers, or Android checks completes. It finds the current open,
ready PR against `main` for the tested commit and checks that the PR and its
single signed commit come from the authentic `dependabot[bot]` account
(Bot ID 49699333). GitHub supplies the file comparison and regular-file blobs
for immutable commit SHAs. The workflow loads policy dependencies from the
trusted checkout with lifecycle scripts disabled and never executes the PR.

Every declared dependency needs a matching change. npm changes may touch
existing dependency declarations in root or workspace manifests and their
pnpm lockfile resolutions. Lockfile configuration and unrelated workspace
resolutions require review. GitHub Actions updates may replace existing
full-SHA `uses` pins with the same action's published release commit. Stable
minor and patch updates qualify. Each major requires evidence from a reviewed
GitHub advisory affecting the exact old version; the new version must include
the fix and must not still be affected by that advisory. A security label or
group name alone is not evidence. An unverified major or unknown update in a
group requires manual review of the whole PR.

The tested head must have passed the required Quality `ci` job. Native
installers and Android checks must also pass when their trusted PR path filters
match the changed files. The policy rechecks the live PR and verifies that
`main` requires `ci` from GitHub Actions (App ID 15368) for everyone. It sends a
squash merge request for the exact tested head. GitHub enforces branch
protection and any additional requirements at merge time.

The workflow uses the built-in `GITHUB_TOKEN`. When GitHub requires separate
workflow-file permission to merge an eligible action pin update, the workflow
logs a warning and leaves the PR open for manual merge. GitHub suppresses push
workflow triggers for merges performed by this token. The release gate still
requires its successful main workflows for the exact release commit, and those
workflows support manual dispatch when a release uses a bot-merged commit.

Run locally from the workspace root:

```sh
pnpm test:dependencies
pnpm security:audit
pnpm security:repair          # preview; no writes or commands
pnpm security:repair --apply  # reviewed changes, ignored install scripts, audit
pnpm install --frozen-lockfile
pnpm test:security
```

Repair only targets the reviewed minimums: `get-uri>basic-ftp` 6.2.4,
`@hono/node-server` 2.1.6, `hono` 4.13.17 and `fast-xml-parser` 5.12.1.
New transitive overrides use bounded selectors within those majors. Since pnpm
matches declared ranges, repair also checks the current lockfile and refuses a
plan that could downgrade a newer resolution. Existing declarations/overrides
retain newer versions and range prefixes; unsupported ranges or majors require
review. The command is
idempotent and preserves the current patches and audit exceptions. Apply
regenerates the lockfile with `--ignore-scripts` and reports the audit; failures
leave the working-tree changes available for inspection. It never runs an
arbitrary `audit fix` or introduces a major migration.
