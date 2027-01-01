import { randomUUID } from "crypto";
import { queryAsSystem } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { withAdvisoryLock, withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { formatTargetValue } from "@/lib/target-words";
import { numberForPerson, numberForTeam, periodEnd, periodLabel, periodStart, shiftPeriod, stepNeeds, targetUnit, TARGET_PERIODS, type TargetDefinition, type TargetNumber, type TargetPeriodType, type TargetStep } from "@/lib/targets";
import { MissingFieldError } from "@/lib/server/designed-reports/engine";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { isUserIncludedInGamification } from "@/lib/server/gamification";
import { reportError } from "@/lib/server/error-reporting";
import { createUserNotification } from "@/lib/server/notifications";
import { startOfWorkspaceDay, workspaceDay } from "@/lib/server/reports/period";
import { countedRowsSql } from "@/lib/server/targets/counting";
import { targetPeople } from "@/lib/server/targets/people";

// Keeps every target's numbers up to date (job targets.refresh, every five minutes, and right after an admin
// saves one). A week or month is counted again and again until it closes, two hours after it ends; then its
// numbers and its points are final. One target at a time, in one transaction, so the numbers and what was
// given for them always agree.

/** Calls and saves of the last minutes still arrive after midnight. */
export const CLOSE_AFTER_MS = 2 * 3_600_000;
/** A period that can't be counted (a field was deleted) is closed with its last numbers after this. */
const GIVE_UP_AFTER_MS = 7 * 86_400_000;
/** The oldest first; the next run takes the rest. */
const PERIODS_PER_RUN = 12;
/** A target changed on its first day was never really counted another way. */
export const FIRST_DAY_MS = 86_400_000;

export type TargetRow = {
  id: string; tenantId: string; name: string; weekly: boolean; monthly: boolean; weeklyRewards: boolean; monthlyRewards: boolean; startsOn: string; endsOn: string | null; archivedAt: Date | null;
};
export type DefinitionRow = { definition: TargetDefinition; createdAt: Date };

/** The definition a period is counted with: the newest one that was there before it began, else the first. */
export function definitionFor(definitions: readonly DefinitionRow[], startsAt: Date): TargetDefinition | null {
  let found = definitions[0] ?? null;
  for (const row of definitions) if (row.createdAt.getTime() <= startsAt.getTime()) found = row;
  return found?.definition ?? null;
}

/** The weeks or months still to be counted, oldest first: from the target's first to the current one or its last. */
export function openPeriods(target: Pick<TargetRow, "startsOn" | "endsOn">, type: TargetPeriodType, today: string, closed: ReadonlySet<string>): string[] {
  const last = target.endsOn && target.endsOn < today ? target.endsOn : today;
  const periods: string[] = [];
  let guard = 0;
  for (let start = periodStart(target.startsOn, type); start <= last && guard < 600; start = shiftPeriod(start, type, 1), guard++) if (!closed.has(start)) periods.push(start);
  return periods;
}

type Reached = { userId: string; periodType: TargetPeriodType; periodStart: string; value: number; goal: number };
type Counted = { person_id: string | null; team_id: string | null; value: string };
const cents = (value: number) => Math.round(value * 100) / 100;

async function countPeriod(tx: TransactionClient, target: TargetRow, type: TargetPeriodType, start: string, definition: TargetDefinition, numbers: TargetNumber[], timeZone: string, now: Date): Promise<Reached[]> {
  const end = periodEnd(start, type);
  const endsAt = startOfWorkspaceDay(shiftPeriod(start, type, 1), timeZone);
  const source = await countedRowsSql(target.tenantId, definition, start, end, timeZone, now);
  const rows = (await tx.query<Counted>(`select person_id, team_id, sum(value)::text as value from (${source.sql}) counted where person_id is not null group by 1, 2`, source.values as any[])).rows;
  const people = await targetPeople(target.tenantId, endsAt < now ? endsAt : now, tx);
  const teamOf = new Map(people.map((person) => [person.id, person.teamId]));

  const byPerson = new Map<string, number>();
  const byTeam = new Map<string, number>();
  for (const row of rows) {
    const value = Number(row.value);
    if (teamOf.has(row.person_id!)) byPerson.set(row.person_id!, (byPerson.get(row.person_id!) ?? 0) + value);
    if (row.team_id) byTeam.set(row.team_id, (byTeam.get(row.team_id) ?? 0) + value);
  }
  const results: Array<{ kind: "PERSON" | "TEAM"; id: string; team: string | null; value: number; goal: number | null }> = [];
  for (const person of people) {
    const goal = numberForPerson(numbers, type, start, person).amount;
    const value = cents(byPerson.get(person.id) ?? 0);
    if (goal !== null || value > 0) results.push({ kind: "PERSON", id: person.id, team: person.teamId, value, goal });
  }
  const teams = new Set([...byTeam.keys(), ...people.flatMap((person) => person.teamId ?? []), ...numbers.filter((row) => row.scope === "TEAM").map((row) => row.subjectId)]);
  for (const team of teams) {
    const goal = numberForTeam(numbers, type, start, team, people);
    const value = cents(byTeam.get(team) ?? 0);
    if (goal !== null || value > 0) results.push({ kind: "TEAM", id: team, team, value, goal });
  }

  const reached = (await tx.query<{ subjectId: string; value: string; goal: string }>(
    `with given as (select * from jsonb_to_recordset($5::jsonb) as x(kind text, id text, team text, value numeric, goal numeric)),
          before as (select "subjectType", "subjectId", "reachedAt" from "TargetResult" where "targetId" = $1 and "periodType" = $3 and "periodStart" = $4::date),
          saved as (
            insert into "TargetResult" ("targetId", "tenantId", "periodType", "periodStart", "subjectType", "subjectId", "teamId", value, goal, "reachedAt", "updatedAt")
            select $1, $2, $3, $4::date, kind, id, team, value, goal, case when goal is not null and value >= goal then $6::timestamptz end, $6::timestamptz from given
            on conflict ("targetId", "periodType", "periodStart", "subjectType", "subjectId") do update
              set "teamId" = excluded."teamId", value = excluded.value, goal = excluded.goal, "reachedAt" = coalesce("TargetResult"."reachedAt", excluded."reachedAt"), "updatedAt" = excluded."updatedAt"
            returning "subjectType", "subjectId", value, goal, "reachedAt")
     select saved."subjectId", saved.value::text as value, saved.goal::text as goal from saved
       left join before on before."subjectType" = saved."subjectType" and before."subjectId" = saved."subjectId"
      where saved."subjectType" = 'PERSON' and saved."reachedAt" is not null and before."reachedAt" is null`,
    [target.id, target.tenantId, type, start, JSON.stringify(results), now],
  )).rows;
  // Somebody whose records all went to others, or who left: nothing of theirs is counted any more.
  await tx.query(
    `delete from "TargetResult" where "targetId" = $1 and "periodType" = $2 and "periodStart" = $3::date and not ("subjectType" || ':' || "subjectId" = any($4::text[]))`,
    [target.id, type, start, results.map((row) => `${row.kind}:${row.id}`)],
  );
  return reached.map((row) => ({ userId: row.subjectId, periodType: type, periodStart: start, value: Number(row.value), goal: Number(row.goal) }));
}

type Given = { id: string; userId: string; percent: number; points: number; badgeId: string | null; userBadgeId: string | null; neededValue: string; takenBackAt: Date | null; releasedAt: Date | null };

const ledgerRow = (tx: TransactionClient, target: TargetRow, given: { id: string; userId: string }, points: number, back: boolean) => tx.query(
  `insert into "GamificationPointsLedger" (id, "tenantId", "userId", points, "entryType", "sourceEntityType", "sourceEntityId", "triggerEvent", "createdBy", "createdAt")
   values ($1, $2, $3, $4, $5, 'TARGET_STEP', $6, $7, null, now())`,
  [randomUUID(), target.tenantId, given.userId, back ? -points : points, back ? "MANUAL_ADJUSTMENT" : "EARNED", given.id, back ? "TARGET_TAKEN_BACK" : "TARGET_REACHED"],
);

async function giveBadge(tx: TransactionClient, target: TargetRow, type: TargetPeriodType, start: string, timeZone: string, userId: string, badgeId: string | null): Promise<string | null> {
  if (!badgeId) return null;
  const rows = (await tx.query<{ id: string }>(
    `insert into "UserBadge" (id, "tenantId", "userId", "badgeId", "earnedAt", "sourcePeriodStart", "sourcePeriodEnd")
     select $1, $2, $3, b.id, now(), $5, $6 from "Badge" b where b.id = $4 and b."tenantId" = $2
     on conflict ("tenantId", "userId", "badgeId", "sourcePeriodStart") do nothing returning id`,
    [randomUUID(), target.tenantId, userId, badgeId, startOfWorkspaceDay(start, timeZone), startOfWorkspaceDay(shiftPeriod(start, type, 1), timeZone)],
  )).rows;
  return rows[0]?.id ?? null;
}

/**
 * Gives what a result has earned and takes back what it no longer has. Points come at once and go when the
 * number drops below what was needed; a number raised later takes nothing back.
 */
async function settleRewards(tx: TransactionClient, target: TargetRow, type: TargetPeriodType, start: string, steps: TargetStep[], timeZone: string, takesPart: (userId: string, tx: TransactionClient) => Promise<boolean>) {
  const results = (await tx.query<{ userId: string; value: string; goal: string | null }>(
    `select "subjectId" as "userId", value::text as value, goal::text as goal from "TargetResult" where "targetId" = $1 and "periodType" = $2 and "periodStart" = $3::date and "subjectType" = 'PERSON'`, [target.id, type, start])).rows;
  const given = (await tx.query<Given>(
    `select id, "userId", percent, points, "badgeId", "userBadgeId", "neededValue"::text as "neededValue", "takenBackAt", "releasedAt" from "TargetRewardGiven" where "targetId" = $1 and "periodType" = $2 and "periodStart" = $3::date`, [target.id, type, start])).rows;
  const valueOf = new Map(results.map((row) => [row.userId, Number(row.value)]));
  const known = new Map(given.map((row) => [`${row.userId}:${row.percent}`, row]));

  for (const row of given) {
    // Released points are the person's for good: the target was archived, or its weeks were switched off, and came back.
    if (row.takenBackAt || row.releasedAt || (valueOf.get(row.userId) ?? 0) >= Number(row.neededValue)) continue;
    if (row.points) await ledgerRow(tx, target, row, row.points, true);
    if (row.userBadgeId) await tx.query(`delete from "UserBadge" where id = $1 and "tenantId" = $2`, [row.userBadgeId, target.tenantId]);
    await tx.query(`update "TargetRewardGiven" set "takenBackAt" = now(), "userBadgeId" = null where id = $1`, [row.id]);
  }
  for (const row of results) {
    const goal = row.goal === null ? null : Number(row.goal);
    if (!goal) continue;
    for (const step of steps) {
      const needs = stepNeeds(goal, step.percent);
      if (Number(row.value) < needs || !(await takesPart(row.userId, tx))) continue;
      const earlier = known.get(`${row.userId}:${step.percent}`);
      if (earlier) {
        // Taken back before and earned again. (One taken back a moment ago is below what it needed, so it isn't here unless the number was lowered.)
        const back = (await tx.query(`update "TargetRewardGiven" set "takenBackAt" = null, "releasedAt" = null, points = $2, "badgeId" = $3, "neededValue" = $4, "givenAt" = now() where id = $1 and "takenBackAt" is not null returning id`, [earlier.id, step.points, step.badgeId, needs])).rows;
        if (!back.length) continue;
        if (step.points) await ledgerRow(tx, target, earlier, step.points, false);
        const badge = await giveBadge(tx, target, type, start, timeZone, row.userId, step.badgeId);
        if (badge) await tx.query(`update "TargetRewardGiven" set "userBadgeId" = $2 where id = $1`, [earlier.id, badge]);
        continue;
      }
      const id = randomUUID();
      const badge = await giveBadge(tx, target, type, start, timeZone, row.userId, step.badgeId);
      await tx.query(
        `insert into "TargetRewardGiven" (id, "tenantId", "targetId", "userId", "periodType", "periodStart", percent, points, "badgeId", "userBadgeId", "neededValue")
         values ($1, $2, $3, $4, $5, $6::date, $7, $8, $9, $10, $11)`,
        [id, target.tenantId, target.id, row.userId, type, start, step.percent, step.points, step.badgeId, badge, needs]);
      if (step.points) await ledgerRow(tx, target, { id, userId: row.userId }, step.points, false);
    }
  }
}

const REASON = "A field, status or stage it counts by isn't in this workspace any more. Edit what the target counts.";

const TOO_LONG = "Counting it takes too long. The CRM keeps trying.";
/** A run stops after this many periods that took too long; the next one starts with those it didn't get to. */
const SLOW_PER_RUN = 2;
const tookTooLong = (error: unknown) => [(error as any)?.code, (error as any)?.cause?.code].includes("57014");

/** Counts one target's open weeks and months. Null when another worker is at it. */
export async function refreshTarget(tenantId: string, targetId: string, now = new Date(), limitMs = 30_000): Promise<{ periods: number; reached: number } | null> {
  return runWithTenantContext({ tenantId, userId: null, roleId: null }, async () => {
    const [timeZone, rewardsAllowed] = await Promise.all([getTenantTimeZone(tenantId), isFeatureEnabledForTenant(tenantId, "gamificationEnabled")]);
    const system = { id: "system", tenantId } as any;
    const partOf = new Map<string, Promise<boolean>>();
    const takesPart = (userId: string, tx: TransactionClient) => {
      let answer = partOf.get(userId);
      if (!answer) partOf.set(userId, (answer = isUserIncludedInGamification(system, userId, tx)));
      return answer;
    };
    const today = workspaceDay(now, timeZone);

    const done = await withTransaction({ id: "", tenantId }, (tx) => withAdvisoryLock(tx, `target:${targetId}`, async () => {
      await tx.query("select set_config('statement_timeout', $1, true)", [String(limitMs)]);
      const target = (await tx.query<TargetRow>(`select *, "startsOn"::text as "startsOn", "endsOn"::text as "endsOn" from "Target" where id = $1 and "tenantId" = $2 and "archivedAt" is null for update`, [targetId, tenantId])).rows[0];
      if (!target) return { target: null, periods: 0, reached: [] as Reached[], unit: "count" as const };
      const definitions = (await tx.query<DefinitionRow>(`select definition, "createdAt" from "TargetDefinition" where "targetId" = $1 order by "createdAt", id`, [targetId])).rows;
      const numbers = (await tx.query<TargetNumber>(`select "periodType", scope, "subjectId", repeats, "periodStart"::text as "periodStart", amount::float8 as amount, "endsBefore"::text as "endsBefore" from "TargetNumber" where "targetId" = $1`, [targetId])).rows;
      const steps = (await tx.query<TargetStep>(`select "periodType", percent, points, "badgeId" from "TargetRewardStep" where "targetId" = $1 order by percent`, [targetId])).rows;
      const known = (await tx.query<{ type: TargetPeriodType; start: string; final: boolean; problem: string | null }>(`select "periodType" as type, "periodStart"::text as start, "finalAt" is not null as final, problem from "TargetPeriod" where "targetId" = $1`, [targetId])).rows;
      const closed = known.filter((row) => row.final);
      const slowBefore = new Set(known.filter((row) => row.problem === TOO_LONG).map((row) => `${row.type}:${row.start}`));

      const reached: Reached[] = [];
      let periods = 0, slow = 0;
      for (const type of TARGET_PERIODS) {
        if (!(type === "WEEK" ? target.weekly : target.monthly)) continue;
        const open = openPeriods(target, type, today, new Set(closed.filter((row) => row.type === type).map((row) => row.start)));
        // One that took too long the last time comes after the others.
        const inTurn = [false, true].flatMap((late) => open.filter((start) => slowBefore.has(`${type}:${start}`) === late));
        for (const start of inTurn.slice(0, PERIODS_PER_RUN)) {
          if (slow >= SLOW_PER_RUN) break;
          periods++;
          const definition = definitionFor(definitions, startOfWorkspaceDay(start, timeZone));
          const endedFor = now.getTime() - startOfWorkspaceDay(shiftPeriod(start, type, 1), timeZone).getTime();
          let problem: string | null = null;
          await tx.query("savepoint one_period");
          try {
            if (!definition) throw new MissingFieldError("definition");
            reached.push(...(await countPeriod(tx, target, type, start, definition, numbers, timeZone, now)));
            await tx.query("release savepoint one_period");
          } catch (error) {
            await tx.query("rollback to savepoint one_period");
            // Anything else (a lost connection) is for the next run, and for whoever runs the servers.
            if (error instanceof MissingFieldError) problem = REASON;
            else if (tookTooLong(error)) {
              slow++;
              problem = TOO_LONG;
              reportError(error, { job: "targets.refresh", targetId, tenantId, periodType: type, periodStart: start });
            } else throw error;
          }
          const final = endedFor >= (problem ? GIVE_UP_AFTER_MS : CLOSE_AFTER_MS);
          if (!problem && rewardsAllowed && (type === "WEEK" ? target.weeklyRewards : target.monthlyRewards)) await settleRewards(tx, target, type, start, steps.filter((step) => step.periodType === type), timeZone, takesPart);
          await tx.query(
            `insert into "TargetPeriod" ("targetId", "tenantId", "periodType", "periodStart", "countedAt", "finalAt", problem) values ($1, $2, $3, $4::date, $5, $6, $7)
             on conflict ("targetId", "periodType", "periodStart") do update set "countedAt" = coalesce(excluded."countedAt", "TargetPeriod"."countedAt"), "finalAt" = excluded."finalAt", problem = excluded.problem`,
            [targetId, tenantId, type, start, problem ? null : now, final ? now : null, problem]);
          if (final) await tx.query(`update "TargetRewardGiven" set "releasedAt" = $4 where "targetId" = $1 and "periodType" = $2 and "periodStart" = $3::date and "releasedAt" is null`, [targetId, type, start, now]);
        }
      }
      const latest = definitions.at(-1)?.definition;
      return { target, periods, reached, unit: latest ? targetUnit(latest) : ("count" as const) };
    }));
    if (!done) return null;
    for (const item of done.reached) {
      await createUserNotification({
        tenantId, userId: item.userId, category: "TARGETS", title: `You reached your target: ${done.target!.name}`,
        message: `${formatTargetValue(item.value, done.unit)} of ${formatTargetValue(item.goal, done.unit)} for ${periodLabel(item.periodStart, item.periodType)}.`,
        data: { event: "TARGET_REACHED", targetId, periodType: item.periodType, periodStart: item.periodStart, url: `/dashboard/targets/${targetId}?period=${item.periodType}&start=${item.periodStart}` },
      }).catch((error) => reportError(error, { job: "targets.refresh", targetId }));
    }
    return { periods: done.periods, reached: done.reached.length };
  });
}

/** The job: every target of every workspace that has something left to count. One that fails doesn't stop the others. */
export async function refreshAllTargets(limitMs = 4 * 60_000, now = new Date()): Promise<{ targets: number; failed: number; left: number }> {
  const until = Date.now() + limitMs;
  // The longest not counted first, so a slow one can't keep the others waiting run after run.
  const rows = await queryAsSystem<{ id: string; tenantId: string }>(
    `select t.id, t."tenantId" from "Target" t left join lateral (select max("countedAt") as at from "TargetPeriod" p where p."targetId" = t.id) counted on true
      where t."archivedAt" is null and (t."endsOn" is null or t."endsOn" > current_date - 45) order by counted.at nulls first, t.id`);
  const outcome = { targets: 0, failed: 0, left: 0 };
  for (const [index, row] of rows.entries()) {
    if (Date.now() > until) { outcome.left = rows.length - index; break; }
    try {
      if (await refreshTarget(row.tenantId, row.id, now)) outcome.targets++;
    } catch (error) {
      outcome.failed++;
      reportError(error, { job: "targets.refresh", targetId: row.id, tenantId: row.tenantId });
    }
  }
  return outcome;
}
