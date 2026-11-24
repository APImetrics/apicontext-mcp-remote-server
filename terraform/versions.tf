# Terraform plan for hosting the APIcontext MCP server on Google Cloud Run: QC behind mcp-qc.apimetrics.io and
# mcp-qc.apicontext.com, prod behind mcp.apimetrics.io and mcp.apicontext.com, one Terraform workspace each
# (environments.tf).
# See README.md here and ../README.md § Hosting on Google Cloud Run.

terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = ">= 6.40, < 8.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6, < 4.0"
    }
    cloudflare = {
      source  = "cloudflare/cloudflare"
      version = ">= 5.0, < 6.0"
    }
  }

  # State lives in this bucket, so more than one person can run Terraform and nothing secret sits on a laptop: the
  # state holds the Auth0 client secret and the grant encryption key. Whoever runs Terraform needs read/write access
  # to the bucket (Storage Object Admin on it). Create it once, with versioning, before `terraform init`:
  #   gcloud storage buckets create gs://apicontext-mcp-terraform --project apimetrics-qc --location europe-west2 \
  #     --uniform-bucket-level-access --public-access-prevention
  #   gcloud storage buckets update gs://apicontext-mcp-terraform --versioning
  # Both environments share the bucket; each workspace's state is its own object, mcp/<workspace>.tfstate.
  backend "gcs" {
    bucket = "apicontext-mcp-terraform"
    prefix = "mcp"
  }
}

provider "google" {
  project = local.env.project_id
  region  = local.env.region
}

# The DNS records for the environment's domains (dns.tf). The token needs Zone → DNS → Edit on apimetrics.io and
# apicontext.com; pass it as TF_VAR_cloudflare_api_token.
provider "cloudflare" {
  api_token = var.cloudflare_api_token
}
