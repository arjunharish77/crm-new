import { requireTenantAdmin } from "@/lib/server/auth";
import { archiveApprovalPolicy, updateApprovalPolicy } from "@/lib/server/communication-approvals";
import { approvalPolicyErrorResponse, approvalPolicyJson } from "@/lib/server/communication-approvals-http";

// Communications P3 WP-3H: change (PATCH { expectedVersion, name?, enabled?, priority?, conditions?, levels? })
// or remove (DELETE { expectedVersion }: archived, never deleted) one approval rule. Workspace admins
// only; audited. Requests already opened keep the rule version they were evaluated under.
export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return approvalPolicyJson(await updateApprovalPolicy(user, id, await request.json().catch(() => null)));
  } catch (error) {
    return approvalPolicyErrorResponse(error, "Failed to change the approval rule");
  }
}

export async function DELETE(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const user = await requireTenantAdmin(request);
    const { id } = await params;
    return approvalPolicyJson(await archiveApprovalPolicy(user, id, await request.json().catch(() => null)));
  } catch (error) {
    return approvalPolicyErrorResponse(error, "Failed to remove the approval rule");
  }
}
