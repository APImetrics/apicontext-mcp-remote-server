# Hosting for the APIcontext MCP server (QC and prod)

Terraform for everything the MCP server needs on Google Cloud: Secret Manager, the service account, a Firestore
database, the Cloud Run service, the global HTTPS load balancer on the environment's domains, and who may release.
Copied from the pattern in `contxt-compliance-dashboard/terraform` with Firestore in place of Cloud SQL and no Google
sign-in (see below). The notes for the
person deploying are in `../README.md` § Hosting on Google Cloud Run; this file is the engineer's notes.

```bash
cp terraform.tfvars.example terraform.tfvars   # deployers, and optionally the budget
terraform init
terraform workspace select qc                    # or prod
export TF_VAR_cloudflare_api_token='…'           # Zone → DNS → Edit on apimetrics.io and apicontext.com
TF_VAR_auth0_client_secret='…' terraform apply   # the secret of that environment's Auth0 app
```

Before the first apply with the apicontext.com domains (DS-6404):
- Fill in the `TODO` placeholders in `environments.tf` (the plan stops until they are), and for QC remove the old
  Worker's custom domain on `mcp-qc.apicontext.com` if it still has one (Things to know).
- Prod only: that apply points `mcp.apicontext.com` away from `cname.getgram.ai`, retiring the prototype there, so get
  Mayur's and Jamie's sign-off first. Add `https://mcp.apicontext.com/callback` to `auth0.mcp.allowed_callback_urls`
  in `../APIm/infrastructure/conf/prod-2025-10/config.yml` and apply its `auth0` plan first too, or sign-ins on that
  name fail at Auth0. (QC's Auth0 app already allows `https://mcp-qc.apicontext.com/callback`.)

## Environments (workspaces)
One Terraform workspace per environment, as in `APIm/infrastructure`. `environments.tf` maps the workspace name to
its settings; any other workspace, including `default`, stops the plan.

| | `qc` | `prod` |
| --- | --- | --- |
| Project, region | `apimetrics-qc`, `europe-west2` | `viatests`, `us-central1` |
| Service (and every resource's name prefix) | `apicontext-mcp-qc` | `apicontext-mcp-prod` |
| Domains (canonical first) | `mcp-qc.apimetrics.io`, `mcp-qc.apicontext.com` | `mcp.apimetrics.io`, `mcp.apicontext.com` |
| Auth0 | `qc-auth.apimetrics.io`, app "APIContext MCP (QC)" | `auth.apimetrics.io`, app "APIContext MCP (Prod)" |
| API | `https://qc-client.apimetrics.io` | `https://client.apimetrics.io` |
| Released by GitHub Actions from | `develop` | `main` |

Both use the audience `https://client.apimetrics.io`. An environment with an empty Auth0 client ID is refused at
`apply`. `create_source_deploy_repository` is `true` for prod: nothing had made `cloud-run-source-deploy` in
`viatests`, so this plan creates it.

### Moving QC's existing state into the `qc` workspace (once)
QC was built before workspaces, with its state at `mcp-qc/default.tfstate`. With the code from before this change
checked out (backend prefix `mcp-qc`):

```bash
umask 077; QC_STATE=$(mktemp)          # the state holds the secrets: keep it readable by you alone
terraform init && terraform state pull > "$QC_STATE"
```

Then with this change (prefix `mcp`), in the same shell:

```bash
terraform init -reconfigure
terraform workspace new -state="$QC_STATE" qc   # creates the workspace with QC's state in it (a plain `state push`
                                                # into a new workspace is refused: its empty state has another lineage)
TF_VAR_cloudflare_api_token='…' TF_VAR_auth0_client_secret='…' terraform plan
rm "$QC_STATE"
```

Expect two changes and nothing else: the GitHub provider's branch (`main` → `develop`) and the runtime account's
Firestore binding, replaced to add the condition that limits it to the server's own database (QC loses Firestore
access for the few seconds between the delete and the create, so apply when nobody is mid-sign-in). Anything else means a
value in `environments.tf` differs from what QC was built with; fix that before applying. The old state stays at
`mcp-qc/default.tfstate`; delete it once the `qc` workspace has been applied.

`project_id`, `region`, `domain` and `github_repository` are no longer variables: delete them from your
`terraform.tfvars` (Terraform warns about them otherwise). `deployers` is now a map by environment
(`{ qc = [...], prod = [...] }`, see `terraform.tfvars.example`): rewrite it before planning, or QC's deployers are
removed.

### Rolling out (once, in this order)
1. Move QC into the `qc` workspace (above) and apply it. From then on only `develop` can release QC.
2. Merge this change into `main` (its prod release fails at its first step: there is no `prod` GitHub Environment
   yet), create `develop` from `main`, and make `develop` the repository's default branch, so new pull requests target
   QC rather than prod.
3. Create the GitHub Environment `qc` and set its variables from `terraform output github_workflow` and
   `terraform output deploy_env` in the `qc` workspace.
4. Protect `main` (pull request required, no direct pushes) and `develop`, **before** building prod: once prod's
   Workload Identity pool exists, any push to `main` releases to prod.
5. For the hotfix workflow: install the GitHub App behind `ACTIONS_APP_ID` on this repository (with contents and pull
   request write) and turn on *Allow auto-merge* in the repository settings.
6. Apply `../APIm/infrastructure/auth0` (the APIm repo, checked out next to this one) in `prod-2025-10`, which creates the Auth0 application "APIContext MCP (Prod)"
   (`auth0/mcp.tf`), and put its `terraform output mcp_client_id` in `environments.tf`.
7. `terraform workspace new prod`, then `TF_VAR_auth0_client_secret='…' terraform apply` with
   `TF_VAR_cloudflare_api_token` set (see **The DNS record** under Things to know). It also creates the DNS record;
   wait for the certificate to leave `PROVISIONING`.
8. Create the GitHub Environment `prod` and set its variables as in step 3, from the `prod` workspace.
9. Release by merging `develop` into `main`; check `https://mcp.apimetrics.io/.well-known/oauth-authorization-server`
   and a `claude mcp add` sign-in.

## How it fits with deploy.sh
- Terraform builds and owns the service and everything around it, but **not the code**. The service starts on a
  Google placeholder image (`initial_image`).
- `../deploy.sh` builds the code with `gcloud run deploy --source .` and points the service at the new image. gcloud
  keeps every setting it is not given, so Terraform's secrets and scaling survive a release.
- The service resource has `ignore_changes` on the image (and on gcloud's `client`, `client_version` and
  `build_config` stamps), so `terraform apply` never rolls a release back. Everything else on the service is drift
  that `terraform plan` will show.
- `deploy.sh` reads where to release to from `../deploy.env`, or from `terraform output deploy_env` when there is none.
  The GitHub workflow writes it from the GitHub Environment's variables (`PROJECT_ID`, `REGION`, `SERVICE`).

## Things to know
- **Firestore, as a named database.** The project's `(default)` database is in Datastore mode (the APImetrics
  backend's NDB data) and the Firestore client cannot use a Datastore-mode database, so the server gets its own
  Native-mode database named after the service (`FIRESTORE_DATABASE`), in the environment's region. Every document carries an
  `expireAt` timestamp and a TTL policy per collection (`google_firestore_field`) deletes it once that passes; the
  collections are listed in `src/store/firestore.ts` and must match. The runtime account has `roles/datastore.user`
  with an IAM condition limiting it to the server's own database (Firestore IAM is project-wide, and without the
  condition it would reach the `(default)` database too, which in `viatests` is the production backend's data).
  Deletion protection is on.
- **One copy** (`min_instances = max_instances = 1`): grants and the selected project are in Firestore, but a live MCP
  session's transport is in the process, and a second copy would answer 404 to the first one's sessions. Clients then
  re-initialize, so more copies are a nuisance rather than a failure.
- **No Google sign-in (IAP)**, unlike the dashboard: MCP clients, and Auth0's redirect back to `/callback`, must reach
  the server anonymously, and the server is its own OAuth 2.1 authorization server. `allUsers` therefore has
  `roles/run.invoker`; the service's ingress is restricted to the load balancer so the environment's domains are the
  only addresses it is reached on.
- **More than one domain, no redirects.** The server answers on every name in `MCP_SERVER_HOSTS` (all of `domains`,
  canonical first; `MCP_SERVER_HOST` is the canonical one) and picks the name from the request's `Host` header; any
  other host gets 421. Each name is a complete OAuth authorization server and MCP endpoint of its own: its own issuer,
  metadata, `/mcp` resource and Auth0 redirect URI (`https://<name>/callback`, which must be an allowed callback of the
  environment's Auth0 app). Logins, codes, grants and tokens are bound to the name they were issued on; records from
  before there was a second name carry none and belong to the canonical one, so existing connections keep working.
  The load balancer passes `Host` through unchanged; `X-Forwarded-Host` is not trusted (a client can set it).
- **The project** comes from `environments.tf`; it must already exist with billing linked.
- **State** lives in the bucket `gs://apicontext-mcp-terraform/` (in `apimetrics-qc`), one object per workspace
  (`mcp/qc.tfstate`, `mcp/prod.tfstate`; prefix set in `versions.tf`), and contains the Auth0 client secret and the
  grant encryption key. `versions.tf` has the two commands that created the bucket with versioning. Whoever runs
  Terraform, for either environment, needs Storage Object Admin on it.
  Sharing it is a deliberate choice: prod's secrets sit in a bucket in `apimetrics-qc`, so storage access there must
  be limited to the people trusted with prod. The alternative, a bucket in `viatests`, would mean re-running
  `terraform init` whenever you switch environment.
- **The Auth0 client secret** is a sensitive variable with no default. Pass it as `TF_VAR_auth0_client_secret` rather
  than writing it into `terraform.tfvars`. **The grant encryption key** (`GRANT_ENCRYPTION_KEY`, encrypts the stored
  Auth0 tokens) is generated by Terraform (`random_bytes`, 32 bytes as hex) and never needs to be known; changing it
  signs every connected client out.
- **The domains** share a global external HTTPS load balancer: a static address, a serverless NEG on the service, a
  backend service, a Google-managed certificate per domain, and a port 80 redirect. A certificate is validated by DNS
  resolving to the address, so the Cloudflare records must be DNS only; if proxying through Cloudflare is ever wanted,
  switch the certificates to Certificate Manager with a DNS authorization. A new certificate stays `PROVISIONING`
  until its record points at the address, typically for up to an hour after; the others keep serving meanwhile.
  The canonical domain's certificate (`google_compute_managed_ssl_certificate.mcp`) is never touched: a managed
  certificate's domains cannot change in place, and a replacement serves nothing until it is issued again. Every
  other domain has its own (`…alias["<zone>"]`), and the HTTPS proxy carries them all, canonical first.
- **The old Worker may still own `mcp-qc.apicontext.com`**, as its Cloudflare custom domain (the name answers through
  Cloudflare's proxy). Cloudflare will not let an A record be added for, or Terraform adopt, a name a Worker custom
  domain owns: remove the custom domain in the dashboard before QC's apply, and drop the name from QC's
  `dns_record_import_ids` so Terraform creates the record. If the name has an ordinary record instead, put its id there.
- **Timeouts.** The service's request timeout is 3600 s, Cloud Run's maximum, because streamable HTTP MCP holds a
  response open for a tool call or an event stream. The backend service keeps its default timeout.
- **The images repository** `cloud-run-source-deploy` (where `gcloud run deploy --source` pushes) already exists in
  `apimetrics-qc`, made by the compliance dashboard's Terraform, so `create_source_deploy_repository` is false for
  QC; it is true for prod (see Environments).
- **Cloud Build** runs as the project's default compute service account, which gets `roles/run.builder`, as the Cloud
  Run source-deploy docs require. Deployers get `roles/run.sourceDeveloper`, `roles/serviceusage.serviceUsageConsumer`
  and `roles/iam.serviceAccountUser` on the runtime service account.
- **Releases from GitHub Actions** (7b, copied back from the dashboard's optional block): a push to the
  environment's release branch (`develop` for QC, `main` for prod) runs `../.github/workflows/qc-deploy.yml` or
  `prod-deploy.yml`, which call `deploy.yml`. It signs in through the environment's own Workload Identity pool
  (`<service_name>-github`, since the dashboard already owns the pool called `github` in `apimetrics-qc`) as
  `<service_name>-deployer`, a member of the same deployer bindings as the people in `deployers`. The provider only
  accepts that one branch. The workflow reads the provider and account from the GitHub Environment's variables;
  `terraform output github_workflow` prints them.
- **The DNS records** (`dns.tf`) are one A record per domain, DNS only, pointing at the load balancer's address, in
  the Cloudflare zones `apimetrics.io` and `apicontext.com` (`dns_zone_ids` in `environments.tf`), keyed by zone. The
  `moved` block there carries the single record from before into the `apimetrics.io` key. Terraform needs a Cloudflare
  API token with Zone → DNS → Edit on both zones, passed as
  `TF_VAR_cloudflare_api_token`. The one cert-manager uses works: `cloudflare.api_token` in the APIm repo's
  `infrastructure/conf/<env>/credentials.yml`. With the APIm repo checked out next to this one, from this repo's root:
  ```bash
  export TF_VAR_cloudflare_api_token=$(node -e 'console.log(require("yaml").parse(require("fs").readFileSync(process.argv[1], "utf8")).cloudflare.api_token)' ../APIm/infrastructure/conf/qc/credentials.yml)
  ```
  It is an account token, so Cloudflare's user-token check (`/user/tokens/verify`) reports it invalid even though it
  can edit the zone; check it covers `apicontext.com` too. Records added by hand before are named in each
  environment's `dns_record_import_ids` (by domain), and the `import` block in `dns.tf` adopts them rather than adding a
  second record; one already in the state is left alone. Prod's `mcp.apicontext.com` is adopted as the CNAME it was
  (to `cname.getgram.ai`, the old prototype) and becomes the A record on the same apply; the plan shows whether
  Cloudflare changes the type in place or replaces the record. While any zone or record id in `environments.tf` is still a `TODO` placeholder, the plan stops.
- **The Auth0 applications** are managed in `../APIm/infrastructure/auth0` (`mcp.tf`, settings in each environment's
  `conf/<env>/config.yml`); only their client IDs are copied here.
- **Not covered:** creating the project.
