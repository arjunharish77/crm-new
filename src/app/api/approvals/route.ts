import { NextResponse } from "next/server";
import { requireInternalUser } from "@/lib/server/auth";
import { canUseApprovalInbox, listPendingApprovalsForTenant } from "@/lib/server/approval-inbox";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";

// Gap checklist Module 10's "approval inbox" item -- a single, unified cross-module list.
// Workspace admins see every source. P3 WP-3H: a holder of "Email campaigns: Approve" who isn't an admin
// sees only the engine campaign approval levels they may decide (partners never reach this route), and a
// manager the points of the people below them.
export async function GET(request: Request) {
  try {
    const user = await requireInternalUser(request);
    if (!canUseApprovalInbox(user)) return forbidden();
    const items = await listPendingApprovalsForTenant(user);
    return NextResponse.json(items);
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    if (error instanceof Error && error.message === "FORBIDDEN") return forbidden();
    return serverError("Failed to fetch approval inbox", error);
  }
}
