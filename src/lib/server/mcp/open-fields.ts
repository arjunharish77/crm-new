import { OWNER_TEAM_FIELD } from "@/lib/owner-team-filter";
import { UnsupportedFilterError } from "@/lib/query-filters";
import type { FieldPermissionModule } from "@/lib/field-permission-map";
import { query } from "@/lib/db/query";
import type { McpCaller } from "@/lib/server/mcp/access";
import { isContactKey, isSecretKey, readerOf } from "@/lib/server/mcp/hide";
import { messageTextHeldBack } from "@/lib/server/mcp/messages";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { ToolError } from "@/mcp/types";

// The CRM lets a shared view filter by a picked field (status, owner, a dropdown) that the person can't see.
// An AI app could ask one value after another and read the hidden value from the totals, so here such a
// condition is refused, in the same words as a field that doesn't exist. The same goes for a custom field
// that holds an identity or account number (never given to an AI app), or contact details while they are
// hidden: "PAN starts with ABC" would spell it out piece by piece.

/** Fields that say another field in a different way. */
const SAME_AS: Record<string, string> = { statusCategory: "status", stageCategory: "stageId", closedAt: "stageId", stageSince: "stageId", stageOverdue: "stageId", [OWNER_TEAM_FIELD]: "ownerId" };
/** An opportunity's own fields that are its lead's: the Leads rules decide them. */
const OF_LEAD: Record<string, string> = { leadName: "name", phone: "phone", email: "email" };
const CUSTOM = "customFields.";
/** Whether there is a value at all may be asked, as in the CRM. */
const VALUE_FREE = new Set(["is_empty", "is_not_empty"]);

/** Custom fields whose value an AI app may never test, among the keys asked for: by a filter, or by "it has this value already". */
export async function closedCustomFields(caller: McpCaller, keys: string[]): Promise<Set<string>> {
  if (!keys.length) return new Set();
  const rows = await query<{ key: string; label: string; type: string }>(`select key, label, type from "FieldDefinition" where "tenantId" = $1 and key = any($2::text[])`, [caller.tenantId, keys]);
  const isClosed = (names: string[], type = "") => names.some(isSecretKey) || (!caller.showContacts && (names.some(isContactKey) || ["PHONE", "EMAIL"].includes(type.toUpperCase())));
  return new Set([...keys.filter((key) => isClosed([key])), ...rows.filter((row) => isClosed([row.key, row.label], row.type)).map((row) => row.key)]);
}

export async function assertOpenFields(caller: McpCaller, module: FieldPermissionModule, groups: ReadonlyArray<{ conditions: ReadonlyArray<{ field: string; operator?: string }> }>) {
  const reader = readerOf(caller);
  const conditions = groups.flatMap((group) => group.conditions).filter((condition) => !VALUE_FREE.has(condition.operator ?? ""));
  const closed = await closedCustomFields(caller, [...new Set(conditions.filter(({ field }) => field.startsWith(CUSTOM)).map(({ field }) => field.slice(CUSTOM.length)))]);
  for (const { field, operator } of conditions) {
    if (field.startsWith(CUSTOM) && closed.has(field.slice(CUSTOM.length))) throw new UnsupportedFilterError(field, operator ?? "equals");
    const key = field.startsWith(CUSTOM) ? field.slice(CUSTOM.length) : field;
    if (module === "opportunities" && field in OF_LEAD && isFieldHidden(reader as never, "leads", OF_LEAD[field])) throw new UnsupportedFilterError(field, operator ?? "equals");
    if ([key, SAME_AS[key]].some((name) => name && isFieldHidden(reader as never, module, name))) throw new UnsupportedFilterError(field, operator ?? "equals");
  }
}

/** The words of sent emails are kept in activities. Where they are held back, they can't be searched either. */
export function assertNotesSearchable(reader: McpCaller["user"], search: string | undefined, groups: ReadonlyArray<{ conditions: ReadonlyArray<{ field: string }> }>) {
  if ((search || groups.some((group) => group.conditions.some((condition) => condition.field === "notes"))) && messageTextHeldBack(reader)) {
    throw new ToolError("Activities can't be searched by their text here: some of the records' fields are hidden from this account. Filter by record, type, person or date instead.");
  }
}
