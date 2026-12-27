import { apiFetch } from "@/lib/api";
import type { TemplateVersionView } from "@/components/communications/templates/builder/types";

// UI audit TB-17: approval from the builder, on the EXISTING approval model. The transition, the
// self-approval rule and the "HTML must be built first" check all live on the server:
//   POST /api/communications/templates/:id/approval { status: PENDING_APPROVAL | APPROVED | REJECTED }
//   (route: src/app/api/communications/templates/[id]/approval/route.ts, Tenant Admins; DRAFT ->
//   PENDING_APPROVAL -> APPROVED or REJECTED; a rejected version stays rejected and never sends; the
//   author can't approve their own version while "Send only approved templates" is on).
// The campaign template picker lists only APPROVED versions (listApprovedTemplateVersions).

export type ApprovalStatusChange = "PENDING_APPROVAL" | "APPROVED" | "REJECTED";
export type ApprovalAction = "submit" | "approve" | "reject";

export const ACTION_STATUS: Record<ApprovalAction, ApprovalStatusChange> = {
  submit: "PENDING_APPROVAL",
  approve: "APPROVED",
  reject: "REJECTED",
};

/** Calls the existing approval route, then reads the version back (with its send blockers). */
export async function changeTemplateApproval(id: string, action: ApprovalAction): Promise<TemplateVersionView> {
  const path = `/communications/templates/${encodeURIComponent(id)}`;
  await apiFetch(`${path}/approval`, { method: "POST", body: JSON.stringify({ status: ACTION_STATUS[action] }) });
  return apiFetch<TemplateVersionView>(path);
}

export type ApprovalState = {
  version: Pick<TemplateVersionView, "approvalStatus" | "createdBy"> | null;
  dirty: boolean;
  userId: string | null | undefined;
  /** Messaging setting "Send only approved templates"; null while loading. */
  requireApproval: boolean | null;
};

export type ApprovalOptions = {
  actions: ApprovalAction[];
  /** Why Approve isn't offered, or why nothing can be done yet. */
  note: string | null;
};

/** Which approval buttons to show for the open version. The server re-checks every one. */
export function approvalOptions({ version, dirty, userId, requireApproval }: ApprovalState): ApprovalOptions {
  if (!version) return { actions: [], note: "Save the template first. Then submit it for approval so campaigns can use it." };
  const status = version.approvalStatus ?? "DRAFT";
  if (status === "DRAFT" || status === "REJECTED") {
    if (dirty) return { actions: [], note: "Save your changes, then submit this version for approval." };
    return status === "REJECTED"
      ? { actions: [], note: "Rejected, so it can't be sent. Correct it and save (that makes a new version), then submit that one." }
      : { actions: ["submit"], note: null };
  }
  if (status === "PENDING_APPROVAL") {
    const own = !!requireApproval && !!userId && version.createdBy === userId;
    return own
      ? { actions: ["reject"], note: "You wrote this version, so another admin needs to approve it." }
      : { actions: ["approve", "reject"], note: null };
  }
  return { actions: [], note: null };
}
