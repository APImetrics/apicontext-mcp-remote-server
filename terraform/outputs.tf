output "service_url" {
  description = "Where the MCP server is (after the first deploy.sh release; before that the placeholder image answers). MCP clients connect to this plus /mcp."
  value       = "https://${var.domain}"
}

output "load_balancer_ip" {
  description = "The fixed public address of the load balancer."
  value       = google_compute_global_address.lb.address
}

output "dns_record" {
  description = "The DNS record to add by hand in Cloudflare: DNS only (grey cloud), so Google can validate and issue the certificate."
  value       = "A  ${var.domain}  ->  ${google_compute_global_address.lb.address}"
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
    PROJECT_ID=${var.project_id}
    REGION=${var.region}
    SERVICE=${var.service_name}
  EOT
}

output "github_workflow" {
  description = "With github_repository set: the values .github/workflows/deploy.yml signs in with (it has them written in; check them against this after a change)."
  value = local.github_releases ? {
    workload_identity_provider = google_iam_workload_identity_pool_provider.github[0].name
    service_account            = google_service_account.github_deployer[0].email
  } : {}
}
