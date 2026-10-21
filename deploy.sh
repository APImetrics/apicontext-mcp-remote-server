#!/usr/bin/env bash
# Release this version of the MCP server to Google Cloud Run. See README.md § Hosting on Google Cloud Run.
#
#   ./deploy.sh            # build and release; the previous version stays available for a one-click roll-back
#   ./deploy.sh --check    # only show what would be released, and to where
#
# The hosting itself (secrets, the service's settings, the load balancer on mcp-qc.apicontext.com) is built by
# Terraform in ./terraform and is not touched here: this script only builds the code and points the service at the
# new build. Everything else on the service (secrets, scaling, who may call it) stays exactly as Terraform set it.
#
# Needs: the gcloud tool, signed in as someone allowed to release (terraform.tfvars: deployers), and where to release
# to: either deploy.env (PROJECT_ID, REGION, SERVICE) or, when there is none, the Terraform outputs in ./terraform.
# Uploads only what .gcloudignore lets through: never .dev.vars, node_modules or the local wrangler state.
set -euo pipefail
cd "$(dirname "$0")"

if [ -f deploy.env ]; then
  set -a; . ./deploy.env; set +a
elif [ -d terraform/.terraform ] && command -v terraform >/dev/null; then
  echo "No deploy.env: reading where to release from the Terraform outputs in ./terraform."
  DEPLOY_ENV=$(terraform -chdir=terraform output -raw deploy_env) \
    || { echo "Could not read the Terraform outputs: run 'terraform init' and 'terraform apply' in ./terraform first, or write a deploy.env."; exit 1; }
  eval "$DEPLOY_ENV"
else
  echo "No deploy.env. Copy deploy.env.example to deploy.env and fill it in; 'terraform -chdir=terraform output deploy_env' prints the values."
  exit 1
fi
for v in PROJECT_ID REGION SERVICE; do
  [ -n "${!v:-}" ] || { echo "deploy.env is missing $v."; exit 1; }
done
command -v gcloud >/dev/null || { echo "The gcloud tool is not installed."; exit 1; }

# The container runs the Node build of the server (Dockerfile: dist/server.js from src/server.ts). Until that port
# exists the code only runs on Cloudflare Workers (Durable Objects, KV, workers-oauth-provider) and a release would
# build an image that cannot start, so stop here instead.
[ -f src/server.ts ] || {
  echo "There is no Node entry point (src/server.ts): the server still targets the Cloudflare Workers runtime and"
  echo "cannot run on Cloud Run until it is ported. See README.md § Hosting on Google Cloud Run."
  exit 1
}

echo "Running the checks first; nothing is released if any fail…"
npm run build:workflows
npm run typecheck
npm test

# The service must already exist (Terraform makes it, with its secrets and load balancer). Releasing to a name that
# does not exist would create a bare service with none of those settings.
gcloud run services describe "$SERVICE" --project "$PROJECT_ID" --region "$REGION" --format 'value(name)' >/dev/null 2>&1 \
  || { echo "There is no Cloud Run service '$SERVICE' in $PROJECT_ID ($REGION). Run 'terraform apply' in ./terraform first."; exit 1; }

echo
echo "Releasing $(git rev-parse --short HEAD 2>/dev/null || echo 'this folder') to $SERVICE in $PROJECT_ID ($REGION)."
[ "${1:-}" = "--check" ] && { echo "(--check: nothing released)"; exit 0; }

# Only the code changes: gcloud keeps every setting it is not told about (secrets, scaling, who may call it), and
# Terraform in turn leaves the image alone, so the two never undo each other.
gcloud run deploy "$SERVICE" \
  --project "$PROJECT_ID" --region "$REGION" --source .

echo
echo "Released. To undo: Cloud Run → $SERVICE → Revisions → the previous one → Manage traffic → 100%."
