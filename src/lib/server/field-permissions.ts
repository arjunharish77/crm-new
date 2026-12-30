// F03 fix (WP04): a real field-permission model already existed (Role.permissions.fieldPermissions
// and PermissionTemplate.permissions.fieldPermissions, configurable per module/opportunity-type
// in the Permission Templates settings page with "editable"/"readonly"/"hidden" access levels),
// but it was only ever consulted by the custom-report-builder path (reporting-query.ts) -- the
// actual Lead/Opportunity CRUD APIs returned every column regardless of what an admin configured.
// This module is the shared, single source of truth both paths now use.
import { fieldPermissionMap, type FieldAccess, type FieldPermissionModule, type FieldPermissionUser } from "@/lib/field-permission-map";
import { contactRules, replaceContacts } from "@/lib/server/contact-text";

export { fieldPermissionMap };
export type { FieldAccess, FieldPermissionModule };

type TenantUserLike = FieldPermissionUser;

// Values that only restate another field (the owner's name, the stage's details): hidden with it.
const DERIVED_FIELDS: Record<FieldPermissionModule, Record<string, string[]>> = {
  leads: { ownerId: ["ownerName", "owner", "assignedUserId", "assignedUser"], phone: ["phoneCountryCode", "phoneNational"] },
  opportunities: { ownerId: ["ownerName", "owner"], stageId: ["stage", "stageName", "stageSince"] },
  activities: { createdBy: ["user", "createdByName"], outcome: ["outcomeLabel"] },
  applications: {},
};

/** The words of a record that can hold a number or address; saving them puts back what was hidden (restoreContactsInText). */
export const NAMED_FIELDS: Record<FieldPermissionModule, string[]> = { leads: ["name", "company"], opportunities: ["title"], activities: [], applications: [] };

// Applied to every record read from the server -- a "hidden" field's value is replaced with
// null and flagged (`${field}Hidden`) so the UI can distinguish "genuinely empty" from
// "not permitted to see," but the real value never leaves the server either way.
export function maskFieldsForUser<T extends Record<string, any>>(
  user: TenantUserLike,
  module: FieldPermissionModule,
  record: T,
  typeId?: string | null,
): T {
  const permissions = fieldPermissionMap(user, module, typeId);
  const masked: Record<string, any> = { ...record };
  for (const [field, access] of Object.entries(permissions)) {
    if (access !== "hidden") continue;
    if (field in masked) {
      masked[field] = null;
      masked[`${field}Hidden`] = true;
    }
    for (const derived of DERIVED_FIELDS[module][field] ?? []) if (derived in masked) masked[derived] = null;
  }
  // A customer who wrote or called without a name is a lead named after their number; people write it into
  // a company or an opportunity's title too.
  const named = NAMED_FIELDS[module].filter((field) => typeof masked[field] === "string");
  if (named.length) {
    const rules = contactRules(user);
    if (rules.phone || rules.email) for (const field of named) masked[field] = replaceContacts(masked[field], rules);
  }
  return masked as T;
}

// Custom field values travel as `customFields` ({ key: value }, with `customFieldLabels`), so the
// top-level masking above doesn't reach them: a hidden custom field is left out of both.
export function maskCustomFieldsForUser<T extends Record<string, any>>(
  user: TenantUserLike,
  module: FieldPermissionModule,
  record: T,
  typeId?: string | null,
): T {
  if (!record || typeof record.customFields !== "object" || record.customFields === null) return record;
  const permissions = fieldPermissionMap(user, module, typeId);
  const visible = (key: string) => permissions[key] !== "hidden";
  const pick = (values: Record<string, unknown> | null | undefined) =>
    Object.fromEntries(Object.entries(values ?? {}).filter(([key]) => visible(key)));
  return { ...record, customFields: pick(record.customFields), ...(record.customFieldLabels ? { customFieldLabels: pick(record.customFieldLabels) } : {}) };
}

// Applied to a write payload before it reaches the database -- any key the caller supplied that
// is configured "hidden" or "readonly" for this user is silently dropped rather than applied
// (matches how the real edit UI behaves: the field is disabled/absent from the form), so a
// direct API call bypassing the UI cannot patch a field the permission template forbids.
// Returns the fields actually stripped so a caller can log/report them if useful.
export function sanitizeWritePayload<T extends Record<string, unknown>>(
  user: TenantUserLike,
  module: FieldPermissionModule,
  payload: T,
  typeId?: string | null,
): { sanitized: T; rejectedFields: string[] } {
  const permissions = fieldPermissionMap(user, module, typeId);
  const sanitized: Record<string, unknown> = { ...payload };
  const rejectedFields: string[] = [];
  for (const [field, access] of Object.entries(permissions)) {
    if ((access === "hidden" || access === "readonly") && field in sanitized) {
      delete sanitized[field];
      rejectedFields.push(field);
    }
  }
  return { sanitized: sanitized as T, rejectedFields };
}

// Hidden phone numbers (owner decision, 16 Dec 2026): when a user's Leads field permission hides
// `phone`, every phone number they could otherwise read from calls is hidden too -- call logs, the
// call center and call queues, the incoming-call popup, the numbers in call activity notes -- and
// their calls are placed by record (the server dials the stored number; the browser never has it).
export function isLeadPhoneHiddenFor(user: TenantUserLike): boolean {
  return fieldPermissionMap(user, "leads").phone === "hidden";
}

// The phone columns of rows read straight from the database (call logs, call-center lists) for a
// user who may not see phone numbers: emptied, with `numbersHidden: true` so the page can say so.
export function hidePhoneColumnsFor<T extends Record<string, any>>(user: TenantUserLike, rows: T[], columns: string[] = ["fromNumber", "toNumber"]): T[] {
  if (!isLeadPhoneHiddenFor(user)) return rows;
  return rows.map((row) => {
    const next: Record<string, any> = { ...row, numbersHidden: true };
    for (const column of columns) if (column in next) next[column] = null;
    return next as T;
  });
}

// Lines the CRM writes into a call activity's notes that carry a number ("From: +91…", "To: +91…").
const CALL_NUMBER_LINE = /^(From|To):\s*\+?[\d\s().-]{6,}$/;

export function stripCallNumberLines(notes: string | null | undefined): string | null | undefined {
  if (!notes) return notes;
  return notes.split("\n").filter((line) => !CALL_NUMBER_LINE.test(line.trim())).join("\n");
}

// The stored notes' From/To number lines put back into notes edited by someone who couldn't see them:
// each line goes after the line that came before it in the stored notes (or at the end).
export function restoreCallNumberLines(storedNotes: string | null | undefined, editedNotes: string): string {
  if (!storedNotes) return editedNotes;
  const stored = storedNotes.split("\n");
  const lines = editedNotes.split("\n");
  stored.forEach((line, index) => {
    if (!CALL_NUMBER_LINE.test(line.trim()) || lines.includes(line)) return;
    let anchor = -1;
    for (let back = index - 1; back >= 0 && anchor < 0; back--) anchor = lines.indexOf(stored[back]);
    if (anchor >= 0) lines.splice(anchor + 1, 0, line);
    else lines.push(line);
  });
  return lines.join("\n");
}
