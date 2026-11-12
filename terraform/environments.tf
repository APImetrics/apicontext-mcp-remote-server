# One Terraform workspace per environment, as in APIm/infrastructure: the workspace name picks the settings below, and
# the GCS backend keeps each workspace's state apart (mcp/qc.tfstate, mcp/prod.tfstate).
#   terraform workspace select qc      # or prod
# Everything Google-side is named from service_name and lives in that environment's project, so the two never meet.
# Secrets are not here: the Auth0 client secret is passed as TF_VAR_auth0_client_secret, per environment, and the
# Cloudflare API token as TF_VAR_cloudflare_api_token.

locals {
  environments = {
    qc = {
      project_id   = "apimetrics-qc"
      region       = "europe-west2" # London
      service_name = "apicontext-mcp-qc"
      domain       = "mcp-qc.apimetrics.io"
      # The Cloudflare id of the A record that was added by hand before dns.tf managed it; Terraform adopts it
      dns_record_import_id = "7a4fc9aca9ec8d8e0e84510178ec3d24"
      auth0_domain         = "qc-auth.apimetrics.io"
      auth0_client_id      = "vhXNzBAyCoKd6hyWVEO9gqrjyb03CD2X" # Auth0 app "APIContext MCP (QC)"
      api_base_url         = "https://qc-client.apimetrics.io"
      # The compliance dashboard's Terraform already made cloud-run-source-deploy in apimetrics-qc
      create_source_deploy_repository = false
      # The branch whose pushes GitHub Actions releases to this environment (.github/workflows/qc-deploy.yml)
      release_branch = "develop"
    }
    prod = {
      project_id           = "viatests"
      region               = "us-central1"
      service_name         = "apicontext-mcp-prod"
      domain               = "mcp.apimetrics.io"
      dns_record_import_id = ""                                 # none: Terraform creates the record
      auth0_domain         = "auth.apimetrics.io"               # custom domain of the apimetrics.auth0.com tenant
      auth0_client_id      = "cAI3EH9OZdlAqU7NvDa57fHkAMYGAXkW" # Auth0 app "APIContext MCP (Prod)", APIm/infrastructure/auth0/mcp.tf
      api_base_url         = "https://client.apimetrics.io"
      # Nothing has made cloud-run-source-deploy in viatests (checked 2026-11-12), so Terraform creates it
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
  dns_zone_id       = "f895c69cc0fa94cdbe803e68a72d0b19" # Cloudflare zone apimetrics.io, which holds every environment's domain
  auth0_audience    = "https://client.apimetrics.io"
  github_repository = "APImetrics/apicontext-mcp-remote-server"
}
