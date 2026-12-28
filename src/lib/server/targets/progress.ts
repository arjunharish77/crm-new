import { query } from "@/lib/db/query";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { isUserIncludedInGamification } from "@/lib/server/gamification";
import { visiblePeople } from "@/lib/server/reports/people";
import { startOfWorkspaceDay, workspaceDay } from "@/lib/server/reports/period";
import { targetDescriber } from "@/lib/server/targets/definition";
import { TargetError } from "@/lib/server/targets/errors";
import { definitionFor, type DefinitionRow } from "@/lib/server/targets/refresh";
import { targetPeople } from "@/lib/server/targets/people";
import { periodLabel, periodStart, shiftPeriod, stepNeeds, targetShare, targetUnit, TARGET_PERIODS, type TargetDefinition, type TargetPeriodType, type TargetUnit } from "@/lib/targets";

// Who sees which result: a person their own, a manager their people's, admins and roles that see every record
// everybody's (visiblePeople, the rule of the performance reports). A team's result is shown to whoever sees all
// of its people, as it would give away the rest of it otherwise.

type Viewer = { id: string; tenantId: string | null } & Record<string, any>;
const tenantOf = (user: Viewer) => { if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED"); return user.tenantId; };

export type Seen = { people: Set<string> | null; teams: Set<string> | null };
/** null: everyone's. */
export async function seenBy(user: Viewer): Promise<Seen> {
  if (user.isPartner) throw new Error("FORBIDDEN");
  const people = await visiblePeople(user as any);
  if (!people) return { people: null, teams: null };
  const members = await targetPeople(tenantOf(user));
  const teams = new Map<string, boolean>();
  for (const member of members) if (member.teamId) teams.set(member.teamId, (teams.get(member.teamId) ?? true) && people.has(member.id));
  return { people, teams: new Set([...teams].filter(([, all]) => all).map(([id]) => id)) };
}
const sees = (seen: Seen, kind: "PERSON" | "TEAM", id: string) => (kind === "PERSON" ? !seen.people || seen.people.has(id) : !seen.teams || seen.teams.has(id));

type TargetInfo = { id: string; name: string; note: string | null; weekly: boolean; monthly: boolean; weeklyRewards: boolean; monthlyRewards: boolean; startsOn: string; endsOn: string | null; archivedAt: Date | null };
const INFO = `id, name, note, weekly, monthly, "weeklyRewards", "monthlyRewards", "startsOn"::text as "startsOn", "endsOn"::text as "endsOn", "archivedAt"`;

/** What each target counted in a period, as targets can be changed. */
export async function definitionsByTarget(tenantId: string, timeZone: string) {
  const rows = await query<DefinitionRow & { targetId: string }>(`select "targetId", definition, "createdAt" from "TargetDefinition" where "tenantId" = $1 order by "createdAt", id`, [tenantId]);
  const lists = new Map<string, DefinitionRow[]>();
  for (const row of rows) lists.set(row.targetId, [...(lists.get(row.targetId) ?? []), row]);
  return (targetId: string, start: string): TargetDefinition | null => definitionFor(lists.get(targetId) ?? [], startOfWorkspaceDay(start, timeZone));
}
const unitOf = (definition: TargetDefinition | null): TargetUnit => (definition ? targetUnit(definition) : "count");

export type MyTarget = {
  targetId: string; name: string; note: string | null; counts: string; unit: TargetUnit; periodType: TargetPeriodType; periodStart: string; label: string; daysLeft: number;
  value: number; goal: number; share: number; reached: boolean;
  /** The next step that gives something, and what the ones already reached gave. */
  next: { percent: number; needs: number; points: number; badge: string | null } | null; given: number;
  /** For somebody with people: how many of them have reached theirs. */
  people: { reached: number; total: number } | null;
};

/** The weeks and months running now, for My day: the person's own, and how their people are doing. */
export async function myTargets(user: Viewer, now = new Date()): Promise<MyTarget[]> {
  const tenantId = tenantOf(user);
  if (user.isPartner) return [];
  const targets = await query<TargetInfo>(`select ${INFO} from "Target" where "tenantId" = $1 and "archivedAt" is null order by lower(name)`, [tenantId]);
  if (!targets.length) return [];
  const [timeZone, seen] = await Promise.all([getTenantTimeZone(tenantId), seenBy(user)]);
  const today = workspaceDay(now, timeZone);
  const starts = Object.fromEntries(TARGET_PERIODS.map((type) => [type, periodStart(today, type)])) as Record<TargetPeriodType, string>;
  const [rows, steps, given, definitionIn, rewards, takesPart] = await Promise.all([
    query<{ targetId: string; periodType: TargetPeriodType; subjectId: string; value: number; goal: number }>(
      `select "targetId", "periodType", "subjectId", value::float8 as value, goal::float8 as goal from "TargetResult"
        where "tenantId" = $1 and "subjectType" = 'PERSON' and goal is not null and (("periodType" = 'WEEK' and "periodStart" = $2::date) or ("periodType" = 'MONTH' and "periodStart" = $3::date))`, [tenantId, starts.WEEK, starts.MONTH]),
    query<{ targetId: string; periodType: TargetPeriodType; percent: number; points: number; badge: string | null }>(
      `select s."targetId", s."periodType", s.percent, s.points, b.name as badge from "TargetRewardStep" s left join "Badge" b on b.id = s."badgeId" and b."tenantId" = s."tenantId" where s."tenantId" = $1 order by s.percent`, [tenantId]),
    query<{ targetId: string; periodType: TargetPeriodType; points: number }>(
      `select "targetId", "periodType", sum(points)::int as points from "TargetRewardGiven" where "tenantId" = $1 and "userId" = $2 and "takenBackAt" is null
        and (("periodType" = 'WEEK' and "periodStart" = $3::date) or ("periodType" = 'MONTH' and "periodStart" = $4::date)) group by 1, 2`, [tenantId, user.id, starts.WEEK, starts.MONTH]),
    definitionsByTarget(tenantId, timeZone), isFeatureEnabledForTenant(tenantId, "gamificationEnabled"), isUserIncludedInGamification(user as any, user.id),
  ]);
  const describe = targetDescriber(user);
  const list: MyTarget[] = [];
  for (const target of targets) for (const type of TARGET_PERIODS) {
    if (!(type === "WEEK" ? target.weekly : target.monthly)) continue;
    const mine = rows.find((row) => row.targetId === target.id && row.periodType === type && row.subjectId === user.id) ?? null;
    const others = rows.filter((row) => row.targetId === target.id && row.periodType === type && row.subjectId !== user.id && sees(seen, "PERSON", row.subjectId));
    if (!mine && !others.length) continue;
    const definition = definitionIn(target.id, starts[type]);
    const last = shiftPeriod(starts[type], type, 1);
    const rewarded = rewards && takesPart && (type === "WEEK" ? target.weeklyRewards : target.monthlyRewards);
    const ahead = mine && rewarded ? steps.find((step) => step.targetId === target.id && step.periodType === type && stepNeeds(mine.goal, step.percent) > mine.value) : undefined;
    list.push({
      targetId: target.id, name: target.name, note: target.note, counts: definition ? await describe(definition) : "", unit: unitOf(definition), periodType: type, periodStart: starts[type], label: periodLabel(starts[type], type),
      daysLeft: Math.max(0, Math.round((Date.parse(`${last}T00:00:00Z`) - Date.parse(`${today}T00:00:00Z`)) / 86_400_000)),
      value: mine?.value ?? 0, goal: mine?.goal ?? 0, share: targetShare(mine?.value ?? 0, mine?.goal ?? null) ?? 0, reached: Boolean(mine && mine.value >= mine.goal),
      next: mine && ahead ? { percent: ahead.percent, needs: stepNeeds(mine.goal, ahead.percent), points: ahead.points, badge: ahead.badge } : null,
      given: given.find((row) => row.targetId === target.id && row.periodType === type)?.points ?? 0,
      people: others.length ? { reached: others.filter((row) => row.value >= row.goal).length, total: others.length } : null,
    });
  }
  return list;
}

export type ResultRow = {
  targetId: string; target: string; archived: boolean; unit: TargetUnit; periodType: TargetPeriodType; periodStart: string; label: string; closed: boolean;
  kind: "PERSON" | "TEAM"; id: string; name: string; teamId: string | null; team: string | null; value: number; goal: number | null; share: number | null; reached: boolean;
};

const RESULT_ORDER = {
  screen: `r."periodStart" desc, r."periodType", lower(t.name), r.value desc, name`,
  // By the part of the number that is reached, over all targets. Rows of one period: the time passed is the same.
  behindFirst: `r.value / nullif(r.goal, 0) asc nulls last, r."subjectId", r."targetId"`,
  aheadFirst: `r.value / nullif(r.goal, 0) desc nulls first, r."subjectId", r."targetId"`,
};

/** Results this person may see. `from` and `to`: the weeks and months that share a day with them. `order` decides
 *  which rows are left out above the limit; `withNumber`: only rows with a number to reach, `current`: no deleted targets. */
export async function targetResults(user: Viewer, filters: { targetId?: string; type?: TargetPeriodType; start?: string; from?: string | null; to?: string | null; ownerIds?: string[] | null; teamId?: string | null; withNumber?: boolean; current?: boolean } = {}, limit = 5000, order: keyof typeof RESULT_ORDER = "screen"): Promise<ResultRow[]> {
  const tenantId = tenantOf(user);
  const [seen, timeZone] = await Promise.all([seenBy(user), getTenantTimeZone(tenantId)]);
  const values: unknown[] = [tenantId];
  const where = ['r."tenantId" = $1'];
  const add = (sql: (place: string) => string, value: unknown) => { values.push(value); where.push(sql(`$${values.length}`)); };
  if (filters.targetId) add((at) => `r."targetId" = ${at}`, filters.targetId);
  if (filters.type) add((at) => `r."periodType" = ${at}`, filters.type);
  if (filters.start) add((at) => `r."periodStart" = ${at}::date`, filters.start);
  if (filters.to) add((at) => `r."periodStart" <= ${at}::date`, filters.to);
  if (filters.from) add((at) => `(r."periodStart" + case when r."periodType" = 'WEEK' then interval '7 days' else interval '1 month' end) > ${at}::date`, filters.from);
  if (seen.people) add((at) => `(r."subjectType" = 'TEAM' or r."subjectId" = any(${at}::text[]))`, [...seen.people]);
  if (seen.teams) add((at) => `(r."subjectType" = 'PERSON' or r."subjectId" = any(${at}::text[]))`, [...seen.teams]);
  // One person or several chosen: their rows alone, as a team's number isn't theirs.
  if (filters.ownerIds) add((at) => `r."subjectType" = 'PERSON' and r."subjectId" = any(${at}::text[])`, filters.ownerIds);
  if (filters.teamId) add((at) => `r."teamId" = ${at}`, filters.teamId);
  if (filters.withNumber) where.push("r.goal is not null");
  if (filters.current) where.push(`t."archivedAt" is null`);
  const [rows, definitionIn] = await Promise.all([
    query<any>(`select r."targetId", t.name as target, t."archivedAt" is not null as archived, r."periodType", r."periodStart"::text as "periodStart", (p."finalAt" is not null or t."archivedAt" is not null) as closed,
        r."subjectType" as kind, r."subjectId" as id, coalesce(case when r."subjectType" = 'PERSON' then coalesce(nullif(btrim(u.name), ''), 'No name') else team.name end, case when r."subjectType" = 'PERSON' then 'Former user' else 'A team that was deleted' end) as name,
        r."teamId", team.name as team, r.value::float8 as value, r.goal::float8 as goal
      from "TargetResult" r join "Target" t on t.id = r."targetId"
      left join "TargetPeriod" p on p."targetId" = r."targetId" and p."periodType" = r."periodType" and p."periodStart" = r."periodStart"
      left join "User" u on r."subjectType" = 'PERSON' and u.id = r."subjectId" and u."tenantId" = r."tenantId"
      left join "Team" team on team.id::text = r."teamId" and team."tenantId" = r."tenantId"
     where ${where.join(" and ")} order by ${RESULT_ORDER[order]} limit ${Math.floor(limit) + 1}`, values),
    definitionsByTarget(tenantId, timeZone),
  ]);
  return rows.map((row): ResultRow => ({ ...row, unit: unitOf(definitionIn(row.targetId, row.periodStart)), label: periodLabel(row.periodStart, row.periodType), share: targetShare(row.value, row.goal), reached: row.goal !== null && row.value >= row.goal }));
}

export type TargetPage = {
  target: { id: string; name: string; note: string | null; counts: string; unit: TargetUnit; weekly: boolean; monthly: boolean; archived: boolean };
  periodType: TargetPeriodType; periodStart: string; label: string; closed: boolean; countedAt: string | null; problem: string | null;
  periods: Array<{ start: string; label: string }>; people: ResultRow[]; teams: ResultRow[];
};

/** One target in one week or month: everybody the viewer sees. */
export async function targetPage(user: Viewer, id: string, type: TargetPeriodType | null, start: string | null): Promise<TargetPage> {
  const tenantId = tenantOf(user);
  if (user.isPartner) throw new Error("FORBIDDEN");
  const [[target], timeZone, seen] = await Promise.all([query<TargetInfo>(`select ${INFO} from "Target" where "tenantId" = $1 and id = $2`, [tenantId, id]), getTenantTimeZone(tenantId), seenBy(user)]);
  // A target nobody here takes part in isn't named to them.
  const known = target && (!seen.people || (await query(`select 1 from "TargetResult" where "targetId" = $1 and "subjectType" = 'PERSON' and "subjectId" = any($2::text[]) limit 1`, [id, [...seen.people]])).length > 0);
  if (!known) throw new TargetError("This target isn't there any more, or it has no number for you.", null, 404);
  const periods = await query<{ type: TargetPeriodType; start: string; closed: boolean; countedAt: Date | null; problem: string | null }>(
    `select "periodType" as type, "periodStart"::text as start, "finalAt" is not null as closed, "countedAt", problem from "TargetPeriod" where "targetId" = $1 order by "periodStart" desc limit 400`, [id]);
  const today = workspaceDay(new Date(), timeZone);
  const periodType: TargetPeriodType = type && (type === "WEEK" ? target.weekly : target.monthly) ? type : target.monthly ? "MONTH" : "WEEK";
  const choices = periods.filter((period) => period.type === periodType);
  const wanted = start ? periodStart(start, periodType) : periodStart(today, periodType);
  const at = choices.find((period) => period.start === wanted) ?? choices[0] ?? null;
  const shown = at?.start ?? wanted;
  const [results, definitionIn] = await Promise.all([targetResults(user, { targetId: id, type: periodType, start: shown }), definitionsByTarget(tenantId, timeZone)]);
  const definition = definitionIn(id, shown);
  return {
    target: { id, name: target.name, note: target.note, counts: definition ? await targetDescriber(user)(definition) : "", unit: unitOf(definition), weekly: target.weekly, monthly: target.monthly, archived: target.archivedAt !== null },
    periodType, periodStart: shown, label: periodLabel(shown, periodType), closed: Boolean(at?.closed), countedAt: at?.countedAt?.toISOString() ?? null, problem: at?.problem ?? null,
    periods: (choices.length ? choices : [{ start: shown }]).slice(0, 60).map((period) => ({ start: period.start, label: periodLabel(period.start, periodType) })),
    people: results.filter((row) => row.kind === "PERSON"), teams: results.filter((row) => row.kind === "TEAM"),
  };
}

export async function assertSees(user: Viewer, kind: "PERSON" | "TEAM", id: string) {
  if (!sees(await seenBy(user), kind, id)) throw new TargetError("You can't see this person's targets.", null, 403);
}
