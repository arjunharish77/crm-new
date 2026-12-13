import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { clientIpFromHeaders } from "@/lib/server/client-ip";
import { createAuditLog } from "@/lib/server/crm";
import { forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import {
  MAX_RANGES_PER_LIST, NetworkPolicyValidationError, normalizeIp, readWorkspaceNetworkPolicy,
  saveWorkspaceNetworkPolicy, validateNetworkPolicyInput,
} from "@/lib/server/workspace-networks";

// Settings > Security & compliance > Sign-in networks. Workspace admins only; read-only while
// impersonating (auth.ts IMPERSONATION_READ_ONLY_PREFIXES). `currentIp` is the address the server
// sees for this admin, shown so they can add it before turning restrictions on.
function errorResponse(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof NetworkPolicyValidationError) return userMessage(error.errors.join(" "), 400);
  return serverError(fallback, error);
}

export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const policy = await readWorkspaceNetworkPolicy(user.tenantId);
    return NextResponse.json({ ...policy, currentIp: normalizeIp(clientIpFromHeaders(request.headers)), maxRanges: MAX_RANGES_PER_LIST });
  } catch (error) {
    return errorResponse(error, "Failed to load sign-in networks");
  }
}

export async function PUT(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    if (!user.tenantId) return forbidden("Tenant context required");
    const savingIp = normalizeIp(clientIpFromHeaders(request.headers));
    const input = validateNetworkPolicyInput(await request.json().catch(() => null), { savingIp, protectSaver: true });
    const { before, after } = await saveWorkspaceNetworkPolicy(user.tenantId, input);
    await createAuditLog(user, "SECURITY_POLICY_NETWORKS_UPDATED", "SECURITY_POLICY", after.id ?? user.tenantId, before, after, { savedFromIp: savingIp });
    return NextResponse.json({ ...after, currentIp: savingIp, maxRanges: MAX_RANGES_PER_LIST });
  } catch (error) {
    return errorResponse(error, "Failed to save sign-in networks");
  }
}
