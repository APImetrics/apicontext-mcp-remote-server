# ---------- 6b. The domain's DNS record in Cloudflare ----------
# The environment's domain points at the load balancer's address. DNS only (grey cloud), never proxied: Google issues
# the managed certificate (step 6) only once the name resolves straight to that address, and MCP's long-lived
# streaming responses should not pass through a second proxy anyway.
resource "cloudflare_dns_record" "mcp" {
  zone_id = local.dns_zone_id
  name    = local.env.domain
  type    = "A"
  content = google_compute_global_address.lb.address
  ttl     = 1 # automatic
  proxied = false
  comment = "${local.env.service_name}: managed by Terraform in APImetrics/apicontext-mcp-remote-server" # Cloudflare allows 100 characters
}

# QC's record was added by hand before this file managed it. Adopt it, rather than add a second A record, on the
# first apply of an environment that names one (dns_record_import_id in environments.tf).
import {
  for_each = local.env.dns_record_import_id == "" ? toset([]) : toset([local.env.dns_record_import_id])
  to       = cloudflare_dns_record.mcp
  id       = "${local.dns_zone_id}/${each.value}"
}
