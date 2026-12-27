import { isOwnerFilterHidden } from "@/lib/report-filter-support";
import { byMost, GROUP_LIMIT, hiddenForTypes, LIST_LIMIT, loadPeople, personCells, ReportSql, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// Why opportunities were won or lost: the reason chosen from the stage's list when each one closed. Only the
// reason of the stage it is in now counts, so an opportunity that was lost, reopened and won is a win. What
// somebody typed instead of choosing stays on the opportunity's page and isn't grouped.

async function closedSql(sql: ReportSql) {
  const { env } = sql;
  const scoped = await sql.records("opportunity", `id, title, "ownerId", "opportunityTypeId", "stageId", amount, "closedAt"`);
  const [amount, title, tenant] = [await sql.amount("deal"), await sql.title("deal"), sql.bind(env.tenantId)];
  // Somebody who may not see a type's stage, or when it closed, can't learn from here that it was won or lost.
  const open = await Promise.all((["stageId", "closedAt"] as const).map(async (field) => {
    const { types, untyped } = await hiddenForTypes(env, field);
    return [...(types.length ? [`(deal."opportunityTypeId" is null or not (deal."opportunityTypeId" = any(${sql.bind(types, "text[]")})))`] : []), ...(untyped ? [`deal."opportunityTypeId" is not null`] : [])];
  }));
  return `with closed as materialized (
      select deal.id, ${title} as title, deal."ownerId", deal."closedAt", ${amount} as amount, stage."isWon" as won, stage.name as stage, type.name as type,
             (select nullif(btrim(moved.reason), '') from "OpportunityStageHistory" moved
              where moved."tenantId" = ${tenant} and moved."opportunityId" = deal.id and moved."toStageId" = deal."stageId" order by moved."changedAt" desc, moved.id desc limit 1) as reason
      from (${scoped}) deal
      join "StageDefinition" stage on stage.id = deal."stageId" and stage."tenantId" = ${tenant} and stage."isClosed"
      left join "OpportunityType" type on type.id = deal."opportunityTypeId" and type."tenantId" = ${tenant}
      where ${[`deal."closedAt" is not null`, sql.inPeriod(`deal."closedAt"`), ...open.flat()].join(" and ")}
    )`;
}

const COUNTS = `count(*) filter (where won)::int as won, count(*) filter (where not won)::int as lost, count(*) filter (where won and reason is null)::int as "wonWithout", count(*) filter (where not won and reason is null)::int as "lostWithout",
  sum(amount) filter (where won)::float8 as "wonValue", sum(amount) filter (where not won)::float8 as "lostValue"`;

export async function closeReasons(env: MoreEnv): Promise<Row> {
  const owners = !isOwnerFilterHidden(env.user, env.key);
  const [figures, reasons, top, latest] = [new ReportSql(env), new ReportSql(env), new ReportSql(env), new ReportSql(env)];
  const [figureText, reasonText, topText, latestText] = await Promise.all([figures, reasons, top, latest].map(closedSql));
  const limit = latest.bind(LIST_LIMIT, "int");
  const [groups, byReason, common, records] = await Promise.all([
    figures.run(`${figureText} select grouping("ownerId") as "all", "ownerId", ${COUNTS} from closed group by grouping sets ((), ("ownerId"))`),
    reasons.run(`${reasonText} select won, reason, count(*)::int as opportunities, sum(amount)::float8 as value from closed group by won, reason`),
    top.run(`${topText} select distinct on ("ownerId") "ownerId", reason from closed where not won and reason is not null group by "ownerId", reason order by "ownerId", count(*) desc, reason`),
    latest.runTitled(`${latestText} select id, title, "ownerId", type, stage, won, reason, amount::float8 as amount, "closedAt" from closed order by "closedAt" desc, id limit ${limit}`),
  ]);
  const people = owners ? await loadPeople(env, [...groups, ...records].map((row) => row.ownerId)) : new Map();
  const { all: _all, ownerId: _owner, ...totals } = groups.find((row) => Number(row.all) === 1) ?? {};
  const usual = new Map(common.map((row) => [row.ownerId, row.reason]));
  const list = (won: boolean) => {
    const whole = Number(won ? totals.won : totals.lost) || 0;
    return byReason.filter((row) => row.won === won)
      .map(({ won: _won, ...row }): Row => ({ ...row, share: whole ? Number(row.opportunities) / whole : null }))
      .sort((a, b) => Number(a.reason === null) - Number(b.reason === null) || byMost("opportunities", "reason")(a, b)).slice(0, GROUP_LIMIT);
  };
  return {
    totals: totals as Row,
    lost: list(false),
    won: list(true),
    people: owners ? groups.filter((row) => Number(row.all) === 0).map(({ all: _a, ownerId, ...row }): Row => ({ ...personCells(people, ownerId), ...row, usualLoss: usual.get(ownerId) ?? null })).sort(byMost("lost")) : [],
    records: records.map(({ id, ownerId, won, ...row }): Row => ({ opportunityId: id, ...row, ...(owners ? personCells(people, ownerId) : {}), result: won ? "Won" : "Lost" })),
  };
}
