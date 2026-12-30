import { queryOne } from "@/lib/db/query";
import { fieldPermissionMap, type FieldPermissionModule } from "@/lib/field-permission-map";
import { listCustomFieldDefinitions, type CustomFieldObject } from "@/lib/repositories/custom-field-values-postgres";
import { getTenantTimeZone, zonedWallClockToUTC } from "@/lib/server/date-format";
import { HIDDEN_EMAIL, HIDDEN_NAME, HIDDEN_NUMBER } from "@/lib/server/record-privacy";
import type { McpCaller } from "@/lib/server/mcp/access";
import { ToolError } from "@/mcp/types";

// Checks for changes made by an AI app. The CRM's own writers drop what a person may not change, or what
// isn't a field, without a word: a form never sends it. An AI app would report "done", so here the whole
// change is refused before anything is saved.

type User = McpCaller["user"];

const MODULE_OF: Record<CustomFieldObject, FieldPermissionModule> = { LEAD: "leads", OPPORTUNITY: "opportunities", ACTIVITY: "activities", APPLICATION: "applications" };

/** The record's own fields: none of them may be read-only or hidden for this account. */
export function assertMayChangeFields(user: User, object: CustomFieldObject, fields: readonly string[], typeId?: string | null) {
  const access = fieldPermissionMap(user, MODULE_OF[object], typeId ?? null);
  const closed = fields.filter((field) => access[field] === "readonly" || access[field] === "hidden");
  if (closed.length) throw new ToolError(`Nothing was changed: this account can't change ${closed.join(", ")}.`);
}

/** Custom fields by key. A field hidden from the account reads the same as one that doesn't exist. */
export async function assertCustomFields(user: User, object: CustomFieldObject, values: Record<string, unknown> | undefined, typeId?: string | null) {
  const keys = Object.keys(values ?? {});
  if (!keys.length) return;
  const access = fieldPermissionMap(user, MODULE_OF[object], typeId ?? null);
  const known = new Set((await listCustomFieldDefinitions(user.tenantId, object, typeId ?? null)).map((field) => field.key).filter((key) => access[key] !== "hidden"));
  const unknown = keys.filter((key) => !known.has(key));
  if (unknown.length) throw new ToolError(`Nothing was changed: there is no custom field ${unknown.map((key) => `"${key.slice(0, 60)}"`).join(", ")} here. describe_fields lists them.`);
  assertMayChangeFields(user, object, keys, typeId);
}

/**
 * Text an AI app read with a number or address hidden, sent back as it was read, would replace the real one
 * with the words "[number hidden]". Refused for every change, wherever in the input it is.
 */
export function assertNoHiddenMarkers(input: unknown): void {
  if (typeof input === "string") {
    if ([HIDDEN_NUMBER, HIDDEN_EMAIL, HIDDEN_NAME].some((marker) => input.toLowerCase().includes(marker))) {
      throw new ToolError("Nothing was changed: the text contains a part that is hidden from you (such as [number hidden]). Saving it would overwrite the real value. Add a note with only the new text instead, or ask the person to edit it in the CRM.");
    }
  } else if (input && typeof input === "object") Object.values(input).forEach(assertNoHiddenMarkers);
}

/** A date and time as an AI app writes it. Without a time zone it is the workspace's own time. */
export async function readWhen(tenantId: string, value: string): Promise<string> {
  const [, year, month, day, hour = "09", minute = "00", zone] = /^(\d{4})-(\d{2})-(\d{2})(?:T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?)?$/.exec(value) ?? [];
  // 30 February would quietly become 2 March.
  const real = new Date(`${year}-${month}-${day}T00:00:00Z`);
  const exists = !Number.isNaN(real.getTime()) && real.getUTCDate() === Number(day) && Number(hour) < 24 && Number(minute) < 60;
  const date = !exists ? null : zone ? new Date(value) : zonedWallClockToUTC(+year, +month, +day, +hour, +minute, await getTenantTimeZone(tenantId));
  if (!date || Number.isNaN(date.getTime())) throw new ToolError("Nothing was changed: that date or time doesn't exist.");
  return date.toISOString();
}

/** An active user's name, or null when nobody active has this id in the workspace. */
export async function personName(tenantId: string, userId: string): Promise<string | null> {
  const person = await queryOne<{ name: string | null }>(`select name from "User" where "tenantId" = $1 and id = $2 and "deletedAt" is null and coalesce(status, 'ACTIVE') = 'ACTIVE'`, [tenantId, userId]);
  return person ? person.name || "Unnamed user" : null;
}

/** Someone who can be given work: an active user of this workspace. */
export async function assertActivePerson(tenantId: string, userId: string) {
  if (!(await personName(tenantId, userId))) throw new ToolError("Nothing was changed: that person isn't an active user of this workspace. list_users has the ids.");
}
