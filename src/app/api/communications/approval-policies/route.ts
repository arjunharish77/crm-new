import { requireTenantAdmin } from "@/lib/server/auth";
import { createApprovalPolicy, listApprovalPolicies } from "@/lib/server/communication-approvals";
import { approvalPolicyErrorResponse, approvalPolicyJson } from "@/lib/server/communication-approvals-http";

// Communications P3 WP-3H: the workspace's campaign approval rules (P3_PLAN §6.9). OFF by default
// (P3-Q4): with no enabled rule, a submitted email campaign is approved without review. Workspace admins
// only; every change is audited. The workspace comes from the session only.
//   POST { name, enabled?, priority?, conditions?: { purposes?, minRecipients?, minBudgetCredits?, recurringOnly? },
//          levels: [{ approvers: { kind: ANY_APPROVER | ROLES (roleIds) | USERS (userIds) } }] (1-2 levels) }
export async function GET(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return approvalPolicyJson(await listApprovalPolicies(user));
  } catch (error) {
    return approvalPolicyErrorResponse(error, "Failed to load approval rules");
  }
}

export async function POST(request: Request) {
  try {
    const user = await requireTenantAdmin(request);
    return approvalPolicyJson(await createApprovalPolicy(user, await request.json().catch(() => null)), 201);
  } catch (error) {
    return approvalPolicyErrorResponse(error, "Failed to create the approval rule");
  }
}
