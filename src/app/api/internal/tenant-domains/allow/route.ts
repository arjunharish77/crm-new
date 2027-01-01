import { mayBeClientHostname } from "@/lib/server/client-hostnames";
import { mayHaveCertificate } from "@/lib/server/portals/domains";
import { findBrandingByHostname } from "@/lib/server/tenant-branding-read";
import { checkBrandingDns } from "@/lib/server/tenant-branding-dns";
import { normalizeTenantSubdomain } from "@/lib/server/tenant-branding-rules";

// Caddy reaches this route over the private Docker network. Its public listeners block
// /api/internal/*, and the answer authorises certificates only for an exact saved DNS proof.
export async function GET(request: Request) {
  if (process.env.TENANT_CUSTOM_DOMAINS_ENABLED !== "true") return new Response(null, { status: 403 });
  try {
    const hostname = normalizeTenantSubdomain(new URL(request.url).searchParams.get("domain"));
    // Asked for every made-up name somebody opens a secure connection with.
    if (!(await mayBeClientHostname(hostname))) return new Response(null, { status: 403 });
    const row = await findBrandingByHostname(hostname);
    // The CRM's own address of a workspace, or one of its portals.
    const allowed = row ? await checkBrandingDns(row, true) : await mayHaveCertificate(hostname);
    return new Response(null, { status: allowed ? 200 : 403, headers: { "Cache-Control": "no-store" } });
  } catch { return new Response(null, { status: 403 }); }
}
