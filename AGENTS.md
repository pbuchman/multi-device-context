# Maintain the documentation

The lead agent owns documentation in the same PR through the final review fix.
Start with the [map](docs/README.md) and [contributor workflow](CONTRIBUTING.md).
Check every affected area in the [matrix](docs/maintenance.md#change-matrix),
including both sides of renames. Update the canonical guide, working examples,
decision record and synthetic captures where applicable. Keep private data out.

Run `node scripts/ci/documentation.mjs` after setup. Follow the
[impact format](docs/maintenance.md#documentation-impact) and check the PR body
with `--base origin/main --body /path/to/pr.md`. Under **Documentation impact**
give each area a change or a concrete reason the description remains accurate.
“No impact” alone fails. Repeat after review or a base change. Inspect rendered
pages and images yourself and check the latest Quality run after PR edits.

# Before changing any user interface

Start with [the Material 3 Expressive guide](docs/material.md) and its owner inventory.
Follow its template and edit rules for isolated exercises too. Run the linked
checks and compare both schemes before review.

# Verify project changes

## Before pushing

1. Use the Node version pinned in `.node-version` and the pnpm version from the root `package.json` (`packageManager`). On a fresh checkout or after changing dependencies, run `pnpm install --frozen-lockfile` from the repository root.
2. Compare the entire branch with the current PR base. For a PR targeting main, run `git fetch origin main` and `git diff --name-status origin/main...HEAD`. Include both paths of a rename. If any path matches `on.pull_request.paths` in [.github/workflows/android.yml](.github/workflows/android.yml), run `pnpm check:fast:android`. It starts the installed Capacitor CLI and then checks workspace types. For other changes run `pnpm check:fast`.
3. For behavior changes, also run the affected module's tests, for example `pnpm test:web` for web logic. Fix failures and repeat the applicable checks on the final revision before pushing.

## After pushing

Record the pushed commit with `git rev-parse HEAD`. Find its PR runs using `gh run list --event pull_request --commit <sha>` and inspect their jobs with `gh run view <run-id>`. Check Quality and all applicable platform workflows. Report queued or running checks as pending.

For a failed run, use `gh run view <run-id> --log-failed` and inspect the first failing step and its diagnostic artifact if available. For a Windows Quit timeout, record the last completed operation, the active step, and whether the whole test reached its deadline. For WebKit, record the browser, viewport variant, and page error. To attribute an issue to the PR base, compare the same scenario on the same platform at the base SHA. Mark that attribution unverified until the comparison is available.

Report the tested SHA, local commands and results, and links to the applicable CI runs with their status. When retrying a failed job, record the reason and keep a link to the original attempt.

## Evaluate the fast checks

After rollout, compare the first ten distinct PRs running Android checks with the preceding ten. For each PR use its first completed Android run and original attempt. Record queue time (run creation to debug job start), time from job start to its first failing step's completion, and time from run creation to completion for successful runs. Record skipped or cancelled jobs separately. Compare medians and sample counts for each metric, including the number of comparable TypeScript and CLI failures.

Codex: On the first request of a new chat, use `set_thread_title` to set a concise Polish title.
Format: `[MDC] Kontekst • Temat` (max 65 characters). Preserve manually assigned titles.
