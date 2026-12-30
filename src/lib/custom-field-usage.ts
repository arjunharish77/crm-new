// Where a custom field is used, shown before an admin deletes it (Settings › Objects & fields and
// the type pages). Pure: how a saved setup names a field, and the words in the window. The reads
// are in lib/server/custom-field-usage.ts.
import type { UsedBy } from "@/lib/used-by";

export type FieldRecord = "LEAD" | "OPPORTUNITY" | "ACTIVITY" | "APPLICATION";
export type NamedField = { id: string; key: string; record: FieldRecord };

/** `names`: a few of them, without the ones only their owner may see. */
export type FieldUsage = { records: number; sharedKey: boolean; uses: UsedBy };

const RECORDS: Record<FieldRecord, [string, string]> = {
  LEAD: ["lead", "leads"], OPPORTUNITY: ["opportunity", "opportunities"], ACTIVITY: ["activity", "activities"], APPLICATION: ["application", "applications"],
};

const escaped = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * Whether a saved setup (its JSON or text) names the field: by its id, or by its key the ways the
 * CRM writes one ("customFields.city", "custom:city", "customField:city", "lead.city", "lead.custom.city"). `record`:
 * what the setup is about, when known; then another record's field with the same key doesn't count.
 * `bare`: the setup may also hold the key alone, as a whole quoted word.
 */
export function namesField(text: string | null | undefined, field: NamedField, options: { record?: string | null; bare?: boolean } = {}): boolean {
  if (!text || !field.key) return false;
  if (field.id && text.includes(field.id)) return true;
  const key = escaped(field.key);
  const own = field.record.toLowerCase();
  if (new RegExp(`(?:^|[^A-Za-z0-9_.])${own}\\.(?:customFields\\.|custom\\.)?${key}(?![A-Za-z0-9_-])`).test(text)) return true;
  if (options.record && recordOf(options.record) !== field.record) return false;
  if (new RegExp(`(?:^|[^A-Za-z0-9_.])(?:customFields\\.|customField:|custom:)${key}(?![A-Za-z0-9_-])`).test(text)) return true;
  return !!options.bare && (text === field.key || text.includes(JSON.stringify(field.key)));
}

/** "LEADS", "Lead", "lead" → "LEAD"; null for anything else. */
export function recordOf(value: string | null | undefined): FieldRecord | null {
  const text = String(value ?? "").toUpperCase();
  if (text === "LEAD" || text === "LEADS") return "LEAD";
  if (text === "OPPORTUNITY" || text === "OPPORTUNITIES") return "OPPORTUNITY";
  if (text === "ACTIVITY" || text === "ACTIVITIES") return "ACTIVITY";
  if (text === "APPLICATION" || text === "APPLICATIONS") return "APPLICATION";
  return null;
}

/** Whether permissions set this field apart (hidden or read-only): fieldPermissions.<lead | leads | opportunity:<type id>>.<key>. */
export function permissionsNameField(fieldPermissions: unknown, field: NamedField): boolean {
  if (!fieldPermissions || typeof fieldPermissions !== "object") return false;
  return Object.entries(fieldPermissions as Record<string, unknown>).some(([scope, fields]) =>
    recordOf(scope.split(":")[0]) === field.record && !!fields && typeof fields === "object" && Object.hasOwn(fields, field.key));
}

/** "1,240 leads have a value in it." or "No lead has a value in it." */
export function fieldValuesLine(records: number, record: FieldRecord): string {
  const [one, many] = RECORDS[record];
  if (!records) return `No ${one} has a value in it.`;
  return `${records.toLocaleString("en-IN")} ${records === 1 ? `${one} has` : `${many} have`} a value in it.`;
}
