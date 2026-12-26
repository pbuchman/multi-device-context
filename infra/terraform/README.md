# Infrastructure

These stacks provision a dedicated Firebase project and app-specific Auth0
clients. Ingress and tunnel configuration are managed separately. See the
[self-hosting checklist](../../docs/self-hosting.md) for deployment order.

Keep real inputs, state, plans, credentials and command logs outside the checkout
in a mode-0700 directory. Terraform state can contain provider credentials and
sensitive configuration even when outputs are marked sensitive. Commit only the
`.tf` files and provider lockfiles. Never upload a saved plan or state as a CI
artifact. No service-account key or Secret Manager payload is a Terraform resource.

## GCP

Private inputs are `project_id`, `organization_id`, `billing_account_id`,
`app_origin`, `bootstrap_service_account_email`, and optionally `region`
(default `europe-central2`). Use a **new dedicated project** with the
`(default)` Firestore database. Reusing another app's project could replace
its rules or mix IAM boundaries.

The provisioning account needs project creation, billing association and the
resource/IAM permissions used by the stack. Authenticate it without changing the
host's default account. Pass its access token through `GOOGLE_OAUTH_ACCESS_TOKEN`
in a private process environment; never put a token on a command line or in a
`.tfvars` file. The default provider explicitly charges API quota to the new
project. The bootstrap alias creates/enables the project before that quota
project exists.

```sh
terraform -chdir=infra/terraform/gcp init \
  -backend-config="path=$MDC_PROVISION_DIR/gcp.tfstate"
terraform -chdir=infra/terraform/gcp validate
terraform -chdir=infra/terraform/gcp plan \
  -var-file="$MDC_PROVISION_DIR/gcp.tfvars.json" \
  -out="$MDC_PROVISION_DIR/gcp.tfplan"
terraform -chdir=infra/terraform/gcp apply "$MDC_PROVISION_DIR/gcp.tfplan"
```

Review the saved plan before applying. Initial setup must create only dedicated
app resources and the new app secret's reader binding; no unrelated resource
update or deletion is expected. Reruns should converge without changes.

The runtime identity has Firestore data access, object access on the app bucket,
read-only bucket metadata and self-signing permission. The [GCP stack](gcp/main.tf)
also assigns `roles/firebaserules.firestoreServiceAgent` to the Storage service
agent. Despite the historical comment in the stack, the [current Storage rules](../storage.rules)
deny every direct client read and write and perform no Firestore lookup.
Review any IAM change separately.

The bootstrap identity receives access to the application configuration secret.
It does not run the application. Keep bootstrap credentials out of the runtime
package. Use the existing approved private provisioning process for runtime
credentials. For rotation and compromise, see [operator recovery](../../docs/operations/deployment.md#update-rollback-and-credential-rotation).

The browser Firebase key permits the hosted origin and `https://localhost/*`
for the Android WebView. Its API targets are Identity Toolkit, Secure Token,
Firestore and Firebase Storage. Browser and Electron renderer requests use the
hosted origin. The Electron main process does not call Firebase directly.

Leave `enable_ipad_firebase_app` unset or false on existing environments.
Only in the specifically approved staging project, opting in adds a distinct
Firebase Apple app (`com.multidevicecontext.ipad`) and a key restricted to
that bundle ID plus Firebase Authentication, token exchange and Firestore APIs.
This does not change the browser key, authorize an owner, or enable iPad login
on the MDC backend. When reviewing an already-initialized staging state, the
plan must add only those two resources, with no updates or deletions. A fresh
project plan is a separate operation: the full stack requires a billing account
and must not be bootstrapped under a no-paid-setup approval. After an approved registration, leaving it managed is intentional: changing the flag back to false is not a rollback because the Apple app has deletion protection. Disable the backend feature and use per-installation revocation instead.

Download the [registered app's Firebase configuration](https://firebase.google.com/docs/ios/setup)
through the approved provider account into the protected build directory. Match
the project ID, iOS app ID, bundle ID and [restricted API key](https://firebase.google.com/docs/projects/api-keys)
to the reviewed registration, not a browser key or unrestricted fallback. Do
not commit it. An iPad download uses the authenticated MDC backend, not raw
Firebase Storage credentials.


Provisioning does not deploy Security Rules. Deploy the app's reviewed Firestore
and Storage rules and indexes, and verify deny/allow behavior, before serving the
application. Bucket public-access prevention is not a replacement for Firebase
rules. Attachments stream through the authenticated application API.

## Auth0

Set `AUTH0_DOMAIN` and `AUTH0_API_TOKEN` in the provisioning process environment.
An official Auth0 CLI administrator login can provide the short-lived Management
API token. Alternatively use an authorized M2M application's environment-only
credentials. Do not use an application's Google login access token to provision.
The private input is `app_origin`.

```sh
terraform -chdir=infra/terraform/auth0 init \
  -backend-config="path=$MDC_PROVISION_DIR/auth0.tfstate"
terraform -chdir=infra/terraform/auth0 validate
terraform -chdir=infra/terraform/auth0 plan \
  -var-file="$MDC_PROVISION_DIR/auth0.tfvars.json" \
  -out="$MDC_PROVISION_DIR/auth0.tfplan"
terraform -chdir=infra/terraform/auth0 apply "$MDC_PROVISION_DIR/auth0.tfplan"
```

This creates a public SPA client, a public Native client, and an RS256 API.
The callbacks are `${app_origin}/auth/callback` and
`multi-device-context://auth/callback`. Both clients use authorization code with
PKCE and rotating refresh tokens; no client secret belongs in either application.

The optional private input `ipad_auth0_domain` adds a **distinct** public native
iPad client; leave it unset on existing environments. Match the staging issuer's
canonical host exactly. The iPad callback follows
[Auth0's native callback format](https://support.auth0.com/center/s/article/Setting-callback-urls-for-mobile-app):
`com.multidevicecontext.ipad://<issuer-host>/ios/com.multidevicecontext.ipad/callback`.
Review a plan against the correct isolated state and require only the three new
iPad client, public credentials and Google connection membership resources, with
no resource updates or deletes. Review explicitly before any apply. The separate
`ipad_native_connection` output does not enable the server's iPad feature or
grant an owner access. See the [iPad rollout checklist](../../docs/operations/ipad-native-auth.md).


The existing `google-oauth2` connection is read with `hide_client_secret` and
`skip_enabled_clients`. Individual connection-client resources preserve every
other app's connection links. Some tenants automatically enable the password
connection for new clients: **check and disable non-Google links for only newly
created client IDs after creation**. Use Auth0's dedicated endpoints:

- `GET /api/v2/connections/{id}/clients`, following its `next` cursor.
- `PATCH /api/v2/connections/{id}/clients` with only
  `[{"client_id":"NEW_APP_CLIENT_ID","status":false}]` for unwanted links.

Do not replace a connection's complete client list. The older connection-level
`enabled_clients` field is deprecated. Verify the newly created clients remain linked to
Google and all unrelated memberships match the pre-change inventory. This check
is required before claiming Google-only login.

## Recovery

Verify point-in-time recovery and scheduled Firestore backups are off, and
that object versioning and bucket soft delete are disabled. The stack explicitly
sets the soft-delete duration to zero. A plan alone cannot confirm the live
retention settings. Resource deletion protection guards against dropping the
database or bucket. It does not undo individual message or attachment deletion.

Keep protected recovery copies of private state separate from the checkout.
Record the matching source revision and committed provider lockfiles. Restore
only the intended stack's state and inspect a fresh plan before applying.
After a partial apply, refresh and review a new plan from the same state.
Do not create a replacement project. Keep deletion protection enabled.
Infrastructure changes do not replace
the application deployment procedure or target-device checks described in the
[operator guide](../../docs/operations/deployment.md).
