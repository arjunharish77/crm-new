import { query } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { canUseApplications } from "@/lib/application-access";
import { formatReportValue } from "@/lib/report-format";
import { hideContactsInText, isFieldHidden, HIDDEN_NAME } from "@/lib/server/record-privacy";
import { applyTaskScopeClause } from "@/lib/server/record-scope";
import { contactLeadNames, openRecordIds } from "@/lib/server/open-links";
import { NO_REPORT_FILTERS, scopedRecordsSql, type ReportRecordKind } from "@/lib/server/report-scope";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { countedRowsSql, type CountedRow } from "@/lib/server/targets/counting";
import { TargetError } from "@/lib/server/targets/errors";
import { definitionsByTarget } from "@/lib/server/targets/progress";
import { targetPeople } from "@/lib/server/targets/people";
import { periodEnd, targetUnit, type TargetDefinition, type TargetPeriodType, type TargetUnit } from "@/lib/targets";

// The records behind a number. The number counts everything; the list shows the records its reader can open and
// says how many it leaves out.

type Viewer = { id: string; tenantId: string | null } & Record<string, any>;
export type TargetRecord = { type: string; id: string; name: string; detail: string | null; at: string; value: number | null; href: string | null };
export type TargetRecords = { records: TargetRecord[]; total: number; value: number; unit: TargetUnit; notShown: number; cut: boolean };
const LISTED = 200;

const KINDS: Record<string, ReportRecordKind> = { LEAD: "lead", OPPORTUNITY: "opportunity", ACTIVITY: "activity", TASK: "task", CASE: "case" };
const COLUMNS: Record<ReportRecordKind, string> = {
  lead: `id::text as id, name, status as detail`,
  opportunity: `id::text as id, title as name, "opportunityTypeId" as type_id, (select l.name from "Lead" l where l.id = "Opportunity"."leadId" and l."tenantId" = "Opportunity"."tenantId") as detail, "leadId" as lead_id`,
  activity: `id::text as id, coalesce((select t.name from "ActivityType" t where t.id = "Activity"."typeId"), 'Activity') as name, "leadId" as lead_id, "opportunityId" as opportunity_id`,
  task: `id::text as id, title as name, "leadId" as lead_id, "opportunityId" as opportunity_id`,
  case: `id::text as id, '#' || "caseNumber" || ' ' || subject as name`,
};

/** The ones this person can open, by "TYPE:id". */
async function openRecords(user: Viewer, rows: CountedRow[]): Promise<Map<string, Omit<TargetRecord, "at" | "value"> & { hidesAmount?: boolean }>> {
  const found = new Map<string, Omit<TargetRecord, "at" | "value"> & { hidesAmount?: boolean }>();
  const idsOf = (type: string) => [...new Set(rows.filter((row) => row.record_type === type).map((row) => row.record_id))];
  const nameHidden = isFieldHidden(user as any, "leads", "name");
  const leadName = (name: string | null | undefined) => (nameHidden ? HIDDEN_NAME : hideContactsInText(user as any, name ?? "Lead without a name"));

  for (const [type, kind] of Object.entries(KINDS)) {
    const ids = idsOf(type);
    if (!ids.length) continue;
    const scoped = await scopedRecordsSql(user as any, kind, NO_REPORT_FILTERS, COLUMNS[kind]);
    const list = await query<any>(`select * from (${scoped.sql}) r where r.id = any($${scoped.values.length + 1}::text[])`, [...scoped.values, ids]);
    for (const row of list) {
      const titleHidden = kind === "opportunity" && isFieldHidden(user as any, "opportunities", "title", row.type_id);
      const href = kind === "lead" ? `/dashboard/leads/${row.id}` : kind === "opportunity" ? `/dashboard/opportunities/${row.id}` : kind === "case" ? `/dashboard/cases/${row.id}` : kind === "task" ? `/dashboard/tasks?taskId=${row.id}` : null;
      found.set(`${type}:${row.id}`, {
        type, id: row.id, href,
        name: kind === "lead" ? leadName(row.name) : titleHidden ? HIDDEN_NAME : hideContactsInText(user as any, row.name ?? "No title"),
        detail: kind === "opportunity" && row.lead_id ? leadName(row.detail) : null,
        hidesAmount: kind === "opportunity" && isFieldHidden(user as any, "opportunities", "amount", row.type_id),
      });
    }
  }

  // A call or a disposition belongs to the person whose number this is; whom it was with only for who can open the lead or an opportunity of it.
  for (const [type, table] of [["CALL", "TelephonyCallLog"], ["DISPOSITION", "CallDisposition"]] as const) {
    const ids = idsOf(type);
    if (!ids.length) continue;
    const list = await query<any>(
      `select c.id::text as id, c."leadId"::text as lead_id, l.name as lead, ${type === "CALL" ? `c.direction as detail` : `(select o.name from "DispositionOutcome" o where o.id = c."dispositionOutcomeId") as detail`}
         from "${table}" c left join "Lead" l on l.id = c."leadId"::text and l."tenantId" = c."tenantId" where c."tenantId" = $1 and c.id::text = any($2::text[])`, [user.tenantId, ids]);
    const [leads, names] = await Promise.all([openRecordIds(user as any, "LEAD", list.map((row) => row.lead_id)), contactLeadNames(user as any, list.map((row) => row.lead_id))]);
    for (const row of list) {
      const open = row.lead_id && leads.has(row.lead_id);
      found.set(`${type}:${row.id}`, {
        type, id: row.id, href: open ? `/dashboard/leads/${row.lead_id}?tab=activity` : null, name: open ? leadName(row.lead) : row.lead_id ? names.get(row.lead_id) ?? "A lead you can't open" : "No lead",
        detail: type === "CALL" ? (String(row.detail ?? "").toUpperCase() === "INBOUND" ? "Incoming call" : "Outgoing call") : row.detail ?? null,
      });
    }
  }

  const applications = idsOf("APPLICATION");
  if (applications.length && (user.isTenantAdmin || user.isPlatformAdmin || canUseApplications({ tenantId: user.tenantId, role: user.role } as any, "read"))) {
    const values: unknown[] = [user.tenantId, applications];
    const clauses = ['a."tenantId" = $1', "a.id = any($2::text[])"];
    if (!user.isTenantAdmin && !user.isPlatformAdmin) applyTaskScopeClause(clauses, values, user as any, 1, "a");
    const list = await query<any>(`select a.id, a."applicationNumber" as number, p.name as program from "Application" a left join "Program" p on p.id = a."programId" and p."tenantId" = a."tenantId" where ${clauses.join(" and ")}`, values);
    for (const row of list) found.set(`APPLICATION:${row.id}`, { type: "APPLICATION", id: row.id, name: row.number, detail: row.program ?? null, href: `/dashboard/applications/${row.id}` });
  }
  return found;
}

async function read(user: Viewer, definition: TargetDefinition, from: string, to: string, timeZone: string, who: { kind: "PERSON" | "TEAM"; id: string } | null): Promise<TargetRecords & { byPerson: Array<{ id: string; value: number }> }> {
  const tenantId = user.tenantId!;
  const source = await countedRowsSql(tenantId, definition, from, to, timeZone);
  const values = who ? [...source.values, who.id] : source.values;
  const where = who ? ` where ${who.kind === "PERSON" ? "person_id" : "team_id"} = $${values.length}` : "";
  let found: { rows: CountedRow[]; total: number; value: number; byPerson: Array<{ id: string; value: number }> };
  try {
    found = await withTransaction({ id: user.id, tenantId }, async (tx) => {
      await tx.query("set transaction read only");
      await tx.query("set local statement_timeout = '15s'");
      const [sum] = (await tx.query<any>(`select count(*)::int as total, coalesce(sum(value), 0)::float8 as value from (${source.sql}) counted${where}`, values as any[])).rows;
      const rows = (await tx.query<CountedRow>(`select record_type, record_id, at, value::float8 as value, person_id, team_id from (${source.sql}) counted${where} order by at desc, record_id limit ${LISTED}`, values as any[])).rows;
      const byPerson = who ? [] : (await tx.query<{ id: string; value: number }>(`select person_id as id, sum(value)::float8 as value from (${source.sql}) counted where person_id is not null group by 1 order by 2 desc limit 100`, source.values as any[])).rows;
      return { rows, total: sum.total, value: Math.round(sum.value * 100) / 100, byPerson };
    });
  } catch (error) {
    if ((error as { code?: string })?.code === "57014") throw new TargetError("This took too long to count. Add a condition that narrows it, and try again.", "definition", 422);
    throw error;
  }
  const open = await openRecords(user, found.rows);
  const unit = targetUnit(definition);
  const records = found.rows.flatMap((row): TargetRecord[] => {
    const record = open.get(`${row.record_type}:${row.record_id}`);
    if (!record) return [];
    const { hidesAmount, ...shown } = record;
    return [{ ...shown, at: new Date(row.at).toISOString(), value: unit === "count" || hidesAmount ? null : row.value }];
  });
  return { records, total: found.total, value: found.value, unit, notShown: found.rows.length - records.length, cut: found.total > found.rows.length, byPerson: found.byPerson };
}

export async function targetRecords(user: Viewer, targetId: string, type: TargetPeriodType, start: string, who: { kind: "PERSON" | "TEAM"; id: string }): Promise<TargetRecords> {
  const timeZone = await getTenantTimeZone(user.tenantId);
  const definition = (await definitionsByTarget(user.tenantId!, timeZone))(targetId, start);
  if (!definition) throw new TargetError("This target isn't there any more.", null, 404);
  const { byPerson: _, ...records } = await read(user, definition, start, periodEnd(start, type), timeZone, who);
  return records;
}

export type TargetPreview = TargetRecords & { people: Array<{ name: string; value: number; text: string }>; others: number };
/** What a target would count between two days, before it is saved. For admins, who see every record. */
export async function previewTarget(user: Viewer, definition: TargetDefinition, from: string, to: string): Promise<TargetPreview> {
  const [timeZone, people] = await Promise.all([getTenantTimeZone(user.tenantId), targetPeople(user.tenantId!)]);
  const { byPerson, ...found } = await read(user, definition, from, to, timeZone, null);
  const names = new Map(people.map((person) => [person.id, person.name]));
  const valueType = found.unit === "money" ? "money" : found.unit === "minutes" ? "minutes" : found.unit === "count" ? "count" : "decimal";
  const listed = byPerson.filter((row) => names.has(row.id));
  return {
    ...found, records: found.records.slice(0, 10),
    people: listed.slice(0, 10).map((row) => ({ name: names.get(row.id)!, value: row.value, text: formatReportValue(row.value, valueType) })), others: Math.max(0, listed.length - 10),
  };
}
