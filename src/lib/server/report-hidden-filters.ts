import { query } from "@/lib/db/query";
import type { FieldPermissionModule } from "@/lib/field-permission-map";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { hiddenFieldsOf } from "@/lib/server/record-privacy";

type User = Parameters<typeof hiddenFieldsOf>[0] & { tenantId?: string | null };
type Rule = readonly [FieldPermissionModule, string];
type Used = { object?: string; field?: string; operator?: string; value?: unknown };

const MODULE_OF_OBJECT: Record<string, FieldPermissionModule> = { lead: "leads", opportunity: "opportunities", activity: "activities", application: "applications" };
// What a linked record tells is a field of the record it is linked to.
const FIELD_OF_LINK: Record<string, Rule> = {
  leadOwner: ["leads", "ownerId"], opportunityOwner: ["opportunities", "ownerId"], stage: ["opportunities", "stageId"], activityType: ["activities", "typeId"], activityCreator: ["activities", "createdBy"], applicationOwner: ["applications", "ownerId"],
};
// The student's name, phone and email of an opportunity follow the Leads field rules.
export const CONTACT_OF_OPPORTUNITY: Record<string, string> = { leadName: "name", phone: "phone", email: "email" };
// An application names its applicant and its opportunity by the rules of those records.
const CONTACTS: Record<string, Rule[]> = { applicantName: [["leads", "name"]], opportunityTitle: [["opportunities", "title"]], fromNumber: [["leads", "phone"]], toNumber: [["leads", "phone"]], recipient: [["leads", "phone"], ["leads", "email"]] };
const MODULE_OF_OLD_REPORT: Record<string, FieldPermissionModule> = { LEADS: "leads", OPPORTUNITIES: "opportunities", ACTIVITIES: "activities" };

/** The type a report keeps to: a field can be hidden for one type of opportunity or activity only. */
const onlyType = (used: Used[], object: string, field: string) => {
  const found = used.find((item) => item.object === object && item.field === field && (item.operator ?? "equals") === "equals" && item.value);
  return found ? String(found.value) : undefined;
};

async function usesHiddenField(user: User, used: Used[], more: Rule[] = []): Promise<boolean> {
  const hidden = {
    leads: new Set(hiddenFieldsOf(user, "leads")),
    opportunities: new Set(hiddenFieldsOf(user, "opportunities", onlyType(used, "opportunity", "opportunityTypeId"))),
    activities: new Set(hiddenFieldsOf(user, "activities", onlyType(used, "activity", "typeId"))),
    applications: new Set(hiddenFieldsOf(user, "applications")),
  };
  if (!hidden.leads.size && !hidden.opportunities.size && !hidden.activities.size && !hidden.applications.size) return false;
  const rules: Rule[] = [...more, ...used.flatMap(({ object = "", field = "" }): Rule[] => [
    ...(MODULE_OF_OBJECT[object] ? [[MODULE_OF_OBJECT[object], field] as const] : []),
    ...(FIELD_OF_LINK[object] ? [FIELD_OF_LINK[object]] : []),
    ...(object === "opportunity" && CONTACT_OF_OPPORTUNITY[field] ? [["leads", CONTACT_OF_OPPORTUNITY[field]] as const] : []),
    ...(CONTACTS[field] ?? []),
  ])];
  // A custom field is named by its id in a report, and by its key in the permission template.
  const ids = used.filter((item) => item.object === "customField" && item.field).map((item) => item.field!);
  if (ids.length) {
    const found = await query<{ key: string; type: string; object: string }>(
      `select fd.key, upper(fd.type) as type, od.name as object from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" where fd.id = any($1::text[]) and od."tenantId" = $2`, [ids, user.tenantId]);
    for (const { key, type, object } of found) {
      if (MODULE_OF_OBJECT[object]) rules.push([MODULE_OF_OBJECT[object], key]);
      // Another phone or email field follows the student's own.
      if (type === "PHONE" || type === "EMAIL") rules.push(["leads", type === "PHONE" ? "phone" : "email"]);
    }
  }
  return rules.some(([module, field]) => hidden[module].has(field));
}

/**
 * Refuses a report or metric that is narrowed by a field hidden from this person. Hidden values are taken
 * out before the filters run, so "Source is Walk-in" would find nothing and "is not Walk-in" everything
 * (owner, 27 Dec 2026: a message instead of wrong rows).
 */
export async function assertFiltersOpen(user: User, filters: Used[], what: "report" | "metric" = "report"): Promise<void> {
  if (await usesHiddenField(user, filters)) throw new AccessDeniedError(`This ${what} uses something that your role can't see, so it can't be shown to you.`, REPORT_USES_HIDDEN_FIELD);
}
export const REPORT_USES_HIDDEN_FIELD = "REPORT_USES_HIDDEN_FIELD";

/**
 * Whether a copy of a report-builder report would show this person a filter or an order on a field hidden
 * from them (owner, 27 Dec 2026). Designed reports have their own check, designClosedTo.
 */
export async function reportConditionsClosedTo(user: User, report: { module?: string | null; config?: any }): Promise<boolean> {
  const definition = report.config?.queryDefinition;
  const used: Used[] = [...(Array.isArray(definition?.filters) ? definition.filters : []), ...(definition?.orderBy ? [definition.orderBy] : [])];
  // A report from before the builder keeps its filters as { field: value }.
  const oldModule = MODULE_OF_OLD_REPORT[String(report.module ?? "").toUpperCase()];
  const old = report.config?.filters;
  const more = oldModule && old && typeof old === "object" && !Array.isArray(old) ? Object.keys(old).filter((field) => old[field] !== "" && old[field] !== null).map((field) => [oldModule, field] as const) : [];
  return usesHiddenField(user, used, more);
}

const EXPORT_MODULE: Record<string, string> = { lead: "LEADS", opportunity: "OPPORTUNITIES", activity: "ACTIVITIES", task: "TASKS", application: "APPLICATIONS" };
const MODULE_OF_LINK: Record<string, string> = { leads: "LEADS", opportunities: "OPPORTUNITIES", activities: "ACTIVITIES", applications: "APPLICATIONS" };
// What the plain files of these records call the same thing, so a rule made for those counts here as well.
const SAME_AS: Record<string, Array<{ module: string; key: string }>> = {
  "opportunity.leadName": [{ module: "OPPORTUNITIES", key: "name" }, { module: "OPPORTUNITIES", key: "leadId" }],
  taskOwner: [{ module: "TASKS", key: "ownerId" }],
};

/** What a report-builder report's columns give away, for an admin's "ask before exporting" rules (designed reports: designExportColumns). */
export async function builderExportColumns(tenantId: string, definition: { fields?: Used[] } | null | undefined): Promise<Array<{ module: string; key: string }>> {
  const fields = Array.isArray(definition?.fields) ? definition.fields : [];
  const found = fields.flatMap(({ object = "", field = "" }) => [
    ...(EXPORT_MODULE[object] ? [{ module: EXPORT_MODULE[object], key: field }] : []),
    ...(SAME_AS[`${object}.${field}`] ?? SAME_AS[object] ?? []),
    ...(object === "opportunity" && CONTACT_OF_OPPORTUNITY[field] ? [{ module: "LEADS", key: CONTACT_OF_OPPORTUNITY[field] }] : []),
    ...[...(FIELD_OF_LINK[object] ? [FIELD_OF_LINK[object]] : []), ...(CONTACTS[field] ?? [])].map(([module, key]) => ({ module: MODULE_OF_LINK[module], key })),
  ]);
  const ids = fields.filter((item) => item.object === "customField" && item.field).map((item) => item.field!);
  if (!ids.length) return found;
  // An admin names a custom field by its key or by what it is called.
  const custom = await query<{ key: string; label: string; object: string }>(
    `select fd.key, fd.label, od.name as object from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" where fd.id = any($1::text[]) and od."tenantId" = $2`, [ids, tenantId]);
  return [...found, ...custom.flatMap(({ key, label, object }) => (EXPORT_MODULE[object] ? [key, label].map((name) => ({ module: EXPORT_MODULE[object], key: name })) : []))];
}
