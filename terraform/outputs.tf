output "service_url" {
  description = "Where the MCP server is, at its canonical domain (after the first deploy.sh release; before that the placeholder image answers). MCP clients connect to this plus /mcp."
  value       = local.mcp_server_host
}

output "service_urls" {
  description = "Every address the MCP server answers on, canonical first; each is a complete MCP endpoint (plus /mcp)."
  value       = local.mcp_server_hosts
}

output "load_balancer_ip" {
  description = "The fixed public address of the load balancer."
  value       = google_compute_global_address.lb.address
}

output "dns_records" {
  description = "The A records dns.tf keeps in Cloudflare: DNS only (grey cloud), so Google can validate and issue the certificates."
  value       = [for zone in sort(keys(cloudflare_dns_record.mcp)) : "A  ${cloudflare_dns_record.mcp[zone].name}  ->  ${cloudflare_dns_record.mcp[zone].content}"]
}

output "runtime_service_account" {
  description = "The identity the service runs as."
  value       = google_service_account.runtime.email
}

output "firestore_database" {
  description = "The Firestore database the server stores grants and sessions in (FIRESTORE_DATABASE)."
  value       = google_firestore_database.mcp.name
}

output "deploy_env" {
  description = "Paste into ../deploy.env (or let deploy.sh read these outputs directly)."
  value       = <<-EOT
    PROJECT_ID=${local.env.project_id}
    REGION=${local.env.region}
    SERVICE=${local.env.service_name}
  EOT
}

output "github_workflow" {
  description = "The values GitHub Actions signs in with: set them as the GCP_WORKLOAD_IDENTITY_PROVIDER and GCP_DEPLOYER_SERVICE_ACCOUNT variables of this environment's GitHub Environment (qc or prod)."
  value = local.github_releases ? {
    GCP_WORKLOAD_IDENTITY_PROVIDER = google_iam_workload_identity_pool_provider.github[0].name
    GCP_DEPLOYER_SERVICE_ACCOUNT   = google_service_account.github_deployer[0].email
  } : {}
}
