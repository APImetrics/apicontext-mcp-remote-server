# Terraform plan for hosting the APIcontext MCP server (QC) on Google Cloud Run behind mcp-qc.apicontext.com.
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
  }

  # State lives in this bucket, so more than one person can run Terraform and nothing secret sits on a laptop: the
  # state holds the Auth0 client secret and the cookie encryption key. Whoever runs Terraform needs read/write access
  # to the bucket (Storage Object Admin on it). Create it once, with versioning, before `terraform init`:
  #   gcloud storage buckets create gs://apicontext-mcp-terraform --project apimetrics-qc --location europe-west2 \
  #     --uniform-bucket-level-access --public-access-prevention
  #   gcloud storage buckets update gs://apicontext-mcp-terraform --versioning
  backend "gcs" {
    bucket = "apicontext-mcp-terraform"
    prefix = "mcp-qc"
  }
}

provider "google" {
  project = var.project_id
  region  = var.region
}
