import type { MoreReportKey } from "@/lib/more-report-keys";
import { query } from "@/lib/db/query";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { HIDDEN_NAME, hideContactsInText } from "@/lib/server/record-privacy";
import { recordAccessLevel } from "@/lib/server/record-scope";
import { NO_REPORT_FILTERS, scopedRecordsSql, type ReportFilters, type ReportRecordKind } from "@/lib/server/report-scope";
import { canSeePayoutFigures } from "@/lib/server/reports/access";
import { visiblePeople } from "@/lib/server/reports/people";
import { bucketOf, bucketsBetween, daysBetween, workspaceDay, type Grain } from "@/lib/server/reports/period";

// What every report in this folder needs: who is asking, whose work they may count, the filter bar
// and the workspace's days. Figures are counted in SQL; lists are cut to LIST_LIMIT rows and the
// report says how many there are in all.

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

export type Row = Record<string, any>;

export type MoreEnv = {
  key: MoreReportKey;
  user: ReportUser;
  tenantId: string;
  filters: ReportFilters;
  timeZone: string;
  now: Date;
  /** Whose own work the viewer may count; null is everyone's. */
  people: string[] | null;
  /** Sees every record, and no person or team is chosen: records nobody owns count as well. */
  everything: boolean;
  /** May see commission, payout and reward money. */
  money: boolean;
  /** Can open the payout queues and message campaigns, which are for admins. */
  admin: boolean;
};

export const LIST_LIMIT = 50;
export const GROUP_LIMIT = 200;

export async function loadMoreEnv(user: ReportUser, key: MoreReportKey, filters: ReportFilters, now: Date): Promise<MoreEnv> {
  const tenantId = user.tenantId!;
  const [timeZone, people] = await Promise.all([getTenantTimeZone(tenantId), visiblePeople(user as any)]);
  return {
    key, user, tenantId, filters, timeZone, now,
    people: people ? [...people] : null,
    everything: recordAccessLevel(user as any) === "ALL" && !filters.ownerIds && !filters.teamId,
    money: canSeePayoutFigures(user),
    admin: !!(user.isTenantAdmin || user.isPlatformAdmin),
  };
}

/** A query being built; every value is bound, never written into the text. */
export class ReportSql {
  readonly values: unknown[] = [];

  constructor(readonly env: MoreEnv) {}

  bind(value: unknown, type = "text") {
    this.values.push(value);
    return `$${this.values.length}::${type}`;
  }

  /** The records of one kind the viewer can open, with the person and team filter but not the dates. */
  async records(kind: ReportRecordKind, columns: string, filters: ReportFilters = { ...this.env.filters, from: null, to: null }) {
    const scoped = await scopedRecordsSql(this.env.user, kind, filters, columns, { startIndex: this.values.length, timeZone: this.env.timeZone });
    this.values.push(...scoped.values);
    return scoped.sql;
  }

  /** The chosen dates on a timestamp column, whole workspace days; "true" when no dates are chosen. */
  inPeriod(column: string) {
    const { from, to } = this.env.filters;
    const day = (value: string, extra: string) => `(((${this.bind(value, "date")})${extra})::timestamp at time zone ${this.bind(this.env.timeZone)})`;
    const parts = [...(from ? [`${column} >= ${day(from, "")}`] : []), ...(to ? [`${column} < ${day(to, " + 1")}`] : [])];
    return parts.length ? `(${parts.join(" and ")})` : "true";
  }

  /** The workspace day a moment falls on. */
  dayOf(column: string) {
    return `to_char(${column} at time zone ${this.bind(this.env.timeZone)}, 'YYYY-MM-DD')`;
  }

  /** The filter bar's person and team on a column holding someone's id. */
  chosen(column: string) {
    const { ownerIds, teamId } = this.env.filters;
    const parts: string[] = [];
    if (ownerIds) parts.push(`${column} = any(${this.bind(ownerIds, "text[]")})`);
    if (teamId) parts.push(`${column} in (select id from "User" where "tenantId" = ${this.bind(this.env.tenantId)} and "teamId"::text = ${this.bind(teamId)})`);
    return parts.length ? parts.join(" and ") : "true";
  }

  /** Someone's own work, for work that isn't a record: the people the viewer may count, then the filter bar. */
  ownWork(column: string) {
    const seen = this.env.people ? `${column} = any(${this.bind(this.env.people, "text[]")}) and ` : "";
    return `${seen}${this.chosen(column)}`;
  }

  /** An opportunity's amount, left out for opportunity types whose amount this person may not see. */
  async amount(alias: string) {
    const hidden = await typesWithHidden(this.env, "amount");
    return hidden.length ? `case when ${alias}."opportunityTypeId" = any(${this.bind(hidden, "text[]")}) then null else ${alias}.amount end` : `${alias}.amount`;
  }

  /** An opportunity's title, replaced for opportunity types whose title this person may not see, and
   *  for an opportunity without a type when the rule covers every type. */
  async title(alias: string) {
    const hidden = await typesWithHidden(this.env, "title");
    const untyped = fieldPermissionMap(this.env.user as any, "opportunities", null).title === "hidden";
    if (!hidden.length && !untyped) return `${alias}.title`;
    const conditions = [...(hidden.length ? [`${alias}."opportunityTypeId" = any(${this.bind(hidden, "text[]")})`] : []), ...(untyped ? [`${alias}."opportunityTypeId" is null`] : [])];
    return `case when ${conditions.join(" or ")} then ${this.bind(HIDDEN_NAME)} else ${alias}.title end`;
  }

  run<T = Row>(text: string) {
    return query<T & Row>(text, this.values) as Promise<T[]>;
  }

  /** Rows with an opportunity's title, without the numbers and addresses this person may not see. */
  async runTitled(text: string) {
    return (await this.run(text)).map((row): Row => ({ ...row, title: hideContactsInText(this.env.user as any, row.title as string | null) }));
  }
}

/** The opportunity types whose field this person may not see, and whether that covers opportunities without a type. */
export async function hiddenForTypes(env: MoreEnv, field: string) {
  return { types: await typesWithHidden(env, field), untyped: fieldPermissionMap(env.user as any, "opportunities", null)[field] === "hidden" };
}

async function typesWithHidden(env: MoreEnv, field: string): Promise<string[]> {
  const types = await query<{ id: string }>(`select id from "OpportunityType" where "tenantId" = $1`, [env.tenantId]);
  return types.map((type) => type.id).filter((id) => fieldPermissionMap(env.user as any, "opportunities", id)[field] === "hidden");
}

export const isLeadFieldHidden = (env: MoreEnv, field: string) => fieldPermissionMap(env.user as any, "leads")[field] === "hidden";

export type PersonName = { name: string; team: string | null };

export async function loadPeople(env: MoreEnv, ids: Iterable<string | null | undefined>): Promise<Map<string, PersonName>> {
  const wanted = [...new Set([...ids].filter((id): id is string => !!id))];
  if (!wanted.length) return new Map();
  const rows = await query<any>(
    `select member.id, coalesce(nullif(btrim(member.name), ''), member.email) as name, team.name as team
     from "User" member left join "Team" team on team.id = member."teamId" and team."tenantId" = member."tenantId"
     where member."tenantId" = $1 and member.id = any($2::text[])`,
    [env.tenantId, wanted],
  );
  return new Map(rows.map((row) => [row.id as string, { name: row.name, team: row.team }]));
}

export const personCells = (people: Map<string, PersonName>, id: string | null) => ({
  personId: id || null,
  person: id ? people.get(id)?.name ?? "Former user" : "Nobody",
  team: (id && people.get(id)?.team) || null,
});

export const byName = (key: string) => (a: Row, b: Row) => String(a[key]).localeCompare(String(b[key]));
export const byMost = (key: string, then = "person") => (a: Row, b: Row) => Number(b[key] ?? 0) - Number(a[key] ?? 0) || byName(then)(a, b);

/** Figures by day, put into days, weeks or months depending on how long the period is; quiet ones stay as 0. */
export function trend(env: MoreEnv, rows: Row[], measures: string[]): { grain: Grain; rows: Row[] } {
  const days = rows.map((row) => String(row.day)).sort();
  const today = workspaceDay(env.now, env.timeZone);
  const from = env.filters.from ?? days[0];
  const last = env.filters.to ?? [days.at(-1) ?? today, today].sort().at(-1)!;
  // A period that isn't over yet stops today, so the line doesn't drop to 0 for days to come.
  const to = last > today && (days.at(-1) ?? "") <= today ? today : last;
  if (!from || from > to) return { grain: "day", rows: [] };
  const length = daysBetween(from, to) + 1;
  const grain: Grain = length <= 62 ? "day" : length <= 400 ? "week" : "month";
  const buckets = new Map(bucketsBetween(from, to, grain).map((bucket) => [bucket.start, { day: bucket.start < from ? from : bucket.start, ...Object.fromEntries(measures.map((name) => [name, 0])) } as Row]));
  for (const row of rows) {
    const bucket = buckets.get(bucketOf(String(row.day), grain).start);
    if (bucket) for (const name of measures) bucket[name] += Number(row[name] ?? 0);
  }
  return { grain, rows: [...buckets.values()] };
}

export { NO_REPORT_FILTERS };
