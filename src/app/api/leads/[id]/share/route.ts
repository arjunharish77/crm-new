import { NextResponse } from "next/server";
import { getLeadForTenant, getRecordShareForTenant, upsertRecordShareForTenant } from "@/lib/server/crm";
import { requireCurrentUser } from "@/lib/server/auth";
import { forbidden, serverError, unauthorized } from "@/lib/server/http";
import { canManageRecordSharing } from "@/lib/server/record-sharing";
import { assertLeadAction } from "@/lib/server/template-access";

type Params = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Params) {
  try {
    const user = await requireCurrentUser(request);
    const { id } = await params;
    const lead = await getLeadForTenant(user, id);
    if (!lead) return NextResponse.json({ message: "Lead not found" }, { status: 404 });
    const share = await getRecordShareForTenant(user, "LEAD", id);
    return NextResponse.json({ sharedUserIds: share?.sharedUserIds ?? [], sharedTeamIds: share?.sharedTeamIds ?? [], canManage: await canManageRecordSharing(user, lead) });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to fetch lead sharing", error);
  }
}

export async function PUT(request: Request, { params }: Params) {
  try {
    const user = await requireCurrentUser(request);
    assertLeadAction(user, "edit");
    const { id } = await params;
    const lead = await getLeadForTenant(user, id);
    if (!lead) return NextResponse.json({ message: "Lead not found" }, { status: 404 });
    if (!(await canManageRecordSharing(user, lead))) return forbidden("Only the owner of this lead, their manager, or someone whose role sees the team's records can share it.");
    const body = await request.json().catch(() => ({}));
    const share = await upsertRecordShareForTenant(user, "LEAD", id, {
      sharedUserIds: Array.isArray(body?.sharedUserIds) ? body.sharedUserIds : [],
      sharedTeamIds: Array.isArray(body?.sharedTeamIds) ? body.sharedTeamIds : [],
    });
    return NextResponse.json({ sharedUserIds: share.sharedUserIds, sharedTeamIds: share.sharedTeamIds });
  } catch (error) {
    if (error instanceof Error && error.message === "UNAUTHORIZED") return unauthorized();
    return serverError("Failed to update lead sharing", error);
  }
}
