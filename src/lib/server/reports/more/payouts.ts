import { byMost, GROUP_LIMIT, LIST_LIMIT, loadPeople, personCells, ReportSql, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// Payout disputes and holds (#258). A dispute counts by the day it was raised; what is still open,
// and what is on hold, is shown as it stands today. The reason is whatever the partner wrote, so it
// is shown but never grouped. PayoutDispute keeps its times without a zone, in UTC.

const at = (column: string) => `(${column} at time zone 'UTC')`;
const PARTNER = `coalesce(nullif(btrim(profile."legalBusinessName"), ''), nullif(btrim(member.name), ''), member.email, 'Former partner')`;
const partnerJoins = (tenant: string, column: string) => `left join "User" member on member.id = ${column} and member."tenantId" = ${tenant} left join "PartnerProfile" profile on profile."userId" = ${column} and profile."tenantId" = ${tenant}`;

export async function payoutDisputes(env: MoreEnv) {
  const [raised, open, held] = [new ReportSql(env), new ReportSql(env), new ReportSql(env)];
  const [raisedTenant, openTenant, heldTenant] = [raised.bind(env.tenantId), open.bind(env.tenantId), held.bind(env.tenantId)];
  const [openNow, heldNow] = [open.bind(env.now.toISOString(), "timestamptz"), held.bind(env.now.toISOString(), "timestamptz")];
  const [openLimit, heldLimit] = [open.bind(LIST_LIMIT, "int"), held.bind(LIST_LIMIT, "int")];
  const [rows, openRows, heldRows] = await Promise.all([
    raised.run(`with raised as (
        select dispute.id, dispute."partnerId", dispute.status, dispute."resolvedBy", extract(epoch from dispute."resolvedAt" - dispute."createdAt") / 86400 as days, ${PARTNER} as partner
        from "PayoutDispute" dispute ${partnerJoins(raisedTenant, `dispute."partnerId"`)}
        where dispute."tenantId" = ${raisedTenant} and ${raised.inPeriod(at(`dispute."createdAt"`))})
      select grouping("partnerId") as "noPartner", grouping("resolvedBy") as "noPerson", "partnerId", max(partner) as partner, "resolvedBy", count(*)::int as raised,
             count(*) filter (where status = 'OPEN')::int as open, count(*) filter (where status = 'RESOLVED')::int as resolved, count(*) filter (where status = 'DISMISSED')::int as dismissed,
             (percentile_cont(0.5) within group (order by days) filter (where status <> 'OPEN' and days >= 0))::float8 as "medianDays"
      from raised group by grouping sets ((), ("partnerId"), ("resolvedBy"))`),
    // Two disputes on one payout are about the same money, so its value is added once.
    open.run(`with open as (
        select dispute.id, dispute."payoutId", dispute.reason, ${at(`dispute."createdAt"`)} as "raisedAt", extract(epoch from ${openNow} - ${at(`dispute."createdAt"`)}) / 86400 as days, ${PARTNER} as partner,
               payout."totalCommissionAmount" as amount, payout.status as "payoutStatus", cycle."cycleLabel" as cycle, row_number() over (partition by dispute."payoutId" order by dispute.id) as turn
        from "PayoutDispute" dispute join "Payout" payout on payout.id = dispute."payoutId" and payout."tenantId" = ${openTenant} left join "PayoutCycle" cycle on cycle.id = payout."payoutCycleId" and cycle."tenantId" = ${openTenant}
        ${partnerJoins(openTenant, `dispute."partnerId"`)} where dispute."tenantId" = ${openTenant} and dispute.status = 'OPEN')
      select partner, cycle, "payoutStatus", amount::float8 as amount, left(reason, 200) as reason, "raisedAt", days::float8 as days, count(*) over ()::int as total, (sum(amount) filter (where turn = 1) over ())::float8 as value
      from open order by "raisedAt", id limit ${openLimit}`),
    held.run(`select ${PARTNER} as partner, cycle."cycleLabel" as cycle, payout."totalCommissionAmount"::float8 as amount, coalesce(nullif(btrim(payout."holdReason"), ''), 'No reason given') as reason, payout."heldAt", payout."heldBy",
        (extract(epoch from ${heldNow} - payout."heldAt") / 86400)::float8 as days, count(*) over ()::int as total, (sum(payout."totalCommissionAmount") over ())::float8 as value
      from "Payout" payout left join "PayoutCycle" cycle on cycle.id = payout."payoutCycleId" and cycle."tenantId" = ${heldTenant} ${partnerJoins(heldTenant, `payout."partnerId"`)}
      where payout."tenantId" = ${heldTenant} and payout."isHeld" and payout.status <> 'PAID' order by payout."heldAt" nulls first, payout.id limit ${heldLimit}`),
  ]);
  const partners = rows.filter((row) => Number(row.noPartner) === 0);
  const deciders = rows.filter((row) => Number(row.noPerson) === 0 && row.resolvedBy);
  const people = await loadPeople(env, [...deciders.map((row) => row.resolvedBy), ...heldRows.map((row) => row.heldBy)]);
  const plain = ({ noPartner: _a, noPerson: _b, partnerId: _c, partner: _d, resolvedBy: _e, ...figures }: Row): Row => figures;
  const list = ({ total: _total, value: _value, ...row }: Row): Row => row;
  return {
    admin: env.admin,
    totals: {
      ...plain(rows.find((row) => Number(row.noPartner) === 1 && Number(row.noPerson) === 1) ?? { raised: 0 }),
      openNow: openRows[0]?.total ?? 0, openValue: openRows[0]?.value ?? 0, heldNow: heldRows[0]?.total ?? 0, heldValue: heldRows[0]?.value ?? 0,
    },
    partners: partners.map((row): Row => ({ partner: row.partner, ...plain(row) })).sort(byMost("raised", "partner")).slice(0, GROUP_LIMIT),
    people: deciders.map((row): Row => ({ ...personCells(people, row.resolvedBy), ...plain(row) })).sort(byMost("raised")),
    openDisputes: openRows.map(list),
    held: heldRows.map(({ heldBy, ...row }): Row => ({ ...list(row), heldBy: heldBy ? people.get(heldBy)?.name ?? "Former user" : null })),
  };
}
