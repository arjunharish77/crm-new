import { query, queryOne } from "@/lib/db/query";
import type { FormCondition } from "@/lib/portals/forms";
import { packOf } from "@/lib/portals/packs";
import { groupedDays, placeOf, wayThrough, type FormVersion, type PortalResults, type ResultDay, type ResultStep, type StartedFact } from "@/lib/portals/results";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { parseReportFilters } from "@/lib/server/report-scope";
import { assertReportAccess } from "@/lib/server/reports/access";
import { assertPortals, findPortal, submissionScopeSql, type PortalUser } from "./access";
import { shownPerson } from "./person-access";

// The results of a portal: the way from a visit to a paid fee, and where people stopped (docs/crm/PORTALS_2_PLAN.md,
// decision 13). Two sources, and the screen says so:
//   - visits come from the daily counts ("PortalDailyCount"): pages opened, with nobody's name;
//   - everything else is counted from the accounts and submissions themselves, so it is people, can be narrowed, and
//     agrees with the Submissions tab. The daily count of steps isn't used: it misses a step that was saved twice.
// Submissions of the test address never count. The numbers are for everybody who may look at portals; the names of who
// hasn't finished only for those who may open the submission.

const MOST_PEOPLE = 100;
const text = (params: URLSearchParams, name: string) => params.get(name)?.trim().slice(0, 200) || null;
type Named = { id: string; name: string };
type Options = { people?: boolean };

// Asked for each submission, so that every one of them is found by its index, whatever the database expects of the table.
const SOURCE = `(select a.source from "PortalAccount" a where a."tenantId" = s."tenantId" and a.id = s."accountId")`;

/** Which submissions `s` the choices leave. `values[0]` is the workspace, `values[1]` the portal. */
function chosenSql(values: unknown[], chosen: PortalResults["chosen"]): string {
  const add = (value: unknown) => `$${values.push(value)}`, where = [`s."tenantId" = $1`, `s."portalId" = $2`, `not s."isTest"`];
  if (chosen.form) where.push(`s."formId" = ${add(chosen.form)}`);
  if (chosen.programme) where.push(`s.subject ->> 'programId' = ${add(chosen.programme)}`);
  if (chosen.came) where.push(cameSql(chosen.came, add, `coalesce(s."partnerId", ${SOURCE} ->> 'partnerId')`, SOURCE));
  return where.join(" and ");
}
const cameSql = (came: string, add: (value: unknown) => string, partner: string, source: string) => {
  const at = came.indexOf(":"), kind = at < 0 ? came : came.slice(0, at), value = came.slice(at + 1);
  if (kind === "partner") return `${partner} = ${add(value)}`;
  if (kind === "source") return `${source} -> 'campaign' ->> 'utm_source' = ${add(value)}`;
  return `(${partner} is null and coalesce(${source} -> 'campaign' ->> 'utm_source', '') = '')`;
};
/** It isn't open any more: sent in for the first time, withdrawn or closed. */
const FIRST_SENT = `case when s."submittedAt" is null then null else coalesce((select min(e."createdAt") from "PortalSubmissionEvent" e where e."tenantId" = s."tenantId" and e."submissionId" = s.id and e.kind in ('SUBMITTED', 'CONFIRMED')), s."submittedAt") end`;
const FEES = `left join lateral (select coalesce(bool_or(c.status in ('DUE', 'PARTLY_PAID', 'PAID', 'REFUNDED') and c."payableMinor" > 0), false) as asked, min(c."paidAt") filter (where c."payableMinor" > 0) as "paidAt",
    coalesce(bool_or(c."opensForm" and c.status in ('DUE', 'PARTLY_PAID')), false) as closes from "PortalCharge" c where c."tenantId" = s."tenantId" and c."submissionId" = s.id) fee on true`;

const dayAfter = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

/** The results of one portal; without `portalId` those of the portal that was used last. */
export async function portalResults(user: PortalUser, params: URLSearchParams, { people = true }: Options = {}): Promise<PortalResults> {
  const tenantId = await assertPortals(user), { from, to } = parseReportFilters(params, user.id), asked = text(params, "portalId");
  const portals = await query<Named>(`select p.id, p.name from "Portal" p where p."tenantId" = $1 and p.status <> 'ARCHIVED' order by p.name, p.id`, [tenantId]);
  const portalId = asked ?? (await queryOne<{ id: string }>(`select p.id from "Portal" p where p."tenantId" = $1 and p.status <> 'ARCHIVED'
    order by (select max(s."createdAt") from "PortalSubmission" s where s."tenantId" = $1 and s."portalId" = p.id and not s."isTest") desc nulls last, p."createdAt" desc limit 1`, [tenantId]))?.id;
  const chosen = { form: text(params, "form"), programme: text(params, "programme"), came: text(params, "came") };
  const answer: PortalResults = {
    reportKey: "portal_results", portal: null, words: packOf("request").words, portals, forms: [], programmes: [], ways: [], chosen, generatedAt: new Date().toISOString(),
    totals: { visits: null, signedUp: null, signedUpStarted: null, started: 0, sent: 0, paid: 0, unfinished: 0 }, bars: [], points: [], dayBy: "day", days: [], unfinished: null,
  };
  if (!portalId) return answer;
  const portal = await findPortal(tenantId, portalId), zone = await getTenantTimeZone(tenantId), on = [tenantId, portalId];
  const between = (column: string, add: (value: unknown) => string) => [from ? `${column} >= (${add(from)}::date::timestamp at time zone ${add(zone)})` : "", to ? `${column} < ((${add(to)}::date + 1)::timestamp at time zone ${add(zone)})` : ""].filter(Boolean).map((sql) => ` and ${sql}`).join("");

  const [used, programmes, ways] = await Promise.all([
    // One submission of each version of each form: its own copy of the form has the steps those people had.
    query<{ formId: string; versionId: string | null; number: number; form: { name?: string; steps?: Array<{ id: string; title: string; showIf?: FormCondition }> } }>(
      `select s."formId", s."versionId", coalesce(v.number, 0)::int as number, s.form from (select min(id) as id from "PortalSubmission" where "tenantId" = $1 and "portalId" = $2 and not "isTest" group by "formId", "versionId") one
         join "PortalSubmission" s on s."tenantId" = $1 and s.id = one.id left join "PortalVersion" v on v."tenantId" = $1 and v.id = s."versionId"`, on),
    query<Named>(`select p.id, p.name from "Program" p where p."tenantId" = $1 and p.id in (select distinct s.subject ->> 'programId' from "PortalSubmission" s where s."tenantId" = $1 and s."portalId" = $2 and not s."isTest") order by p.name, p.id`, on),
    query<{ partnerId: string | null; source: string | null; name: string | null }>(
      `select used."partnerId", used.source, pp."legalBusinessName" as name from (
           select distinct a.source ->> 'partnerId' as "partnerId", nullif(a.source -> 'campaign' ->> 'utm_source', '') as source from "PortalAccount" a where a."tenantId" = $1 and a."portalId" = $2 and not a."isTest" and a.kind = 'PERSON'
           union select distinct s."partnerId", null from "PortalSubmission" s where s."tenantId" = $1 and s."portalId" = $2 and not s."isTest") used
         left join "PartnerProfile" pp on pp."tenantId" = $1 and pp.id = used."partnerId"`, on),
  ]);
  const versions = used.map((row): FormVersion => ({ key: `${row.formId}|${row.versionId ?? ""}`, formId: row.formId, formName: row.form.name ?? "Form", number: row.number, steps: (row.form.steps ?? []).map(({ id, title, showIf }): ResultStep => ({ id, title, ...(showIf ? { showIf } : {}) })) }));
  const nameOf = new Map([...versions].sort((a, b) => a.number - b.number).map((version) => [version.formId, version.formName]));
  // The answers a step is shown by, for the versions where not everybody gets every step.
  const branching = versions.filter((version) => version.steps.some((step) => step.showIf)), keys = [...new Set(branching.flatMap((version) => version.steps.flatMap((step) => step.showIf?.rules.map((rule) => rule.field) ?? [])))];

  const factValues: unknown[] = [...on], addFact = (value: unknown) => `$${factValues.push(value)}`, chosenFacts = chosenSql(factValues, chosen);
  const answersSql = branching.length ? `case when s."formId" || '|' || coalesce(s."versionId", '') = any(${addFact(branching.map((version) => version.key))}::text[]) then (select jsonb_object_agg(key, s.answers -> key) from unnest(${addFact(keys)}::text[]) key) end` : "null";
  const dayValues: unknown[] = [...on], dayZone = `$${dayValues.push(zone)}`, chosenDays = chosenSql(dayValues, chosen);
  const personValues: unknown[] = [...on], addPerson = (value: unknown) => `$${personValues.push(value)}`;
  const wholePortal = !chosen.form && !chosen.programme;
  const [facts, moved, visits, signed] = await Promise.all([
    query<Omit<StartedFact, "version"> & { version: string }>(
      `select s."formId" || '|' || coalesce(s."versionId", '') as version, s."lastStep", s.status, s."submittedAt" is not null as sent, (extract(epoch from now() - s."updatedAt") / 86400)::float8 as idle,
          fee.asked as fee, fee."paidAt" is not null as paid, fee.closes as "closedByFee", ${answersSql} as answers
         from "PortalSubmission" s ${FEES} where ${chosenFacts}${between(`s."createdAt"`, addFact)}`, factValues),
    // Every day something began, was sent in, was paid or stopped being open, whenever it was started.
    query<{ day: string; what: "STARTED" | "SENT" | "PAID" | "ENDED"; count: number }>(
      `with mine as materialized (select s."createdAt", ${FIRST_SENT} as sent, fee."paidAt", s."withdrawnAt", case when s.status = 'CLOSED' then s."updatedAt" end as closed from "PortalSubmission" s ${FEES} where ${chosenDays})
       select to_char(moved.at at time zone ${dayZone}, 'YYYY-MM-DD') as day, moved.what, count(*)::int as count from mine cross join lateral (values ('STARTED', "createdAt"), ('SENT', sent), ('PAID', "paidAt"), ('ENDED', coalesce(sent, "withdrawnAt", closed))) moved (what, at)
        where moved.at is not null group by 1, 2 order by 1`, dayValues),
    wholePortal && !chosen.came ? queryOne<{ count: number }>(`select coalesce(sum(count), 0)::int as count from "PortalDailyCount" where "tenantId" = $1 and "portalId" = $2 and kind = 'VISIT' and ($3::date is null or day >= $3) and ($4::date is null or day <= $4)`, [...on, from, to]) : null,
    // Somebody a partner entered counts from the day they proved that the address is theirs.
    wholePortal ? queryOne<{ people: number; started: number }>(
      `select count(*)::int as people, count(*) filter (where exists (select 1 from "PortalSubmission" s where s."tenantId" = $1 and s."accountId" = joined.id))::int as started from (
          select a.id, case when a.source ->> 'byPartner' = 'true' then a."emailVerifiedAt" else a."createdAt" end as at from "PortalAccount" a
           where a."tenantId" = $1 and a."portalId" = $2 and not a."isTest" and a.kind = 'PERSON'${chosen.came ? ` and ${cameSql(chosen.came, addPerson, `a.source ->> 'partnerId'`, "a.source")}` : ""}) joined where joined.at is not null${between("joined.at", addPerson)}`, personValues) : null,
  ]);

  const { bars, points } = wayThrough(facts, versions), days = everyDay(moved, from, to, new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date())), grouped = groupedDays(days);
  const byKey = new Map(versions.map((version) => [version.key, version])), unfinished = facts.filter((fact) => { const version = byKey.get(fact.version); return !!version && !!placeOf(fact, version); }).length;
  return {
    ...answer, portal: { id: portal.id, name: portal.name }, words: packOf(portal.packKey).words, programmes,
    forms: [...nameOf].map(([id, name]) => ({ id, name })),
    ways: waysOf(ways),
    totals: { visits: visits?.count ?? null, signedUp: signed?.people ?? null, signedUpStarted: signed?.started ?? null, started: facts.length, sent: facts.filter((fact) => fact.sent).length, paid: facts.filter((fact) => fact.sent && fact.fee && fact.paid).length, unfinished },
    bars: facts.length ? bars : [], points: facts.length ? points : [], dayBy: grouped.by, days: grouped.rows,
    unfinished: people ? await unfinishedPeople(user, on, chosen, between, byKey) : null,
  };
}

function waysOf(rows: Array<{ partnerId: string | null; source: string | null; name: string | null }>): PortalResults["ways"] {
  const partners = new Map(rows.flatMap((row) => (row.partnerId ? [[row.partnerId, row.name ?? "A partner that was deleted"] as const] : []))), sources = [...new Set(rows.flatMap((row) => row.source ?? []))].sort();
  if (!partners.size && !sources.length) return [];
  return [{ value: "own", label: "On their own" }, ...[...partners].sort((a, b) => a[1].localeCompare(b[1])).map(([id, name]) => ({ value: `partner:${id}`, label: `Partner: ${name}` })), ...sources.slice(0, 100).map((source) => ({ value: `source:${source}`, label: `Campaign source: ${source}` }))];
}

/** One row for each day of the period, also when nothing happened; what was open before it is carried in. */
function everyDay(moved: Array<{ day: string; what: string; count: number }>, from: string | null, to: string | null, today: string): ResultDay[] {
  const first = from ?? moved[0]?.day, last = to && to < today ? to : today;
  if (!first || !moved.length) return [];
  const byDay = new Map<string, Record<string, number>>();
  let open = 0;
  for (const row of moved) {
    if (row.day < first) open += row.what === "STARTED" ? row.count : row.what === "ENDED" ? -row.count : 0;
    else byDay.set(row.day, { ...byDay.get(row.day), [row.what]: row.count });
  }
  const days: ResultDay[] = [];
  for (let day = first; day <= last && days.length < 4000; day = dayAfter(day)) {
    const { STARTED = 0, SENT = 0, PAID = 0, ENDED = 0 } = byDay.get(day) ?? {};
    open += STARTED - ENDED;
    days.push({ day, started: STARTED, sent: SENT, paid: PAID, open });
  }
  return days;
}

/** Who hasn't finished, of those this person may open. */
async function unfinishedPeople(user: PortalUser, on: string[], chosen: PortalResults["chosen"], between: (column: string, add: (value: unknown) => string) => string, versions: Map<string, FormVersion>): Promise<PortalResults["unfinished"]> {
  const values: unknown[] = [...on], where = `${chosenSql(values, chosen)}${between(`s."createdAt"`, (value) => `$${values.push(value)}`)} and s."submittedAt" is null and s.status not in ('WITHDRAWN', 'CLOSED') and ${submissionScopeSql(user, values)}`;
  const [rows, total] = await Promise.all([
    query<Omit<StartedFact, "version" | "fee" | "paid"> & { id: string; number: number; title: string; version: string; name: string | null; email: string | null; phone: string | null; ownerName: string | null; partnerName: string | null }>(
      `select s.id, s.number, s.title, s."formId" || '|' || coalesce(s."versionId", '') as version, s."lastStep", s.status, false as sent, (extract(epoch from now() - s."updatedAt") / 86400)::float8 as idle, s.answers,
          exists (select 1 from "PortalCharge" c where c."tenantId" = $1 and c."submissionId" = s.id and c."opensForm" and c.status in ('DUE', 'PARTLY_PAID')) as "closedByFee",
          a.name, a.email, a.phone, o.name as "ownerName", pp."legalBusinessName" as "partnerName"
         from "PortalSubmission" s join "PortalAccount" a on a."tenantId" = s."tenantId" and a.id = s."accountId" left join "Lead" l on l."tenantId" = $1 and l.id = s."leadId" left join "User" o on o."tenantId" = $1 and o.id = l."ownerId" left join "PartnerProfile" pp on pp."tenantId" = $1 and pp.id = s."partnerId"
        where ${where} order by s."updatedAt" desc, s.id limit ${MOST_PEOPLE}`, values),
    queryOne<{ count: number }>(`select count(*)::int as count from "PortalSubmission" s where ${where}`, values),
  ]);
  return {
    most: MOST_PEOPLE, total: total?.count ?? 0,
    rows: rows.flatMap((row) => {
      const version = versions.get(row.version), place = version && placeOf({ ...row, fee: false, paid: false }, version);
      if (!version || !place) return [];
      return [{ id: row.id, number: row.number, person: shownPerson(user, row).name, about: row.title || version.formName, place: { kind: place.kind, title: version.steps.find((step) => step.id === place.stepId)?.title ?? null }, idle: row.idle, ownerName: row.ownerName, partnerName: row.partnerName }];
    }),
  };
}

/** The ready-made report: the same numbers, for people who can open reports as well. A file has no names in it: the list of people has a file of its own (Submissions). */
export async function getPortalResultsReport(user: PortalUser, params: URLSearchParams, options: Options = {}): Promise<PortalResults> {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  assertReportAccess(user as never, "portal_results");
  return portalResults(user, params, options);
}

/** For an AI app: numbers only. Nobody's name, and no partners (they aren't given to AI apps). Without dates the last 30 days. */
export async function portalResultsForAi(user: PortalUser, input: { portalId: string; from?: string; to?: string; form?: string; programme?: string }) {
  const params = new URLSearchParams(Object.entries(input).filter((entry): entry is [string, string] => typeof entry[1] === "string"));
  if (!input.from && !input.to) params.set("from", new Date(Date.now() - 29 * 86_400_000).toISOString().slice(0, 10));
  const { portal, forms, programmes, chosen, totals, points, dayBy, days } = await portalResults(user, params, { people: false });
  return {
    portal, from: params.get("from"), to: params.get("to"), forms, programmes, chosen: { form: chosen.form, programme: chosen.programme }, totals,
    points: points.map(({ kind, formName, title, came, passed, lost, waiting, idleDays }) => ({ kind, formName, title, came, wentOn: passed, stoppedShare: lost, waitingNow: waiting, typicalDaysWaiting: idleDays })),
    by: dayBy, days,
    counted: "visits are pages opened, not people; everything else is people's own accounts and submissions: the ones started in these dates, and where each is now. Tests never count.",
  };
}
