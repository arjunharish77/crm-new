import { LIST_LIMIT, type MoreEnv, type Row } from "@/lib/server/reports/more/env";
import { targetResults, type ResultRow } from "@/lib/server/targets/progress";
import { TARGET_VALUE_TYPE } from "@/lib/target-words";

// How people and teams did against their targets: every week and month that shares a day with the chosen dates.
// Whose results somebody sees is decided in lib/server/targets/progress.ts.

const ROWS = 2_000;
const cells = (row: ResultRow): Row => ({
  targetId: row.targetId, periodType: row.periodType, periodStart: row.periodStart, target: row.target, period: row.label, team: row.team, value: row.value, goal: row.goal, share: row.share === null ? null : row.share / 100,
  state: row.goal === null ? "No number set" : row.reached ? "Reached" : row.closed ? "Not reached" : "Running", __types: { value: TARGET_VALUE_TYPE[row.unit], goal: TARGET_VALUE_TYPE[row.unit] },
});

export async function targetsReport(env: MoreEnv) {
  const { from, to, ownerIds, teamId } = env.filters;
  const rows = await targetResults(env.user as any, { from, to, ownerIds, teamId }, ROWS);
  const cut = rows.length > ROWS;
  const listed = rows.slice(0, ROWS);
  const people = listed.filter((row) => row.kind === "PERSON" && row.goal !== null);
  const teams = listed.filter((row) => row.kind === "TEAM" && row.goal !== null);

  const byPeriod = new Map<string, Row & { reached: number; people: number }>();
  const byPerson = new Map<string, { person: string; reached: number; targets: number }>();
  for (const row of people) {
    const key = `${row.targetId}:${row.periodType}:${row.periodStart}`;
    const sum = byPeriod.get(key) ?? { targetId: row.targetId, periodType: row.periodType, periodStart: row.periodStart, target: row.target, period: row.label, reached: 0, people: 0, state: row.closed ? "Closed" : "Running" };
    sum.people++; if (row.reached) sum.reached++;
    byPeriod.set(key, sum);
    const own = byPerson.get(row.id) ?? { person: row.name, reached: 0, targets: 0 };
    own.targets++; if (row.reached) own.reached++;
    byPerson.set(row.id, own);
  }
  const reached = people.filter((row) => row.reached).length;
  return {
    totals: { targets: new Set(listed.map((row) => row.targetId)).size, results: people.length, reached, people: byPerson.size, teams: teams.length, teamsReached: teams.filter((row) => row.reached).length },
    targets: [...byPeriod.values()].map((row): Row => ({ ...row, reachedShare: row.reached / row.people })),
    people: people.map((row): Row => ({ personId: row.id, person: row.name, ...cells(row) })),
    teams: teams.map((row): Row => ({ ...cells(row), team: row.name })),
    byPerson: [...byPerson.values()].filter((row) => row.reached).sort((a, b) => b.reached - a.reached || a.person.localeCompare(b.person)).slice(0, LIST_LIMIT),
    cut,
  };
}
