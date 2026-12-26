# Self-hosting

For a local demonstration without credentials, use the [quick start](../README.md#quick-start).
The [development guide](development.md) covers tests and emulators.

For a real service you need your own HTTPS origin, Auth0 tenant with a Google
connection, dedicated Firebase project, private bucket and Linux host. The
included host scripts assume systemd, Caddy and a local tunnel connector. Check
billing and [data handling](privacy.md) before provisioning. No access to the
maintainer's private systems is required.

## Production checklist

1. Provision your dedicated GCP project/database/private bucket using
   [Terraform instructions](../infra/terraform/README.md). Keep state and tfvars
   private outside Git. [Verify retention settings](../infra/terraform/README.md#recovery)
   against the permanent-deletion policy.
2. Create SPA and Native Auth0 clients, an RS256 API audience, and Google-only
   connection membership. Register `https://YOUR_ORIGIN/auth/callback` and
   `multi-device-context://auth/callback`; configure your own approved-account
   policy at the identity provider. Do not expose open registration without a
   separate quota design.
3. Deploy this repository's Firestore/Storage rules and indexes to that dedicated
   project and wait until indexes are ready. Check scoped deletion markers
   and denied direct Storage access.
4. Prepare the exact private runtime package described in
   [deployment](operations/deployment.md). Use a minimal runtime service account;
   provisioning/management credentials do not belong in the running service.
   OpenRouter and Speechmatics are optional. Without provider credentials,
   fallback titles and audio playback remain available.
5. Build web/server, render the app-owned unit/Caddy fragment with the canonical
   scripts, inspect it, and install it on your Linux host. Adapt only app paths,
   origin, port and user. Caddy receives your Cloudflare Tunnel traffic; forwarded
   client IP is trusted only from the local connector. Never expose the backend
   port directly. The generic scripts do not require the companion repository.
6. Verify loopback and public health, anonymous denial, allowed/denied login,
   cross-account isolation, [device access](operations/device-access.md), deletion
   and a complete upload/download cycle using synthetic data. Do not run an
   unbounded load test on a billed project.
7. Build desktop artifacts on macOS arm64 and Windows x64 with `MDC_APP_ORIGIN`
   set to your origin. Inspect their isolated bundle and SHA-256 checksums. They
   must not contain backend dependencies, credentials or source maps.

For subsequent updates use the [changed layers table](operations/deployment.md#choose-the-changed-layers).
Browser and desktop load the hosted UI. [Android](android.md) and [iPad](ipad-development-install.md)
ship bundled interfaces. iPad also requires [native authorization](operations/ipad-native-auth.md)
and separate [workspace approval](operations/ipad-workspace.md). A fork must
review its trusted [native update source](updates.md#promoting-the-public-update-catalog)
before distributing builds. Changing the server URL does not change the feed.

Keep emulator credentials and endpoints out of production. Preserve the
`Retry-After` header for [rate limits](privacy.md#api-limits). Test any
enabled [AI titles](privacy.md#optional-ai-titles) and [transcription](privacy.md#voice-notes-and-personal-vocabulary)
with approved synthetic data. Follow [monitoring and recovery](operations/deployment.md#monitor-and-recover)
after installation.
