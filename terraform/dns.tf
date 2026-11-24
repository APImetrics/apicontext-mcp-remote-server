# ---------- 6b. The domains' DNS records in Cloudflare ----------
# Each of the environment's domains points at the load balancer's address, one A record per domain, keyed by its zone
# ("apimetrics.io", "apicontext.com") so the address is the same in every workspace. DNS only (grey cloud), never
# proxied: Google issues the managed certificates (step 6) only once a name resolves straight to that address, and
# MCP's long-lived streaming responses should not pass through a second proxy anyway.
resource "cloudflare_dns_record" "mcp" {
  for_each = local.domains_by_zone
  zone_id  = local.dns_zone_ids[each.key]
  name     = each.value
  type     = "A"
  content  = google_compute_global_address.lb.address
  ttl      = 1 # automatic
  proxied  = false
  comment  = "${local.env.service_name}: managed by Terraform in APImetrics/apicontext-mcp-remote-server" # Cloudflare allows 100 characters

  lifecycle {
    # environments.tf holds placeholders until someone looks the ids up in Cloudflare; plan nothing until they have.
    precondition {
      condition     = !startswith(local.dns_zone_ids[each.key], "TODO") && !startswith(lookup(local.env.dns_record_import_ids, each.value, ""), "TODO")
      error_message = "environments.tf still has a TODO placeholder for ${each.value}: put in the Cloudflare zone id of ${each.key} and the id of the record to adopt (or remove that entry if there is none)."
    }
  }
}

# Before this resource had one record per zone it had one record, for the canonical domain, which is in apimetrics.io
# in both environments.
moved {
  from = cloudflare_dns_record.mcp
  to   = cloudflare_dns_record.mcp["apimetrics.io"]
}

# Records added by hand before this file managed them are adopted, rather than a second record added beside them, on
# the first apply that names them (dns_record_import_ids in environments.tf). A record adopted with another type (prod's
# mcp.apicontext.com, a CNAME) becomes the A record on the same apply. An entry for a record already in the state is a
# no-op.
import {
  for_each = {
    for zone, domain in local.domains_by_zone : zone => local.env.dns_record_import_ids[domain]
    if lookup(local.env.dns_record_import_ids, domain, "") != "" && !startswith(lookup(local.env.dns_record_import_ids, domain, ""), "TODO")
  }
  to = cloudflare_dns_record.mcp[each.key]
  id = "${local.dns_zone_ids[each.key]}/${each.value}"
}
