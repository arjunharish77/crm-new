import { byMost, GROUP_LIMIT, loadPeople, personCells, ReportSql, trend, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// Points and rewards (#251), from the points ledger, badges and reward requests. A declined request
// gives its points back as an adjustment; here that is taken off what was spent, so "given by hand"
// is only what a person added or took away. Points a target took back are taken off what was earned.

const BACK = `"triggerEvent" = 'TARGET_TAKEN_BACK'`;
const EARNED = `("entryType" = 'EARNED' or ${BACK})`;
const REFUND = `"triggerEvent" = 'REDEMPTION_FAILED_REFUND'`;

export async function gamificationActivity(env: MoreEnv) {
  const [points, days, rules, badges, requests] = [new ReportSql(env), new ReportSql(env), new ReportSql(env), new ReportSql(env), new ReportSql(env)];
  const period = points.inPeriod(`"createdAt"`);
  const day = days.dayOf(`"createdAt"`);
  const ruleTenant = rules.bind(env.tenantId);
  const [pointRows, dayRows, ruleRows, badgeRows, badgePeople, requestRows] = await Promise.all([
    points.run(`select grouping("userId") as "all", "userId", coalesce(sum(points) filter (where ${EARNED} and ${period}), 0)::int as earned,
        count(*) filter (where "entryType" = 'EARNED' and ${period})::int as awards,
        coalesce(sum(points) filter (where "entryType" = 'MANUAL_ADJUSTMENT' and ${REFUND} is not true and ${BACK} is not true and ${period}), 0)::int as adjusted,
        -coalesce(sum(points) filter (where ("entryType" = 'REDEEMED' or ${REFUND}) and ${period}), 0)::int as spent,
        count(distinct "userId") filter (where "entryType" = 'EARNED' and ${period})::int as earners,
        sum(points)::int as balance, max("createdAt") filter (where "entryType" = 'EARNED') as "lastEarnedAt"
      from "GamificationPointsLedger" where "tenantId" = ${points.bind(env.tenantId)} and ${points.ownWork(`"userId"`)} group by grouping sets ((), ("userId"))`),
    days.run(`select ${day} as day, sum(points)::int as earned from "GamificationPointsLedger"
      where "tenantId" = ${days.bind(env.tenantId)} and ${EARNED} and ${days.ownWork(`"userId"`)} and ${days.inPeriod(`"createdAt"`)} group by 1`),
    // Every rule that is on, so one that never gave a point shows as 0; others only when they gave some.
    rules.run(`with given as (
        select case when "sourceEntityType" = 'TARGET_STEP' then 'TARGETS' else "gamificationRuleId" end as id, count(*) filter (where "entryType" = 'EARNED')::int as awards, sum(points)::int as points, count(distinct "userId")::int as people from "GamificationPointsLedger"
        where "tenantId" = ${ruleTenant} and ${EARNED} and ${rules.ownWork(`"userId"`)} and ${rules.inPeriod(`"createdAt"`)} group by 1)
      select rule.id as "ruleId", given.id as "givenId", rule.name, coalesce(rule."isActive", false) as on, coalesce(given.awards, 0) as awards, coalesce(given.points, 0) as points, coalesce(given.people, 0) as people
      from (select * from "GamificationRule" where "tenantId" = ${ruleTenant}) rule full join given on given.id = rule.id where given.awards > 0 or rule."isActive"`),
    badges.run(`select badge.name as badge, count(*)::int as earned, count(distinct award."userId")::int as people from "UserBadge" award join "Badge" badge on badge.id = award."badgeId" and badge."tenantId" = award."tenantId"
      where award."tenantId" = ${badges.bind(env.tenantId)} and ${badges.ownWork(`award."userId"`)} and ${badges.inPeriod(`award."earnedAt"`)} group by badge.id, badge.name`),
    (() => { const sql = new ReportSql(env); return sql.run(`select "userId", count(*)::int as badges from "UserBadge" where "tenantId" = ${sql.bind(env.tenantId)} and ${sql.ownWork(`"userId"`)} and ${sql.inPeriod(`"earnedAt"`)} group by 1`); })(),
    requests.run(`select grouping(reward) as "all", reward, count(*)::int as requests, count(*) filter (where status = 'REQUESTED')::int as waiting, count(*) filter (where status = 'FULFILLED')::int as given,
        count(*) filter (where status = 'FAILED')::int as declined, coalesce(sum("pointsRedeemed") filter (where status <> 'FAILED'), 0)::int as points, sum("monetaryAmount") filter (where status = 'FULFILLED')::float8 as value
      from (select *, coalesce(nullif(btrim("rewardName"), ''), 'Reward without a name') as reward from "GamificationRedemption"
        where "tenantId" = ${requests.bind(env.tenantId)} and ${requests.ownWork(`"userId"`)} and ${requests.inPeriod(`"createdAt"`)}) asked group by grouping sets ((), (reward))`),
  ]);
  const badgesOf = new Map(badgePeople.map((row) => [row.userId, row.badges]));
  // Someone who only earned a badge in the dates is listed too; someone with nothing to show isn't.
  const people = pointRows.filter((row) => Number(row.all) === 0).filter((row) => row.awards || row.adjusted || row.spent || row.balance || badgesOf.has(row.userId));
  const names = await loadPeople(env, people.map((row) => row.userId));
  const total = pointRows.find((row) => Number(row.all) === 1);
  const asked = requestRows.find((row) => Number(row.all) === 1);
  const reward = ({ all: _all, value, ...row }: Row): Row => ({ ...row, ...(env.money ? { value } : {}) });
  return {
    money: env.money,
    totals: {
      earned: total?.earned ?? 0, earners: total?.earners ?? 0, adjusted: total?.adjusted ?? 0, spent: total?.spent ?? 0, balance: total?.balance ?? 0,
      badges: badgeRows.reduce((sum, row) => sum + row.earned, 0), requests: asked?.requests ?? 0, waiting: asked?.waiting ?? 0,
    },
    people: people.map(({ all: _all, userId, earners: _earners, ...row }): Row => ({ ...personCells(names, userId), ...row, badges: badgesOf.get(userId) ?? 0 })).sort(byMost("earned")),
    trend: trend(env, dayRows, ["earned"]),
    rules: ruleRows.map((row): Row => ({ rule: row.givenId === "TARGETS" ? "Targets reached" : row.ruleId ? row.name : "Deleted rule", on: row.givenId === "TARGETS" || row.on, awards: row.awards, points: row.points, people: row.people })).sort(byMost("points", "rule")).slice(0, GROUP_LIMIT),
    badges: badgeRows.sort(byMost("earned", "badge")).slice(0, GROUP_LIMIT),
    rewards: requestRows.filter((row) => Number(row.all) === 0).map(reward).sort(byMost("requests", "reward")).slice(0, GROUP_LIMIT),
  };
}
