import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { firstResponseLimitMinutes, isLateResponse, loadFirstResponses, loadWorkingHoursByUser, measureFirstResponses, type FirstResponseInfo } from "@/lib/server/reports/first-response";
import { ReportSql, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// Partner performance (#69, #73, #78): the leads and opportunities each partner login owns, and with
// Payouts access the commission. A lead belongs to the partner who owns it now: the CRM keeps no
// record of who first registered it (partner lead registration, MH-17, isn't built).

type Counts = { leads: number; convertedLeads: number; opportunities: number; won: number; lost: number; wonValue: number | null; openNow: number; answered: number; waited: number; late: number; commission: number; paid: number; toPay: number };
const NONE: Counts = { leads: 0, convertedLeads: 0, opportunities: 0, won: 0, lost: 0, wonValue: null, openNow: 0, answered: 0, waited: 0, late: 0, commission: 0, paid: 0, toPay: 0 };

async function loadLeads(env: MoreEnv, ids: string[]) {
  const sql = new ReportSql(env);
  const scoped = await sql.records("lead", `id, "ownerId", "createdAt"`, { from: null, to: null, ownerIds: ids, teamId: null });
  return sql.run<{ id: string; ownerId: string; createdAt: string }>(`select * from (${scoped}) lead where ${sql.inPeriod(`"createdAt"`)}`);
}

async function loadDeals(env: MoreEnv, ids: string[]) {
  const sql = new ReportSql(env);
  const everyone = { from: null, to: null, ownerIds: null, teamId: null };
  const deals = await sql.records("opportunity", `id, "leadId", "ownerId", "opportunityTypeId", "stageId", amount, "createdAt", "closedAt"`, everyone);
  const leads = await sql.records("lead", `id, "ownerId", "createdAt"`, { ...everyone, ownerIds: ids });
  const partners = sql.bind(ids, "text[]");
  const [amount, created, closed, arrived] = [await sql.amount("deal"), sql.inPeriod(`deal."createdAt"`), sql.inPeriod(`deal."closedAt"`), sql.inPeriod(`"createdAt"`)];
  return sql.run(`with deals as (
      select deal."leadId", deal."ownerId", ${amount} as amount, ${created} as created, (deal."closedAt" is not null and ${closed}) as closed,
             stage."isWon" as won, (stage."isClosed" and not stage."isWon") as lost, not (stage."isClosed" or stage."isWon") as open
      from (${deals}) deal join "StageDefinition" stage on stage.id = deal."stageId"
    ), owned as (
      select "ownerId", count(*) filter (where created)::int as opportunities, count(*) filter (where closed and won)::int as won, count(*) filter (where closed and lost)::int as lost,
             sum(amount) filter (where closed and won)::float8 as "wonValue", count(*) filter (where open)::int as "openNow"
      from deals where "ownerId" = any(${partners}) group by "ownerId"
    ), converted as (
      select lead."ownerId", count(*)::int as "convertedLeads" from (${leads}) lead
      where ${arrived} and exists (select 1 from deals where deals."leadId" = lead.id and deals.won) group by lead."ownerId"
    )
    select coalesce(owned."ownerId", converted."ownerId") as "partnerId", owned.*, converted."convertedLeads" from owned full join converted on converted."ownerId" = owned."ownerId"`);
}

// Commission by the day it was earned, payouts by the day they were made up: the same bases as
// Commission and payouts, so the two reports agree.
async function loadMoney(env: MoreEnv, ids: string[]) {
  const [ledger, payouts] = [new ReportSql(env), new ReportSql(env)];
  return Promise.all([
    ledger.run<{ partnerId: string; commission: number }>(`select "partnerId", sum(case "entryType" when 'CORRECTION_DEBIT' then -"commissionAmount" else "commissionAmount" end)::float8 as commission
      from "CommissionLedger" where "tenantId" = ${ledger.bind(env.tenantId)} and "partnerId" = any(${ledger.bind(ids, "text[]")}) and ${ledger.inPeriod(`"createdAt"`)} group by "partnerId"`),
    payouts.run<{ partnerId: string; paid: number; toPay: number }>(`select "partnerId", coalesce(sum("totalCommissionAmount") filter (where status = 'PAID'), 0)::float8 as paid, coalesce(sum("totalCommissionAmount") filter (where status <> 'PAID'), 0)::float8 as "toPay"
      from "Payout" where "tenantId" = ${payouts.bind(env.tenantId)} and "partnerId" = any(${payouts.bind(ids, "text[]")}) and ${payouts.inPeriod(`"createdAt"`)} group by "partnerId"`),
  ]);
}

export async function partnerPerformance(env: MoreEnv) {
  const list = new ReportSql(env);
  const partners = await list.run<{ userId: string; teamId: string | null; partner: string; organisationId: string | null; organisation: string | null; status: string }>(`
    select profile."userId", member."teamId"::text as "teamId", coalesce(nullif(btrim(profile."legalBusinessName"), ''), nullif(btrim(member.name), ''), member.email) as partner,
           organisation.id as "organisationId", organisation.name as organisation, profile.status
    from "PartnerProfile" profile join "User" member on member.id = profile."userId" and member."tenantId" = profile."tenantId"
    left join "PartnerOrganization" organisation on organisation.id = profile."partnerOrganizationId" and organisation."tenantId" = profile."tenantId"
    where profile."tenantId" = ${list.bind(env.tenantId)} and ${list.chosen(`profile."userId"`)} order by 3, 1`);
  const opportunities = !!env.user.isPlatformAdmin || (await isFeatureEnabledForTenant(env.tenantId, "opportunityEnabled"));
  const money = env.money && (!!env.user.isPlatformAdmin || (await isModuleEnabledForTenant(env.tenantId, "PAYOUTS")));
  const limitMinutes = await firstResponseLimitMinutes(env.tenantId);
  const ids = partners.map((partner) => partner.userId);
  const counts = new Map<string, Counts>(ids.map((id) => [id, { ...NONE }]));
  let firstResponse: FirstResponseInfo | null = null;

  if (ids.length) {
    const [leads, responses, hours, deals, ledger] = await Promise.all([
      loadLeads(env, ids),
      loadFirstResponses(env.user as any, { ...env.filters, ownerIds: ids, teamId: null }),
      loadWorkingHoursByUser(env.tenantId, partners.map((partner) => ({ id: partner.userId, teamId: partner.teamId }))),
      opportunities ? loadDeals(env, ids) : [],
      money ? loadMoney(env, ids) : null,
    ]);
    const { waits, info } = measureFirstResponses(leads, { responses, hoursByUser: hours }, env.now);
    firstResponse = info;
    for (const lead of leads) {
      const [own, wait] = [counts.get(lead.ownerId)!, waits.get(lead.id)!];
      own.leads += 1;
      if (wait.responded) { own.answered += 1; own.waited += wait.minutes; }
      if (isLateResponse(wait.minutes, limitMinutes)) own.late += 1;
    }
    for (const row of deals) {
      const own = counts.get(row.partnerId);
      if (own) for (const name of ["opportunities", "won", "lost", "openNow", "convertedLeads"] as const) own[name] = Number(row[name] ?? 0);
      if (own) own.wonValue = row.wonValue;
    }
    for (const row of ledger?.[0] ?? []) counts.get(row.partnerId)!.commission = row.commission;
    for (const row of ledger?.[1] ?? []) Object.assign(counts.get(row.partnerId)!, { paid: row.paid, toPay: row.toPay });
  }

  const add = (all: Counts[]) => all.reduce((sum, item) => Object.fromEntries(Object.entries(sum).map(([name, value]) => {
    const more = item[name as keyof Counts];
    return [name, value === null && more === null ? null : Number(value ?? 0) + Number(more ?? 0)];
  })) as Counts, { ...NONE });
  const cells = ({ answered, waited, commission, paid, toPay, ...rest }: Counts): Row => ({ ...rest, firstResponseMinutes: answered ? waited / answered : null, ...(money ? { commission, paid, toPay } : {}) });
  const rows = partners.map((partner): Row => ({ partnerId: partner.userId, partner: partner.partner, organisation: partner.organisation, status: partner.status, ...cells(counts.get(partner.userId)!) }))
    .sort((a, b) => b.leads - a.leads || b.won - a.won || String(a.partner).localeCompare(String(b.partner)));
  const organisations = [...Map.groupBy(partners.filter((partner) => partner.organisationId), (partner) => partner.organisationId!).values()]
    .map((members): Row => ({ organisation: members[0].organisation, partners: members.length, ...cells(add(members.map((member) => counts.get(member.userId)!))) }))
    .sort((a, b) => b.leads - a.leads || String(a.organisation).localeCompare(String(b.organisation)));
  return {
    opportunities, money, firstResponseMinutes: limitMinutes, firstResponse,
    totals: { partners: partners.length, withLeads: rows.filter((row) => row.leads > 0).length, ...cells(add([...counts.values()])) },
    partners: rows, organisations,
  };
}
