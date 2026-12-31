import { query, type Queryable } from "@/lib/db/query";
import { customCaptureKey, FIELD_OUTCOME_LABELS, type CapturedField } from "@/lib/capture/rules";
import { filterVisibleLeadIds } from "@/lib/repositories/leads-postgres";
import { getOpportunityForCapture } from "@/lib/repositories/opportunities-postgres";
import { fieldValue, type HistoryContext } from "@/lib/server/change-history";
import type { FeedCaptureField } from "@/types/record-feed";

// What a capture passed, for whoever looks at its activity. The activity itself holds words only; the values are read
// from the capture's own row and go through the same check as a change: a field hidden from this person is left out.

export type CapturedValues = { entity: "LEAD" | "OPPORTUNITY"; typeId: string | null; fields: CapturedField[] };

export async function loadCapturedValues(tenantId: string, activityIds: string[]): Promise<Map<string, CapturedValues>> {
  if (!activityIds.length) return new Map();
  const rows = await query<{ id: string; entity: "LEAD" | "OPPORTUNITY"; typeId: string | null; fields: CapturedField[] | null }>(
    `select "leadActivityId" as id, 'LEAD' as entity, null as "typeId", "leadFields" as fields from "CaptureEvent" where "tenantId" = $1 and "leadActivityId" = any($2::text[])
     union all
     select "opportunityActivityId", 'OPPORTUNITY', "opportunityTypeId", "opportunityFields" from "CaptureEvent" where "tenantId" = $1 and "opportunityActivityId" = any($2::text[])`,
    [tenantId, activityIds]);
  return new Map(rows.map((row) => [row.id, { entity: row.entity, typeId: row.typeId, fields: Array.isArray(row.fields) ? row.fields : [] }]));
}

/** Whether a person, or an app acting for them, may open this lead. */
export const canSeeLead = async (user: Parameters<typeof filterVisibleLeadIds>[0], leadId: string, tx?: Queryable): Promise<boolean> => (await filterVisibleLeadIds(user, [leadId], tx)).has(leadId);
export const canSeeOpportunity = async (user: Parameters<typeof getOpportunityForCapture>[0], id: string, tx: Queryable): Promise<boolean> => !!(await getOpportunityForCapture(user, id, tx));

/** People named in the values, to load with the rest of the page. */
export const capturedUserIds = (values: Iterable<CapturedValues>): string[] => [...values].flatMap((item) => item.fields.filter((field) => field.key === "ownerId" && typeof field.value === "string").map((field) => field.value as string));

export function showCapturedValues(values: CapturedValues, ctx: HistoryContext, options: { leadClosed?: boolean } = {}): FeedCaptureField[] {
  // A lead they may not open: what was passed is about the person, so none of it.
  if (values.entity === "LEAD" && options.leadClosed) return [];
  return values.fields.flatMap((field) => {
    const custom = customCaptureKey(field.key);
    const shown = fieldValue(values.entity, custom ? `customFields.${custom}` : field.key, field.value, ctx, values.typeId);
    return shown && shown.value !== null ? [{ label: shown.label, type: shown.type, value: shown.value, outcome: FIELD_OUTCOME_LABELS[field.outcome] ?? field.outcome }] : [];
  });
}
