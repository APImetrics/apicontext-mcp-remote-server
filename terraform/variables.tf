variable "auth0_client_secret" {
  description = "Client secret of the Auth0 application (AUTH0_CLIENT_SECRET). Pass it as TF_VAR_auth0_client_secret rather than writing it in a file. Stored in Secret Manager (and in the Terraform state)."
  type        = string
  sensitive   = true
}

variable "cloudflare_api_token" {
  description = "Cloudflare API token allowed to edit DNS records (Zone → DNS → Edit) in both the apimetrics.io and apicontext.com zones, for the environment's A records (dns.tf). Pass it as TF_VAR_cloudflare_api_token."
  type        = string
  sensitive   = true
}

variable "deployers" {
  description = "Who may release new versions with deploy.sh, per environment (workspace name → IAM members such as \"user:neil.gall@apicontext.com\"). Keyed by environment so QC release rights never carry over to prod. Whoever runs Terraform as project owner does not need to be listed."
  type        = map(list(string))
  default     = {}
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
