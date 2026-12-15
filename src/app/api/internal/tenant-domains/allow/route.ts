import { findBrandingByHostname } from "@/lib/server/tenant-branding-read";
import { checkBrandingDns } from "@/lib/server/tenant-branding-dns";
import { normalizeTenantSubdomain } from "@/lib/server/tenant-branding-rules";

// Caddy reaches this route over the private Docker network. Its public listeners block
// /api/internal/*, and the answer authorises certificates only for an exact saved DNS proof.
export async function GET(request: Request) {
  if (process.env.TENANT_CUSTOM_DOMAINS_ENABLED !== "true") return new Response(null, { status: 403 });
  try {
    const hostname = normalizeTenantSubdomain(new URL(request.url).searchParams.get("domain"));
    const row = await findBrandingByHostname(hostname);
    return new Response(null, { status: row && await checkBrandingDns(row, true) ? 200 : 403, headers: { "Cache-Control": "no-store" } });
  } catch { return new Response(null, { status: 403 }); }
}
