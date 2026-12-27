import { randomUUID } from "crypto";
import { z } from "zod";
import { query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { reportError } from "@/lib/server/error-reporting";
import { workspaceDay } from "@/lib/server/reports/period";
import { checkTargetDefinition, targetDescriber } from "@/lib/server/targets/definition";
import { TargetError } from "@/lib/server/targets/errors";
import { targetPeople } from "@/lib/server/targets/people";
import { FIRST_DAY_MS, openPeriods, refreshTarget, type TargetRow } from "@/lib/server/targets/refresh";
import { addDays, isDay, numberForPerson, numberForTeam, numberRow, periodLabel, periodStart, shiftPeriod, TARGET_PERIODS, TARGET_SCOPES, targetUnit, type TargetDefinition, type TargetNumber, type TargetPeriodType, type TargetScope, type TargetStep, type TargetUnit } from "@/lib/targets";

// Setting targets up. Admins only: the routes check that, and nothing here decides who may see a result.

type Admin = { id: string; tenantId: string | null } & Record<string, any>;
const tenantOf = (user: Admin) => { if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED"); return user.tenantId; };

const day = z.string().refine(isDay, "Choose a date");
const step = z.object({ periodType: z.enum(TARGET_PERIODS), percent: z.number().int().min(1).max(1000), points: z.number().int().min(0).max(1_000_000), badgeId: z.string().max(100).nullish() });
export const targetInputSchema = z.object({
  name: z.string().trim().min(1, "Give the target a name.").max(80, "The name can have up to 80 letters."),
  note: z.string().trim().max(300, "The note can have up to 300 letters.").nullish(),
  weekly: z.boolean(), monthly: z.boolean(), weeklyRewards: z.boolean().default(false), monthlyRewards: z.boolean().default(false), onLeaderboard: z.boolean().default(false),
  startsOn: day, endsOn: day.nullish(), definition: z.unknown(), steps: z.array(step).max(20, "A target can have up to 20 steps.").default([]),
});

export type TargetView = {
  id: string; name: string; note: string | null; weekly: boolean; monthly: boolean; weeklyRewards: boolean; monthlyRewards: boolean; onLeaderboard: boolean;
  startsOn: string; endsOn: string | null; archivedAt: string | null; createdAt: string;
  definition: TargetDefinition; unit: TargetUnit; counts: string;
  /** Set when what is counted was changed and the running week or month still counts the earlier way. */
  changesFrom: string | null;
  steps: TargetStep[]; problem: string | null; countedAt: string | null; peopleWithNumber: number;
};

const COLUMNS = `t.id, t."tenantId", t.name, t.note, t.weekly, t.monthly, t."weeklyRewards", t."monthlyRewards", t."onLeaderboard", t."startsOn"::text as "startsOn", t."endsOn"::text as "endsOn", t."archivedAt", t."createdAt"`;
type Stored = TargetRow & { note: string | null; onLeaderboard: boolean; createdAt: Date };

const stepsOf = (tenantId: string, client?: Queryable) => query<TargetStep & { targetId: string }>(`select "targetId", "periodType", percent, points, "badgeId" from "TargetRewardStep" where "tenantId" = $1 order by "periodType" desc, percent`, [tenantId], client);
export const numbersOf = (tenantId: string, targetIds: string[] | null = null, client?: Queryable) => query<TargetNumber & { targetId: string }>(
  `select "targetId", "periodType", scope, "subjectId", repeats, "periodStart"::text as "periodStart", amount::float8 as amount, "endsBefore"::text as "endsBefore" from "TargetNumber" where "tenantId" = $1${targetIds ? ` and "targetId" = any($2::text[])` : ""}`, targetIds ? [tenantId, targetIds] : [tenantId], client);

export async function listTargets(user: Admin, options: { archived?: boolean; id?: string } = {}): Promise<TargetView[]> {
  const tenantId = tenantOf(user);
  const where = options.id ? "t.id = $2" : `($2::text is null) and t."archivedAt" is ${options.archived ? "not " : ""}null`;
  const [timeZone, rows, definitions, steps, numbers, periods, people] = await Promise.all([
    getTenantTimeZone(tenantId),
    query<Stored>(`select ${COLUMNS} from "Target" t where t."tenantId" = $1 and ${where} order by lower(t.name)`, [tenantId, options.id ?? null]),
    query<{ targetId: string; definition: TargetDefinition; createdAt: Date }>(`select "targetId", definition, "createdAt" from "TargetDefinition" where "tenantId" = $1 order by "createdAt", id`, [tenantId]),
    stepsOf(tenantId), numbersOf(tenantId),
    query<{ targetId: string; problem: string | null; countedAt: Date | null }>(`select "targetId", max(problem) filter (where "finalAt" is null) as problem, max("countedAt") as "countedAt" from "TargetPeriod" where "tenantId" = $1 group by "targetId"`, [tenantId]),
    targetPeople(tenantId),
  ]);
  const describe = targetDescriber(user);
  const today = workspaceDay(new Date(), timeZone);
  return Promise.all(rows.map(async (row) => {
    const versions = definitions.filter((item) => item.targetId === row.id);
    const latest = versions.at(-1)!;
    const own = numbers.filter((item) => item.targetId === row.id);
    const counted = periods.find((item) => item.targetId === row.id);
    const types = TARGET_PERIODS.filter((type) => (type === "WEEK" ? row.weekly : row.monthly));
    // A changed definition waits for the next week or month; the nearest one is named.
    const changed = versions.length > 1 ? workspaceDay(latest.createdAt, timeZone) : null;
    const waits = changed ? types.map((type) => shiftPeriod(periodStart(changed, type), type, 1)).filter((start) => start > today).sort()[0] ?? null : null;
    return {
      id: row.id, name: row.name, note: row.note, weekly: row.weekly, monthly: row.monthly, weeklyRewards: row.weeklyRewards, monthlyRewards: row.monthlyRewards, onLeaderboard: row.onLeaderboard,
      startsOn: row.startsOn, endsOn: row.endsOn, archivedAt: row.archivedAt?.toISOString() ?? null, createdAt: row.createdAt.toISOString(),
      definition: latest.definition, unit: targetUnit(latest.definition), counts: await describe(latest.definition), changesFrom: waits,
      steps: steps.filter((item) => item.targetId === row.id).map(({ targetId: _, ...item }) => item),
      problem: counted?.problem ?? null, countedAt: counted?.countedAt?.toISOString() ?? null,
      peopleWithNumber: people.filter((person) => types.some((type) => numberForPerson(own, type, periodStart(row.startsOn > today ? row.startsOn : today, type), person).amount !== null)).length,
    };
  }));
}

export async function getTarget(user: Admin, id: string): Promise<TargetView> {
  const [target] = await listTargets(user, { id });
  if (!target) throw new TargetError("This target isn't there any more.", null, 404);
  return target;
}

/** A saved target is counted at once, so its page and My day don't wait for the next run. */
export async function countNow(tenantId: string, ids: string[]) {
  for (const id of ids.slice(0, 20)) await refreshTarget(tenantId, id).catch((error) => reportError(error, { job: "targets.refresh", targetId: id }));
}

const nameTaken = (error: unknown) => (error as { code?: string; cause?: { code?: string } })?.code === "23505" || (error as any)?.cause?.code === "23505" || /Target_name/.test(String((error as Error)?.message));

function parse(input: unknown) {
  const parsed = targetInputSchema.safeParse(input);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const part = issue.path[0] === "name" ? "name" : issue.path[0] === "steps" ? "rewards" : "periods";
    throw new TargetError(part === "rewards" && issue.path.length > 1 ? "Check the steps: a share from 1 to 1000% and points from 0 to 10,00,000." : issue.message, part);
  }
  const data = parsed.data;
  if (!data.weekly && !data.monthly) throw new TargetError("Choose a weekly number, a monthly one or both.", "periods");
  if (data.endsOn && data.endsOn < data.startsOn) throw new TargetError("The end date is before the start date.", "periods");
  const seen = new Set<string>();
  for (const item of data.steps) {
    if (seen.has(`${item.periodType}:${item.percent}`)) throw new TargetError(`${item.percent}% is there twice. Give each step its own share.`, "rewards");
    seen.add(`${item.periodType}:${item.percent}`);
    if (!item.points && !item.badgeId) throw new TargetError(`Give the ${item.percent}% step points or a badge.`, "rewards");
  }
  for (const [type, on, label] of [["WEEK", data.weekly && data.weeklyRewards, "weekly"], ["MONTH", data.monthly && data.monthlyRewards, "monthly"]] as const) {
    if (on && !data.steps.some((item) => item.periodType === type)) throw new TargetError(`Add at least one step for the ${label} rewards, or switch them off.`, "rewards");
  }
  return data;
}

async function saveSteps(tx: Queryable, tenantId: string, targetId: string, steps: z.output<typeof step>[]) {
  const badges = [...new Set(steps.flatMap((item) => item.badgeId ?? []))];
  if (badges.length) {
    const known = await query<{ id: string }>(`select id from "Badge" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, badges], tx);
    if (known.length !== badges.length) throw new TargetError("One of the badges was deleted. Choose another.", "rewards");
  }
  await tx.query(`delete from "TargetRewardStep" where "targetId" = $1 and "tenantId" = $2`, [targetId, tenantId]);
  for (const item of steps) await tx.query(
    `insert into "TargetRewardStep" (id, "tenantId", "targetId", "periodType", percent, points, "badgeId") values ($1, $2, $3, $4, $5, $6, $7)`,
    [randomUUID(), tenantId, targetId, item.periodType, item.percent, item.points, item.badgeId ?? null]);
}

export const MOST_TARGETS = 200;

export async function createTarget(user: Admin, input: unknown): Promise<TargetView> {
  const tenantId = tenantOf(user);
  const data = parse(input);
  const definition = await checkTargetDefinition(user, data.definition);
  const today = workspaceDay(new Date(), await getTenantTimeZone(tenantId));
  if (data.startsOn < periodStart(today, "MONTH")) throw new TargetError("A target can start this month or later. Earlier weeks and months can't be counted.", "periods");
  if (data.startsOn > addDays(today, 730)) throw new TargetError("Choose a start date within the next two years.", "periods");
  const id = randomUUID();
  try {
    await withTransaction(user as any, async (tx) => {
      const count = (await tx.query<{ n: number }>(`select count(*)::int as n from "Target" where "tenantId" = $1 and "archivedAt" is null`, [tenantId])).rows[0].n;
      if (count >= MOST_TARGETS) throw new TargetError(`A workspace can have ${MOST_TARGETS} targets at a time. Delete one you no longer use.`);
      const row = (await tx.query(
        `insert into "Target" (id, "tenantId", name, note, weekly, monthly, "weeklyRewards", "monthlyRewards", "onLeaderboard", "startsOn", "endsOn", "createdBy")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10::date, $11::date, $12) returning *`,
        [id, tenantId, data.name, data.note || null, data.weekly, data.monthly, data.weekly && data.weeklyRewards, data.monthly && data.monthlyRewards, data.onLeaderboard, data.startsOn, data.endsOn ?? null, user.id])).rows[0];
      await tx.query(`insert into "TargetDefinition" (id, "tenantId", "targetId", definition, "createdBy") values ($1, $2, $3, $4, $5)`, [randomUUID(), tenantId, id, JSON.stringify(definition), user.id]);
      await saveSteps(tx as Queryable, tenantId, id, data.steps);
      await createAuditLog(user as any, "CREATE", "TARGET", id, null, { ...row, definition, steps: data.steps }, null, tx as Queryable);
    });
  } catch (error) {
    if (nameTaken(error)) throw new TargetError("Another target has this name. Give this one its own.", "name");
    throw error;
  }
  return getTarget(user, id);
}

/** What stays open when a target stops: the points given so far are the people's, and nothing is taken back any more. */
const release = (tx: Queryable, targetId: string, type: TargetPeriodType | null) => tx.query(`update "TargetRewardGiven" set "releasedAt" = now() where "targetId" = $1 and "releasedAt" is null${type ? ` and "periodType" = $2` : ""}`, type ? [targetId, type] : [targetId]);

/**
 * Weeks and months that ended while a target was deleted, or while it had no weekly (or monthly) number, are closed
 * as they are: nobody worked towards them, so switching it on again doesn't count them or give points for them.
 * `offSince` is the day it stopped; what had ended before that day is still counted. Null closes all that ended.
 */
async function closeGap(tx: Queryable, tenantId: string, target: Pick<TargetRow, "startsOn" | "endsOn"> & { id: string }, type: TargetPeriodType, today: string, offSince: string | null) {
  const ended = openPeriods(target, type, today, new Set()).filter((start) => {
    const next = shiftPeriod(start, type, 1);
    return next <= today && (!offSince || next > offSince);
  });
  if (ended.length) await tx.query(
    `insert into "TargetPeriod" ("targetId", "tenantId", "periodType", "periodStart", "finalAt") select $1, $2, $3, start::date, now() from unnest($4::text[]) as start
     on conflict ("targetId", "periodType", "periodStart") do update set "finalAt" = coalesce("TargetPeriod"."finalAt", excluded."finalAt"), problem = null`, [target.id, tenantId, type, ended]);
}

export async function updateTarget(user: Admin, id: string, input: unknown): Promise<TargetView> {
  const tenantId = tenantOf(user);
  const before = await getTarget(user, id);
  if (before.archivedAt) throw new TargetError("Restore this target before you change it.");
  const data = parse(input);
  const definition = await checkTargetDefinition(user, data.definition);
  const today = workspaceDay(new Date(), await getTenantTimeZone(tenantId));
  if (data.startsOn !== before.startsOn) {
    if (data.startsOn < periodStart(today, "MONTH")) throw new TargetError("A target can start this month or later. Earlier weeks and months can't be counted.", "periods");
    const closed = await queryOne(`select 1 as yes from "TargetPeriod" where "targetId" = $1 and "tenantId" = $2 and "finalAt" is not null limit 1`, [id, tenantId]);
    if (closed) throw new TargetError("The start date can't change once a week or month of this target has closed.", "periods");
  }
  if (data.endsOn && data.endsOn !== before.endsOn && data.endsOn < today) throw new TargetError("Choose today or a later day as the end date.", "periods");
  const changed = JSON.stringify(definition) !== JSON.stringify(before.definition);
  try {
    await withTransaction(user as any, async (tx) => {
      // The job counts under the same row lock, so it never reads half a change.
      await tx.query(`select 1 from "Target" where id = $1 and "tenantId" = $2 for update`, [id, tenantId]);
      await tx.query(
        `update "Target" set name = $3, note = $4, weekly = $5, monthly = $6, "weeklyRewards" = $7, "monthlyRewards" = $8, "onLeaderboard" = $9, "startsOn" = $10::date, "endsOn" = $11::date, "updatedAt" = now() where id = $1 and "tenantId" = $2`,
        [id, tenantId, data.name, data.note || null, data.weekly, data.monthly, data.weekly && data.weeklyRewards, data.monthly && data.monthlyRewards, data.onLeaderboard, data.startsOn, data.endsOn ?? null]);
      for (const [type, was, is] of [["WEEK", before.weekly, data.weekly], ["MONTH", before.monthly, data.monthly]] as const) {
        if (!was && is) await closeGap(tx as Queryable, tenantId, { id, startsOn: data.startsOn, endsOn: data.endsOn ?? null }, type, today, null);
        if (!was || is) continue;
        await release(tx as Queryable, id, type);
        await tx.query(`delete from "TargetResult" r where r."targetId" = $1 and r."periodType" = $2 and not exists (select 1 from "TargetPeriod" p where p."targetId" = r."targetId" and p."periodType" = r."periodType" and p."periodStart" = r."periodStart" and p."finalAt" is not null)`, [id, type]);
        await tx.query(`delete from "TargetPeriod" where "targetId" = $1 and "periodType" = $2 and "finalAt" is null`, [id, type]);
      }
      if (data.startsOn > before.startsOn) for (const type of TARGET_PERIODS) {
        const first = periodStart(data.startsOn, type);
        await tx.query(`delete from "TargetResult" where "targetId" = $1 and "periodType" = $2 and "periodStart" < $3::date`, [id, type, first]);
        await tx.query(`delete from "TargetPeriod" where "targetId" = $1 and "periodType" = $2 and "periodStart" < $3::date`, [id, type, first]);
        await tx.query(`update "TargetRewardGiven" set "releasedAt" = now() where "targetId" = $1 and "periodType" = $2 and "periodStart" < $3::date and "releasedAt" is null`, [id, type, first]);
      }
      if (changed) {
        const versions = (await tx.query<{ id: string }>(`select id from "TargetDefinition" where "targetId" = $1 order by "createdAt" desc, id desc`, [id])).rows;
        // Within a day of making the target, or before it starts: nobody has worked towards the first version yet.
        const fresh = versions.length === 1 && (Date.now() - Date.parse(before.createdAt) < FIRST_DAY_MS || before.startsOn > today);
        if (fresh) await tx.query(`update "TargetDefinition" set definition = $2 where id = $1`, [versions[0].id, JSON.stringify(definition)]);
        else await tx.query(`insert into "TargetDefinition" (id, "tenantId", "targetId", definition, "createdBy") values ($1, $2, $3, $4, $5)`, [randomUUID(), tenantId, id, JSON.stringify(definition), user.id]);
      }
      await saveSteps(tx as Queryable, tenantId, id, data.steps);
      await createAuditLog(user as any, "UPDATE", "TARGET", id, before, { ...data, definition }, null, tx as Queryable);
    });
  } catch (error) {
    if (nameTaken(error)) throw new TargetError("Another target has this name. Give this one its own.", "name");
    throw error;
  }
  await countNow(tenantId, [id]);
  return getTarget(user, id);
}

/** Deleting keeps it: its past weeks and months stay in the report, and it can be restored. */
export async function archiveTarget(user: Admin, id: string) {
  const tenantId = tenantOf(user);
  await withTransaction(user as any, async (tx) => {
    const row = (await tx.query(`update "Target" set "archivedAt" = now(), "updatedAt" = now() where id = $1 and "tenantId" = $2 and "archivedAt" is null returning id, name`, [id, tenantId])).rows[0];
    if (!row) throw new TargetError("This target isn't there any more.", null, 404);
    await release(tx as Queryable, id, null);
    await createAuditLog(user as any, "DELETE", "TARGET", id, row, null, null, tx as Queryable);
  });
}

export async function restoreTarget(user: Admin, id: string): Promise<TargetView> {
  const tenantId = tenantOf(user);
  const timeZone = await getTenantTimeZone(tenantId);
  try {
    await withTransaction(user as any, async (tx) => {
      const was = (await tx.query<TargetRow>(`select *, "startsOn"::text as "startsOn", "endsOn"::text as "endsOn" from "Target" where id = $1 and "tenantId" = $2 and "archivedAt" is not null for update`, [id, tenantId])).rows[0];
      if (!was) throw new TargetError("This target isn't there any more.", null, 404);
      const row = (await tx.query(`update "Target" set "archivedAt" = null, "updatedAt" = now() where id = $1 and "tenantId" = $2 returning id, name`, [id, tenantId])).rows[0];
      for (const type of TARGET_PERIODS) if (type === "WEEK" ? was.weekly : was.monthly) await closeGap(tx as Queryable, tenantId, was, type, workspaceDay(new Date(), timeZone), workspaceDay(was.archivedAt!, timeZone));
      await createAuditLog(user as any, "RESTORE", "TARGET", id, null, row, null, tx as Queryable);
    });
  } catch (error) {
    if (nameTaken(error)) throw new TargetError("Another target has this name now. Rename that one first.", "name", 409);
    throw error;
  }
  await countNow(tenantId, [id]);
  return getTarget(user, id);
}

// ---- Numbers ----

export type NumberCell = { amount: number | null; from: TargetScope | null; onlyThis: boolean };
export type NumbersView = {
  target: Pick<TargetView, "id" | "name" | "unit" | "weekly" | "monthly" | "startsOn" | "endsOn">; periodType: TargetPeriodType; periodStart: string; label: string; canChange: boolean;
  /** Why the numbers can only be read, so the page can say it. */
  closedBecause: "over" | "deleted" | null; periods: Array<{ start: string; label: string }>; before: string;
  everyone: NumberCell; teams: Array<{ id: string; name: string; each: NumberCell; together: NumberCell; sum: number | null }>;
  people: Array<{ id: string; name: string; teamId: string | null } & NumberCell>;
};

const numberSchema = z.array(z.object({
  periodType: z.enum(TARGET_PERIODS), scope: z.enum(TARGET_SCOPES), subjectId: z.string().max(100).default(""), repeats: z.boolean(), periodStart: day,
  /** null: this one has no number. Left out with `clear`: go back to the team's or everyone's. */
  amount: z.number().positive("A number has to be more than 0.").max(9_999_999_999).nullable().optional(), clear: z.boolean().optional(),
})).min(1).max(2000);
export type NumberChange = z.output<typeof numberSchema>[number];

function cellOf(numbers: TargetNumber[], type: TargetPeriodType, start: string, scope: TargetScope, subjectId: string): NumberCell {
  const row = numberRow(numbers, type, start, scope, subjectId);
  return { amount: row?.amount ?? null, from: row ? scope : null, onlyThis: Boolean(row && !row.repeats) };
}

export async function targetNumbers(user: Admin, id: string, type: TargetPeriodType | null, wanted: string | null): Promise<NumbersView> {
  const tenantId = tenantOf(user);
  const [target, numbers, people, teams, timeZone] = await Promise.all([
    getTarget(user, id), numbersOf(tenantId, [id]), targetPeople(tenantId),
    query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 order by lower(name)`, [tenantId]), getTenantTimeZone(tenantId),
  ]);
  const periodType: TargetPeriodType = type && (type === "WEEK" ? target.weekly : target.monthly) ? type : target.monthly ? "MONTH" : "WEEK";
  const current = periodStart(workspaceDay(new Date(), timeZone), periodType);
  const first = periodStart(target.startsOn, periodType);
  const start = wanted && isDay(wanted) ? periodStart(wanted, periodType) : first > current ? first : current;
  return {
    target: { id: target.id, name: target.name, unit: target.unit, weekly: target.weekly, monthly: target.monthly, startsOn: target.startsOn, endsOn: target.endsOn },
    periodType, periodStart: start, label: periodLabel(start, periodType), canChange: start >= current && !target.archivedAt,
    closedBecause: target.archivedAt ? "deleted" : start < current ? "over" : null, before: periodLabel(shiftPeriod(start, periodType, -1), periodType),
    periods: periodChoices(target.startsOn, periodType, first > current ? first : current),
    everyone: cellOf(numbers, periodType, start, "EVERYONE", ""),
    teams: teams.map((team) => ({
      ...team, each: cellOf(numbers, periodType, start, "TEAM_EACH", team.id), together: cellOf(numbers, periodType, start, "TEAM", team.id),
      sum: numberForTeam(numbers.filter((row) => row.scope !== "TEAM"), periodType, start, team.id, people),
    })),
    people: people.map((person) => {
      const applies = numberForPerson(numbers, periodType, start, person);
      return { id: person.id, name: person.name, teamId: person.teamId, amount: applies.amount, from: applies.from, onlyThis: applies.from === "PERSON" && cellOf(numbers, periodType, start, "PERSON", person.id).onlyThis };
    }),
  };
}

export async function writeNumbers(tx: Queryable, user: Admin, targetId: string, changes: NumberChange[]) {
  const tenantId = tenantOf(user);
  for (const change of changes) {
    const key = [targetId, change.periodType, change.scope, change.scope === "EVERYONE" ? "" : change.subjectId, change.periodStart];
    // A repeating number saved for a period that has its own takes that one's place, or it would seem not to save.
    if (change.repeats || change.clear) await tx.query(`delete from "TargetNumber" where "targetId" = $1 and "periodType" = $2 and scope = $3 and "subjectId" = $4 and "periodStart" = $5::date and not repeats`, key);
    // Cleared for this period alone: the repeating number, if there is one, applies again.
    if (change.clear && !change.repeats) continue;
    if (change.clear) {
      // Back to the team's or everyone's number: from this period on, and earlier periods keep theirs.
      await tx.query(`delete from "TargetNumber" where "targetId" = $1 and "periodType" = $2 and scope = $3 and "subjectId" = $4 and "periodStart" >= $5::date and repeats`, key);
      const earlier = (await tx.query(`select 1 from "TargetNumber" where "targetId" = $1 and "periodType" = $2 and scope = $3 and "subjectId" = $4 and "periodStart" < $5::date and repeats limit 1`, key)).rows.length;
      if (earlier) await tx.query(`update "TargetNumber" set "endsBefore" = $5::date where "targetId" = $1 and "periodType" = $2 and scope = $3 and "subjectId" = $4 and "periodStart" < $5::date and repeats and ("endsBefore" is null or "endsBefore" > $5::date)`, key);
      continue;
    }
    await tx.query(
      `insert into "TargetNumber" (id, "tenantId", "targetId", "periodType", scope, "subjectId", "periodStart", repeats, amount, "updatedBy") values ($6, $7, $1, $2, $3, $4, $5::date, $8, $9, $10)
       on conflict ("targetId", "periodType", scope, "subjectId", repeats, "periodStart") do update set amount = excluded.amount, "endsBefore" = null, "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [...key, randomUUID(), tenantId, change.repeats, change.amount ?? null, user.id]);
  }
}

/** Saves numbers of one target. Weeks and months that are over keep theirs. */
export async function setNumbers(user: Admin, id: string, input: unknown): Promise<number> {
  const tenantId = tenantOf(user);
  const parsed = numberSchema.safeParse(input);
  if (!parsed.success) throw new TargetError(parsed.error.issues[0].message, "numbers");
  const [target, people, teams, timeZone] = await Promise.all([getTarget(user, id), targetPeople(tenantId), query<{ id: string }>(`select id::text as id from "Team" where "tenantId" = $1`, [tenantId]), getTenantTimeZone(tenantId)]);
  if (target.archivedAt) throw new TargetError("Restore this target before you change it.");
  const today = workspaceDay(new Date(), timeZone);
  const known = { EVERYONE: new Set([""]), TEAM: new Set(teams.map((team) => team.id)), TEAM_EACH: new Set(teams.map((team) => team.id)), PERSON: new Set(people.map((person) => person.id)) };
  const changes = parsed.data.map((change) => ({ ...change, periodStart: periodStart(change.periodStart, change.periodType), subjectId: change.scope === "EVERYONE" ? "" : change.subjectId }));
  for (const change of changes) {
    if (!(change.periodType === "WEEK" ? target.weekly : target.monthly)) throw new TargetError(`This target has no ${change.periodType === "WEEK" ? "weekly" : "monthly"} number.`, "numbers");
    if (change.periodStart < periodStart(today, change.periodType)) throw new TargetError("That week or month is over, so its numbers are final.", "numbers");
    if (!known[change.scope].has(change.subjectId)) throw new TargetError("One of these people or teams isn't in the workspace any more. Open the page again.", "numbers");
    if (change.amount === undefined && !change.clear) throw new TargetError("Type a number.", "numbers");
  }
  await withTransaction(user as any, async (tx) => {
    await tx.query(`select 1 from "Target" where id = $1 and "tenantId" = $2 for update`, [id, tenantId]);
    await writeNumbers(tx as Queryable, user, id, changes);
    await createAuditLog(user as any, "UPDATE", "TARGET_NUMBERS", id, null, { target: target.name, numbers: changes.slice(0, 200), total: changes.length }, null, tx as Queryable);
  });
  await countNow(tenantId, [id]);
  return changes.length;
}

/** What was typed for the week or month before, for that one alone, copied to this one. Repeating numbers carry on by themselves. */
export async function copyLastPeriod(user: Admin, id: string, type: TargetPeriodType, day: string): Promise<number> {
  const start = periodStart(day, type);
  const before = shiftPeriod(start, type, -1);
  const rows = (await numbersOf(tenantOf(user), [id])).filter((row) => row.periodType === type && !row.repeats && row.periodStart === before);
  if (!rows.length) return 0;
  // Somebody who left, or a team that was deleted since, is left out: the others' numbers are still copied.
  const [people, teams] = await Promise.all([targetPeople(tenantOf(user)), query<{ id: string }>(`select id::text as id from "Team" where "tenantId" = $1`, [tenantOf(user)])]);
  const there = new Set([...people.map((person) => `PERSON:${person.id}`), ...teams.flatMap((team) => [`TEAM:${team.id}`, `TEAM_EACH:${team.id}`])]);
  const kept = rows.filter((row) => row.scope === "EVERYONE" || there.has(`${row.scope}:${row.subjectId}`));
  if (!kept.length) return 0;
  return setNumbers(user, id, kept.map((row) => ({ periodType: type, scope: row.scope, subjectId: row.subjectId, repeats: false, periodStart: start, amount: row.amount })));
}

/** Every week and month a target has, newest first, for its lists. */
export const periodChoices = (startsOn: string, type: TargetPeriodType, today: string, ahead = 3) => {
  const list: Array<{ start: string; label: string }> = [];
  const last = shiftPeriod(periodStart(today, type), type, ahead);
  for (let start = last; start >= periodStart(startsOn, type) && list.length < 60; start = shiftPeriod(start, type, -1)) list.push({ start, label: periodLabel(start, type) });
  return list;
};
