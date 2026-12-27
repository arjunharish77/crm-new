import { readGamificationSettings } from "@/lib/server/gamification";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { userMatchesTargetingConfig } from "@/lib/server/partner-access";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { workspaceDay } from "@/lib/server/reports/period";
import { query as pgQuery } from "@/lib/db/query";
import { periodLabel, periodStart, shiftPeriod, targetShare, type TargetPeriodType } from "@/lib/targets";
import { cleanLevels, leaderboardAudience, leaderboardRange, levelFor, partnersNamedOnLeaderboard, type LeaderboardAudience, type LeaderboardRange } from "@/lib/gamification";
import { personName } from "@/lib/person-name";

type TenantUser = { id: string; tenantId: string | null; isPlatformAdmin?: boolean };
type Entry = { userId?: string | null; name?: string; email?: string | null; teamId?: string; teamName?: string; points: number; level?: { name: string; color: string | null } | null };
/** Targets an admin put on the board. */
export type BoardTarget = { id: string; name: string; weekly: boolean; monthly: boolean };
export type TargetEntry = { userId?: string; name?: string; email?: string | null; teamId?: string; teamName?: string; share: number };
export type TargetBoard = { target: BoardTarget; periodType: TargetPeriodType; when: "now" | "last"; label: string; entries: TargetEntry[] };

// Computed-on-read rather than a materialized view: leaderboards need to be
// date-range filterable (a materialized view would need one per possible range, or
// refresh-then-filter which defeats the purpose), and this app's per-tenant volumes
// are moderate CRM data, not high-frequency event streams. If a tenant's ledger ever
// gets large enough for this to matter, add a (tenantId, userId, createdAt) index
// before reaching for a materialized view — GamificationPointsLedger already has one.
//
// Internal-only by design: partners must not see other partners (a hard constraint
// from the partner-portal requirements), and a ranked leaderboard with names is
// exactly that. Callers must gate this with requireInternalUser.
//
// The workspace's settings decide who is ranked and whether partners are named: a hidden partner's
// name, email and id never leave the server. The saved period is what the board opens with; a
// person may ask for another one.
export async function getLeaderboard(
  user: TenantUser,
  params: { from?: string | null; to?: string | null; range?: LeaderboardRange | null; scope?: "INDIVIDUAL" | "TEAM" } = {}
): Promise<{ range: LeaderboardRange; audience: LeaderboardAudience; entries: Entry[] }> {
  if (!user.tenantId) return { range: "30", audience: "INTERNAL", entries: [] };
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const settings = await readGamificationSettings(user); // the module is checked just above
  const audience = leaderboardAudience(settings?.leaderboardConfig);
  const range = params.range ?? leaderboardRange(settings?.leaderboardConfig);
  const from = params.from ?? (params.to || range === "all" ? null : new Date(Date.now() - Number(range) * 86_400_000).toISOString());

  const filters = ['"tenantId" = $1'];
  const values: unknown[] = [user.tenantId];
  if (from) {
    values.push(from);
    filters.push(`"createdAt" >= $${values.length}`);
  }
  if (params.to) {
    values.push(params.to);
    filters.push(`"createdAt" <= $${values.length}`);
  }
  const pointsByUser = sumByUser(await pgQuery<any>(
    `select "userId", sum(points)::int as points
     from "GamificationPointsLedger"
     where ${filters.join(" and ")}
     group by "userId"`,
    values,
  ));
  if (pointsByUser.size === 0) return { range, audience, entries: [] };

  const users = await pgQuery<any>(
    `select u.id, u.name, u.email, u."teamId",
            (exists (select 1 from "PartnerProfile" p where p."tenantId" = u."tenantId" and p."userId" = u.id)
             or exists (select 1 from "Role" r where r.id = u."roleId" and r.permissions ->> 'isPartnerRole' = 'true')) as "isPartner"
     from "User" u
     where u."tenantId" = $1 and u.id = any($2::text[])`,
    [user.tenantId, [...pointsByUser.keys()]],
  );
  const ranked: Array<{ id: string; name: string | null; email: string | null; teamId: string | null; isPartner: boolean; points: number }> = [];
  for (const row of users) {
    if (audience !== "ALL" && !!row.isPartner !== (audience === "PARTNER")) continue;
    if (!(await userMatchesTargetingConfig(user.tenantId, row.id, settings?.participantConfig, "ALL"))) continue;
    ranked.push({ ...row, points: pointsByUser.get(row.id) ?? 0 });
  }
  if (ranked.length === 0) return { range, audience, entries: [] };
  ranked.sort((a, b) => b.points - a.points);

  if (params.scope === "TEAM") {
    const pointsByTeam = new Map<string, number>();
    const teamNames = new Map<string, string>();
    for (const person of ranked) {
      const teamId = person.teamId ?? "unassigned";
      pointsByTeam.set(teamId, (pointsByTeam.get(teamId) ?? 0) + person.points);
    }
    const teamIds = [...pointsByTeam.keys()].filter((id) => id !== "unassigned");
    if (teamIds.length > 0) {
      const teams = await pgQuery<any>('select id, name from "Team" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, teamIds]);
      teams.forEach((team) => teamNames.set(team.id, team.name));
    }
    const entries = [...pointsByTeam.entries()]
      .map(([teamId, points]) => ({ teamId, teamName: teamId === "unassigned" ? "Unassigned" : teamNames.get(teamId) ?? teamId, points }))
      .sort((a, b) => b.points - a.points);
    return { range, audience, entries };
  }

  // A level counts everything a person ever earned, whatever period is on screen.
  const earnedByUser = cleanLevels(settings?.levels).length
    ? sumByUser(await pgQuery<any>(
      `select "userId", sum(points)::int as points
       from "GamificationPointsLedger"
       where "tenantId" = $1 and "userId" = any($2::text[]) and ("entryType" = 'EARNED' or "triggerEvent" = 'TARGET_TAKEN_BACK')
       group by "userId"`,
      [user.tenantId, ranked.map((person) => person.id)],
    ))
    : new Map<string, number>();

  const named = partnersNamedOnLeaderboard(settings?.leaderboardConfig);
  let hidden = 0;
  const entries = ranked.map((person) => {
    const level = levelFor(settings?.levels, earnedByUser.get(person.id) ?? 0)?.current;
    const shown = person.isPartner && !named
      ? { userId: null, name: `Partner ${(hidden += 1)}`, email: null }
      : { userId: person.id, name: personName(person, "Unknown"), email: person.email ?? null };
    return { ...shown, points: person.points, level: level ? { name: level.name, color: level.color } : null };
  });
  return { range, audience, entries };
}

export const boardTargets = (tenantId: string) => pgQuery<BoardTarget>(`select id, name, weekly, monthly from "Target" where "tenantId" = $1 and "onLeaderboard" and "archivedAt" is null order by lower(name)`, [tenantId]);

/**
 * Staff, or teams, by the share of one target they reached. Everybody on the staff may read this board, so it
 * says the share alone: never the number, nor what is behind it. Null: the target isn't on the board.
 */
export async function getTargetBoard(user: TenantUser, params: { targetId: string; periodType: TargetPeriodType | null; when: "now" | "last"; scope?: "INDIVIDUAL" | "TEAM" }, now = new Date()): Promise<TargetBoard | null> {
  if (!user.tenantId) return null;
  await assertFeatureEnabled(user.tenantId, "gamificationEnabled", { isPlatformAdmin: user.isPlatformAdmin });
  const target = (await boardTargets(user.tenantId)).find((item) => item.id === params.targetId);
  if (!target) return null;
  const periodType: TargetPeriodType = params.periodType && (params.periodType === "WEEK" ? target.weekly : target.monthly) ? params.periodType : target.monthly ? "MONTH" : "WEEK";
  const current = periodStart(workspaceDay(now, await getTenantTimeZone(user.tenantId)), periodType);
  const start = params.when === "last" ? shiftPeriod(current, periodType, -1) : current;
  const base = { target, periodType, when: params.when, label: periodLabel(start, periodType) };
  const team = params.scope === "TEAM";
  const rows = await pgQuery<{ id: string; name: string | null; email: string | null; value: number; goal: number }>(
    team
      ? `select t.id::text as id, t.name, null as email, r.value::float8 as value, r.goal::float8 as goal from "TargetResult" r join "Team" t on t.id::text = r."subjectId" and t."tenantId" = r."tenantId"
          where r."tenantId" = $1 and r."targetId" = $2 and r."periodType" = $3 and r."periodStart" = $4::date and r."subjectType" = 'TEAM' and r.goal > 0`
      : `select u.id, u.name, u.email, r.value::float8 as value, r.goal::float8 as goal from "TargetResult" r join "User" u on u.id = r."subjectId" and u."tenantId" = r."tenantId"
          where r."tenantId" = $1 and r."targetId" = $2 and r."periodType" = $3 and r."periodStart" = $4::date and r."subjectType" = 'PERSON' and r.goal > 0`,
    [user.tenantId, target.id, periodType, start],
  );
  const settings = team ? null : await readGamificationSettings(user);
  const entries: TargetEntry[] = [];
  for (const row of rows) {
    if (!team && !(await userMatchesTargetingConfig(user.tenantId, row.id, settings?.participantConfig, "ALL"))) continue;
    const share = targetShare(row.value, row.goal) ?? 0;
    entries.push(team ? { teamId: row.id, teamName: row.name ?? "Team", share } : { userId: row.id, name: personName(row, "Unknown"), email: row.email, share });
  }
  entries.sort((a, b) => b.share - a.share || (a.name ?? a.teamName ?? "").localeCompare(b.name ?? b.teamName ?? ""));
  return { ...base, entries };
}

function sumByUser(rows: Array<{ userId: string; points: unknown }>) {
  const totals = new Map<string, number>();
  for (const row of rows) totals.set(row.userId, (totals.get(row.userId) ?? 0) + Number(row.points ?? 0));
  return totals;
}
