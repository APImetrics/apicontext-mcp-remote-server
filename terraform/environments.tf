# One Terraform workspace per environment, as in APIm/infrastructure: the workspace name picks the settings below, and
# the GCS backend keeps each workspace's state apart (mcp/qc.tfstate, mcp/prod.tfstate).
#   terraform workspace select qc      # or prod
# Everything Google-side is named from service_name and lives in that environment's project, so the two never meet.
# Secrets are not here: the Auth0 client secret is still passed as TF_VAR_auth0_client_secret, per environment.

locals {
  environments = {
    qc = {
      project_id      = "apimetrics-qc"
      region          = "europe-west2" # London
      service_name    = "apicontext-mcp-qc"
      domain          = "mcp-qc.apimetrics.io"
      auth0_domain    = "qc-auth.apimetrics.io"
      auth0_client_id = "vhXNzBAyCoKd6hyWVEO9gqrjyb03CD2X" # Auth0 app "APIContext MCP (QC)"
      api_base_url    = "https://qc-client.apimetrics.io"
      # The compliance dashboard's Terraform already made cloud-run-source-deploy in apimetrics-qc
      create_source_deploy_repository = false
      # The branch whose pushes GitHub Actions releases to this environment (.github/workflows/qc-deploy.yml)
      release_branch = "develop"
    }
    prod = {
      project_id      = "viatests"
      region          = "us-central1"
      service_name    = "apicontext-mcp-prod"
      domain          = "mcp.apimetrics.io"
      auth0_domain    = "auth.apimetrics.io" # custom domain of the apimetrics.auth0.com tenant
      auth0_client_id = ""                   # Auth0 app "APIContext MCP (Prod)": fill in once it exists; apply refuses while empty
      api_base_url    = "https://client.apimetrics.io"
      # Not yet checked in viatests. If apply fails because cloud-run-source-deploy already exists, set this to false.
      create_source_deploy_repository = true
      release_branch                  = "main" # .github/workflows/prod-deploy.yml
    }
  }

  # An unknown workspace (including "default") stops the plan here rather than building something half-configured.
  environment = contains(keys(local.environments), terraform.workspace) ? terraform.workspace : file(
    "Unknown Terraform workspace \"${terraform.workspace}\": run `terraform workspace select qc` or `terraform workspace select prod` (see terraform/environments.tf)."
  )
  env = local.environments[local.environment]

  # The same in every environment
  auth0_audience    = "https://client.apimetrics.io"
  github_repository = "APImetrics/apicontext-mcp-remote-server"
}
