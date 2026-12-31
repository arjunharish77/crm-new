import { CALL_SQL } from "@/lib/server/reports/calls/definitions";
import { startOfWorkspaceDay } from "@/lib/server/reports/period";
import { workspaceRecordsSql } from "@/lib/server/designed-reports/engine";
import { addDays, type ReadyDefinition, type TargetDefinition } from "@/lib/targets";

// What a target counts in a period, as one SELECT that gives a row for each record: its kind and id, when it
// counted, what it is worth, and whose it is. The totals and the list of records behind them read the same
// SELECT, so they can't disagree.
//
// Who owned a record at a moment comes from "RecordHistory" (migration 0216). A record nobody has touched since
// then has no rows, and its owner now is the owner then.

type Sql = { sql: string; values: unknown[] };
export type CountedRow = { record_type: string; record_id: string; at: Date; value: number; person_id: string | null; team_id: string | null };

/** A record that was added first and handed out a little later belongs to the first owner it got. */
const ownerAt = (tenant: string, kind: string, id: string, at: string, now: string) => `coalesce(
    (select h."ownerId" from "RecordHistory" h where h."tenantId" = ${tenant} and h."recordType" = '${kind}' and h."recordId" = ${id} and h.at <= ${at} order by h.at desc, h.id desc limit 1),
    (select coalesce(h."previousOwnerId", h."ownerId") from "RecordHistory" h where h."tenantId" = ${tenant} and h."recordType" = '${kind}' and h."recordId" = ${id} and h.at > ${at} and coalesce(h."previousOwnerId", h."ownerId") is not null order by h.at, h.id limit 1),
    ${now})`;

/** The person's team at a moment; no team is an answer too, so it is written as ''. */
export const teamAt = (tenant: string, person: string, at: string) => `nullif(coalesce(
    (select coalesce(h.state, '') from "RecordHistory" h where h."tenantId" = ${tenant} and h."recordType" = 'USER' and h."recordId" = ${person} and h.at <= ${at} order by h.at desc, h.id desc limit 1),
    (select coalesce(h."previousState", '') from "RecordHistory" h where h."tenantId" = ${tenant} and h."recordType" = 'USER' and h."recordId" = ${person} and h.at > ${at} order by h.at, h.id limit 1),
    (select coalesce(member."teamId"::text, '') from "User" member where member.id = ${person} and member."tenantId" = ${tenant})), '')`;

const TABLES = {
  LEAD: { table: '"Lead"', state: "status", live: ' and r."deletedAt" is null and r."mergedIntoId" is null' },
  OPPORTUNITY: { table: '"Opportunity"', state: '"stageId"', live: ' and r."deletedAt" is null and r."mergedIntoId" is null' },
  APPLICATION: { table: '"Application"', state: '"stageId"', live: "" },
} as const;
type Kind = keyof typeof TABLES;

function readySql(tenantId: string, definition: ReadyDefinition, from: Date, to: Date): Sql {
  const values: unknown[] = [tenantId, from, to];
  const bind = (value: unknown) => { values.push(value); return `$${values.length}`; };
  const credited = (kind: Kind, id: string, at: string, now: string) => (definition.credit === "NOW" ? now : ownerAt("$1", kind, id, at, now));

  /** Every record made in the period. */
  const made = (kind: Kind, extra = "") => `select '${kind}' as record_type, r.id::text as record_id, r."createdAt" as at, 1::numeric as value, ${credited(kind, "r.id", 'r."createdAt"', 'r."ownerId"')} as person_id
    from ${TABLES[kind].table} r where r."tenantId" = $1 and r."createdAt" >= $2 and r."createdAt" < $3${TABLES[kind].live}${extra}`;

  /**
   * Every record that reached one of the states in the period, once. `stay`: only while it is still there, and
   * then the last time it got there is the one that counts.
   */
  const reached = (kind: Kind, inSet: (state: string) => string, stay: boolean, value = "1", extra = "") => {
    const order = stay ? " desc" : "";
    return `select '${kind}' as record_type, e.record_id, e.at, e.value::numeric as value, ${credited(kind, "e.record_id", "e.at", "e.owner_now")} as person_id
    from (select distinct on (h."recordId") h."recordId" as record_id, h.at, ${value} as value, r."ownerId" as owner_now
      from "RecordHistory" h join ${TABLES[kind].table} r on r.id = h."recordId" and r."tenantId" = $1
      where h."tenantId" = $1 and h."recordType" = '${kind}' and h.at >= $2 and h.at < $3 and h.state is not null and ${inSet("h.state")}
        and (h."previousState" is null or not ${inSet('h."previousState"')})${stay ? ` and ${inSet(`r.${TABLES[kind].state}`)}` : ""}${TABLES[kind].live}${extra}
      order by h."recordId", h.at${order}, h.id${order}) e`;
  };

  const type = () => (definition.opportunityTypeId ? ` and r."opportunityTypeId" = ${bind(definition.opportunityTypeId)}` : "");
  const won = (state: string) => `(exists (select 1 from "StageDefinition" s where s.id = ${state} and s."tenantId" = $1 and s."isClosed" and s."isWon"))`;
  const enrolled = (state: string) => `(exists (select 1 from "ApplicationStage" s where s.id = ${state} and s."tenantId" = $1 and s."isWon"))`;
  const calls = (value: string, where: string) => `select 'CALL' as record_type, c.id::text as record_id, c."startedAt" as at, ${value}::numeric as value, c."agentId" as person_id
    from "TelephonyCallLog" c where c."tenantId" = $1 and c."startedAt" >= $2 and c."startedAt" < $3 and c."agentId" is not null and ${CALL_SQL.person} and ${where}`;

  switch (definition.metric) {
    case "LEADS_CREATED": return { sql: made("LEAD"), values };
    case "LEADS_MOVED": {
      const keys = bind(definition.statuses ?? []);
      return { sql: reached("LEAD", (state) => `(public.crm_lead_status_key(${state}) = any(${keys}::text[]))`, Boolean(definition.mustStay)), values };
    }
    case "LEADS_CONVERTED": return { sql: reached("LEAD", (state) => `(public.crm_lead_status_category($1, ${state}) = 'CONVERTED')`, true), values };
    case "OPPORTUNITIES_CREATED": return { sql: made("OPPORTUNITY", type()), values };
    case "OPPORTUNITIES_MOVED": {
      const stages = bind(definition.stageIds ?? []);
      return { sql: reached("OPPORTUNITY", (state) => `(${state} = any(${stages}::text[]))`, Boolean(definition.mustStay)), values };
    }
    case "OPPORTUNITIES_WON": return { sql: reached("OPPORTUNITY", won, true, "1", type()), values };
    case "WON_VALUE": return { sql: reached("OPPORTUNITY", won, true, "coalesce(r.amount, 0)", type()), values };
    case "CALLS_MADE": return { sql: calls("1", `not ${CALL_SQL.incoming}`), values };
    case "CALLS_CONNECTED": return { sql: calls("1", CALL_SQL.connected), values };
    case "TALK_TIME": return { sql: calls("(c.duration / 60.0)", CALL_SQL.connected), values };
    case "DISPOSITIONS": {
      const outcomes = definition.outcomeIds ? ` and d."dispositionOutcomeId" = any(${bind(definition.outcomeIds)}::text[])` : "";
      return {
        sql: `select 'DISPOSITION' as record_type, d.id::text as record_id, d."createdAt" as at, 1::numeric as value, d."createdBy" as person_id
        from "CallDisposition" d where d."tenantId" = $1 and d."createdAt" >= $2 and d."createdAt" < $3${outcomes}`, values,
      };
    }
    case "TASKS_COMPLETED": return {
      sql: `select 'TASK' as record_type, t.id::text as record_id, t."completedAt" as at, 1::numeric as value, coalesce(t."completedBy", t."ownerId") as person_id
        from "Task" t where t."tenantId" = $1 and t.status = 'COMPLETED' and t."completedAt" >= $2 and t."completedAt" < $3`, values,
    };
    case "APPLICATIONS_STARTED": return { sql: made("APPLICATION"), values };
    case "APPLICATIONS_ENROLLED": return { sql: reached("APPLICATION", enrolled, true), values };
    default: throw new Error("TARGET_METRIC_UNKNOWN");
  }
}

/** One row per record counted from `from` to `to`, workspace days, both included. Columns as in CountedRow. */
export async function countedRowsSql(tenantId: string, definition: TargetDefinition, from: string, to: string, timeZone: string, now = new Date()): Promise<Sql> {
  let base: Sql;
  if (definition.kind === "READY") base = readySql(tenantId, definition, startOfWorkspaceDay(from, timeZone), startOfWorkspaceDay(addDays(to, 1), timeZone));
  else {
    const found = await workspaceRecordsSql(tenantId, definition, from, to, timeZone, now);
    const values = [...found.values, tenantId];
    const history = definition.records === "lead" ? "LEAD" : definition.records === "opportunity" ? "OPPORTUNITY" : definition.records === "application" ? "APPLICATION" : null;
    // A lead or opportunity that came in by itself is written under a stand-in: no one's work (reports/activities.ts says the same).
    const people = definition.records === "activity" ? ` where not exists (select 1 from "Activity" a join "ActivityType" t on t.id = a."typeId" and t."tenantId" = a."tenantId" where a.id::text = f.id::text and a."tenantId" = $${values.length} and t."systemKey" in ('LEAD_CAPTURE', 'OPPORTUNITY_CAPTURE'))` : "";
    const person = history && definition.credit === "THEN" ? ownerAt(`$${values.length}`, history, "f.id", "f.at", "f.owner_id") : "f.owner_id";
    base = { sql: `select '${definition.records.toUpperCase()}' as record_type, f.id as record_id, f.at, f.value, ${person} as person_id from (${found.sql}) f${people}`, values };
  }
  const values = [...base.values, tenantId];
  return { sql: `select q.*, ${teamAt(`$${values.length}`, "q.person_id", "q.at")} as team_id from (${base.sql}) q`, values };
}
