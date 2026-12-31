# APIContext Remote MCP Server

A small **workflow execution platform** that exposes the APImetrics / APIContext
API to MCP clients (Claude, Cursor, …) as curated, outcome-based tools. Clients
sign in through **Auth0 Universal Login** — no API keys. Each tool is an
**[Arazzo](https://spec.openapis.org/arazzo/latest.html) workflow** compiled at
build time against a pinned OpenAPI snapshot.

> **Acceptance criterion:** a valid, supported `.arazzo.yaml` referencing
> operations in the pinned OpenAPI document produces a correctly described MCP
> tool that executes against APIContext **without workflow-specific TypeScript**.

Hosted in two environments: **QC** at `https://mcp-qc.apimetrics.io` and `https://mcp-qc.apicontext.com` (released
from `develop`) and **prod** at `https://mcp.apimetrics.io` and `https://mcp.apicontext.com` (released from `main`).
Each name is a complete MCP endpoint of its own; neither redirects to the other.

## Architecture — four separated layers

| Layer | Code | Knows about |
|---|---|---|
| OAuth + MCP-session auth | `src/index.ts`, `src/auth/` | Auth0, OAuth provider, grant props |
| APIContext transport | `src/api/client.ts` | Bearer token, `Apimetrics-Project-Id`, timeouts, size caps |
| Arazzo execution | `src/arazzo/` | the manifest and an `OperationInvoker` interface — nothing else |
| MCP registration/presentation | `src/mcp/` | MCP SDK, one session per grant, envelope rendering |

The executor never sees OAuth, MCP or sessions; the transport never
knows which workflow is running.

## Build time: compile, don't interpret

`npm run build:workflows` (`scripts/compile.ts`) reads
`workflows/*.arazzo.yaml`, `sources/apimetrics.qc.openapi.json` and
`sources/read-only-operations.json`, then:

- validates document structure and rejects unsupported Arazzo features;
- resolves each `operationId` to method, path template and parameter locations
  (duplicated ids resolve to the sole non-deprecated operation, e.g. the
  `/api/3/` schedule routes; anything still ambiguous fails the build);
- validates input schemas recursively against the supported JSON Schema subset;
- statically checks every runtime expression (declared inputs, declared step
  outputs, no forward references, `$response`/`$statusCode` only where legal);
- derives MCP input/output schemas and annotations;
- emits `src/generated/manifest.json` (runtime) and `operations.json` (discovery).

It **fails closed**: every problem is reported as `file › workflow › step: reason`
and the build exits non-zero.

**Read-only vs destructive.** A workflow is `readOnlyHint: true` only if every
step is a `GET` or appears in the reviewed allowlist
`sources/read-only-operations.json` (for POST endpoints that are really queries,
such as `query-api-monitor-performance`). Everything else is `destructiveHint: true`.

## Runtime: bounded, observable, fail closed

- **Limits** (`src/arazzo/limits.ts`): per-step timeout 20 s, workflow timeout
  60 s, max 25 executed steps, max 100 requests (retries and pages included),
  max 10 retries per step / 20 total, 2 MB response cap. Workflows may tighten or loosen them via `x-apicontext-limits` up to
  hard ceilings.
- **Rejects:** invalid inputs, unresolved expressions, unaccepted status codes
  (default acceptance is 2xx), exhausted retries, and exceeded limits.
- **Observability:** every run has an `executionId`; one structured JSON log
  line is written per step (workflow, step, operationId, status, duration,
  attempt). Headers, tokens and bodies are never logged.
- **Sanitized errors:** upstream bodies returned for debugging are redacted
  (`token|secret|password|authorization|cookie|api-key` keys) and truncated to
  512 characters.
- **Explicit project:** project-scoped workflows (the default) return
  `PROJECT_NOT_SELECTED` until `select_project` has been called. The server
  never picks a project implicitly.
- Transport retries apply only to `GET` gateway errors, so mutations are never
  repeated behind the workflow's back.

## Result envelope

Every workflow tool returns this as `structuredContent` (also its `outputSchema`):

```jsonc
{
  "status": "ok | partial | error",
  "data": { /* workflow outputs + transform results */ },
  "summary": "…",
  "warnings": [{ "code", "message", "stepId?" }],
  "quality": { "completeness", "stepsSucceeded", "stepsAttempted", "retries" },
  "lineage": { "projectId", "workflowId", "workflowVersion", "specVersion",
               "executedAt", "executionId", "operations": [...], "sourceIds": {...} },
  "execution": { "durationMs", "stepsExecuted", "timedOut" },
  "artifacts": [],
  "error": { "code", "message", "stepId?", "operationId?", "httpStatus?", "detail?" } // only on error
}
```

`partial` means either a step failed and its `onFailure` action (`end` or `goto`)
handled the failure, or a step with `allowTruncation` reached a pagination limit
(warning `PAGINATION_TRUNCATED`). Error codes: `PROJECT_NOT_SELECTED`, `INVALID_INPUT`,
`UNRESOLVED_EXPRESSION`, `STEP_FAILED`, `RETRY_LIMIT`, `STEP_LIMIT`, `TIMEOUT`,
`RESPONSE_TOO_LARGE`, `TRANSFORM_FAILED`, `PAGINATION_FAILED`, `REQUEST_LIMIT`,
`UPSTREAM_ERROR`, `INTERNAL_ERROR`.

## Tool surface

- **Core:** `whoami`, `list_projects`, `select_project` (checks the id against
  the user's projects).
- **Workflow tools** (one per manifest entry; all project-scoped):
  | Tool | Kind | What it does |
  |---|---|---|
  | `recent_failures` | read | **start here in an incident** — FAIL/WARNING results in a window grouped by monitor: counts, locations, HTTP codes, sample result ids (default last 60 min) |
  | `result_detail` | read | evidence for one result: category, HTTP code, timing breakdown, location, source/destination IPs, bounded messages and connection log, and the stage a no-response failure stopped at — never bodies/headers/certificates |
  | `find_monitoring_resources` | read | name/URL/tag/type/ids → ids with schedule and workflow membership; at least one filter required |
  | `project_inventory` | read | paginated monitors, workflows, schedules, agents + `summary` counts |
  | `brand_market_monitoring_setup` | read | `configurationPlan` — an action manifest (see below). **A plan, not configuration.** |
  | `monitor_health` | read | one API monitor's record + normalized performance for a window |
  | `api_performance_overview` | read | API performance rows by monitor × location for a UTC window |
  | `browser_performance_overview` | read | browser vitals/timing/page-weight rows by monitor × location |
  | `regional_performance_evidence` | read | baseline-relative per-location deltas + quality flags (descriptive only) |
  | `run_and_collect` | **write** | runs a monitor now (optionally from one location), polls `get-result` every 3 s for up to ~60 s, returns pass/fail + result id |
- **`apply_monitoring_plan`** (**write**, native — `src/apply/`): executes a reviewed plan. See *Applying a plan* below.
- **Discovery:** `search_operations` and `describe_operation`. These are
  read-only lookups over the OpenAPI index, meant for spotting missing
  workflows. There is intentionally **no** generic `call_operation` tool.

## Writing a workflow

Supported Arazzo subset:

- one OpenAPI `sourceDescription`;
- steps by `operationId`;
- path, query and header parameters, plus JSON `requestBody.payload`;
- `simple` success criteria (`$expr <op> literal`; list several criteria instead of `&&`);
- `onSuccess` with `end`/`goto` and `onFailure` with `end`/`goto`/`retry`;
- step outputs and workflow outputs.

Expressions: `$inputs` (whole input object), `$inputs.x`, `$derived.k.f`,
`$steps.id.outputs.y`, `$statusCode`, `$response.body#/ptr`, and `{$…}`
templates. A body field or query/header parameter bound to exactly
`$inputs.x` is omitted when `x` is optional and absent; every other
unresolved expression fails the run.

Input schemas may use nested `object`/`array`/`string`/`number`/`integer`/
`boolean` with `enum`, `pattern`, `format`, length and numeric bounds,
`minItems`/`maxItems`/`uniqueItems`, `default` and
`additionalProperties: false`. The MCP tool publishes the same constraints;
the executor re-validates against the original schema.

Not supported (rejected at build time): multiple sources, `operationPath`,
`workflowId` steps and actions, `components`/`$ref`, regex/jsonpath/xpath
criteria, workflow-level `parameters`/`dependsOn`, and Arazzo 1.1 async.

APIContext extensions (anything else starting with `x-` is rejected):

| Key | Purpose |
|---|---|
| `x-apicontext-transforms` | `{key: {name, args}}` — allowlisted transforms (`src/arazzo/transforms/registry.ts`): `count`, `inventorySummary`, `normalizePerformanceGroups`, `buildRegionalEvidence`, `planMonitoringConfiguration`, `summarizeRunOutcome`, `findResources`. No code in YAML. |
| `x-apicontext-derived-inputs` | `{key: {name, args}}` — allowlisted derivations (`src/arazzo/derived/registry.ts`) run after input validation and before any step, using the execution clock; results are `$derived.<key>`. Today: `timeWindow` (from/to **or** `lastMinutes`, optional `defaultLastMinutes`) so agents never do date arithmetic. Args may reference `$inputs` only. |
| `x-apicontext-pagination` (step) | `{itemsPointer, nextCursorPointer, morePointer?, cursorParameter, maxPages, maxItems, allowTruncation?}` — GET only; pages are merged so step outputs see every item; repeated cursors, malformed or failed pages, and exceeded caps fail the run. With `allowTruncation: true` an exceeded cap instead keeps what was read, marks the run `partial` with a `PAGINATION_TRUNCATED` warning, and adds `paginationTruncated` to the response body for the step's outputs. |
| `x-apicontext-lineage` | `{name: expr}` → `lineage.sourceIds` |
| `x-apicontext-summary` | `{$…}` template for `summary` |
| `x-apicontext-limits` | override limits within the ceilings |
| `x-apicontext-project-scoped` | `false` for workflows that need no project |

Workflow: add `workflows/<name>.arazzo.yaml`, run `npm run build:workflows`,
run `npm test`, then deploy. No TypeScript changes are needed.

The snapshot is QC's, and QC runs ahead of prod. `npm run check:spec` checks that prod's live API
(`https://client.apimetrics.io/openapi.json`, or `API_SPEC_URL`) has every route the server calls (the workflow
steps, `apply_monitoring_plan` and `list_projects`) at the same method and path; it runs on pull requests into
`main` and before every prod release, so a workflow that needs a QC-only operation waits in `develop` until prod
has it.

## Configuration plan contract (`brand_market_monitoring_setup`)

Input: `brand`, `markets[]{key, name, region, journeys[]{key, label, url}}`,
optional `frequencies` (HTTP 300 s, browser 1800 s, workflow 1800 s),
`workflow{enabled, stopOnFailure}`, `consistency{enabled, frequencySeconds,
locationIds, workflowMarketKeys}`. URLs must already be verified `https://`
URLs; no credentials are accepted (unknown fields are rejected).

For each journey the plan pairs an HTTP monitor (`create-call`, tags
`standard_headers, timeout:60, full_dns`, header `X-APIContext-Agent: true`)
with a browser monitor on the same URL (tags `standard_headers, timeout:60,
browser_agent, noredirect`). Per market: one ordered HTTP-only workflow and
regional HTTP / browser / workflow schedules. Optionally one fixed-location
consistency schedule over selected market workflows.

`data.configurationPlan`: `planVersion`, `planHash`, `status`
(`ready | needs_review | blocked`), `summary`, `projectId`,
`estimatedExecutionsPerDay`, `desiredState`, `inventoryFingerprint`,
`actions[]`, `conflicts[]`, `warnings[]`, `rollbackInventory[]`.

- Each action: `actionId` (`<disposition>_<type>_<logicalKey>`), `phase`
  (1 monitors → 2 workflows → 3 regional schedules → 4 consistency → 5
  read-back), `disposition` (`create | update | reuse | conflict | blocked`,
  plus `verify` for phase-5 read-backs), `resourceType`, `logicalKey`,
  `operationId`, `dependsOn`, `pathParameters`, `requestBody`, `before`,
  `verification`, `rollback`, `reason`.
- Dependencies on new resources are `{"$actionRef": "<actionId>", "pointer": "/id"}`
  (`/meta/id` for schedules); existing resources are referenced by id.
- **Reuse** only on an exact match (type, normalized URL, method, name,
  required tags and header, project). A unique same-name resource with drift
  becomes an **update** (with `before` and a restore rollback). Multiple
  same-name or same-URL candidates become a **conflict**. Nothing is ever
  deleted; rollback metadata names the delete/restore operation only.
- Unsupported regions (no matching API/browser agents) and invalid
  consistency locations are conflicts; there are no automatic fallbacks.
- `planHash` = SHA-256 of canonical desired state + project + inventory
  fingerprint (no timestamps). `blocked` = unsafe to apply; `needs_review` =
  updates or warnings; `ready` = create/reuse only.

The planner reads inventory only.

## Applying a plan (`apply_monitoring_plan`)

Input = the same desired state as `brand_market_monitoring_setup` **plus**
`planHash` (the hash a human reviewed), `mode` (`apply` | `dry_run`),
`applyUpdates` (default false) and `rollbackOnFailure` (default true).

1. The server **re-plans against live inventory** by running the read-only
   planning workflow. If the new `planHash` differs from the reviewed one
   (inventory or desired state changed) the apply is refused
   (`PLAN_HASH_MISMATCH`). A `blocked` plan is refused (`PLAN_BLOCKED`).
   Plans containing `update` actions are refused unless `applyUpdates: true`
   (`UPDATES_REQUIRE_OPT_IN`).
2. `create`/`update` actions run in phase order (monitors → workflows →
   regional schedules → consistency). `$actionRef`s are resolved from earlier
   responses. `reuse` actions are skipped. Every request is journaled
   (`data.journal`) and appears in `lineage.operations` with `mutation: true`.
3. Each executed action is **verified** by reading the resource back and
   comparing its `verification.expect` pointers (set-compare for
   `target_ids`/`regions`/`locations`/`tags`; ordered for `call_ids`).
4. On any failure after the first mutation, and if `rollbackOnFailure`, the
   run **compensates** in reverse order: deletes what *this run* created and
   restores what it updated (`data.compensation`). Nothing else is ever deleted.
   Incomplete compensation is reported as `status: partial`, never hidden.
5. Re-running a fully applied plan performs zero mutations
   (`data.alreadyApplied: true`). `mode: dry_run` lists the execution order
   without making any requests.

Limits: 200 requests, 90 s total, 20 s per request. Operators still confirm
before the client calls this tool (it is annotated destructive).

## Connector listing checklist

Protocol-level requirements are met: every tool has a `title` and
`readOnlyHint`/`destructiveHint` (asserted by a test), OAuth 2.0 with DCR and
CIMD, HTTPS only. The server advertises `title`, `websiteUrl` and an icon
(`/icon.png`, the APImetrics mark, 400×400; also served as `/favicon.ico`) in its MCP implementation info.

Before submitting to the Claude Connectors Directory, fill in:

| Field | Value / status |
|---|---|
| Name | APIContext |
| Tagline (≤55 chars) | *Monitoring evidence and setup for APIs and web journeys* |
| Description (≤2,000 chars) | Draft from the Tool surface section above |
| Categories | Developer tools · Monitoring / Observability |
| Setup instructions | "Add `https://mcp.apicontext.com/mcp` as a custom connector and sign in with your APIContext account; then call `list_projects` → `select_project`." (QC: `mcp-qc.apicontext.com`). Listings and setup text name only the apicontext.com address |
| Privacy policy | `https://mcp.apicontext.com/privacy`: the connector's privacy notice (`src/auth/privacy.ts`; what the server stores, for how long, what it logs and what it returns), which links the published policy https://apicontext.com/privacy (the metadata's `op_policy_uri`) and the terms https://apicontext.com/tos. Keep the notice in step with the code it describes |
| Support contact | https://apicontext.com/support (the support portal defines the channels; APIContext links there rather than naming an address) |
| Icon | `/icon.png`: the APImetrics mark, 400×400 PNG (confirm it is the mark to list under) |
| Screenshots | recent_failures → result_detail → run_and_collect flow |

Operational notes for review: refreshed Auth0 tokens are persisted in the
grant in Firestore, so refresh-token rotation can be enabled; nothing is
deleted by any tool; `apply_monitoring_plan` is the only configuration write
and requires a reviewed `planHash`.

## Develop & deploy

The server is a Node application (Express, the MCP SDK's OAuth router and
streamable HTTP transport) hosted on Google Cloud Run behind
`mcp-qc.apimetrics.io` and `mcp-qc.apicontext.com` (QC) and `mcp.apimetrics.io` and `mcp.apicontext.com` (prod),
with OAuth clients, grants, tokens and the selected
project in Firestore (`src/store/`). It is its own OAuth 2.1 authorization
server for MCP clients (dynamic registration, PKCE, opaque tokens, refresh
rotation) and delegates the login itself to Auth0 (`src/auth/`).

```bash
npm install
npm run build:workflows && npm run typecheck && npm test

# Local server on http://localhost:8787 with everything in memory (cp .env.example .env and fill it in;
# the Auth0 app must allow http://localhost:8787/callback)
npm run dev

# Hosting (once per environment): see § Hosting on Google Cloud Run. Pushes to develop (QC) and main (prod) release
# themselves (GitHub Actions); by hand, with deploy.env pointing at the environment:
./deploy.sh

claude mcp add --transport http apicontext-qc https://mcp-qc.apicontext.com/mcp
claude mcp add --transport http apicontext https://mcp.apicontext.com/mcp
```

Settings come from the environment (`src/config.ts`): `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_AUDIENCE`,
`API_BASE_URL`, `MCP_SERVER_HOST` (the canonical origin), optionally `MCP_SERVER_HOSTS` (every origin the server
answers on, comma-separated; each gets its own issuer, metadata, `/mcp` resource and Auth0 callback, and logins and
tokens stay on the origin that issued them; requests for any other host get 421), the secrets `AUTH0_CLIENT_SECRET` and `GRANT_ENCRYPTION_KEY` (32 bytes as hex,
encrypts the stored Auth0 tokens), and optionally `WEB_APP_URL` (the origin of the web app that the `resultUrl` links
from `run_and_collect`, `result_detail` and `recent_failures` open; defaults to the origin of `API_BASE_URL`),
`SESSION_STORE` (`firestore`, or `memory` for local work),
`FIRESTORE_DATABASE`, `PORT` and `TRUST_PROXY_HOPS`.

What a grant stores: the user's identity and Auth0 tokens (encrypted), the scopes, and the selected project. Access
tokens last an hour, refresh tokens and grants 30 days from last use, authorization codes five minutes, pending
logins ten, and a public client's registration as long as its newest grant; every record carries an expiry and
Firestore's TTL policies remove it.

A client is either a dynamic registration or a client ID metadata document (SEP-991: an HTTPS `client_id` whose host
must resolve only to public addresses, fetched over a connection pinned to one of those addresses, no redirects, 64
KB cap, cached for an hour; `src/auth/cimd.ts`). Authorization codes are consumed atomically, so a concurrent second
use gets `invalid_grant`. Refresh tokens rotate and the used one is kept, marked: presenting it again, at once or
later, is a replay and revokes the grant, so the successor and every access token on it stop working and the user
signs in again; revoking a refresh token at `/revoke` ends the grant the same way. Live MCP sessions are kept in the
process, at most 10 per grant and 1,000 in all: beyond that the least recently used are closed, idle ones before
those holding an event stream, and never one with a tool call under way (if only those are left, a new session gets
503), so the service runs as one copy; a client whose session is gone after a restart gets 404 and re-initializes,
with its project still selected because that lives on the grant. A session id is only honoured with a token of the
grant that opened it. Sessions on the same grant share one set of Auth0 tokens and one refresh at a time, and the
rotated refresh token is saved before the tool call that triggered the refresh completes.

Before anything goes to Auth0, `/authorize` shows a consent page of the server's own naming the client and the host
the user will be sent back to, and binds the login to that browser with a cookie of its own (HttpOnly, SameSite=Lax,
`__Host-` prefixed), removed once the login is finished: the consent answer and Auth0's return to `/callback` are
refused from any other browser (`src/auth/consent.ts`). Agreeing moves the pending login atomically to the id Auth0
returns, and `/callback` consumes it there, so a login finishes once; a Cancel, even one sent after an Allow,
withdraws it and tells the client `access_denied`, as does an error from Auth0. Without the page, anyone could
register a client with their own redirect URI and send a signed-in user a link that hands the attacker that user's
access.

### Hosting on Google Cloud Run

`terraform/` builds the hosting (secrets, service account, Firestore database and TTL policies, the Cloud Run
service, the load balancer and its certificate; engineer's notes in `terraform/README.md`) and `deploy.sh` releases
the code to it with `gcloud run deploy --source .` using the `Dockerfile`. Terraform also keeps the domains' DNS
records in Cloudflare; the Auth0 applications are managed in the APIm repo, `../APIm/infrastructure/auth0` when the two
repos are checked out side by side.

Each environment is a Terraform workspace (`qc`, `prod`); its project, region, domains, Auth0 and API settings are in
`terraform/environments.tf`.

```bash
# Once per environment: the state bucket (commands in terraform/versions.tf), then the hosting
cd terraform && terraform init
terraform workspace select qc    # or prod
export TF_VAR_cloudflare_api_token='…'   # Zone → DNS → Edit on apimetrics.io and apicontext.com (the A records)
TF_VAR_auth0_client_secret='…' terraform apply   # first: the apicontext.com prerequisites in terraform/README.md

# Each release (typecheck and tests first; nothing is released if one fails)
./deploy.sh --check              # what would be released, and to where
./deploy.sh
```

Branches and releases follow the `APIm` repo:

| Branch | Environment | Released by |
| --- | --- | --- |
| `develop` | QC (`apimetrics-qc`, `mcp-qc.apimetrics.io`, `mcp-qc.apicontext.com`) | every push, `.github/workflows/qc-deploy.yml` |
| `main` | prod (`viatests`, `mcp.apimetrics.io`, `mcp.apicontext.com`) | every push, `.github/workflows/prod-deploy.yml` |

Feature pull requests target `develop`; a prod release is a pull request from `develop` into `main`. A hotfix merged
straight into `main` is cherry-picked back to `develop` as a pull request by `create-pr-for-hotfixes.yml`. Pull
requests run the build, typecheck and tests (`checks.yml`), and those into `main` also run `npm run check:spec`.

Both release workflows call `.github/workflows/deploy.yml`, which runs `deploy.sh` on a GitHub runner with
`deploy.env` written from the variables of the GitHub Environment `qc` or `prod` (`PROJECT_ID`, `REGION`, `SERVICE`,
`GCP_WORKLOAD_IDENTITY_PROVIDER`, `GCP_DEPLOYER_SERVICE_ACCOUNT`; `terraform output deploy_env` and
`terraform output github_workflow` print them). The runner signs in to Google Cloud with a short-lived token GitHub
issues for that run (Workload Identity Federation), so no key is stored in GitHub; each environment's Terraform only
accepts this repository's release branch for it, acting as that environment's deployer service account. Either
release can also be started by hand from the Actions tab (*Run workflow*) on its own branch.

`npm run pull:spec` refreshes the pinned OpenAPI snapshot. Rebuild afterwards:
the compiler re-validates every workflow against the new spec.

## Deliberately out of scope for v1

- deleting resources via MCP, or applying anything other than a server-generated plan;
- natural-language query planning;
- a general analytics engine;
- deck generation;
- persistent datasets;
- arbitrary code from YAML;
- the full Arazzo spec;
- exposing every operation as a tool;
- API-key/service-account auth;
- rate limiting.
