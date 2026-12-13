import { NextResponse } from "next/server";
import { requirePlatformAdmin } from "@/lib/server/auth";
import { withPlatformAdminTransaction, writePlatformAuditRow, writePlatformTenantCopy } from "@/lib/server/platform-audit";
import { badRequest, forbidden, serverError, unauthorized, userMessage } from "@/lib/server/http";
import { forgetWorkspaceNetworkPolicy, NetworkPolicyValidationError, readWorkspaceNetworkPolicy, saveWorkspaceNetworkPolicy, validateNetworkPolicyInput } from "@/lib/server/workspace-networks";

// Platform admins see and change a workspace's sign-in networks; this is how a workspace that
// locked itself out gets back in. No own-address check: platform admins are never restricted. The
// global default policy has no network list (it would apply to every workspace).
type Params = { params: Promise<{ tenantId: string }> };
const GLOBAL_REFUSED = "Sign-in networks are set per workspace, not on the global default.";

function errorResponse(error: unknown, fallback: string) {
  if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
  if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
  if (error instanceof NetworkPolicyValidationError) return userMessage(error.errors.join(" "), 400);
  if (error instanceof Error && error.message === "TENANT_NOT_FOUND") return userMessage("Workspace not found", 404);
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
    // B21: the save, the platform audit row and the workspace's own copy commit together. The copy
    // used to be refused after the save (the admin is not a user of the workspace): 500, saved.
    const after = await withPlatformAdminTransaction(admin, { tenantId }, async (tx) => {
      if (!(await tx.query('select id from "Tenant" where id = $1', [tenantId])).rowCount) throw new Error("TENANT_NOT_FOUND");
      const saved = await saveWorkspaceNetworkPolicy(tenantId, input, tx);
      const platformAuditId = await writePlatformAuditRow(tx, {
        actor: { kind: "PLATFORM_ADMIN", userId: admin.id }, action: "SIGN_IN_NETWORKS_CHANGED",
        target: { type: "TENANT_SECURITY_POLICY", id: saved.after.id ?? tenantId, tenantId },
        before: saved.before, after: saved.after, channel: "HTTP",
      });
      await writePlatformTenantCopy(tx, admin.id, tenantId, {
        action: "SECURITY_POLICY_NETWORKS_UPDATED", entityType: "SECURITY_POLICY", entityId: saved.after.id ?? tenantId,
        before: saved.before, after: saved.after, diff: { by: "platform_admin" }, extraMetadata: { platformAuditId },
      });
      return saved.after;
    });
    forgetWorkspaceNetworkPolicy(tenantId);
    return NextResponse.json(after);
  } catch (error) {
    return errorResponse(error, "Failed to save sign-in networks");
  }
}
