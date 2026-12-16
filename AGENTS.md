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

## Chat naming

In Codex, use `set_thread_title` only on the first request of a new chat in this project, when available. Skip if unsure the chat is new, preserve manual titles and continue the task if naming fails.

- Use `[MDC] Context • Topic` in Polish with original technical names. Omit redundant context and its separator. Aim for 30–50 characters including the prefix, at most 65.
- Avoid sensitive details, emoji, status labels, model names and filler verbs. Include dates only to distinguish events.
- If the initial request was vague, refine the automatic title once during that first task when the topic becomes clear. Then keep it stable.
