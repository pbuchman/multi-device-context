---
name: mdc-ipad-reinstall
description: Renew, reinstall or update the owner's Multi Device Context app in place on the paired physical USB iPad using this Mac's free Xcode Personal Team. Use for “Przeinstaluj MDC na iPadzie”, “odnów aplikację na iPadzie”, or explicit MDC iPad update requests. Do not start installation on connection alone, for diagnostics, for other apps or for backend deployment.
---

Run from the skill folder on the owner's Mac. Use the private state in
`~/Library/Application Support/MDC iPad Reinstall`. Never dump its contents,
Xcode logs, device IDs or provisioning material. Read the target repository's
AGENTS.md and confirm the GitHub identity rules still match the script.
Use the Node pinned by that repository and its pnpm version. If needed, locate
the matching cached executable under `~/.npm/_npx/*/node_modules/node/bin`
by checking `node -v` and prepend its directory to PATH in this shell only.

1. Run `python3 -IB scripts/reinstall.py inspect`. With a status-only request,
   report the result and stop. A verified USB iPad and existing development
   installation are required. No pairing by guessing, no simulator substitution.
2. On the user's refresh request run `python3 -IB scripts/reinstall.py refresh`.
   The script checks main CI, workspace API availability and private continuity,
   rebuilds Release from a local isolated clone, signs, installs over the current
   app, launches and checks diagnostics. Use `build` for a signed rehearsal
   without installation. A previously confirmed legacy build remains read-only.
3. For an Apple challenge, unlock, Developer Mode or interactive login, report
   the exact required action without asking for credentials, then resume after
   the owner responds. Never remove the app, reset its container, remove a
   profile, change teams, deploy a server or grant access as part of renewal.
   If verification fails after installation, inspect only aggregate diagnostics,
   preserve the pending record and resolve the blocker before retrying.
4. Report actual version/build, process, UI, session, network and queue evidence
   separately, including anything unverified. Report the actual profile
   expiration in local time. Reinstalling can reuse an unexpired profile.
