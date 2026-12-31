import { byMost, byName, GROUP_LIMIT, loadPeople, personCells, ReportSql, trend, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// First calls (docs/crm/FIRST_CONTACT_PLAN.md): how soon a new lead was called and reached, on which call, who took what they were
// asked for, and which booked calls took place. First calls are those of the leads the viewer can open; offers and bookings are the
// work of the people the viewer may count. Times start when somebody could be called: the night before doesn't count.

const minutesFrom = (column: string) => `extract(epoch from ${column} - "openSince") / 60`;
const usual = (value: string, when: string) => `(percentile_cont(0.5) within group (order by ${value}) filter (where ${when}))::float8`;
const REACHED = `"endReason" = 'REACHED'`;
const MEASURES = `count(*)::int as came, count("firstTakenAt")::int as called, count(*) filter (where "firstTakenAt" < "openSince" + interval '5 minutes')::int as quick,
  count(*) filter (where ${REACHED})::int as reached, count(*) filter (where "endedAt" is null)::int as open,
  ${usual(minutesFrom(`"firstTakenAt"`), `"firstTakenAt" is not null`)} as "callMinutes", ${usual(minutesFrom(`"reachedAt"`), REACHED)} as "reachMinutes"`;

/** A booked call isn't a student who just came in: it only counts for who was reached by whom. */
async function callsText(sql: ReportSql, booked = false) {
  const scoped = await sql.records("lead", "id");
  return `with calls as materialized (
      select f."ruleName", f.start, f."tryNo", f."endReason", f."endedAt", f."openSince", f."firstTakenAt", f."reachedAt", f."reachedBy", f."createdAt"
      from "FirstCall" f join (${scoped}) lead on lead.id = f."leadId" where f."tenantId" = ${sql.bind(sql.env.tenantId)} and ${sql.inPeriod(`f."createdAt"`)}${booked ? "" : ` and f.start <> 'BOOKED'`}
    )`;
}

export async function firstCallsReport(env: MoreEnv): Promise<Row> {
  const [figures, offers, reached, bookings] = [new ReportSql(env), new ReportSql(env), new ReportSql(env), new ReportSql(env)];
  const calls = await callsText(figures), day = figures.dayOf(`"createdAt"`), reachedCalls = await callsText(reached, true), now = bookings.bind(env.now.toISOString(), "timestamptz");
  const [groups, asked, reachedBy, booked] = await Promise.all([
    figures.run(`${calls}, days as (select *, ${day} as day from calls)
      select case when grouping("ruleName") = 0 then 'RULE' when grouping(start) = 0 then 'START' when grouping("endReason") = 0 then 'END' when grouping("tryNo") = 0 then 'TRY' when grouping(day) = 0 then 'DAY' else 'ALL' end as level,
             "ruleName", start, "endReason", "tryNo", day, ${MEASURES}
      from days group by grouping sets ((), ("ruleName"), (start), ("endReason"), ("tryNo"), (day))`),
    // One that somebody else took first, or that ended meanwhile, says nothing about the person who was asked.
    offers.run(`select o."userId", count(*)::int as asked, count(*) filter (where o.status = 'TAKEN')::int as taken, count(*) filter (where o.status = 'DECLINED')::int as declined, count(*) filter (where o.status = 'MISSED')::int as missed,
        ${usual(`extract(epoch from o."answeredAt" - o."offeredAt") / 60`, `o.status = 'TAKEN'`)} as "answerMinutes"
      from "FirstCallOffer" o where o."tenantId" = ${offers.bind(env.tenantId)} and o.status in ('TAKEN', 'DECLINED', 'MISSED') and ${offers.inPeriod(`o."offeredAt"`)} and ${offers.ownWork(`o."userId"`)} group by o."userId"`),
    reached.run(`${reachedCalls} select "reachedBy" as "userId", count(*)::int as reached from calls where ${REACHED} and "reachedBy" is not null and ${reached.ownWork(`"reachedBy"`)} group by 1`),
    bookings.run(`select b."userId", count(*)::int as booked, count(*) filter (where b.status = 'DONE')::int as kept, count(*) filter (where b.status = 'MISSED')::int as missed, count(*) filter (where b.status = 'CANCELLED')::int as cancelled,
        count(*) filter (where b.status = 'BOOKED' and b."endsAt" >= ${now})::int as coming, count(*) filter (where b.status = 'BOOKED' and b."endsAt" < ${now})::int as "noResult"
      from "Booking" b left join "Lead" lead on lead.id = b."leadId" and lead."tenantId" = b."tenantId"
      where b."tenantId" = ${bookings.bind(env.tenantId)} and lead."deletedAt" is null and ${bookings.inPeriod(`b."startsAt"`)} and ${bookings.ownWork(`b."userId"`)} group by b."userId"`),
  ]);
  const at = (level: string) => groups.filter((row) => row.level === level);
  const measured = ({ came, called, quick, reached, open, callMinutes, reachMinutes }: Row): Row => ({ came, called, quick, reached, open, callMinutes, reachMinutes });
  const NOBODY = { asked: 0, taken: 0, declined: 0, missed: 0, answerMinutes: null, reached: 0 };
  const people = new Map<string, Row>();
  for (const { userId, ...row } of [...asked, ...reachedBy]) people.set(userId, { ...NOBODY, ...people.get(userId), ...row });
  const names = await loadPeople(env, [...people.keys(), ...booked.map((row) => row.userId)]);
  const all = (key: string) => booked.reduce((sum, row) => sum + Number(row[key]), 0);
  return {
    totals: measured(at("ALL")[0] ?? { came: 0, called: 0, quick: 0, reached: 0, open: 0, callMinutes: null, reachMinutes: null }),
    rules: at("RULE").map((row): Row => ({ rule: row.ruleName, ...measured(row) })).sort(byMost("came", "rule")).slice(0, GROUP_LIMIT),
    starts: at("START").map((row): Row => ({ start: row.start, ...measured(row) })).sort(byMost("came", "start")),
    ends: at("END").filter((row) => row.endReason).map((row): Row => ({ reason: row.endReason, count: row.came })).sort(byMost("count", "reason")),
    tries: at("TRY").filter((row) => row.reached).map((row): Row => ({ call: Number(row.tryNo) + 1, reached: row.reached })).sort((a, b) => a.call - b.call),
    people: [...people].map(([id, row]): Row => ({ ...personCells(names, id), ...row })).sort((a, b) => b.taken - a.taken || b.asked - a.asked || byName("person")(a, b)),
    bookings: booked.map(({ userId, ...row }): Row => ({ ...personCells(names, userId), ...row })).sort(byMost("booked")),
    booked: Object.fromEntries(["booked", "kept", "missed", "cancelled", "coming", "noResult"].map((key) => [key, all(key)])),
    trend: trend(env, at("DAY"), ["came", "reached"]),
  };
}
