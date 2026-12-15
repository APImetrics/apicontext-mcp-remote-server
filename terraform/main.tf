# What the MCP server needs on Google Cloud, in the order it is built:
#   1. the Google services switched on
#   2. the server's own identity (a service account): runs the service, reads the secrets
#   3. the secrets: the Auth0 client secret, the grant encryption key
#   4. Firestore: a Native-mode database for OAuth clients, grants, tokens and sessions, expiring by TTL
#   5. the Cloud Run service: one always-on copy, reading the secrets, open to the internet (it does its own OAuth)
#   6. the public address: a global HTTPS load balancer on the environment's domains, a Google-managed certificate each
#   7. who may release new versions with deploy.sh, and the GitHub Actions identity that releases the environment's
#      branch (develop → QC, main → prod)
# Which environment is the Terraform workspace: the per-environment settings (local.env) are in environments.tf.
#   8. a budget alert (optional)
# Releases are NOT done here: deploy.sh builds the code and points the service at the new image (step 5 ignores
# image changes so Terraform never rolls a release back).
#
# Unlike the compliance dashboard this plan was copied from, there is no Google sign-in (IAP) in front: MCP clients
# and the Auth0 callback must reach the server anonymously, and the server is its own OAuth 2.1 authorization server.
# And the store is Firestore rather than Cloud SQL: small documents with a lifetime, no queries to speak of.

data "google_project" "this" {
  project_id = local.env.project_id
}

locals {
  compute_default_sa = "serviceAccount:${data.google_project.this.number}-compute@developer.gserviceaccount.com"
  # The canonical origin, and every origin the server answers on (canonical first): environments.tf `domains`
  mcp_server_host  = "https://${local.env.domains[0]}"
  mcp_server_hosts = [for d in local.env.domains : "https://${d}"]
  # Always true now that github_repository is fixed in environments.tf; the counts in 7b are kept so the resource
  # addresses ([0]) in QC's existing state do not move.
  github_releases = local.github_repository != ""
  # GitHub Actions releases (7b): the workflow acts as this service account. Its address is spelled out rather than
  # read from the resource so it can be a for_each key before the account exists.
  github_deployer_sa = "serviceAccount:${local.env.service_name}-deployer@${local.env.project_id}.iam.gserviceaccount.com"
  deployer_members   = concat(lookup(var.deployers, local.environment, []), local.github_releases ? [local.github_deployer_sa] : [])
}

# ---------- 1. Google services ----------
resource "google_project_service" "apis" {
  for_each = toset([
    "run.googleapis.com",
    "cloudbuild.googleapis.com",
    "artifactregistry.googleapis.com",
    "secretmanager.googleapis.com",
    "firestore.googleapis.com",
    "compute.googleapis.com", # the load balancer, and the default build identity that Cloud Build uses
    "iam.googleapis.com",
    "iamcredentials.googleapis.com", # GitHub Actions releases: the workflow's token is exchanged for the deployer's
    "sts.googleapis.com",            # (Workload Identity Federation, step 7b)
    "cloudresourcemanager.googleapis.com",
    "serviceusage.googleapis.com",
  ])
  service            = each.value
  disable_on_destroy = false
}

# ---------- 2. The server's identity ----------
resource "google_service_account" "runtime" {
  account_id   = "${local.env.service_name}-runtime"
  display_name = "APIContext MCP server runtime (${local.env.service_name})"
  description  = "The account the MCP server runs as. It reads its own secrets and its Firestore database."
  depends_on   = [google_project_service.apis]
}

# ---------- 3. Secrets ----------
resource "google_secret_manager_secret" "auth0_client_secret" {
  secret_id = "${local.env.service_name}-auth0-client-secret"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "auth0_client_secret" {
  secret      = google_secret_manager_secret.auth0_client_secret.id
  secret_data = var.auth0_client_secret
}

# The key the server encrypts the stored Auth0 tokens with (GRANT_ENCRYPTION_KEY): 32 random bytes as hex, the shape
# `openssl rand -hex 32` gives. Generated once here; nobody needs to know it. Changing it signs everyone out.
resource "random_bytes" "grant_encryption_key" {
  length = 32
}

resource "google_secret_manager_secret" "grant_encryption_key" {
  secret_id = "${local.env.service_name}-grant-encryption-key"
  replication {
    auto {}
  }
  depends_on = [google_project_service.apis]
}

resource "google_secret_manager_secret_version" "grant_encryption_key" {
  secret      = google_secret_manager_secret.grant_encryption_key.id
  secret_data = random_bytes.grant_encryption_key.hex
}

# Only the server's identity may read them
resource "google_secret_manager_secret_iam_member" "runtime_reads" {
  for_each = {
    auth0-client-secret  = google_secret_manager_secret.auth0_client_secret.id
    grant-encryption-key = google_secret_manager_secret.grant_encryption_key.id
  }
  secret_id = each.value
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.runtime.member
}

# ---------- 4. Firestore ----------
# A named database in Native mode: the project's default database is in Datastore mode (the APImetrics backend's NDB
# data) and the Firestore client cannot use it. Every document the server writes carries an `expireAt` timestamp and
# these TTL policies delete it when that passes (within about a day), so nothing has to be cleaned up by hand.
resource "google_firestore_database" "mcp" {
  name                              = local.env.service_name
  location_id                       = local.env.region
  type                              = "FIRESTORE_NATIVE"
  delete_protection_state           = "DELETE_PROTECTION_ENABLED" # `terraform destroy` refuses to drop it; flip this first if you really mean it
  deletion_policy                   = "DELETE"
  point_in_time_recovery_enablement = "POINT_IN_TIME_RECOVERY_DISABLED"
  depends_on                        = [google_project_service.apis]
}

resource "google_firestore_field" "ttl" {
  for_each   = toset(["oauth_clients", "oauth_pending_logins", "oauth_auth_codes", "oauth_tokens", "oauth_grants"]) # src/store/firestore.ts COLLECTIONS
  database   = google_firestore_database.mcp.name
  collection = each.value
  field      = "expireAt"
  ttl_config {}
  # A field with no index_config block keeps Firestore's default indexing; the TTL field needs no index of its own
}

# Firestore IAM is granted on the project, so without the condition this would also reach the (default) database:
# in viatests that is the production APImetrics backend's Datastore data. The condition confines the server to its own
# database (enforced for the client libraries and REST API; the console ignores it).
resource "google_project_iam_member" "runtime_firestore" {
  project = local.env.project_id
  role    = "roles/datastore.user"
  member  = google_service_account.runtime.member
  condition {
    title      = "Only ${google_firestore_database.mcp.name}"
    expression = "resource.name == \"projects/${local.env.project_id}/databases/${google_firestore_database.mcp.name}\""
  }
}

# ---------- 5. Cloud Run ----------
# Where `gcloud run deploy --source` (deploy.sh) keeps the images it builds. gcloud would create this itself, but
# then the person releasing would need permission to create repositories. In apimetrics-qc the compliance
# dashboard's Terraform already made it, so it is only created here when the environment asks for it
# (create_source_deploy_repository in environments.tf).
resource "google_artifact_registry_repository" "source_deploy" {
  count         = local.env.create_source_deploy_repository ? 1 : 0
  location      = local.env.region
  repository_id = "cloud-run-source-deploy"
  format        = "DOCKER"
  description   = "Images built by deploy.sh"
  depends_on    = [google_project_service.apis]
}

# Cloud Build runs as the project's default compute identity and needs this to build and push for Cloud Run
resource "google_project_iam_member" "build" {
  project    = local.env.project_id
  role       = "roles/run.builder"
  member     = local.compute_default_sa
  depends_on = [google_project_service.apis]
}

resource "google_cloud_run_v2_service" "mcp" {
  name     = local.env.service_name
  location = local.env.region
  # Only the load balancer (step 6) may reach the service, so the environment's domains are the only addresses it is
  # reached on. The server answers on each name in MCP_SERVER_HOSTS as a complete OAuth/MCP endpoint of its own (issuer,
  # metadata, redirect URIs built from the Host the client used) and refuses any other.
  ingress             = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
  deletion_protection = false # nothing is stored in the service itself

  template {
    service_account = google_service_account.runtime.email
    # MCP over streamable HTTP holds a response open for the life of a tool call or event stream; this is the longest
    # Cloud Run allows.
    timeout = "3600s"

    # One copy, never paused (variables, default 1 and 1): grants and the selected project are in Firestore, but a
    # live MCP session's transport is in the process, and a second copy would answer 404 to the first one's sessions
    # (clients then re-initialize, which is a nuisance rather than a failure).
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

      # The same settings as `vars` in ../wrangler.jsonc, with the hosts derived from local.env.domains
      env {
        name  = "AUTH0_DOMAIN"
        value = local.env.auth0_domain
      }
      env {
        name  = "AUTH0_CLIENT_ID"
        value = local.env.auth0_client_id
      }
      env {
        name  = "AUTH0_AUDIENCE"
        value = local.auth0_audience
      }
      env {
        name  = "API_BASE_URL"
        value = local.env.api_base_url
      }
      env {
        name  = "MCP_SERVER_HOST"
        value = local.mcp_server_host
      }
      env {
        name  = "MCP_SERVER_HOSTS"
        value = join(",", local.mcp_server_hosts)
      }
      env {
        name  = "FIRESTORE_DATABASE"
        value = google_firestore_database.mcp.name
      }
      # The two secrets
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
        name = "GRANT_ENCRYPTION_KEY"
        value_source {
          secret_key_ref {
            secret  = google_secret_manager_secret.grant_encryption_key.secret_id
            version = "latest"
          }
        }
      }
    }
  }

  lifecycle {
    precondition {
      condition     = local.env.auth0_client_id != ""
      error_message = "auth0_client_id is empty for the ${local.environment} environment: create its Auth0 application and put the client ID in environments.tf."
    }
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
    google_secret_manager_secret_version.grant_encryption_key,
    google_secret_manager_secret_iam_member.runtime_reads,
    google_project_iam_member.runtime_firestore,
    google_firestore_field.ttl,
  ]
}

# Anyone may call the service: MCP clients authenticate with the server's own OAuth tokens on /mcp, and /authorize,
# /callback, /token and /register must be reachable before a client has any token at all.
resource "google_cloud_run_v2_service_iam_member" "public" {
  name     = google_cloud_run_v2_service.mcp.name
  location = local.env.region
  role     = "roles/run.invoker"
  member   = "allUsers"
}

# ---------- 6. The public address: a load balancer on the environment's domains ----------
# Cloud Run cannot map a domain itself in this region, so: a fixed public address, a global HTTPS load balancer that
# forwards to the service, and certificates Google issues and renews once each domain's DNS points at the address.
# Port 80 just redirects to https. A certificate is validated by its name resolving to this address, so the
# Cloudflare records (dns.tf) must be DNS only (grey cloud), not proxied.
resource "google_compute_global_address" "lb" {
  name       = "${local.env.service_name}-lb"
  depends_on = [google_project_service.apis]
}

resource "google_compute_region_network_endpoint_group" "run" {
  name                  = "${local.env.service_name}-neg"
  region                = local.env.region
  network_endpoint_type = "SERVERLESS"
  cloud_run {
    service = google_cloud_run_v2_service.mcp.name
  }
}

resource "google_compute_backend_service" "mcp" {
  name                  = "${local.env.service_name}-backend"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  backend {
    group = google_compute_region_network_endpoint_group.run.id
  }
}

resource "google_compute_url_map" "https" {
  name            = "${local.env.service_name}-https"
  default_service = google_compute_backend_service.mcp.id
}

# The canonical domain's certificate, ACTIVE in both environments. A managed certificate's domains cannot change in
# place: any change replaces it, and the replacement serves nothing until Google has issued it again (a TLS outage).
# So the other domains get certificates of their own (below), and this one is left exactly as it is.
resource "google_compute_managed_ssl_certificate" "mcp" {
  name = "${local.env.service_name}-cert"
  managed {
    domains = [local.env.domains[0]]
  }
  depends_on = [google_project_service.apis] # nothing else it references leads back to enabling the Compute API
}

# One certificate per other domain, keyed by zone as the DNS records are (e.g. apicontext-mcp-prod-cert-apicontext-com).
# Each stays PROVISIONING until its DNS record (dns.tf) points at the load balancer, without affecting the others.
resource "google_compute_managed_ssl_certificate" "alias" {
  for_each = { for zone, domain in local.domains_by_zone : zone => domain if zone != local.canonical_zone }
  name     = "${local.env.service_name}-cert-${replace(each.key, ".", "-")}"
  managed {
    domains = [each.value]
  }
  depends_on = [google_project_service.apis]
}

# TLS 1.2 or later, with the MODERN cipher set. Without a policy the load balancer uses Google's default (COMPATIBLE,
# TLS 1.0 and up). MCP clients and browsers have spoken TLS 1.2 for years; RESTRICTED would also drop some TLS 1.2
# ciphers older clients still need.
resource "google_compute_ssl_policy" "mcp" {
  name            = "${local.env.service_name}-tls12"
  profile         = "MODERN"
  min_tls_version = "TLS_1_2"
  depends_on      = [google_project_service.apis]
}

resource "google_compute_target_https_proxy" "mcp" {
  name       = "${local.env.service_name}-https-proxy"
  url_map    = google_compute_url_map.https.id
  ssl_policy = google_compute_ssl_policy.mcp.id
  # The canonical certificate first: the load balancer serves the first one to a client that names no host it has a
  # certificate for.
  ssl_certificates = concat(
    [google_compute_managed_ssl_certificate.mcp.id],
    [for zone in sort(keys(google_compute_managed_ssl_certificate.alias)) : google_compute_managed_ssl_certificate.alias[zone].id],
  )
}

resource "google_compute_global_forwarding_rule" "https" {
  name                  = "${local.env.service_name}-https"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_protocol           = "TCP"
  port_range            = "443"
  ip_address            = google_compute_global_address.lb.id
  target                = google_compute_target_https_proxy.mcp.id
}

resource "google_compute_url_map" "http_redirect" {
  name = "${local.env.service_name}-http-redirect"
  default_url_redirect {
    https_redirect = true
    strip_query    = false
  }
  depends_on = [google_project_service.apis] # as for the certificate
}

resource "google_compute_target_http_proxy" "redirect" {
  name    = "${local.env.service_name}-http-proxy"
  url_map = google_compute_url_map.http_redirect.id
}

resource "google_compute_global_forwarding_rule" "http" {
  name                  = "${local.env.service_name}-http"
  load_balancing_scheme = "EXTERNAL_MANAGED"
  ip_protocol           = "TCP"
  port_range            = "80"
  ip_address            = google_compute_global_address.lb.id
  target                = google_compute_target_http_proxy.redirect.id
}

# ---------- 7. Who may release with deploy.sh ----------
# The people in var.deployers for this environment, plus the GitHub Actions deployer (7b).
resource "google_project_iam_member" "deployer" {
  for_each = {
    for pair in setproduct(local.deployer_members, ["roles/run.sourceDeveloper", "roles/serviceusage.serviceUsageConsumer"]) :
    "${pair[0]} ${pair[1]}" => { member = pair[0], role = pair[1] }
  }
  project    = local.env.project_id
  role       = each.value.role
  member     = each.value.member
  depends_on = [google_service_account.github_deployer]
}

# A release runs the service as the server's identity, which needs this permission on that identity
resource "google_service_account_iam_member" "deployer_acts_as_runtime" {
  for_each           = toset(local.deployer_members)
  service_account_id = google_service_account.runtime.name
  role               = "roles/iam.serviceAccountUser"
  member             = each.value
  depends_on         = [google_service_account.github_deployer]
}

# ---------- 7b. Releases from GitHub Actions ----------
# On a push to the environment's release branch (develop for QC, main for prod), .github/workflows/qc-deploy.yml or
# prod-deploy.yml runs deploy.sh through deploy.yml. It signs in to Google Cloud with a short-lived token GitHub issues
# for that workflow run (Workload Identity Federation): no key is created or stored anywhere. Only runs of the named
# repository on that one branch are accepted, and they act as the deployer account, which has exactly the deployer
# permissions above. The pool and account are named after the service because the compliance dashboard already owns
# a pool called "github" and an account called "github-deployer" in apimetrics-qc.
resource "google_service_account" "github_deployer" {
  count        = local.github_releases ? 1 : 0
  account_id   = "${local.env.service_name}-deployer"
  display_name = "GitHub Actions releases (${local.env.service_name})"
  description  = "Used by the deploy workflow in ${local.github_repository} to release the MCP server. No key."
  depends_on   = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool" "github" {
  count                     = local.github_releases ? 1 : 0
  workload_identity_pool_id = "${local.env.service_name}-github"
  display_name              = "GitHub (${local.env.service_name})" # display names are limited to 32 characters
  depends_on                = [google_project_service.apis]
}

resource "google_iam_workload_identity_pool_provider" "github" {
  count                              = local.github_releases ? 1 : 0
  workload_identity_pool_id          = google_iam_workload_identity_pool.github[0].workload_identity_pool_id
  workload_identity_pool_provider_id = "github"
  display_name                       = "GitHub"
  attribute_mapping = {
    "google.subject"       = "assertion.sub"
    "attribute.repository" = "assertion.repository"
    "attribute.ref"        = "assertion.ref"
  }
  # Only this repository, and only this environment's release branch (a pull request or another branch gets nothing)
  attribute_condition = "assertion.repository == \"${local.github_repository}\" && assertion.ref == \"refs/heads/${local.env.release_branch}\""
  oidc {
    issuer_uri = "https://token.actions.githubusercontent.com"
  }
}

resource "google_service_account_iam_member" "github_acts_as_deployer" {
  count              = local.github_releases ? 1 : 0
  service_account_id = google_service_account.github_deployer[0].name
  role               = "roles/iam.workloadIdentityUser"
  member             = "principalSet://iam.googleapis.com/${google_iam_workload_identity_pool.github[0].name}/attribute.repository/${local.github_repository}"
}

# ---------- 8. Budget alert (optional) ----------
resource "google_project_service" "billingbudgets" {
  count              = var.billing_account == "" ? 0 : 1
  service            = "billingbudgets.googleapis.com"
  disable_on_destroy = false
}

resource "google_billing_budget" "monthly" {
  count           = var.billing_account == "" ? 0 : 1
  billing_account = var.billing_account
  display_name    = "${local.env.service_name} monthly"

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
