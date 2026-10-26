variable "project_id" {
  description = "The Google Cloud project to build in. It must already exist and be linked to a billing account."
  type        = string
}

variable "region" {
  description = "Region for the Cloud Run service and its images. europe-west2 is London."
  type        = string
  default     = "europe-west2"
}

variable "service_name" {
  description = "Name of the Cloud Run service. deploy.sh releases to this name."
  type        = string
  default     = "apicontext-mcp-qc"
}

variable "domain" {
  description = "The public host name of the MCP server, e.g. mcp-qc.apimetrics.io. A global HTTPS load balancer with a Google-managed certificate answers on it; the DNS A record is added by hand in Cloudflare (DNS only, grey cloud) from the dns_record output. MCP_SERVER_HOST is derived from it."
  type        = string
}

variable "auth0_domain" {
  description = "Auth0 tenant that signs users in (AUTH0_DOMAIN)."
  type        = string
  default     = "qc-auth.apimetrics.io"
}

variable "auth0_client_id" {
  description = "Client ID of the Auth0 application for this MCP server (AUTH0_CLIENT_ID)."
  type        = string
  default     = "vhXNzBAyCoKd6hyWVEO9gqrjyb03CD2X"
}

variable "auth0_audience" {
  description = "Audience of the Auth0 access tokens forwarded to the API (AUTH0_AUDIENCE)."
  type        = string
  default     = "https://client.apimetrics.io"
}

variable "api_base_url" {
  description = "The APImetrics API the server calls on the user's behalf (API_BASE_URL)."
  type        = string
  default     = "https://qc-client.apimetrics.io"
}

variable "auth0_client_secret" {
  description = "Client secret of the Auth0 application (AUTH0_CLIENT_SECRET). Pass it as TF_VAR_auth0_client_secret rather than writing it in a file. Stored in Secret Manager (and in the Terraform state)."
  type        = string
  sensitive   = true
}

variable "deployers" {
  description = "Who may release new versions with deploy.sh (IAM members such as \"user:neil.gall@apicontext.com\"). Whoever runs Terraform as project owner does not need to be listed."
  type        = list(string)
  default     = []
}

variable "github_repository" {
  description = "Optional: the GitHub repository (owner/name) whose Actions workflow releases on pushes to main, e.g. APImetrics/apicontext-mcp-remote-server. Terraform then lets that repository's workflow sign in to Google Cloud without any stored key (Workload Identity Federation) as a deployer; `terraform output github_workflow` prints the values .github/workflows/deploy.yml uses. Empty = no GitHub releases."
  type        = string
  default     = ""
}

variable "min_instances" {
  description = "Copies of the service kept running. Live MCP session transports are in the process (grants and project selection are in Firestore), so keep this at 1 and max_instances at 1 unless clients re-initializing after a 404 is acceptable."
  type        = number
  default     = 1
}

variable "max_instances" {
  description = "Most copies of the service that may run at once. See min_instances."
  type        = number
  default     = 1
}

variable "create_source_deploy_repository" {
  description = "Create the Artifact Registry repository cloud-run-source-deploy that `gcloud run deploy --source` pushes to. False in apimetrics-qc, where the compliance dashboard's Terraform already owns it; true in a project where nothing has made it yet."
  type        = bool
  default     = false
}

variable "initial_image" {
  description = "Image the service starts with before the first deploy.sh release (a Google placeholder that just answers hello). deploy.sh replaces it and Terraform then leaves the image alone."
  type        = string
  default     = "us-docker.pkg.dev/cloudrun/container/hello"
}

variable "billing_account" {
  description = "Optional: the billing account ID (XXXXXX-XXXXXX-XXXXXX) to put a monthly budget alert on. Empty = no budget."
  type        = string
  default     = ""
}

variable "monthly_budget_usd" {
  description = "Monthly budget for the alert (emails at 50%, 90% and 100%). Only used when billing_account is set."
  type        = number
  default     = 50
}
