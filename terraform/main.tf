# What the MCP server needs on Google Cloud, in the order it is built:
#   1. the Google services switched on
#   2. the server's own identity (a service account): runs the service, reads the secrets
#   3. the secrets: the Auth0 client secret, the cookie encryption key
#   4. the Cloud Run service: one always-on copy, reading the secrets, open to the internet (it does its own OAuth)
#   5. the public address: a global HTTPS load balancer on var.domain with a Google-managed certificate
#   6. who may release new versions with deploy.sh
#   7. a budget alert (optional)
# Releases are NOT done here: deploy.sh builds the code and points the service at the new image (step 4 ignores
# image changes so Terraform never rolls a release back).
#
# Unlike the compliance dashboard this plan was copied from, there is no Google sign-in (IAP) in front: MCP clients
# and the Auth0 callback must reach the server anonymously, and the server is its own OAuth 2.1 authorization server.
# There is no database either, yet: the Worker keeps sessions and grants in Durable Objects and KV, and the Node port
# that lets it run here has still to choose a store (../README.md § Hosting on Google Cloud Run).

data "google_project" "this" {
  project_id = var.project_id
}

locals {
  compute_default_sa = "serviceAccount:${data.google_project.this.number}-compute@developer.gserviceaccount.com"
  mcp_server_host    = "https://${var.domain}"
}

# ---------- 1. Google services ----------
resource "google_project_service" "apis" {
  for_each = toset([
    "run.googleapis.com",
    "cloudbuild.googleapis.com",
    "artifactregistry.googleapis.com",
    "secretmanager.googleapis.com",
    "compute.googleapis.com", # the load balancer, and the default build identity that Cloud Build uses
    "iam.googleapis.com",
    "cloudresourcemanager.googleapis.com",
    "serviceusage.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

# ---------- 2. The server's identity ----------
resource "google_service_account" "runtime" {
  account_id   = "${var.service_name}-runtime"
  display_name = "APIcontext MCP server runtime (${var.service_name})"
  description  = "The account the MCP server runs as. It only needs to read its own secrets."
  depends_on   = [google_project_service.apis]
}

# ---------- 3. Secrets ----------
resource "google_secret_manager_secret" "auth0_client_secret" {
  secret_id = "${var.service_name}-auth0-client-secret"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "auth0_client_secret" {
  secret      = google_secret_manager_secret.auth0_client_secret.id
  secret_data = var.auth0_client_secret
}

# The key the server encrypts its login cookies with: 32 random bytes as hex, the same shape as
# `openssl rand -hex 32` in the Worker's instructions. Generated once here; nobody needs to know it.
resource "random_bytes" "cookie_encryption_key" {
  length = 32
}

resource "google_secret_manager_secret" "cookie_encryption_key" {
  secret_id = "${var.service_name}-cookie-encryption-key"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "cookie_encryption_key" {
  secret      = google_secret_manager_secret.cookie_encryption_key.id
  secret_data = random_bytes.cookie_encryption_key.hex
}

# Only the server's identity may read them
resource "google_secret_manager_secret_iam_member" "runtime_reads" {
  for_each = {
    auth0-client-secret   = google_secret_manager_secret.auth0_client_secret.id
    cookie-encryption-key = google_secret_manager_secret.cookie_encryption_key.id
  }
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.runtime.member
}

# ---------- 4. Cloud Run ----------
# Where `gcloud run deploy --source` (deploy.sh) keeps the images it builds. gcloud would create this itself, but
# then the person releasing would need permission to create repositories. In apimetrics-qc the compliance
# dashboard's Terraform already made it, so it is only created here when asked (var.create_source_deploy_repository).
resource "google_artifact_registry_repository" "source_deploy" {
  count         = var.create_source_deploy_repository ? 1 : 0
  location      = var.region
  repository_id = "cloud-run-source-deploy"
  format        = "DOCKER"
  description   = "Images built by deploy.sh"
  depends_on    = [google_project_service.apis]
}

# Cloud Build runs as the project's default compute identity and needs this to build and push for Cloud Run
resource "google_project_iam_member" "build" {
  project    = var.project_id
  role       = "roles/run.builder"
  member     = local.compute_default_sa
  depends_on = [google_project_service.apis]
}

resource "google_cloud_run_v2_service" "mcp" {
  name     = var.service_name
  location = var.region
  # Only the load balancer (step 5) may reach the service, so var.domain is the one address it answers on: the OAuth
  # redirect URIs and the MCP server metadata are built from MCP_SERVER_HOST and must match what clients connect to.
  ingress             = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  deletion_protection = false # nothing is stored in the service itself

  template {
    service_account = google_service_account.runtime.email
    # MCP over streamable HTTP holds a response open for the life of a tool call or event stream; this is the longest
    # Cloud Run allows.
    timeout = "3600s"

    # One copy, never paused (variables, default 1 and 1): MCP sessions and OAuth grants live in the process until the
    # Node port gives them an external store, and a second copy would not see the first one's sessions.
    scaling {
      min_instance_count = var.min_instances
      max_instance_count = var.max_instances
    }

    containers {
      image = var.initial_image

      resources {
        limits = {
          cpu    = "1"
          memory = "512Mi"
        }
        cpu_idle          = true # CPU only while a request is open; the server does no background work
        startup_cpu_boost = true
      }

      ports {
        container_port = 8080
      }

      # The same settings as `vars` in ../wrangler.jsonc, with the host derived from var.domain
      env {
        name  = "AUTH0_DOMAIN"
        value = var.auth0_domain
      }
      env {
        name  = "AUTH0_CLIENT_ID"
        value = var.auth0_client_id
      }
      env {
        name  = "AUTH0_AUDIENCE"
        value = var.auth0_audience
      }
      env {
        name  = "API_BASE_URL"
        value = var.api_base_url
      }
      env {
        name  = "MCP_SERVER_HOST"
        value = local.mcp_server_host
      }
      # The two secrets `wrangler secret put` set for the Worker
      env {
        name = "AUTH0_CLIENT_SECRET"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.auth0_client_secret.secret_id
            version = "latest"
          }
        }
      }
      env {
        name = "COOKIE_ENCRYPTION_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.cookie_encryption_key.secret_id
            version = "latest"
          }
        }
      }
    }
  }

  lifecycle {
    # deploy.sh changes the image (and gcloud stamps the service with its own name and version). Terraform must not
    # undo a release, so those are left alone; everything else on the service is managed here.
    ignore_changes = [
      template[0].containers[0].image,
      client,
      client_version,
      build_config,
    ]
  }

  depends_on = [
    google_secret_manager_secret_version.auth0_client_secret,
    google_secret_manager_secret_version.cookie_encryption_key,
    google_secret_manager_secret_iam_member.runtime_reads,
  ]
}

# Anyone may call the service: MCP clients authenticate with the server's own OAuth tokens on /mcp, and /authorize,
# /callback, /token and /register must be reachable before a client has any token at all.
resource "google_cloud_run_v2_service_iam_member" "public" {
  name     = google_cloud_run_v2_service.mcp.name
  location = var.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---------- 5. The public address: a load balancer on var.domain ----------
# Cloud Run cannot map a domain itself in this region, so: a fixed public address, a global HTTPS load balancer that
# forwards to the service, and a certificate Google issues and renews once the domain's DNS points at the address.
# Port 80 just redirects to https. The certificate is validated by the name resolving to this address, so the
# Cloudflare record must be DNS only (grey cloud), not proxied.
resource "google_compute_global_address" "lb" {
  name       = "${var.service_name}-lb"
  depends_on = [google_project_service.apis]
}

resource "google_compute_region_network_endpoint_group" "run" {
  name                  = "${var.service_name}-neg"
  region                = var.region
  network_endpoint_type = "SERVERLESS"
  cloud_run {
    service = google_cloud_run_v2_service.mcp.name
  }
}

resource "google_compute_backend_service" "mcp" {
  name                  = "${var.service_name}-backend"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  backend {
    group = google_compute_region_network_endpoint_group.run.id
  }
}

resource "google_compute_url_map" "https" {
  name            = "${var.service_name}-https"
  default_service = google_compute_backend_service.mcp.id
}

resource "google_compute_managed_ssl_certificate" "mcp" {
  name = "${var.service_name}-cert"
  managed {
    domains = [var.domain]
  }
}

resource "google_compute_target_https_proxy" "mcp" {
  name             = "${var.service_name}-https-proxy"
  url_map          = google_compute_url_map.https.id
  ssl_certificates = [google_compute_managed_ssl_certificate.mcp.id]
}

resource "google_compute_global_forwarding_rule" "https" {
  name                  = "${var.service_name}-https"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_protocol           = "TCP"
  port_range            = "443"
  ip_address            = google_compute_global_address.lb.id
  target                = google_compute_target_https_proxy.mcp.id
}

resource "google_compute_url_map" "http_redirect" {
  name = "${var.service_name}-http-redirect"
  default_url_redirect {
    https_redirect = true
    strip_query    = false
  }
}

resource "google_compute_target_http_proxy" "redirect" {
  name    = "${var.service_name}-http-proxy"
  url_map = google_compute_url_map.http_redirect.id
}

resource "google_compute_global_forwarding_rule" "http" {
  name                  = "${var.service_name}-http"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_protocol           = "TCP"
  port_range            = "80"
  ip_address            = google_compute_global_address.lb.id
  target                = google_compute_target_http_proxy.redirect.id
}

# ---------- 6. Who may release with deploy.sh ----------
resource "google_project_iam_member" "deployer" {
  for_each = {
    for pair in setproduct(var.deployers, ["roles/run.sourceDeveloper", "roles/serviceusage.serviceUsageConsumer"]) :
    "${pair[0]} ${pair[1]}" => { member = pair[0], role = pair[1] }
  }
  project = var.project_id
  role    = each.value.role
  member  = each.value.member
}

# A release runs the service as the server's identity, which needs this permission on that identity
resource "google_service_account_iam_member" "deployer_acts_as_runtime" {
  for_each           = toset(var.deployers)
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = each.value
}

# ---------- 7. Budget alert (optional) ----------
resource "google_project_service" "billingbudgets" {
  count              = var.billing_account == "" ? 0 : 1
  service            = "billingbudgets.googleapis.com"
  disable_on_destroy = false
}

resource "google_billing_budget" "monthly" {
  count           = var.billing_account == "" ? 0 : 1
  billing_account = var.billing_account
  display_name    = "${var.service_name} monthly"

  budget_filter {
    projects = ["projects/${data.google_project.this.number}"]
  }

  amount {
    specified_amount {
      currency_code = "USD"
      units         = tostring(var.monthly_budget_usd)
    }
  }

  dynamic "threshold_rules" {
    for_each = [0.5, 0.9, 1.0]
    content {
      threshold_percent = threshold_rules.value
    }
  }

  depends_on = [google_project_service.billingbudgets]
}
