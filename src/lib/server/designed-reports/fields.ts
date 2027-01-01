import { query } from "@/lib/db/query";
import type { DesignRecords } from "@/lib/designed-report";
import type { FieldPermissionModule } from "@/lib/field-permission-map";
import { canFilterByOwnerTeam } from "@/lib/owner-team-filter";
import { customFieldFilterColumns } from "@/lib/repositories/custom-field-values-postgres";
import { STAGE_OVERDUE_SQL, STAGE_SINCE_SQL } from "@/lib/repositories/opportunities-postgres";
import { APPLICATION_CAME_IN, APPLICATION_ELIGIBILITY, APPLICATION_STAGE_KINDS, CAME_IN_SQL, COURSE_NAME_SQL, ELIGIBILITY_SQL, INTAKE_NAME_SQL, STAGE_KIND_SQL, STAGE_NAME_SQL, STAGE_SINCE_SQL as APPLICATION_STAGE_SINCE_SQL } from "@/lib/server/application-report-sql";
import { datasetName, datasetStatus } from "@/lib/report-datasets";
import type { ReportValueType } from "@/lib/report-format";
import { isFieldHidden } from "@/lib/server/record-privacy";

// The fields a designed report may use, per kind of record. A design names a field by its key and nothing
// else: the SQL behind the key is written here. `rules` are the field permissions that close it; a field
// that only says another field in a different way (won or lost says the stage) names that field's rule.

export type FieldType = "text" | "choice" | "number" | "money" | "days" | "minutes" | "date" | "yesno" | "person" | "team" | "lead" | "opportunity";
export type Names = "leadStatus" | "stage" | "opportunityType" | "activityType" | "caseStatus" | "casePriority" | "caseQueue" | "caseType" | "program" | "intake" | "course" | "applicationStage" | "person" | "team";
export type Join = "lead" | "opportunity" | "activity" | "task";
type Use = "filter" | "group" | "measure" | "column";

export type Field = {
  key: string;
  label: string;
  type: FieldType;
  /** On the record's own table, or on one of the joined ones (named lk_<join>). */
  sql: string;
  join?: Join;
  names?: Names;
  /** A lead's source: its spellings count as one (lib/source-match.ts). */
  source?: true;
  codes?: readonly string[];
  uses: readonly Use[];
  rules: ReadonlyArray<readonly [FieldPermissionModule, string]>;
  /** Known to whoever can open the opportunity, also when their role can't open leads (owner, 27 Dec 2026). */
  ofContact?: true;
  /** Words people typed: a phone number, address or hidden name in them is taken out. `leadId`: the column of its lead. */
  typed?: { leadId?: string };
  /** What an empty value is called when the records are grouped by it. */
  none?: string;
  help?: string;
};

export const RECORD: Record<DesignRecords, { table: string; module?: FieldPermissionModule; lead?: string; opportunity?: string; custom?: "LEAD" | "OPPORTUNITY" | "APPLICATION"; one: string; dates: string }> = {
  lead: { table: '"Lead"', module: "leads", custom: "LEAD", one: "lead", dates: "createdAt" },
  opportunity: { table: '"Opportunity"', module: "opportunities", lead: '"leadId"', custom: "OPPORTUNITY", one: "opportunity", dates: "createdAt" },
  activity: { table: '"Activity"', module: "activities", lead: '"leadId"', opportunity: '"opportunityId"', one: "activity", dates: "createdAt" },
  task: { table: '"Task"', lead: '"leadId"', opportunity: '"opportunityId"', one: "task", dates: "createdAt" },
  case: { table: '"Case"', lead: '"relatedLeadId"', opportunity: '"relatedOpportunityId"', one: "case", dates: "createdAt" },
  // Read as `a`, as their own list reads them.
  application: { table: "a", module: "applications", lead: '"leadId"', opportunity: '"opportunityId"', custom: "APPLICATION", one: "application", dates: "createdAt" },
};

const PICK = ["filter", "group", "column"] as const;
const WHEN = ["filter", "group", "column"] as const;
const NUMBER = ["filter", "measure", "column"] as const;
const SHOW = ["column"] as const;
const FLAG = ["filter", "group", "column"] as const;
const PRIORITIES = ["LOW", "MEDIUM", "HIGH", "URGENT"] as const;
const daysBetween = (from: string, to: string) => `(extract(epoch from (${to}) - (${from})) / 86400.0)`;

const owner = (table: string, module: FieldPermissionModule | null, column = '"ownerId"', key = "ownerId", label = "Owner", none = "No owner"): Field[] => {
  const rules = module ? [[module, key] as const] : [];
  return [
    { key, label, type: "person", sql: column, names: "person", uses: PICK, rules, none },
    { key: key === "ownerId" ? "ownerTeamId" : `${key}Team`, label: key === "ownerId" ? "Owner's team" : `${label}: team`, type: "team", names: "team", uses: PICK, rules, none: "No team",
      sql: `(select person."teamId"::text from "User" person where person.id = ${table}.${column} and person."tenantId" = ${table}."tenantId")` },
  ];
};

/** What the record's lead says, when this person can open that lead. */
const ofLead: Field[] = [
  { key: "lead", label: "Lead", type: "lead", sql: "lk_lead.name", join: "lead", uses: SHOW, rules: [["leads", "name"]] },
  { key: "leadStatus", label: "Lead's status", type: "choice", sql: "crm_lead_status_key(lk_lead.status)", join: "lead", names: "leadStatus", uses: PICK, rules: [["leads", "status"]], none: "Not known" },
  { key: "leadSource", label: "Lead's source", type: "choice", sql: "nullif(btrim(lk_lead.source), '')", source: true, join: "lead", uses: PICK, rules: [["leads", "source"]], typed: {}, none: "No source" },
];
/** An opportunity has its student's name, phone and email as its own, read from the lead at that moment. */
const contact = (column: "phone" | "email") => `(select person.${column} from "Lead" person where person.id = "Opportunity"."leadId" and person."tenantId" = "Opportunity"."tenantId" and person."deletedAt" is null)`;
const contactOfOpportunity: Field[] = [
  { key: "phone", label: "Phone", type: "text", sql: contact("phone"), uses: SHOW, rules: [["leads", "phone"]] },
  { key: "email", label: "Email", type: "text", sql: contact("email"), uses: SHOW, rules: [["leads", "email"]] },
];
const ofOpportunity: Field[] = [
  { key: "opportunity", label: "Opportunity", type: "opportunity", sql: "lk_opportunity.title", join: "opportunity", uses: SHOW, rules: [["opportunities", "title"]] },
];

/** What happened and what is planned on a lead or opportunity, among the activities and tasks this person can open. */
const work = (one: string): Field[] => [
  { key: "lastActivityAt", label: "Last activity", type: "date", sql: "lk_activity.last_at", join: "activity", uses: WHEN, rules: [["activities", "createdAt"]], none: "No activity",
    help: `The newest activity on the ${one}. not_in_last_days also finds those that never had one` },
  { key: "activityCount", label: "Activities", type: "number", sql: "coalesce(lk_activity.total, 0)", join: "activity", uses: NUMBER, rules: [] },
  { key: "daysSinceActivity", label: "Days since last activity", type: "days", sql: daysBetween("lk_activity.last_at", "now()"), join: "activity", uses: NUMBER, rules: [["activities", "createdAt"]], help: "Empty when there never was one" },
  { key: "nextTaskAt", label: "Next task due", type: "date", sql: "lk_task.next_at", join: "task", uses: WHEN, rules: [], none: "No task planned", help: "The earliest due date of its open tasks" },
  { key: "openTaskCount", label: "Open tasks", type: "number", sql: "coalesce(lk_task.open, 0)", join: "task", uses: NUMBER, rules: [] },
];

const STANDARD: Record<DesignRecords, Field[]> = {
  lead: [
    { key: "name", label: "Name", type: "text", sql: "name", uses: SHOW, rules: [["leads", "name"]], typed: {} },
    { key: "phone", label: "Phone", type: "text", sql: "phone", uses: SHOW, rules: [["leads", "phone"]] },
    { key: "email", label: "Email", type: "text", sql: "email", uses: SHOW, rules: [["leads", "email"]] },
    { key: "company", label: "Company", type: "text", sql: "nullif(btrim(company), '')", uses: PICK, rules: [["leads", "company"]], typed: {}, none: "No company" },
    { key: "source", label: "Source", type: "choice", sql: "nullif(btrim(source), '')", source: true, uses: PICK, rules: [["leads", "source"]], typed: {}, none: "No source" },
    { key: "status", label: "Status", type: "choice", sql: "crm_lead_status_key(status)", names: "leadStatus", uses: PICK, rules: [["leads", "status"]], none: "No status" },
    { key: "statusCategory", label: "Open, converted or lost", type: "choice", sql: 'crm_lead_status_category("tenantId", status)', codes: ["OPEN", "CONVERTED", "LOST"], uses: PICK, rules: [["leads", "status"]] },
    { key: "score", label: "Score", type: "number", sql: "score", uses: NUMBER, rules: [["leads", "score"]] },
    ...owner('"Lead"', "leads"),
    { key: "createdBy", label: "Added by", type: "person", sql: '"createdBy"', names: "person", uses: PICK, rules: [["leads", "createdBy"]], none: "Not a person" },
    { key: "createdAt", label: "Created", type: "date", sql: '"createdAt"', uses: WHEN, rules: [["leads", "createdAt"]] },
    { key: "updatedAt", label: "Last changed", type: "date", sql: '"updatedAt"', uses: WHEN, rules: [["leads", "updatedAt"]] },
    { key: "ageDays", label: "Days since created", type: "days", sql: daysBetween('"createdAt"', "now()"), uses: NUMBER, rules: [["leads", "createdAt"]] },
    ...work("lead"),
  ],
  opportunity: [
    { key: "title", label: "Opportunity", type: "text", sql: "title", uses: SHOW, rules: [["opportunities", "title"]], typed: {} },
    { key: "opportunityTypeId", label: "Type", type: "choice", sql: '"opportunityTypeId"', names: "opportunityType", uses: PICK, rules: [["opportunities", "opportunityTypeId"]], none: "No type" },
    { key: "stageId", label: "Stage", type: "choice", sql: '"stageId"', names: "stage", uses: PICK, rules: [["opportunities", "stageId"]], none: "No stage" },
    { key: "stageCategory", label: "Open, won or lost", type: "choice", codes: ["OPEN", "WON", "LOST"], uses: PICK, rules: [["opportunities", "stageId"]],
      sql: `coalesce((select case when s."isClosed" and s."isWon" then 'WON' when s."isClosed" then 'LOST' else 'OPEN' end from "StageDefinition" s where s.id = "Opportunity"."stageId" and s."tenantId" = "Opportunity"."tenantId"), 'OPEN')` },
    { key: "stageReason", label: "Reason won or lost", type: "choice", uses: PICK, rules: [["opportunities", "stageId"]], none: "No reason chosen", help: "Chosen from the stage's list when it was won or lost",
      sql: `(select nullif(btrim(h.reason), '') from "OpportunityStageHistory" h where h."tenantId" = "Opportunity"."tenantId" and h."opportunityId" = "Opportunity".id and h."toStageId" = "Opportunity"."stageId" order by h."changedAt" desc, h.id desc limit 1)` },
    { key: "stageSince", label: "In this stage since", type: "date", sql: STAGE_SINCE_SQL, uses: WHEN, rules: [["opportunities", "stageId"]] },
    { key: "stageDays", label: "Days in this stage", type: "days", sql: daysBetween(STAGE_SINCE_SQL, "now()"), uses: NUMBER, rules: [["opportunities", "stageId"]] },
    { key: "stageOverdue", label: "Over its stage's time limit", type: "yesno", sql: `(${STAGE_OVERDUE_SQL} = 'YES')`, uses: FLAG, rules: [["opportunities", "stageId"]], help: "Only for stages where an admin set a number of days" },
    { key: "amount", label: "Amount", type: "money", sql: "amount::float8", uses: NUMBER, rules: [["opportunities", "amount"]] },
    { key: "expectedValue", label: "Likely value", type: "money", uses: NUMBER, rules: [["opportunities", "amount"], ["opportunities", "stageId"]], help: "The amount times the stage's chance of winning",
      sql: `(amount::float8 * coalesce((select s.probability from "StageDefinition" s where s.id = "Opportunity"."stageId" and s."tenantId" = "Opportunity"."tenantId"), 0) / 100.0)` },
    { key: "priority", label: "Priority", type: "choice", sql: "upper(priority)", codes: PRIORITIES, uses: PICK, rules: [["opportunities", "priority"]], none: "No priority" },
    ...owner('"Opportunity"', "opportunities"),
    { key: "createdAt", label: "Created", type: "date", sql: '"createdAt"', uses: WHEN, rules: [["opportunities", "createdAt"]] },
    { key: "expectedCloseDate", label: "Expected close", type: "date", sql: '"expectedCloseDate"', uses: WHEN, rules: [["opportunities", "expectedCloseDate"]], none: "No date" },
    { key: "closedAt", label: "Closed", type: "date", sql: '"closedAt"', uses: WHEN, rules: [["opportunities", "stageId"], ["opportunities", "closedAt"]], none: "Not closed" },
    { key: "updatedAt", label: "Last changed", type: "date", sql: '"updatedAt"', uses: WHEN, rules: [["opportunities", "updatedAt"]] },
    { key: "ageDays", label: "Days open", type: "days", sql: daysBetween('"createdAt"', 'coalesce("closedAt", now())'), uses: NUMBER, rules: [["opportunities", "createdAt"], ["opportunities", "stageId"]], help: "Until it closed, or until now" },
    ...ofLead.map((field) => (field.key === "lead" ? { ...field, ofContact: true as const } : field)), ...contactOfOpportunity, ...work("opportunity"),
  ],
  activity: [
    { key: "typeId", label: "Type", type: "choice", sql: '"typeId"', names: "activityType", uses: PICK, rules: [["activities", "typeId"]], none: "No type" },
    { key: "outcome", label: "Outcome", type: "choice", sql: "nullif(btrim(outcome), '')", uses: PICK, rules: [["activities", "outcome"]], typed: {}, none: "No outcome" },
    ...owner('"Activity"', "activities", '"createdBy"', "createdBy", "Logged by", "Not a person"),
    { key: "createdAt", label: "When", type: "date", sql: '"createdAt"', uses: WHEN, rules: [["activities", "createdAt"]] },
    { key: "dueAt", label: "Due", type: "date", sql: '"dueAt"', uses: WHEN, rules: [["activities", "dueAt"]], none: "No due date" },
    { key: "completedAt", label: "Completed", type: "date", sql: '"completedAt"', uses: WHEN, rules: [["activities", "completedAt"]], none: "Not completed" },
    ...ofLead, ...ofOpportunity,
  ],
  task: [
    { key: "title", label: "Task", type: "text", sql: "title", uses: SHOW, rules: [], typed: { leadId: '"Task"."leadId"' } },
    { key: "status", label: "Status", type: "choice", sql: "status", codes: ["OPEN", "IN_PROGRESS", "COMPLETED", "CANCELLED"], uses: PICK, rules: [] },
    { key: "isOpen", label: "Open", type: "yesno", sql: "(status in ('OPEN', 'IN_PROGRESS'))", uses: FLAG, rules: [] },
    { key: "isOverdue", label: "Overdue", type: "yesno", sql: `(status in ('OPEN', 'IN_PROGRESS') and "dueAt" is not null and "dueAt" < now())`, uses: FLAG, rules: [] },
    { key: "priority", label: "Priority", type: "choice", sql: "upper(priority)", codes: PRIORITIES, uses: PICK, rules: [], none: "No priority" },
    ...owner('"Task"', null),
    { key: "createdBy", label: "Added by", type: "person", sql: '"createdBy"', names: "person", uses: PICK, rules: [], none: "Not a person" },
    { key: "createdAt", label: "Created", type: "date", sql: '"createdAt"', uses: WHEN, rules: [] },
    { key: "dueAt", label: "Due", type: "date", sql: '"dueAt"', uses: WHEN, rules: [], none: "No due date" },
    { key: "completedAt", label: "Completed", type: "date", sql: '"completedAt"', uses: WHEN, rules: [], none: "Not completed" },
    ...ofLead, ...ofOpportunity,
  ],
  case: [
    { key: "caseNumber", label: "Case", type: "text", sql: `('#' || "caseNumber"::text)`, uses: SHOW, rules: [] },
    { key: "subject", label: "Subject", type: "text", sql: "subject", uses: SHOW, rules: [], typed: { leadId: '"Case"."relatedLeadId"' } },
    { key: "statusId", label: "Status", type: "choice", sql: '"statusId"', names: "caseStatus", uses: PICK, rules: [], none: "No status" },
    { key: "isOpen", label: "Open", type: "yesno", sql: `(not coalesce((select s."isClosedStatus" from "CaseStatus" s where s.id = "Case"."statusId" and s."tenantId" = "Case"."tenantId"), false))`, uses: FLAG, rules: [] },
    { key: "priorityId", label: "Priority", type: "choice", sql: '"priorityId"', names: "casePriority", uses: PICK, rules: [], none: "No priority" },
    { key: "queueId", label: "Queue", type: "choice", sql: '"queueId"', names: "caseQueue", uses: PICK, rules: [], none: "No queue" },
    { key: "typeId", label: "Type", type: "choice", sql: '"typeId"', names: "caseType", uses: PICK, rules: [], none: "No type" },
    ...owner('"Case"', null),
    { key: "createdAt", label: "Created", type: "date", sql: '"createdAt"', uses: WHEN, rules: [] },
    { key: "resolvedAt", label: "Resolved", type: "date", sql: '"resolvedAt"', uses: WHEN, rules: [], none: "Not resolved" },
    { key: "resolutionDueAt", label: "Due to be resolved", type: "date", sql: '"resolutionDueAt"', uses: WHEN, rules: [], none: "No time limit" },
    { key: "firstResponseMinutes", label: "Time to first reply", type: "minutes", sql: `(extract(epoch from "firstRespondedAt" - "createdAt") / 60.0)`, uses: NUMBER, rules: [] },
    { key: "resolutionDays", label: "Days to resolve", type: "days", sql: daysBetween('"createdAt"', '"resolvedAt"'), uses: NUMBER, rules: [] },
    { key: "reopenedCount", label: "Times reopened", type: "number", sql: '"reopenedCount"', uses: NUMBER, rules: [] },
    ...ofLead, ...ofOpportunity,
  ],
  application: [
    { key: "number", label: "Application", type: "text", sql: 'a."applicationNumber"', uses: SHOW, rules: [] },
    { key: "programId", label: "Programme", type: "choice", sql: 'a."programId"', names: "program", uses: PICK, rules: [], none: "No programme" },
    { key: "intake", label: "Intake", type: "choice", sql: INTAKE_NAME_SQL, names: "intake", uses: PICK, rules: [], none: "No intake chosen", help: "By name: programmes have intakes with the same name" },
    { key: "course", label: "Course", type: "choice", sql: COURSE_NAME_SQL, names: "course", uses: PICK, rules: [], none: "No course chosen" },
    { key: "stage", label: "Stage", type: "choice", sql: STAGE_NAME_SQL, names: "applicationStage", uses: PICK, rules: [], none: "No stage", help: "By name: every programme has stages of its own, and stages with the same name count together. Group by programme as well to keep them apart" },
    { key: "stageKind", label: "Open, enrolled or closed", type: "choice", sql: STAGE_KIND_SQL, codes: APPLICATION_STAGE_KINDS, uses: PICK, rules: [] },
    { key: "stageSince", label: "In this stage since", type: "date", sql: APPLICATION_STAGE_SINCE_SQL, uses: WHEN, rules: [] },
    { key: "stageDays", label: "Days in this stage", type: "days", sql: daysBetween(APPLICATION_STAGE_SINCE_SQL, "now()"), uses: NUMBER, rules: [] },
    { key: "eligibility", label: "Eligibility", type: "choice", sql: ELIGIBILITY_SQL, codes: APPLICATION_ELIGIBILITY, uses: PICK, rules: [], help: "From the answers on the application and the programme's rules of today. NOT_CONFIGURED: the programme has no rules" },
    { key: "cameIn", label: "How it came in", type: "choice", sql: CAME_IN_SQL, codes: APPLICATION_CAME_IN, uses: PICK, rules: [] },
    ...owner("a", null),
    { key: "createdAt", label: "Created", type: "date", sql: 'a."createdAt"', uses: WHEN, rules: [] },
    { key: "submittedAt", label: "Sent in", type: "date", sql: 'a."submittedAt"', uses: WHEN, rules: [], none: "Not sent in on a portal", help: "When it was sent in on a portal; empty for one that staff added" },
    { key: "updatedAt", label: "Last changed", type: "date", sql: 'a."updatedAt"', uses: WHEN, rules: [] },
    { key: "ageDays", label: "Days since created", type: "days", sql: daysBetween('a."createdAt"', "now()"), uses: NUMBER, rules: [] },
    { key: "changedDays", label: "Days since last changed", type: "days", sql: daysBetween('a."updatedAt"', "now()"), uses: NUMBER, rules: [] },
    ...ofLead, ...ofOpportunity,
  ],
};

const JOIN_DATASET: Record<Join, string> = { lead: "lead", opportunity: "opportunity", activity: "activity", task: "task" };
const CUSTOM = "customFields.";

export type CustomField = { key: string; label: string; type: string; options: unknown };
export type FieldCatalog = { records: DesignRecords; fields: Map<string, Field>; custom: Map<string, CustomField> };

/** Every field of these records, for checking a design; what one person may see is `closedReason`. */
export async function fieldCatalog(tenantId: string, records: DesignRecords): Promise<FieldCatalog> {
  const fields = new Map(STANDARD[records].map((field) => [field.key, field]));
  const custom = new Map<string, CustomField>();
  const { custom: object, table, module } = RECORD[records];
  if (object && module) {
    const rows = await query<CustomField>(
      `select fd.key, fd.label, upper(fd.type) as type, fd.options from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
        where fd."tenantId" = $1 and od.name = $2 and fd."isCustom" = true and fd."isActive" = true and fd."deletedAt" is null order by fd."order", fd.label`,
      [tenantId, records]);
    const columns = await customFieldFilterColumns(tenantId, object, table as '"Lead"' | '"Opportunity"' | "a", rows.map((row) => ({ field: `${CUSTOM}${row.key}` })));
    for (const row of rows) {
      const key = `${CUSTOM}${row.key}`;
      const column = columns.get(key);
      custom.set(key, row);
      // Several choices in one field can't be counted as one; the check says so by name.
      if (!column || ["MULTI_SELECT", "MULTISELECT"].includes(row.type)) continue;
      const contact = ["PHONE", "EMAIL"].includes(row.type);
      const long = ["TEXTAREA", "LONG_TEXT", "RICH_TEXT"].includes(row.type);
      const type: FieldType = column.kind === "number" ? (row.type === "CURRENCY" ? "money" : "number") : column.kind === "date" ? "date" : column.kind === "boolean" ? "yesno" : column.kind === "select" ? "choice" : "text";
      fields.set(key, {
        key, label: row.label, type, sql: column.kind === "text" || column.kind === "select" ? `nullif(btrim(${column.expression}), '')` : column.expression,
        uses: contact || long ? SHOW : type === "number" || type === "money" ? NUMBER : type === "date" ? WHEN : type === "yesno" ? FLAG : PICK,
        rules: [[module, row.key], ...(contact ? [["leads", row.type === "PHONE" ? "phone" : "email"] as const] : [])],
        typed: {}, none: "Not filled in",
      });
    }
  }
  return { records, fields, custom };
}

/** The field that says whose record it is, which the page's owner and team filters work on. */
export const OWNER_FIELD: Record<DesignRecords, string> = { lead: "ownerId", opportunity: "ownerId", activity: "createdBy", task: "ownerId", case: "ownerId", application: "ownerId" };

/** Why this person can't be shown anything that uses the field, or null when they can. */
export function closedReason(user: any, field: Field): string | null {
  if (field.join && !field.ofContact && datasetStatus(user, JOIN_DATASET[field.join]) !== "open") return `it uses ${datasetName(JOIN_DATASET[field.join])}, which you can't open`;
  if (field.rules.some(([module, key]) => isFieldHidden(user, module, key))) return `it uses "${field.label}", which is hidden from you`;
  return null;
}

/** A condition on the owner's team follows the rule of the lists' own team filter. */
export const teamConditionClosed = (user: any, field: Field) => (field.type === "team" && !canFilterByOwnerTeam(user) ? "it is narrowed by team, which your role can't do" : null);

export const VALUE_TYPE: Record<FieldType, ReportValueType> = {
  text: "text", choice: "text", number: "decimal", money: "money", days: "days", minutes: "minutes", date: "date", yesno: "yesno", person: "text", team: "text", lead: "text", opportunity: "text",
};
