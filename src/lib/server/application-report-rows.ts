import { query, type Queryable } from "@/lib/db/query";
import { isFieldHidden } from "@/lib/field-permission-map";
import type { OwnReportField } from "@/lib/report-fields";
import type { ReportValueType } from "@/lib/report-format";
import { CAME_IN_SQL, COURSE_NAME_SQL, ELIGIBILITY_SQL, INTAKE_NAME_SQL, STAGE_NAME_SQL, STAGE_SINCE_SQL } from "@/lib/server/application-report-sql";
import { closeLinkedColumns } from "@/lib/server/open-links";
import { hideContactsInText, hideContactsInValue, maskLinkedColumns } from "@/lib/server/record-privacy";
import { NO_REPORT_FILTERS, scopedRecordsSql } from "@/lib/server/report-scope";
import { datasetStatus } from "@/lib/report-datasets";

// Applications for the report builder, metrics and pivots (reporting-query.ts): the ones this person can open, by the
// rule of the applications list, with the workspace's own fields that a permission template doesn't hide from them.

const days = (from: string) => `round((extract(epoch from now() - ${from}) / 86400)::numeric, 1)::float8`;
const program = (what: string) => `(select ${what} from "Program" p join "University" u on u.id = p."universityId" and u."tenantId" = p."tenantId" where p.id = a."programId" and p."tenantId" = a."tenantId")`;
/** The names are those of the applications list and its views, so a report can start from such a view. */
const FIELDS = {
  applicationNumber: 'a."applicationNumber"',
  applicantName: `(select l.name from "Lead" l where l.id = a."leadId" and l."tenantId" = a."tenantId")`,
  opportunityTitle: `(select o.title from "Opportunity" o where o.id = a."opportunityId" and o."tenantId" = a."tenantId")`,
  universityName: program("u.name"), programName: program("p.name"), courseName: COURSE_NAME_SQL, intakeName: INTAKE_NAME_SQL,
  stageName: STAGE_NAME_SQL,
  stageState: `(select case when s."isWon" then 'WON' when s."isClosed" then 'CLOSED' else 'OPEN' end from "ApplicationStage" s where s.id = a."stageId" and s."tenantId" = a."tenantId")`,
  stageChangedAt: STAGE_SINCE_SQL, stageDays: days(STAGE_SINCE_SQL),
  eligibility: ELIGIBILITY_SQL, cameIn: CAME_IN_SQL,
  ownerId: 'a."ownerId"', createdAt: 'a."createdAt"', submittedAt: 'a."submittedAt"', updatedAt: 'a."updatedAt"', ageDays: days('a."createdAt"'), changedDays: days('a."updatedAt"'),
} as const;
export const APPLICATION_REPORT_FIELDS = ["id", ...Object.keys(FIELDS)];

type User = any;
type Definition = { id: string; key: string; label: string; type: string; options: unknown; program: string | null };
const CONTACT: Record<string, string> = { PHONE: "phone", EMAIL: "email" };
const definitions = (tenantId: string, only: string[] | null, tx?: Queryable) => query<Definition>(
  `select fd.id, fd.key, fd.label, upper(fd.type) as type, fd.options, p.name as program from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
     left join "Program" p on p.id = fd."entityTypeId" and p."tenantId" = fd."tenantId"
    where fd."tenantId" = $1 and od.name = 'application' and fd."isCustom" and fd."isActive" and fd."deletedAt" is null and ($2::text[] is null or fd.id = any($2)) order by fd."order", fd.label, fd.id`, [tenantId, only], tx);
const mayUse = (user: User, field: Definition) => !isFieldHidden(user, "applications", field.key) && !(CONTACT[field.type] && isFieldHidden(user, "leads", CONTACT[field.type]));
const valueType = (type: string): ReportValueType => type === "CURRENCY" ? "money" : ["NUMBER", "PERCENT", "DECIMAL"].includes(type) ? "decimal" : ["DATE", "DATETIME"].includes(type) ? "date" : ["BOOLEAN", "CHECKBOX"].includes(type) ? "yesno" : "text";

/** The workspace's own application fields this person can put in a report, by the id a report keeps. */
export async function applicationReportFields(user: User): Promise<OwnReportField[]> {
  if (!user.tenantId || datasetStatus(user, "application") !== "open") return [];
  return (await definitions(user.tenantId, null)).filter((field) => mayUse(user, field)).map(({ id, label, type, options, program: only }) => ({
    id, label: only ? `${label} (${only})` : label, type: valueType(type),
    options: ["DROPDOWN", "SELECT"].includes(type) ? (Array.isArray(options) ? options : []).map((option: any) => String(option?.value ?? option?.label ?? option)) : [],
  }));
}

/** The names to choose from in a filter: over all programmes, stages, intakes and courses go by their names. */
export async function applicationReportNames(user: User): Promise<Record<string, string[]>> {
  if (!user.tenantId || datasetStatus(user, "application") !== "open") return {};
  const [names] = await query<Record<string, string[]>>(`select ${[["universityName", "University"], ["programName", "Program"], ["courseName", "Course"], ["intakeName", "Intake"], ["stageName", "ApplicationStage"]]
    .map(([field, table]) => `(select coalesce(json_agg(found.name order by found.name), '[]') from (select distinct btrim(n.name) as name from "${table}" n where n."tenantId" = $1 limit 500) found) as "${field}"`).join(", ")}`, [user.tenantId]);
  return names;
}

export type ApplicationRows = { applications: any[]; own: Map<string, Record<string, unknown>>; ownTypes: Map<string, ReportValueType>; partial: boolean };
export const NO_APPLICATIONS: ApplicationRows = { applications: [], own: new Map(), ownTypes: new Map(), partial: false };

/** The newest applications, up to `most`, with only what the report uses. `narrow`: the dashboard's dates, owner and team. */
export async function readApplicationRows(user: User, used: { fields: string[]; own: string[] }, narrow: { sql: string; values: unknown[] } | null, most: number, tx: Queryable): Promise<ApplicationRows> {
  const wanted = [...new Set(["ownerId", "createdAt", ...used.fields])].filter((field): field is keyof typeof FIELDS => Object.hasOwn(FIELDS, field));
  const scoped = await scopedRecordsSql(user, "application", NO_REPORT_FILTERS, ['a.id, a."leadId", a."opportunityId"', ...(wanted.includes("opportunityTitle") ? [`(select o."opportunityTypeId" from "Opportunity" o where o.id = a."opportunityId" and o."tenantId" = a."tenantId") as "opportunityTypeId"`] : []), ...wanted.map((field) => `${FIELDS[field]} as "${field}"`)].join(", "));
  const values = [...scoped.values];
  const more = narrow ? ` and ${narrow.sql.replace(/\$(\d+)/g, (_, index) => `$${Number(index) + scoped.values.length}`)}` : "";
  values.push(...(narrow?.values ?? []), most + 1);
  const found = await query<any>(`${scoped.sql}${more} order by a."createdAt" desc, a.id desc limit $${values.length}`, values, tx);
  let applications = found.slice(0, most);
  // As in the list: a lead or opportunity this person can't open isn't named, nor are those names where they are hidden.
  if (wanted.includes("applicantName") || wanted.includes("opportunityTitle")) {
    const open = await closeLinkedColumns(user, applications, { lead: ["applicantName"], opportunity: ["opportunityTitle"] });
    applications = maskLinkedColumns(user, open as any[], { lead: { applicantName: "name" }, opportunity: { opportunityTitle: "title" }, opportunityType: "opportunityTypeId" });
  }
  const own = new Map<string, Record<string, unknown>>(), ownTypes = new Map<string, ReportValueType>();
  const fields = new Map((used.own.length ? await definitions(user.tenantId, used.own, tx) : []).filter((field) => mayUse(user, field)).map((field) => [field.id, field]));
  if (fields.size && applications.length) {
    for (const field of fields.values()) ownTypes.set(field.id, valueType(field.type));
    const rows = await query<any>(`select "recordId", "fieldDefinitionId", "valueString", "valueNumber"::float8 as "valueNumber", "valueBoolean", "valueDate", "valueJson" from "CustomFieldValue"
      where "tenantId" = $1 and "fieldDefinitionId" = any($2::text[]) and "recordId" = any($3::text[])`, [user.tenantId, [...fields.keys()], applications.map((row) => row.id)], tx);
    const noNumbers = isFieldHidden(user, "leads", "phone");
    for (const row of rows) {
      const several = hideContactsInValue(user, row.valueJson);
      const value = row.valueString !== null ? hideContactsInText(user, row.valueString) : row.valueNumber !== null ? (noNumbers && Math.abs(row.valueNumber) >= 1_000_000_000 ? null : row.valueNumber)
        : row.valueDate ?? row.valueBoolean ?? (Array.isArray(several) ? several.join(", ") : several);
      const record = own.get(row.recordId) ?? {};
      record[row.fieldDefinitionId] = value ?? null;
      own.set(row.recordId, record);
    }
  }
  return { applications, own, ownTypes, partial: found.length > most };
}
