import { query } from "@/lib/db/query";
import { followUpStages, OTHER_STAGE_FOLLOW_UP_DAYS, type CallReportSettings, type FollowUpStage } from "@/lib/call-report-settings";
import { callReportDefinition, type CallReportKey } from "@/lib/call-report-keys";
import { listLeadStatusesForTenant } from "@/lib/repositories/lead-statuses-postgres";
import { getCallReportSettings } from "@/lib/server/call-report-settings";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { recordAccessLevel } from "@/lib/server/record-scope";
import { NO_REPORT_FILTERS, parseReportFilters, scopedRecordsSql, type ReportFilters } from "@/lib/server/report-scope";
import { CALL_SQL, followUpCutoff, type FollowUpDays } from "@/lib/server/reports/calls/definitions";
import { loadWorkingHoursByUser } from "@/lib/server/reports/first-response";
import { visiblePeople } from "@/lib/server/reports/people";
import { workspaceDay } from "@/lib/server/reports/period";

// The one place that says which calls, dispositions, callbacks and leads a report counts, for whom.
// Each `add…` function adds a named row set to a query; a report counts the rows and its
// drill-down lists the same rows with the same condition, so a number and its list can't differ.
//
// Whose: calls belong to the person who made or took them, dispositions to the person who logged
// them, leads to their owner. A viewer counts their own, and a manager their team's and everyone's
// below them (reports/people.ts). A call or disposition with nobody on it counts for those who can
// open its lead. Voice bot calls are never in these rows.
//
// Calls and dispositions are separate records and are never added together.

export type ReportUser = {
  id: string;
  tenantId: string | null;
  teamId?: string | null;
  role?: any;
  permissionTemplates?: any[] | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  hasReports?: boolean | null;
  recordScopeActorId?: string | null;
};

export type CallReportFilters = ReportFilters & {
  direction: "INBOUND" | "OUTBOUND" | null;
  outcomeId: string | null;
  source: string | null; // "" is a lead without a source
  typeId: string | null;
  hour: number | null; // 0–23, workspace time (drill-down of CP4)
  weekday: number | null; // 0 Sunday – 6 Saturday
  attempts: number | null; // drill-down of CP9; 6 is "6 or more"
};

export const NO_CALL_FILTERS: CallReportFilters = { ...NO_REPORT_FILTERS, direction: null, outcomeId: null, source: null, typeId: null, hour: null, weekday: null, attempts: null };
export const NO_SOURCE = "__none";

const wholeIn = (value: string | null, min: number, max: number) => (value !== null && /^\d{1,2}$/.test(value) && Number(value) >= min && Number(value) <= max ? Number(value) : null);

export function parseCallReportFilters(params: URLSearchParams, userId: string): CallReportFilters {
  const direction = params.get("direction")?.toUpperCase();
  const id = (name: string) => { const value = params.get(name)?.trim() ?? ""; return /^[A-Za-z0-9_-]{1,80}$/.test(value) ? value : null; };
  const source = params.get("source")?.trim().slice(0, 200) ?? "";
  return {
    ...parseReportFilters(params, userId),
    direction: direction === "INBOUND" || direction === "OUTBOUND" ? direction : null,
    outcomeId: id("outcome"),
    source: source === NO_SOURCE ? "" : source || null,
    typeId: id("type"),
    hour: wholeIn(params.get("hour"), 0, 23),
    weekday: wholeIn(params.get("weekday"), 0, 6),
    attempts: wholeIn(params.get("attempts"), 1, 6),
  };
}

export type CallEnv = {
  user: ReportUser;
  tenantId: string;
  filters: CallReportFilters;
  /** Filters someone set that this report can't use; they are dropped, and the page says so. */
  ignored: string[];
  timeZone: string;
  now: Date;
  today: string;
  settings: CallReportSettings;
  stages: FollowUpStage[];
  /** Whose work the viewer may count; null is everyone's. */
  people: string[] | null;
  /** Sees other people's figures, so also the team average. */
  manager: boolean;
  sourceHidden: boolean;
};

export async function loadCallEnv(user: ReportUser, key: CallReportKey | null, filters: CallReportFilters, now = new Date()): Promise<CallEnv> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  const [timeZone, settings, people, statuses] = await Promise.all([
    getTenantTimeZone(user.tenantId),
    getCallReportSettings(user.tenantId),
    visiblePeople(user as any),
    listLeadStatusesForTenant({ id: user.id, tenantId: user.tenantId }, { includeInactive: true }),
  ]);
  const sourceHidden = fieldPermissionMap(user as any, "leads").source === "hidden";
  const used: CallReportFilters = { ...filters };
  const ignored: string[] = [];
  if (key) {
    const definition = callReportDefinition(key);
    const drop = (name: string, ...fields: Array<keyof CallReportFilters>) => {
      if (fields.some((field) => used[field] !== null)) ignored.push(name);
      for (const field of fields) (used as Record<string, unknown>)[field] = null;
    };
    if (!definition.dates) drop("dates", "from", "to");
    if (!definition.filters.includes("direction")) drop("direction", "direction");
    if (!definition.filters.includes("outcome")) drop("outcome", "outcomeId");
    if (!definition.filters.includes("source") || sourceHidden) drop("source", "source");
    if (!definition.filters.includes("type")) drop("opportunity type", "typeId");
  }
  return {
    user, tenantId: user.tenantId, filters: used, ignored, timeZone, now, today: workspaceDay(now, timeZone), settings,
    stages: followUpStages(settings, statuses),
    people: people ? [...people] : null,
    manager: recordAccessLevel(user as any) !== "OWN" || !!user.hasReports,
    sourceHidden,
  };
}

type FollowUpLimits = {
  basis: FollowUpDays;
  /** People whose team has its own days, with the number of their schedule; everyone else is on 0. */
  people: string[];
  schedules: number[];
  cutoffs: Array<{ schedule: number; days: number; before: string }>;
};
const followUpLimits = new WeakMap<CallEnv, Promise<FollowUpLimits>>();

/** Whose working days each lead's limit counts in, read once for a report. */
export function loadFollowUpLimits(env: CallEnv): Promise<FollowUpLimits> {
  let limits = followUpLimits.get(env);
  if (!limits) followUpLimits.set(env, (limits = readFollowUpLimits(env)));
  return limits;
}
async function readFollowUpLimits(env: CallEnv): Promise<FollowUpLimits> {
  const members = await query<{ id: string; teamId: string }>(`select id, "teamId"::text as "teamId" from "User" where "tenantId" = $1 and "teamId" is not null`, [env.tenantId]);
  const hours = await loadWorkingHoursByUser(env.tenantId, members);
  const sets = [hours.workspace?.days ?? []];
  const numbers = new Map([[sets[0].join(), 0]]);
  const own = [...hours].map(([id, { days }]) => {
    const key = days.join();
    if (!numbers.has(key)) numbers.set(key, sets.push(days) - 1);
    return [id, numbers.get(key)!] as const;
  });
  const limits = [...new Set([...env.stages.map((stage) => stage.days), OTHER_STAGE_FOLLOW_UP_DAYS])];
  const daysOff = (days: number[]) => days.length > 0 && days.length < 7;
  return {
    basis: daysOff(sets[0]) ? "WORKING_DAYS" : sets.some(daysOff) ? "MIXED" : "EVERY_DAY",
    people: own.map(([id]) => id),
    schedules: own.map(([, schedule]) => schedule),
    cutoffs: sets.flatMap((days, schedule) => limits.map((limit) => ({ schedule, days: limit, before: followUpCutoff(env.today, limit, days) }))),
  };
}

/** A query being built: bound values and the named row sets it needs, each added once. */
export class CallSql {
  readonly values: unknown[] = [];
  private readonly sets: string[] = [];
  private readonly names = new Set<string>();
  private readonly shared = new Map<string, string>();

  constructor(readonly env: CallEnv) {}

  bind(value: unknown, type: string) {
    this.values.push(value);
    return `$${this.values.length}::${type}`;
  }
  // Bound on first use only: a value nobody refers to is an error in PostgreSQL.
  private once(name: string, value: unknown, type: string) {
    let bound = this.shared.get(name);
    if (!bound) this.shared.set(name, (bound = this.bind(value, type)));
    return bound;
  }
  get tenant() { return this.once("tenant", this.env.tenantId, "text"); }
  get zone() { return this.once("zone", this.env.timeZone, "text"); }
  get now() { return this.once("now", this.env.now.toISOString(), "timestamptz"); }
  get today() { return this.once("today", this.env.today, "date"); }
  get people() { return this.once("people", this.env.people, "text[]"); }

  has(name: string) { return this.names.has(name); }
  /** `whole`: worked out before anything is picked from it, so a list's condition can't undo its full joins. */
  add(name: string, sql: string, options: { whole?: boolean } = {}) {
    if (this.names.has(name)) return;
    this.names.add(name);
    this.sets.push(`${name} as ${options.whole ? "materialized " : ""}(${sql})`);
  }
  run<T extends Record<string, any>>(select: string) {
    return query<T>(this.sets.length ? `with ${this.sets.join(",\n")}\n${select}` : select, this.values);
  }

  day(column: string) { return `(${column} at time zone ${this.zone})::date`; }

  dates(column: string) {
    const { from, to } = this.env.filters;
    return [
      ...(from ? [`${column} >= (${this.bind(from, "date")}::timestamp at time zone ${this.zone})`] : []),
      ...(to ? [`${column} < ((${this.bind(to, "date")} + 1)::timestamp at time zone ${this.zone})`] : []),
    ];
  }

  /** The person and team filters on a person column. */
  person(column: string) {
    const { ownerIds, teamId } = this.env.filters;
    return [
      ...(ownerIds ? [`${column} = any(${this.once("owners", ownerIds, "text[]")})`] : []),
      ...(teamId ? [`${column} in (select id from "User" where "tenantId" = ${this.tenant} and "teamId"::text = ${this.once("team", teamId, "text")})`] : []),
    ];
  }

  /** The leads this viewer can open. */
  async addOpenLeads() {
    if (this.has("open_leads")) return;
    const leads = await scopedRecordsSql(this.env.user as any, "lead", NO_REPORT_FILTERS, `id, name, status, source, "ownerId", "createdAt"`, { startIndex: this.values.length });
    this.values.push(...leads.values);
    this.add("open_leads", leads.sql);
  }
  async addOpenDeals() {
    if (this.has("open_deals")) return;
    const deals = await scopedRecordsSql(this.env.user as any, "opportunity", NO_REPORT_FILTERS, `id, "leadId", "ownerId", "opportunityTypeId", "stageId", "closedAt"`, { startIndex: this.values.length });
    this.values.push(...deals.values);
    this.add("open_deals", deals.sql);
  }

  // Calls and dispositions: the viewer's people, or nobody's on a record the viewer can open.
  private async access(column: string, lead: string, deal: string) {
    if (!this.env.people) return [];
    await this.addOpenLeads();
    await this.addOpenDeals();
    return [`(${column} = any(${this.people}) or (${column} is null and (${lead} in (select id from open_leads) or ${deal} in (select id from open_deals))))`];
  }

  // Source and opportunity type of a row's lead. The type is the row's own opportunity's, else that
  // of the lead's newest opportunity.
  private addLeadTypes() {
    this.add("lead_types", `select distinct on ("leadId") "leadId" as lead, "opportunityTypeId" as type from "Opportunity" where "tenantId" = ${this.tenant} and "mergedIntoId" is null order by "leadId", "createdAt" desc`);
  }
  private narrowed(name: string, base: string, options: { hasOpportunity: boolean; type?: boolean; where?: string[] }) {
    const { source, typeId } = this.env.filters;
    const conditions = [...(options.where ?? [])];
    let joins = "";
    let type = "";
    if (typeId || options.type) {
      this.addLeadTypes();
      const value = options.hasOpportunity ? `coalesce(own."opportunityTypeId", lead_types.type)` : "lead_types.type";
      if (options.hasOpportunity) joins += ` left join "Opportunity" own on own.id = base.opportunity and own."tenantId" = ${this.tenant}`;
      joins += " left join lead_types on lead_types.lead = base.lead";
      type = `, ${value} as type`;
      if (typeId) conditions.push(`${value} = ${this.once("type", typeId, "text")}`);
    }
    if (source !== null) conditions.push(`base.lead in (select id from "Lead" where "tenantId" = ${this.tenant} and lower(coalesce(btrim(source), '')) = lower(${this.once("source", source, "text")}))`);
    this.add(name, `select base.*${type} from ${base} base${joins}${conditions.length ? ` where ${conditions.join(" and ")}` : ""}`);
  }

  /** `calls`: people's calls in the period (or, with bots, the voice bots' own). */
  async addCalls(options: { name?: string; where?: string[]; bots?: boolean } = {}) {
    const name = options.name ?? "calls";
    if (this.has(name)) return;
    const { filters } = this.env;
    const lead = `coalesce(c."leadId"::text, o."leadId")`;
    const where = [
      `c."tenantId" = ${this.tenant}`, options.bots ? CALL_SQL.bot : CALL_SQL.person, ...this.dates(`c."startedAt"`), ...this.person(`c."agentId"`),
      ...(await this.access(`c."agentId"`, lead, `c."opportunityId"::text`)),
      ...(filters.direction ? [`${filters.direction === "INBOUND" ? "" : "not "}${CALL_SQL.incoming}`] : []),
      ...(filters.outcomeId ? [`exists (select 1 from "CallDisposition" cd left join "DispositionOutcome" x on x.id = cd."dispositionOutcomeId" where cd."tenantId" = c."tenantId" and cd."callLogId" = c.id and ${this.outcome("cd", "x")})`] : []),
      ...(filters.hour !== null ? [`extract(hour from c."startedAt" at time zone ${this.zone}) = ${this.bind(filters.hour, "int")}`] : []),
      ...(filters.weekday !== null ? [`extract(dow from c."startedAt" at time zone ${this.zone}) = ${this.bind(filters.weekday, "int")}`] : []),
      ...(options.where ?? []),
    ];
    this.add(`${name}_all`, `
      select c.id::text as id, lower(c.status) as status, coalesce(c.duration, 0) as seconds, c."startedAt" as at,
             greatest(coalesce(c."endedAt", c."startedAt"), c."startedAt" + make_interval(secs => coalesce(c.duration, 0))) as ended,
             c."agentId" as person, ${lead} as lead, c."opportunityId"::text as opportunity, c.provider, c."fromNumber", c."toNumber",
             ${CALL_SQL.incoming} as incoming, ${CALL_SQL.finished} as finished, ${CALL_SQL.connected} as connected, ${CALL_SQL.unanswered} as unanswered,
             ${this.day(`c."startedAt"`)} as day,
             exists (select 1 from "CallDisposition" cd where cd."tenantId" = ${this.tenant} and cd."callLogId" = c.id) as disposed
      from "TelephonyCallLog" c
      left join "Opportunity" o on o.id = c."opportunityId"::text and o."tenantId" = c."tenantId"
      where ${where.join(" and ")}`);
    this.narrowed(name, `${name}_all`, { hasOpportunity: true });
  }

  private outcome(disposition: string, outcome: string) {
    const id = this.once("outcome", this.env.filters.outcomeId, "text");
    return `(${disposition}."dispositionOutcomeId" = ${id} or ${outcome}."parentOutcomeId" = ${id})`;
  }

  /** `dispositions`: logged in the period, or (due) with a callback promised for it. */
  async addDispositions(options: { due?: boolean; type?: boolean } = {}) {
    const name = options.due ? "due" : "dispositions";
    if (this.has(name)) return;
    const lead = `coalesce(d."leadId", o."leadId")`;
    const where = [
      `d."tenantId" = ${this.tenant}`, ...this.dates(options.due ? `d."callbackAt"` : `d."createdAt"`), ...this.person(`d."createdBy"`),
      ...(options.due ? [`d."callbackAt" is not null`] : []),
      ...(await this.access(`d."createdBy"`, lead, `d."opportunityId"`)),
      ...(this.env.filters.outcomeId ? [this.outcome("d", "x")] : []),
    ];
    this.add(`${name}_all`, `
      select ${this.dispositionColumns(lead)}, ${this.day(options.due ? `d."callbackAt"` : `d."createdAt"`)} as day
      from "CallDisposition" d
      left join "Opportunity" o on o.id = d."opportunityId" and o."tenantId" = d."tenantId"
      left join "DispositionOutcome" x on x.id = d."dispositionOutcomeId" and x."tenantId" = d."tenantId"
      where ${where.join(" and ")}`);
    this.narrowed(name, `${name}_all`, { hasOpportunity: true, type: options.type });
  }

  private dispositionColumns(lead: string) {
    return `d.id, d."createdAt" as at, d."createdBy" as person, ${lead} as lead, d."opportunityId" as opportunity, d."callLogId"::text as call,
      coalesce(x."parentOutcomeId", x.id) as outcome, case when x."parentOutcomeId" is not null then x.id end as "subOutcome",
      d."interestLevel" as interest, nullif(btrim(d."reasonLost"), '') as "lostReason", d."callbackAt", d."taskId"`;
  }

  // Everyone's calls and dispositions, whoever is asking: whether a lead was called, or a promise
  // kept, is a fact about the lead. Only what is counted from them reaches the viewer.
  // PostgreSQL knows nothing yet about the rows of a workspace that has just imported a lot. It then
  // takes every set for one row and compares everything with everything: minutes for 50,000 leads. A full
  // join can only be hashed or merged; the `coalesce` in each `where` drops the rows only the other
  // side has, in a way PostgreSQL doesn't turn back into a left join (27 Dec 2026).
  private get deals() { return `(select id, "leadId" from "Opportunity" where "tenantId" = ${this.tenant})`; }
  private addPersonCalls() {
    this.add("person_calls", `
      select c.id::text as id, coalesce(c."leadId"::text, o."leadId") as lead, c."startedAt" as at, ${CALL_SQL.incoming} as incoming, ${CALL_SQL.connected} as connected,
             case when ${CALL_SQL.incoming} then c."fromNumber" else c."toNumber" end as number
      from (select c.* from "TelephonyCallLog" c where c."tenantId" = ${this.tenant} and ${CALL_SQL.person}) c
      full join ${this.deals} o on o.id = c."opportunityId"::text
      where coalesce(c.id::text, '') <> ''`);
  }
  // Someone tried to reach the lead or spoke to them. A missed incoming call is neither.
  private addContacts() {
    this.addPersonCalls();
    this.add("contacts", `
      select lead, at, false as noted from person_calls where lead is not null and (connected or not incoming)
      union all
      select coalesce(d."leadId", o."leadId"), d."createdAt", true
      from (select * from "CallDisposition" where "tenantId" = ${this.tenant}) d full join ${this.deals} o on o.id = d."opportunityId"
      where coalesce(d.id, '') <> ''`);
  }

  // A promised callback is kept by the first call to the lead on or after the promised day, by the
  // next disposition (which says what happens next, so it replaces the promise even when it comes
  // early), or by its task being completed.
  private callbacksFrom(source: string) {
    this.addContacts();
    const grace = `interval '${Math.trunc(this.env.settings.callbackMinutes)} minutes'`; // a validated whole number
    return `
      select due.*, done.at as "doneAt",
             case when done.at <= due."callbackAt" + ${grace} then 'ON_TIME' when done.at is not null then 'LATE'
                  when ${this.now} > due."callbackAt" + ${grace} then 'MISSED' else 'UPCOMING' end as state
      from ${source} due
      full join (
        select due.id, least(min(task."completedAt"), min(contacts.at) filter (where contacts.at > due.at and (contacts.noted or contacts.at >= (${this.day(`due."callbackAt"`)}::timestamp at time zone ${this.zone})))) as at
        from ${source} due
        full join (select id, "completedAt" from "Task" where "tenantId" = ${this.tenant}) task on task.id = due."taskId"
        full join contacts on contacts.lead = due.lead
        where coalesce(due.id, '') <> '' group by due.id
      ) done on done.id = due.id
      where coalesce(due.id, '') <> ''`;
  }

  /** `callbacks`: promised for the period, with whether and when they were kept. */
  async addCallbacks() {
    await this.addDispositions({ due: true });
    this.add("callbacks", this.callbacksFrom("due"));
  }

  // Leads the viewer can open and whose owner's figures they may see, with their stage and its limit.
  async addLeads() {
    await this.addOpenLeads();
    const { stages, people } = this.env;
    const limits = await loadFollowUpLimits(this.env);
    const days = `coalesce(stage_limit.days, ${OTHER_STAGE_FOLLOW_UP_DAYS})`;
    const conditions = [...(people ? [`lead."ownerId" = any(${this.people})`] : []), ...this.person(`lead."ownerId"`)];
    this.add("led_all", `
      select lead.id, lead.id as lead, lead."ownerId" as person, lead."createdAt", lead.status,
             coalesce(stage.label, lead.status) as stage, coalesce(stage.category, crm_lead_status_category(${this.tenant}, lead.status)) as category,
             ${days} as "limitDays", cutoff.before as "lateBefore"
      from open_leads lead
      left join "LeadStatusDefinition" stage on stage."tenantId" = ${this.tenant} and stage.key = crm_lead_status_key(lead.status)
      left join unnest(${this.bind(stages.map((stage) => stage.key), "text[]")}, ${this.bind(stages.map((stage) => stage.days), "int[]")}) as stage_limit(key, days) on stage_limit.key = crm_lead_status_key(lead.status)
      left join unnest(${this.bind(limits.people, "text[]")}, ${this.bind(limits.schedules, "int[]")}) as own(person, schedule) on own.person = lead."ownerId"
      left join unnest(${this.bind(limits.cutoffs.map((row) => row.schedule), "int[]")}, ${this.bind(limits.cutoffs.map((row) => row.days), "int[]")}, ${this.bind(limits.cutoffs.map((row) => row.before), "date[]")}) as cutoff(schedule, days, before)
        on cutoff.schedule = coalesce(own.schedule, 0) and cutoff.days = ${days}
      ${conditions.length ? `where ${conditions.join(" and ")}` : ""}`);
    this.narrowed("led", "led_all", { hasOpportunity: false });
  }
  private addPromises() {
    this.add("promised", `
      select ${this.dispositionColumns(`coalesce(d."leadId", o."leadId")`)}
      from (select * from "CallDisposition" where "tenantId" = ${this.tenant} and "callbackAt" is not null) d
      full join ${this.deals} o on o.id = d."opportunityId"
      left join "DispositionOutcome" x on x.id = d."dispositionOutcomeId"
      where coalesce(d.id, '') <> ''`);
    // `later`: a callback still to come that is still open. One that a later disposition replaced, or
    // that was already made, no longer keeps the lead out of "not followed up".
    this.add("promises", `
      select kept.lead, bool_or(kept."callbackAt" > ${this.now} and kept."doneAt" is null) as later, bool_or(kept.state = 'MISSED') as missed, max(kept."callbackAt") as "callbackAt"
      from (${this.callbacksFrom("promised")}) kept group by kept.lead`);
  }

  // The sets below put several facts beside each lead, as do `missed`, `results` and `moved` further down. PostgreSQL can't tell how many rows these sets
  // have and, left to choose, compared every lead with every other one (10 to 20 seconds with 20,000
  // leads). A full join can only be hashed or merged; the last condition drops the rows with no lead.

  /** `coverage`: every open lead now, with when it was last called or had a disposition. */
  async addCoverage() {
    await this.addLeads();
    this.addPromises();
    this.add("coverage", `
      select led.*, null::date as day, tried.attempts, coalesce(tried.connected, 0) as connected, touched.last as "lastContact",
             promises.later, promises.missed, promises."callbackAt", coalesce(assigned.at, led."createdAt") as "assignedAt",
             (touched.last is not null and not coalesce(promises.later, false)
               and (coalesce(promises.missed, false) or ${this.day("touched.last")} < led."lateBefore")) as overdue
      from led
      full join (select lead, max(at) as last from contacts group by lead) touched on touched.lead = led.lead
      full join (select lead, count(*) filter (where not incoming)::int as attempts, count(*) filter (where connected)::int as connected from person_calls group by lead) tried on tried.lead = led.lead
      full join promises on promises.lead = led.lead
      full join (
        select led.id, max(given.at) as at from led full join (
          select "entityId" as lead, "assignedToId" as person, "assignedAt" as at from "AssignmentLog" where "tenantId" = ${this.tenant} and upper("entityType") = 'LEAD'
          union all
          select "entityId", diff -> 'after' ->> 'ownerId', "createdAt" from "AuditLog" where "tenantId" = ${this.tenant} and action = 'ASSIGN' and "entityType" = 'LEAD'
        ) given on given.lead = led.lead and given.person = led.person where coalesce(led.id, '') <> '' group by led.id
      ) assigned on assigned.id = led.id
      where coalesce(led.category, '') = 'OPEN'`, { whole: true });
  }

  /** `attempts`: leads first called in the period, with the calls made before anyone was reached. */
  async addAttempts() {
    await this.addLeads();
    this.addPromises();
    const { attempts } = this.env.filters;
    const conditions = [`coalesce(led.id, '') <> ''`, `coalesce(firsts.tried <= coalesce(firsts.reached, 'infinity'), false)`, ...this.dates("coalesce(firsts.tried, 'infinity')")];
    if (attempts) conditions.push(`coalesce(firsts.attempts, 0) ${attempts >= 6 ? ">=" : "="} ${this.bind(attempts, "int")}`);
    this.add("firsts", `
      select lead, min(at) filter (where not incoming) as tried, min(reached) as reached, count(*) filter (where not incoming and (reached is null or at <= reached))::int as attempts
      from (select lead, at, incoming, min(at) filter (where connected) over (partition by lead) as reached from person_calls where lead is not null) called group by lead`);
    this.add("attempts", `
      select led.*, ${this.day("firsts.tried")} as day, firsts.tried as at, firsts.reached as "reachedAt", firsts.attempts, touched.last as "lastContact",
             case when firsts.reached is not null then 'REACHED'
                  when not coalesce(promises.later, false) and (led.category <> 'OPEN' or ${this.day("touched.last")} < led."lateBefore") then 'GIVEN_UP'
                  else 'TRYING' end as state
      from led
      full join firsts on firsts.lead = led.lead
      full join (select lead, max(at) as last from contacts group by lead) touched on touched.lead = led.lead
      full join promises on promises.lead = led.lead
      where ${conditions.join(" and ")}`);
  }

  /** `missed`: incoming calls nobody took, with the call back to the same lead or number. */
  async addMissed() {
    await this.addCalls({ name: "missed_calls", where: [CALL_SQL.incoming, CALL_SQL.unanswered] });
    this.addPersonCalls();
    // Each call under its lead and under its number, looking ahead to what came next.
    // Newest first, so one pass is enough: many calls can share a number (a withheld one).
    this.add("keyed", `
      select id, 'L' || lead as key, at, incoming, connected from person_calls where lead in (select lead from missed_calls)
      union all select id, 'N' || number, at, incoming, connected from person_calls where number <> '' and number in (select "fromNumber" from missed_calls)`);
    this.add("followed", `
      select id, min(at) filter (where not incoming) over next as back, min(at) filter (where incoming and connected) over next as through from keyed
      window next as (partition by key order by at desc range between unbounded preceding and interval '1 microsecond' preceding)`);
    this.add("missed", `
      select missed_calls.*, later.back as "calledBackAt", later.through as "gotThroughAt",
             case when later.back is not null and (later.through is null or later.back <= later.through) then 'CALLED_BACK'
                  when later.through is not null then 'GOT_THROUGH' else 'WAITING' end as state
      from missed_calls
      full join (select id, min(back) as back, min(through) as through from followed group by id) later on later.id = missed_calls.id
      where coalesce(missed_calls.id, '') <> ''`);
  }

  // Leads that moved on: an opportunity to a later stage or closed, or the lead's own status to a
  // later one. From the stage history and the lead's audit trail.
  private addMoves() {
    this.add("moves", `
      select deal."leadId" as lead, move."changedAt" as at,
             case when new_stage."isWon" then 'WON' when new_stage."isClosed" then 'LOST' when old_stage."order" < new_stage."order" then 'MOVED' end as kind
      from "OpportunityStageHistory" move
      join "Opportunity" deal on deal.id = move."opportunityId" and deal."tenantId" = move."tenantId"
      join "StageDefinition" old_stage on old_stage.id = move."fromStageId"
      join "StageDefinition" new_stage on new_stage.id = move."toStageId"
      where move."tenantId" = ${this.tenant}
      union all
      select change."entityId", change."createdAt",
             case when new_status.category = 'CONVERTED' then 'WON' when new_status.category = 'LOST' then 'LOST'
                  when old_status.category = 'OPEN' and old_status."order" < new_status."order" then 'MOVED' end
      from "AuditLog" change
      join "LeadStatusDefinition" old_status on old_status."tenantId" = change."tenantId" and old_status.key = crm_lead_status_key(change.before ->> 'status')
      join "LeadStatusDefinition" new_status on new_status."tenantId" = change."tenantId" and new_status.key = crm_lead_status_key(change.after ->> 'status')
      where change."tenantId" = ${this.tenant} and change."entityType" = 'LEAD' and change.action = 'UPDATE' and old_status.key <> new_status.key`);
  }

  /** `results`: each outcome's leads once, from the first time they got it in the period. */
  async addResults() {
    await this.addDispositions();
    this.addMoves();
    if (this.env.people) await this.addOpenLeads();
    this.add("given", `
      select distinct on (outcome, lead) outcome || ':' || lead as id, outcome, lead, person, at, day from dispositions
      where outcome is not null and lead is not null${this.env.people ? " and lead in (select id from open_leads)" : ""}
      order by outcome, lead, at`);
    // The lead status an outcome sets by itself arrives with the disposition: that isn't moving on later.
    this.add("results", `
      select given.*, later.moved as "movedAt", later.won as "wonAt", later.lost as "lostAt"
      from given left join (
        select given.id, min(moves.at) filter (where moves.kind in ('MOVED', 'WON') and moves.at > given.at + interval '1 minute') as moved,
               min(moves.at) filter (where moves.kind = 'WON' and moves.at >= given.at) as won, min(moves.at) filter (where moves.kind = 'LOST' and moves.at >= given.at) as lost
        from given full join moves on moves.lead = given.lead where coalesce(given.id, '') <> '' group by given.id
      ) later on later.id = given.id`);
  }

  /** `deals` closed and `moved` leads in the period, for their owner. */
  async addSales() {
    await this.addOpenDeals();
    await this.addLeads();
    this.addMoves();
    const own = this.env.people ? [`deal."ownerId" = any(${this.people})`] : [];
    this.add("deals_all", `
      select deal.id, deal."leadId" as lead, deal.id as opportunity, deal."ownerId" as person, ${this.day(`deal."closedAt"`)} as day, coalesce(stage."isWon", false) as won
      from open_deals deal left join "StageDefinition" stage on stage.id = deal."stageId"
      where ${[`deal."closedAt" is not null`, ...own, ...this.person(`deal."ownerId"`), ...this.dates(`deal."closedAt"`)].join(" and ")}`);
    this.narrowed("deals", "deals_all", { hasOpportunity: true });
    this.add("moved", `
      select led.lead, led.person, ${this.day("forward.at")} as day
      from (select lead, at from moves where ${[`moves.kind in ('MOVED', 'WON')`, ...this.dates("moves.at")].join(" and ")}) forward
      full join led on led.lead = forward.lead
      where coalesce(forward.lead, '') <> '' and coalesce(led.lead, '') <> ''`);
  }
}

// ---------------------------------------------------------------------------------------------
// Counting
// ---------------------------------------------------------------------------------------------
export type Measures = Record<string, string>; // name -> aggregate over the row set, alias f
export type Counted<M extends Measures> = Record<keyof M, number | null>;
export type Breakdown<M extends Measures> = { total: Counted<M>; people: Map<string, Counted<M>>; teams: Map<string, Counted<M>>; days: Map<string, Counted<M>> };

export const countWhere = (condition: string) => `count(*) filter (where ${condition})::int`;

/** One row set counted in total, per person, per team and per day, in one pass. */
export async function countBy<M extends Measures>(sql: CallSql, set: string, measures: M): Promise<Breakdown<M>> {
  const names = Object.keys(measures);
  const rows = await sql.run<any>(`
    select grouping(f.person) as "noPerson", grouping(member."teamId") as "noTeam", grouping(f.day) as "noDay",
           f.person, member."teamId"::text as team, to_char(f.day, 'YYYY-MM-DD') as day, ${names.map((name) => `${measures[name]} as "${name}"`).join(", ")}
    from ${set} f left join "User" member on member.id = f.person and member."tenantId" = ${sql.tenant}
    group by grouping sets ((), (f.person), (member."teamId"), (f.day))`);
  const read = (row: any) => Object.fromEntries(names.map((name) => [name, row?.[name] === null || row?.[name] === undefined ? null : Number(row[name])])) as Counted<M>;
  const result: Breakdown<M> = { total: read(null), people: new Map(), teams: new Map(), days: new Map() };
  for (const row of rows) {
    if (Number(row.noPerson) === 0) result.people.set(row.person ?? "", read(row));
    else if (Number(row.noTeam) === 0) result.teams.set(row.team ?? "", read(row));
    else if (Number(row.noDay) === 0) { if (row.day) result.days.set(row.day, read(row)); }
    else result.total = read(row);
  }
  return result;
}
