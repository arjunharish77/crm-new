import { requireCurrentUser } from "@/lib/server/auth";
import { updateActivityForTenant } from "@/lib/server/crm";
import { badRequest, notFound, userMessage } from "@/lib/server/http";
import { assertActivityRecordAction, assertTypedAction } from "@/lib/server/template-access";
import { activityUpdate } from "@/lib/record-input";
import { route } from "@/lib/server/route";

const ACTIVITY_REFUSALS: Record<string, string> = {
  ACTIVITY_TYPE_SYSTEM: "This activity type is logged by the CRM itself and can't be picked by hand. To record what happened on a call, use Disposition on the lead or opportunity.",
  ACTIVITY_TYPE_NOT_FOUND: "That activity type doesn't exist any more. Pick another.",
  ACTIVITY_SYSTEM_READ_ONLY: "This activity was logged by the CRM. Only its notes and custom fields can be changed.",
  CUSTOM_FIELD_VALUE_INVALID: "A custom field has a value of the wrong kind (for example text in a number field).",
};


function refused(error: unknown) {
  const message = error instanceof Error ? error.message : "";
  if (message === "ACTIVITY_NOT_FOUND") return notFound("Activity not found");
  if (message === "ACTIVITY_LINK_REQUIRED") return badRequest("Choose the lead or opportunity this activity is for");
  if (message === "ACTIVITY_RECORD_NOT_ACCESSIBLE") return notFound("Lead or opportunity not found");
  return ACTIVITY_REFUSALS[message] ? userMessage(ACTIVITY_REFUSALS[message]) : null;
}

export const PATCH = route(
  { guard: requireCurrentUser, params: ["id"], body: activityUpdate, maxBytes: 1024 * 1024, failed: "Failed to update activity", onError: refused },
  async ({ user, params: { id }, body: payload }) => {
    // Permission template actions: Edit for its type (and Create for a new type it moves to).
    await assertActivityRecordAction(user, "edit", id);
    if (payload.typeId) await assertTypedAction(user, "activities", "create", [payload.typeId]);
    return updateActivityForTenant(user, id, payload);
  },
);
