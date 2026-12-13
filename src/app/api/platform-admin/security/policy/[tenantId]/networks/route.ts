import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { createAuditLog } from "@/lib/server/crm";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { NetworkPolicyValidationError, readWorkspaceNetworkPolicy, saveWorkspaceNetworkPolicy, validateNetworkPolicyInput } from "@/lib/server/workspace-networks";

// Platform admins see and change a workspace's sign-in networks; this is how a workspace that
// locked itself out gets back in. No own-address check: platform admins are never restricted. The
// global default policy has no network list (it would apply to every workspace).
type Params = { params: Promise<{ tenantId: string }> };
const GLOBAL_REFUSED = "Sign-in networks are set per workspace, not on the global default.";

function errorResponse(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof NetworkPolicyValidationError) return userMessage(error.errors.join(" "), 400);
  return serverError(fallback, error);
}

export async function GET(request: Request, { params }: Params) {
  try {
    await requirePlatformAdmin(request);
    const { tenantId } = await params;
    if (tenantId === "global") return badRequest(GLOBAL_REFUSED);
    return NextResponse.json(await readWorkspaceNetworkPolicy(tenantId));
  } catch (error) {
    return errorResponse(error, "Failed to load sign-in networks");
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    const admin = await requirePlatformAdmin(request);
    const { tenantId } = await params;
    if (tenantId === "global") return badRequest(GLOBAL_REFUSED);
    const input = validateNetworkPolicyInput(await request.json().catch(() => null), { savingIp: null, protectSaver: false });
    const { before, after } = await saveWorkspaceNetworkPolicy(tenantId, input);
    await createAuditLog({ id: admin.id, tenantId }, "SECURITY_POLICY_NETWORKS_UPDATED", "SECURITY_POLICY", after.id ?? tenantId, before, after, { by: "platform_admin" });
    return NextResponse.json(after);
  } catch (error) {
    return errorResponse(error, "Failed to save sign-in networks");
  }
}
