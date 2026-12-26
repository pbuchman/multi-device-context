# Keeping the guides current

The lead contributor or agent owns documentation through the final review fix.
Start with the [map](README.md) and check **every** matching row below. Follow
a change across clients, contracts and operations even if the diff touches only
one package. Change the guide that owns the rule, link to it from the other
entry points and update the [decision record](decisions.md) for a lasting
trade-off. Include examples, screenshots and instructions in the same PR.
Keep private deployment values, credentials, personal content and conversation
logs out of examples and captures.

## Run locally

From the repository root, after [setup](development.md), use a current local
copy of the target branch. The checker uses only Git, Node and the installed
workspace dependencies. It makes no network requests.

```sh
node scripts/ci/documentation.mjs
node scripts/ci/documentation.mjs --base origin/main --body /path/to/pr.md
node --test scripts/ci/documentation.test.mjs
```

The first command checks the guides and prints the affected area IDs. It
compares the merge base of `origin/main` and HEAD with your working tree,
including untracked, non-ignored files and both sides of renames. Substitute
the PR target with `--base` when needed. The second command also checks the
actual PR description saved outside the checkout. Use `--structure` to
check links and navigation in a checkout without the base ref.

## Change matrix

The checker reads this table. Keep each area ID unique and put each
repository-relative path or glob in its own code span in the second column.
A trailing `/**` includes hidden files. Extend the table for unmatched paths.
For any visible change, compare light and dark states and follow the
[capture instructions](showcase/README.md). Mark browser fixtures, simulators
and device results separately.

| Area ID | Paths | Review these guides and examples | Verify |
| --- | --- | --- | --- |
| docs | `README.md` `AGENTS.md` `CONTRIBUTING.md` `LICENSE` `CHANGELOG.md` `SECURITY.md` `docs/**` `.github/pull_request_template.md` | [Map](README.md), [quick start](../README.md), [contributors](../CONTRIBUTING.md), [security](../SECURITY.md), [history](../CHANGELOG.md) | Run this check, follow the changed instructions and inspect the rendered pages. |
| web | `apps/web/**` `scripts/e2e/**` `docs/showcase/**` `docs/material*` | [Material](material.md), [origin labels](context-origins.md), [gallery](showcase/README.md), desktop and narrow chat | `pnpm test:web`, `pnpm build:web`, relevant browser scenarios and screenshot review |
| desktop | `docs/installation.md` `docs/material-recovery.md` `apps/desktop/**` `.github/workflows/native-installers.yml` | [Installation](installation.md), [recovery](material-recovery.md), [updates](updates.md), recovery and tray states | Run the recovery guide checks and Native installers for both operating systems. |
| mobile | `docs/android.md` `docs/material-android.md` `apps/mobile/**` `.github/workflows/android.yml` | [Mobile build](../apps/mobile/README.md), [Android](android.md), [iPad installation](ipad-development-install.md), share and offline recording flows | `pnpm check:fast:android`, `pnpm test:mobile`, affected device checks and narrow screenshots |
| ipad | `infra/ios-*` `infra/terraform/gcp/ipad.tf` `docs/ipad-*.md` `docs/operations/ipad-*.md` `docs/material-uikit.md` `apps/web/e2e/ipad*.py` `apps/mobile/ios/**` `apps/mobile/{scripts,tests}/*{ipad,ios,DropProbe}*` `apps/web/src/{Ios,ios}*` `apps/server/src/ios*` `.agents/skills/mdc-ipad-reinstall/**` `.github/workflows/ipad.yml` | [Workspace](operations/ipad-workspace.md), [UIKit](material-uikit.md), [native auth](operations/ipad-native-auth.md), drag and drop | Run iPad checks and review the tablet capture. Verify physical installation separately. |
| server | `docs/context-origins.md` `docs/architecture.md` `docs/privacy.md` `docs/operations/device-access.md` `apps/server/**` `packages/contracts/**` | [Architecture](architecture.md), [privacy](privacy.md), [device access](operations/device-access.md), request and denial cases | `pnpm vitest run apps/server packages/contracts`, `pnpm test:rules`, server build |
| voice | `apps/mobile/android/voice-toggle/**` `docs/voice-notes.md` `docs/showcase/voice-*.png` `apps/**/*{voice,Voice,speechmatics}*` `packages/contracts/src/voice*` `scripts/operations/voice-*` | [Voice](voice-notes.md), [privacy](privacy.md), transcript and meter captures | Run voice tests, both meter jobs and the affected platform's recording checks. |
| agent | `docs/agent-api.md` `skills/**` `scripts/agent/**` `apps/server/src/agent*` `apps/web/src/AgentKeys*` | [Agent API](agent-api.md), [portable skill](../skills/multi-device-context/SKILL.md), key scope and CLI examples | `pnpm test:agent` and agent route tests against synthetic data |
| operations | `docs/self-hosting.md` `docs/operations/**` `infra/**` `firebase.json` `config/**` `scripts/runtime/**` `scripts/operations/**` `.agents/skills/mdc-deployment/**` | [Self-hosting](self-hosting.md), [infrastructure](../infra/terraform/README.md), [deployment](operations/deployment.md), migration and rollback commands | `pnpm test:rules`, `pnpm test:runtime`, `pnpm test:operations`. Keep deployment separate. |
| release | `docs/updates.md` `CHANGELOG.md` `scripts/updates/**` `apps/**/*{update,Update}*` `packages/contracts/src/updates*` `.github/workflows/update-feed.yml` | [Updates](updates.md), [release history](../CHANGELOG.md), feed and installer examples | `pnpm test:updates` and affected update harnesses. Do not publish during checks. |
| dependencies | `**/package.json` `pnpm-*.yaml` `patches/**` `scripts/dependencies/**` `scripts/security/**` `.github/dependabot.yml` `.github/workflows/dependabot-automerge.yml` | [Dependency policy](../scripts/dependencies/README.md), [patches](../scripts/security/README.md), install and audit commands | Frozen install, `pnpm test:dependencies`, `pnpm test:security` and CI audit |
| ci | `.github/workflows/**` `scripts/ci/**` `.node-version` `.gitattributes` `.gitignore` `vitest*.ts` `tsconfig.base.json` | [Development](development.md), [agent checks](../AGENTS.md), [retention](../scripts/ci/README.md), event filters and examples | `node --test scripts/ci/*.test.mjs`, inspect applicable checks and merge effects |

## Documentation impact

In the PR body, use one top-level bullet per area under the exact heading
below. Write `Updated` followed by what changed and where, or `Unchanged because`
followed by the specific behavior that still holds. Use at least four words
after the prefix. Include additional affected areas found during review.

```md
## Documentation impact

- web: Updated the narrow chat capture to show the relocated pin button.
- server: Unchanged because the existing pin endpoint and response fields are identical.
```

Quality checks the merged checkout and compares the event's base and head
from their common ancestor. PR edits run Quality again, including its existing
required jobs. This also applies to Dependabot. Add the assessed impact to a
bot PR before it can pass. After an edit, check that the latest run covers
the current description and head. Retrying an earlier event reuses its payload.

The offline check covers required files, navigation from the map, local
Markdown and HTML links, Markdown heading fragments, image references,
alternative text and basic PNG integrity. During review, follow external links, run the examples,
inspect the rendered screenshots for privacy and readability, and verify
the explanation against the final diff. Repeat after fixes or a base change.
