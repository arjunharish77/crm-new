import { NextResponse } from "next/server";
import { requireTenantAdmin } from "@/lib/server/auth";
import { rotateApiKeyForTenant, requestApiKeyRotationForTenant } from "@/lib/server/api-keys";
import { isPrivilegedActionApprovalRequired } from "@/lib/server/privileged-actions";
import { badRequest, forbidden, serverError, unauthorized } from "@/lib/server/http";

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;

    const body = await request.json().catch(() => ({}));
    const approvalRequestId = body?.approvalRequestId;
    if (approvalRequestId !== undefined && (typeof approvalRequestId !== "string" || !approvalRequestId.trim() || approvalRequestId.length>200)) return badRequest("Invalid approval request");
    if (!approvalRequestId && await isPrivilegedActionApprovalRequired("CONNECTOR_SECRET_UPDATE",user.tenantId)) {
      return NextResponse.json(await requestApiKeyRotationForTenant(user,id));
    }
    const key = await rotateApiKeyForTenant(user,id,approvalRequestId);
    return NextResponse.json(key, { headers: { "cache-control": "no-store" } });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    if (error instanceof Error && error.message === "REQUEST_NOT_APPROVED") return badRequest("This approval is unavailable or was already used. Refresh your rotation requests.");
    if (error instanceof Error && error.message === "ROTATION_APPROVAL_STALE") return badRequest("This key changed after the request. Submit a new rotation request.");
    if (error instanceof Error && error.message === "ROTATION_APPROVAL_REQUIRED") return badRequest("Approval is now required. Request approval and try again.");
    if (error instanceof Error && error.message === "API_KEY_NOT_FOUND") return badRequest("API key not found");
    if (error instanceof Error && error.message === "API_KEY_REVOKED") return badRequest("This API key is revoked; create a new key instead");
    if (error instanceof Error && error.message.startsWith("FEATURE_DISABLED")) {
      return badRequest("API Access is not enabled for this workspace");
    }
    return serverError("Failed to rotate API key", error);
  }
}
