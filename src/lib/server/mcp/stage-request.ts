import { getOpportunityForTenant, listOpportunityTypesForTenant, updateOpportunityForTenant } from "@/lib/server/crm";
import type { McpCaller } from "@/lib/server/mcp/access";
import { contactWaitsFor } from "@/lib/server/ai-origin";
import { moveApplication, readApplication } from "@/lib/server/mcp/applications";
import { assertMayChangeFields } from "@/lib/server/mcp/change-checks";
import { assertMayChangeRecords } from "@/lib/server/mcp/request-records";
import { toldByPortal } from "@/lib/server/portals/payments/stage-move";
import { assertOpportunityRecordsAction } from "@/lib/server/template-access";
import { recordLink } from "@/mcp/links";
import { ToolError, type RequestParts } from "@/mcp/types";

// A new stage of a record that came in on a portal: the portal tells the applicant, by email, SMS or WhatsApp. While AI
// apps may not set off messages by themselves (SVC-10), such a move is asked for. Every other move runs at once.

type User = McpCaller["user"];
export type StagePayload = { recordType: "opportunity" | "application"; recordId: string; stageId: string; before: string | null; reason: string | null; customFields: Record<string, unknown> | null };

export const portalHearsOf = async (tenantId: string, record: { opportunityId: string } | { applicationId: string }) => !!(await contactWaitsFor(tenantId)) && toldByPortal(undefined, tenantId, record);

/** The record, its stages by id and where it is now, with this person's eyes. */
async function placeOf(user: User, { recordType, recordId }: StagePayload) {
  if (recordType === "application") {
    const { row, stages } = await readApplication(user, recordId);
    return { name: String(row.applicationNumber ?? "Application"), stageId: (row.stageId ?? null) as string | null, stages: stages as Array<{ id: string; name: string }>, typeId: null };
  }
  const row: any = await getOpportunityForTenant(user as never, recordId);
  if (!row) throw new Error("OPPORTUNITY_NOT_FOUND");
  const type: any = (await listOpportunityTypesForTenant(user as never)).find((entry: any) => entry.id === row.opportunityTypeId);
  return { name: String(row.title || "Untitled opportunity"), stageId: (row.stageId ?? null) as string | null, stages: (type?.stages ?? []) as Array<{ id: string; name: string }>, typeId: row.opportunityTypeId as string | null };
}

export const stageRequest: Pick<RequestParts<StagePayload>, "preview" | "confirm"> & { title: string } = {
  title: "Move to another stage and tell the applicant",
  async preview({ viewer, actor }, payload) {
    const place = await placeOf(viewer, payload), nameOf = (id: string | null) => place.stages.find((stage) => stage.id === id)?.name ?? "Not available";
    let blocked = place.stageId === payload.stageId ? "It is in that stage already." : place.stages.some((stage) => stage.id === payload.stageId) ? null : "That stage is no longer in use.";
    if (payload.recordType === "opportunity") {
      try { await assertMayChangeRecords(viewer, "opportunity"); await assertOpportunityRecordsAction(viewer, "edit", [payload.recordId]); assertMayChangeFields(viewer, "OPPORTUNITY", ["stageId"], place.typeId); } catch { blocked = "You can't move this opportunity yourself, so you can't confirm it."; }
    } else if (!(await import("@/lib/application-access")).canUseApplications(viewer as never, "update")) blocked = "You can't move applications.";
    if (viewer.id !== actor.id) await placeOf(actor, payload);
    return {
      summary: `Move ${place.name} to another stage`, facts: payload.reason ? [{ label: "Reason", value: payload.reason }] : [],
      records: [{ id: payload.recordId, name: place.name, href: recordLink(payload.recordType, payload.recordId), before: nameOf(place.stageId), after: nameOf(payload.stageId), changed: place.stageId !== payload.before }],
      warnings: ["It came in on a portal. The portal may tell the applicant about the new stage, and about a fee that begins there."],
      blocked, confirmLabel: "Move",
    };
  },
  async confirm({ actor }, payload) {
    if (payload.recordType === "application") await moveApplication(actor, payload.recordId, payload.stageId, payload.reason ?? "", payload.customFields ?? undefined);
    else {
      const place = await placeOf(actor, payload);
      assertMayChangeFields(actor, "OPPORTUNITY", ["stageId"], place.typeId);
      if (!place.stages.some((stage) => stage.id === payload.stageId)) throw new ToolError("Nothing was changed: that stage is no longer in use.");
      if (!(await updateOpportunityForTenant(actor as never, payload.recordId, { stageId: payload.stageId, stageChangeNote: payload.reason ?? undefined }, { stageRules: true }))) throw new Error("OPPORTUNITY_NOT_FOUND");
    }
    return { message: "It was moved to the new stage." };
  },
};
/** What the AI app is told while the move waits. */
export const STAGE_WAITS = "It isn't moved yet: the portal tells the applicant about a new stage, so a person has to confirm the move in the CRM. Tell them to open the link and press Confirm or Reject.";
