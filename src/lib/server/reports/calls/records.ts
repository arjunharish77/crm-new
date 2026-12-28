import { query } from "@/lib/db/query";
import { CALL_LIST_SHOWS, type CallListName } from "@/lib/call-report-keys";
import { CLOSED_LEAD } from "@/lib/closed-links";
import type { ReportColumn } from "@/lib/report-presentation";
import type { ReportValueType } from "@/lib/report-format";
import { fieldPermissionMap, isLeadPhoneHiddenFor, stripCallNumberLines } from "@/lib/server/field-permissions";
import { contactLeadIds, contactLeadNames } from "@/lib/server/open-links";
import { hideContactsInText, hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";
import { CALL_RESULT_LABELS, callResult } from "@/lib/server/reports/calls/definitions";
import { LIST_SETS, listConditions } from "@/lib/server/reports/calls/facts";
import { CallSql, type CallEnv } from "@/lib/server/reports/calls/query";
import { outcomeNames } from "@/lib/server/reports/calls/reports";

const OWNER: ReportColumn = { key: "person", label: "Owner", type: "text" };

// The records behind a figure, a page at a time. The rows and the condition are the ones the figure
// was counted with (facts.ts). A person always sees their own calls and dispositions; the lead's
// name, number, notes and added fields appear only when they can open the lead, and follow the
// field rules of their role.

type Row = Record<string, any>;
export type CallRecordRow = { id: string; cells: Record<string, unknown>; types?: Record<string, ReportValueType>; href?: string; recording?: string };
export type CallRecords = { list: CallListName; show: string; page: number; pageSize: number; total: number; columns: ReportColumn[]; rows: CallRecordRow[] };

export const RECORDS_PAGE_SIZE = 25;

/** The chosen condition, or every record when the link asks for one this list doesn't have. */
export function listShow(list: CallListName, show: string | null | undefined): string {
  return show && Object.hasOwn(CALL_LIST_SHOWS[list].shows, show) ? show : "all";
}

export async function readRecords(env: CallEnv, list: CallListName, show: string, page: number, pageSize: number): Promise<CallRecords> {
  const { set, order, add } = LIST_SETS[list];
  const sql = new CallSql(env);
  await add(sql);
  const condition = (listConditions(env)[list] as Record<string, string>)[show];
  sql.add("picked", `select f.* from ${set} f where ${condition}`);
  const [result] = await sql.run<{ total: number; rows: Row[] }>(`
    select (select count(*)::int from picked) as total,
           coalesce((select jsonb_agg(to_jsonb(paged)) from (select f.* from picked f order by ${order} limit ${sql.bind(pageSize, "int")} offset ${sql.bind((page - 1) * pageSize, "int")}) paged), '[]'::jsonb) as rows`);
  const rows = result?.rows ?? [];
  const { columns, describe } = await describers[list](env, rows, await context(env, rows));
  return { list, show, page, pageSize, total: result?.total ?? 0, columns, rows: rows.map(describe) };
}

// ---------------------------------------------------------------------------------------------
// What a record shows
// ---------------------------------------------------------------------------------------------
type Context = Awaited<ReturnType<typeof context>>;

async function context(env: CallEnv, rows: Row[]) {
  const unique = (values: unknown[]) => [...new Set(values.filter((value): value is string => typeof value === "string" && value !== ""))];
  const leadIds = unique(rows.map((row) => row.lead));
  const openLeads = async () => {
    if (!leadIds.length) return [];
    const sql = new CallSql(env);
    await sql.addOpenLeads();
    return sql.run<{ id: string; name: string | null; status: string | null; label: string | null }>(`
      select lead.id, lead.name, lead.status, stage.label from open_leads lead
      left join "LeadStatusDefinition" stage on stage."tenantId" = ${sql.tenant} and stage.key = crm_lead_status_key(lead.status)
      where lead.id = any(${sql.bind(leadIds, "text[]")})`);
  };
  const [leads, reachable, names, users] = await Promise.all([
    openLeads(),
    contactLeadIds(env.user as any, leadIds),
    contactLeadNames(env.user as any, leadIds),
    query<any>(`select id, coalesce(nullif(btrim(name), ''), 'No name') as name from "User" where "tenantId" = $1 and id = any($2::text[])`, [env.tenantId, unique(rows.map((row) => row.person))]),
  ]);
  const fields = fieldPermissionMap(env.user as any, "leads");
  return {
    leads: new Map(leads.map((lead) => [lead.id, { ...lead, name: hideContactsInText(env.user as any, lead.name) }])),
    users: new Map(users.map((user) => [user.id as string, user.name as string])),
    // Whose number they may have: also through an opportunity of theirs, which has it as its own (27 Dec 2026).
    reachable,
    // The names of leads they can't open but have an opportunity of.
    names,
    phoneHidden: isLeadPhoneHiddenFor(env.user as any),
    nameHidden: fields.name === "hidden",
    statusHidden: fields.status === "hidden",
    ownerHidden: fields.ownerId === "hidden",
  };
}

const person = (ctx: Context, row: Row) => (row.person ? ctx.users.get(row.person) ?? "Former user" : "Nobody");
const opens = (ctx: Context, row: Row) => !!row.lead && ctx.leads.has(row.lead);
const leadHref = (ctx: Context, row: Row) => (opens(ctx, row) ? { href: `/dashboard/leads/${encodeURIComponent(row.lead)}` } : {});
function leadName(ctx: Context, row: Row): string | null {
  if (!row.lead) return null;
  const lead = ctx.leads.get(row.lead);
  return lead ? (ctx.nameHidden ? "Lead" : lead.name || "Unnamed lead") : ctx.names.get(row.lead) ?? CLOSED_LEAD;
}
// The other side's number, unless a field rule hides numbers or it is of a lead whose number they may not have.
const number = (ctx: Context, row: Row) => (ctx.phoneHidden || (row.lead && !ctx.reachable.has(row.lead)) ? null : (row.incoming ? row.fromNumber : row.toNumber) || null);

const TIME: ReportColumn = { key: "at", label: "Time", type: "datetime" };
const PERSON: ReportColumn = { key: "person", label: "Person", type: "text" };
const LEAD: ReportColumn = { key: "lead", label: "Lead", type: "text" };
const NUMBER: ReportColumn = { key: "number", label: "Number", type: "text" };

type Describer = (env: CallEnv, rows: Row[], ctx: Context) => Promise<{ columns: ReportColumn[]; describe: (row: Row) => CallRecordRow }>;

const describers: Record<CallListName, Describer> = {
  async calls(env, rows, ctx) {
    const [details, names] = await Promise.all([
      query<any>(
        `select call.id::text as id, (call."recordingUrl" is not null and (call."recordingExpiresAt" is null or call."recordingExpiresAt" > now())) as recorded, call."ringSeconds" as ring,
                (select array_agg(d."dispositionOutcomeId" order by d."createdAt") from "CallDisposition" d where d."tenantId" = $1 and d."callLogId" = call.id) as outcomes
         from "TelephonyCallLog" call where call."tenantId" = $1 and call.id = any($2::uuid[])`,
        [env.tenantId, rows.map((row) => row.id)],
      ),
      outcomeNames(env.tenantId),
    ]);
    const byId = new Map(details.map((detail) => [detail.id as string, detail]));
    // Only for phone systems that say how long a call rang.
    const rang = details.some((detail) => detail.ring !== null && detail.ring !== undefined);
    return {
      columns: [TIME, PERSON, LEAD, ...(ctx.phoneHidden ? [] : [NUMBER]), { key: "direction", label: "Direction", type: "text" }, { key: "result", label: "Result", type: "text" }, { key: "seconds", label: "Length", type: "seconds" }, ...(rang ? [{ key: "ring", label: "Ring time", type: "seconds" } as ReportColumn] : []), { key: "disposition", label: "Disposition", type: "text" }],
      describe: (row) => {
        const detail = byId.get(row.id);
        const outcomes: Array<string | null> = detail?.outcomes ?? [];
        return {
          id: row.id, ...leadHref(ctx, row), ...(detail?.recorded && row.connected ? { recording: row.id } : {}),
          cells: {
            at: row.at, person: person(ctx, row), lead: leadName(ctx, row), number: number(ctx, row), direction: row.incoming ? "Received" : "Made",
            result: CALL_RESULT_LABELS[callResult({ status: row.status, duration: row.seconds })], seconds: row.connected ? row.seconds : null, ...(rang ? { ring: detail?.ring ?? null } : {}),
            disposition: outcomes.length ? outcomes.map((id) => (id ? names.get(id) ?? "Removed outcome" : "No outcome chosen")).join(", ") : null,
          },
        };
      },
    };
  },

  async dispositions(env, rows, ctx) {
    const [details, names, fields] = await Promise.all([
      query<any>(`select id, notes, "nextAction", "fieldValues" from "CallDisposition" where "tenantId" = $1 and id = any($2::text[])`, [env.tenantId, rows.map((row) => row.id)]),
      outcomeNames(env.tenantId),
      query<any>(`select key, label, type, "targetEntity", "targetField" from "DispositionField" where "tenantId" = $1 order by "order", label`, [env.tenantId]),
    ]);
    const byId = new Map(details.map((detail) => [detail.id as string, detail]));
    const shown = fields.filter((field) => !field.targetEntity || !isFieldHidden(env.user as any, field.targetEntity === "OPPORTUNITY" ? "opportunities" : "leads", field.targetField));
    // Only the added fields that something on this page used.
    const added = shown.filter((field) => details.some((detail) => hasValue(detail.fieldValues?.[field.key])));
    return {
      columns: [
        TIME, PERSON, LEAD, { key: "outcome", label: "Outcome", type: "text" }, { key: "subOutcome", label: "Sub-outcome", type: "text" }, { key: "interest", label: "Interest", type: "code" }, { key: "notes", label: "Notes", type: "text" },
        { key: "nextAction", label: "Next action", type: "text" }, { key: "callbackAt", label: "Callback", type: "datetime" }, { key: "call", label: "Linked call", type: "yesno" },
        ...added.map((field): ReportColumn => ({ key: `field_${field.key}`, label: field.label, type: field.type === "DATE" ? "date" : field.type === "DATETIME" ? "datetime" : field.type === "BOOLEAN" ? "yesno" : "text" })),
      ],
      describe: (row) => {
        const open = !row.lead || opens(ctx, row);
        const detail = open ? byId.get(row.id) : null;
        const text = (value: string | null | undefined) => hideContactsInText(env.user as any, value);
        const notes = text(ctx.phoneHidden ? stripCallNumberLines(detail?.notes) : detail?.notes);
        return {
          id: row.id, ...leadHref(ctx, row),
          cells: {
            at: row.at, person: person(ctx, row), lead: leadName(ctx, row), outcome: row.outcome ? names.get(row.outcome) ?? "Removed outcome" : null, subOutcome: row.subOutcome ? names.get(row.subOutcome) ?? "Removed outcome" : null,
            interest: row.interest, notes: notes || null, nextAction: text(detail?.nextAction) ?? null, callbackAt: row.callbackAt, call: !!row.call,
            ...Object.fromEntries(added.map((field) => [`field_${field.key}`, hasValue(detail?.fieldValues?.[field.key]) ? hideContactsInValue(env.user as any, detail.fieldValues[field.key]) : null])),
          },
        };
      },
    };
  },

  async callbacks(env, _rows, ctx) {
    const names = await outcomeNames(env.tenantId);
    const states: Record<string, string> = { ON_TIME: "Done on time", LATE: "Done late", MISSED: "Missed", UPCOMING: "Still to come" };
    return {
      columns: [{ key: "callbackAt", label: "Promised for", type: "datetime" }, PERSON, LEAD, { key: "outcome", label: "Outcome", type: "text" }, { key: "state", label: "Result", type: "text" }, { key: "doneAt", label: "Done at", type: "datetime" }, { key: "at", label: "Set on", type: "datetime" }],
      describe: (row) => ({ id: row.id, ...leadHref(ctx, row), cells: { callbackAt: row.callbackAt, person: person(ctx, row), lead: leadName(ctx, row), outcome: row.outcome ? names.get(row.outcome) ?? "Removed outcome" : null, state: states[row.state], doneAt: row.doneAt, at: row.at } }),
    };
  },

  async coverage(env, _rows, ctx) {
    const age = (from: unknown) => (from ? Math.max(0, Math.floor((env.now.getTime() - new Date(String(from)).getTime()) / 86_400_000)) : null);
    return {
      columns: [LEAD, ...(ctx.ownerHidden ? [] : [OWNER]), ...(ctx.statusHidden ? [] : [{ key: "stage", label: "Stage", type: "text" } as ReportColumn]), { key: "age", label: "Since assigned", type: "days" }, { key: "attempts", label: "Calls made", type: "count" }, { key: "lastContact", label: "Last call or disposition", type: "datetime" }, { key: "callbackAt", label: "Latest callback", type: "datetime" }, { key: "limitDays", label: "Follow-up limit", type: "days" }],
      describe: (row) => ({ id: row.id, ...leadHref(ctx, row), cells: { lead: leadName(ctx, row), ...(ctx.ownerHidden ? {} : { person: person(ctx, row) }), stage: row.stage, age: age(row.assignedAt), attempts: row.attempts ?? 0, lastContact: row.lastContact, callbackAt: row.callbackAt, limitDays: row.limitDays } }),
    };
  },

  async attempts(_env, _rows, ctx) {
    const states: Record<string, string> = { REACHED: "Reached", GIVEN_UP: "Given up", TRYING: "Still trying" };
    return {
      columns: [LEAD, ...(ctx.ownerHidden ? [] : [OWNER]), { key: "attempts", label: "Calls made", type: "count" }, { key: "state", label: "Result", type: "text" }, { key: "at", label: "First call", type: "datetime" }, { key: "reachedAt", label: "Reached at", type: "datetime" }, { key: "lastContact", label: "Last call or disposition", type: "datetime" }],
      describe: (row) => ({ id: row.id, ...leadHref(ctx, row), cells: { lead: leadName(ctx, row), ...(ctx.ownerHidden ? {} : { person: person(ctx, row) }), attempts: row.attempts, state: states[row.state], at: row.at, reachedAt: row.reachedAt, lastContact: row.lastContact } }),
    };
  },

  async missed(_env, _rows, ctx) {
    const states: Record<string, string> = { CALLED_BACK: "Called back", GOT_THROUGH: "Rang again and got through", WAITING: "Still waiting" };
    return {
      columns: [TIME, { key: "person", label: "Rang for", type: "text" }, LEAD, ...(ctx.phoneHidden ? [] : [NUMBER]), { key: "state", label: "Result", type: "text" }, { key: "calledBackAt", label: "Called back at", type: "datetime" }, { key: "waited", label: "Time to call back", type: "minutes" }],
      describe: (row) => ({
        id: row.id, ...leadHref(ctx, row),
        cells: { at: row.at, person: person(ctx, row), lead: leadName(ctx, row), number: number(ctx, row), state: states[row.state], calledBackAt: row.calledBackAt, waited: row.state === "CALLED_BACK" ? (new Date(row.calledBackAt).getTime() - new Date(row.at).getTime()) / 60_000 : null },
      }),
    };
  },

  async results(env, _rows, ctx) {
    const names = await outcomeNames(env.tenantId);
    return {
      columns: [{ key: "outcome", label: "Outcome", type: "text" }, LEAD, PERSON, { key: "at", label: "Outcome given", type: "datetime" }, { key: "movedAt", label: "Moved forward", type: "datetime" }, { key: "wonAt", label: "Won", type: "datetime" }, { key: "lostAt", label: "Lost", type: "datetime" }],
      describe: (row) => ({ id: row.id, ...leadHref(ctx, row), cells: { outcome: names.get(row.outcome) ?? "Removed outcome", lead: leadName(ctx, row), person: person(ctx, row), at: row.at, movedAt: row.movedAt, wonAt: row.wonAt, lostAt: row.lostAt } }),
    };
  },
};

const hasValue = (value: unknown) => value !== null && value !== undefined && value !== "" && !(Array.isArray(value) && value.length === 0);
