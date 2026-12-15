import { requirePlatformAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { setDomainSettingsForPlatform } from "@/lib/server/comm-domains";
import { domainErrorResponse, noStore } from "@/lib/server/comm-domain-http";

// Owner decision Q4: the Super Admin turns Email domains on for a workspace and sets its domain
// limit. Written to PlatformAuditLog and the workspace's own audit log in the same transaction.
export async function PUT(request: Request) {
  try {
    const admin = await requirePlatformAdmin(request);
    const body = await request.json().catch(() => null);
    const result = await setDomainSettingsForPlatform(admin, { tenantId: body?.tenantId, enabled: body?.enabled, domainLimit: body?.domainLimit }, {
      requestId: request.headers.get("x-request-id"),
      sourceIp: clientIpFromHeaders(request.headers),
    });
    return noStore(result);
  } catch (error) {
    return domainErrorResponse(error, "Failed to save email domain settings");
  }
}
