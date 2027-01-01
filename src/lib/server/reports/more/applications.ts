import { CLOSED_LEAD } from "@/lib/closed-links";
import { contactLeadSql } from "@/lib/server/open-links";
import { hideContactsInText } from "@/lib/server/record-privacy";
import { applyTaskScopeClause } from "@/lib/server/record-scope";
import { byMost, GROUP_LIMIT, isLeadFieldHidden, LIST_LIMIT, loadPeople, personCells, ReportSql, type MoreEnv, type Row } from "@/lib/server/reports/more/env";

// Admissions funnel (#56, MH-7): the applications started in the dates, where they are now, and what
// holds them up. Offers, fees and decisions have tables but nothing writes to them yet, so there are
// no figures for them.

// The applications this person can open: the same rule as the applications list
// (repositories/applications-postgres.ts), which is own, team and reporting line by owner.
function applicationsSql(sql: ReportSql) {
  const { env } = sql;
  sql.bind(env.tenantId);
  const tenant = sql.values.length;
  const clauses = [`a."tenantId" = $${tenant}`];
  if (!env.admin) applyTaskScopeClause(clauses, sql.values, env.user as any, tenant, "a");
  clauses.push(sql.chosen(`a."ownerId"`), sql.inPeriod(`a."createdAt"`));
  return {
    tenant: `$${tenant}`,
    text: `with apps as (
      select a.id, a."applicationNumber", a."programId", a."intakeId", a."ownerId", a."leadId", a."stageId", a."createdAt",
             stage.name as stage, stage."slaDays", stage."isWon" as enrolled, (stage."isClosed" and not stage."isWon") as closed, not (stage."isClosed" or stage."isWon") as open
      from "Application" a join "ApplicationStage" stage on stage.id = a."stageId" and stage."tenantId" = a."tenantId"
      where ${clauses.join(" and ")}
    )`,
  };
}

const COUNTS = `count(*)::int as started, count(*) filter (where open)::int as open, count(*) filter (where enrolled)::int as enrolled, count(*) filter (where closed)::int as closed`;

async function groups(env: MoreEnv, sourceHidden: boolean) {
  const sql = new ReportSql(env);
  const { text, tenant } = applicationsSql(sql);
  return sql.run(`${text}, placed as (
      select apps.*, coalesce(btrim(lead.source), '') as source, won.at as "enrolledAt"
      from apps left join "Lead" lead on lead.id = apps."leadId" and lead."tenantId" = ${tenant}
      left join lateral (
        select min(history."changedAt") as at from "ApplicationStageHistory" history join "ApplicationStage" stage on stage.id = history."toStageId" and stage."isWon"
        where history."tenantId" = ${tenant} and history."applicationId" = apps.id and apps.enrolled) won on true
    )
    select grouping("programId") as "noProgram", grouping("intakeId") as "noIntake", grouping("ownerId") as "noOwner", ${sourceHidden ? "1" : "grouping(lower(source))"} as "noSource",
           "programId", "intakeId", "ownerId", ${sourceHidden ? "null" : "mode() within group (order by source)"} as source, ${COUNTS},
           (percentile_cont(0.5) within group (order by extract(epoch from "enrolledAt" - "createdAt") / 86400) filter (where "enrolledAt" >= "createdAt"))::float8 as "medianDaysToEnrol"
    from placed group by grouping sets ((), ("programId"), ("programId", "intakeId"), ("ownerId")${sourceHidden ? "" : ", (lower(source))"})`);
}

// How many applications got to each stage or further, from the stage history. A stage that closes an
// application without enrolling is not on the way to any other, so it counts who is there now.
async function stages(env: MoreEnv) {
  const sql = new ReportSql(env);
  const { text, tenant } = applicationsSql(sql);
  const rows = await sql.run(`${text}, visits as (
      select id, "programId", "stageId" from apps
      union select apps.id, apps."programId", history."toStageId" from apps join "ApplicationStageHistory" history on history."tenantId" = ${tenant} and history."applicationId" = apps.id
      union select apps.id, apps."programId", history."fromStageId" from apps join "ApplicationStageHistory" history on history."tenantId" = ${tenant} and history."applicationId" = apps.id
    ), furthest as (
      select visits.id, visits."programId", max(stage."order") as "order" from visits join "ApplicationStage" stage on stage.id = visits."stageId" and stage."tenantId" = ${tenant} and (stage."isWon" or not stage."isClosed")
      group by visits.id, visits."programId"
    ), current as (select "stageId", count(*)::int as count from apps group by "stageId"),
    passed as (
      select stage.id, count(furthest.id)::int as count from "ApplicationStage" stage join furthest on furthest."programId" = stage."programId" and furthest."order" >= stage."order"
      where stage."tenantId" = ${tenant} group by stage.id
    )
    select stage.name, stage."order", stage."isWon", stage."isClosed", coalesce(current.count, 0) as now, coalesce(passed.count, 0) as passed
    from "ApplicationStage" stage left join current on current."stageId" = stage.id left join passed on passed.id = stage.id
    where stage."tenantId" = ${tenant} and stage."programId" in (select "programId" from apps)
    order by stage."order", stage.name`);
  // Each programme has its own stages; those with the same name are one row, as in Pipeline by stage.
  const merged = new Map<string, Row>();
  for (const row of rows) {
    const lost = row.isClosed && !row.isWon;
    const key = `${String(row.name).trim().toLowerCase()}|${row.isWon}|${lost}`;
    const stage = merged.get(key) ?? { stage: row.name, order: row.order, isWon: row.isWon, isLost: lost, now: 0, reached: 0 };
    stage.now += Number(row.now);
    stage.reached += lost ? Number(row.now) : Number(row.passed);
    merged.set(key, stage);
  }
  return [...merged.values()].sort((a, b) => Number(a.isLost) - Number(b.isLost) || Number(a.isWon) - Number(b.isWon) || a.order - b.order);
}

// The latest upload decides, as on the application's own checklist: an older verified file can't hide
// a rejected replacement. Only required documents, and only while the application is open.
async function documents(env: MoreEnv) {
  const sql = new ReportSql(env);
  const { text, tenant } = applicationsSql(sql);
  // Looked up one by one through the index: joined as a list, it was rebuilt for every row when the
  // database had no statistics yet (just after an import), 7 seconds for 300 applications.
  const rows = await sql.run(`${text}, needed as (
      select apps.id, item.name,
        case when latest.id is null or latest."uploadStatus" <> 'UPLOADED' then 'MISSING'
             when latest."expiryDate" < current_date then 'EXPIRED'
             when latest."verificationStatus" = 'VERIFIED' and nullif(btrim(latest."fileStoragePath"), '') is not null and latest."verifiedAt" is not null and reviewer.id is not null then 'VERIFIED'
             when latest."verificationStatus" = 'REJECTED' then 'REJECTED' else 'PENDING' end as status
      from apps join "ApplicationChecklist" item on item."tenantId" = ${tenant} and item."programId" = apps."programId" and item."isActive" and item."isRequired"
      left join lateral (
        select document.* from "ApplicationDocument" document
        where document."tenantId" = ${tenant} and document."applicationId" = apps.id and document."checklistItemId" = item.id
        order by document."createdAt" desc, document.id desc limit 1) latest on true
      left join "User" reviewer on reviewer.id = latest."reviewerId" and reviewer."tenantId" = ${tenant}
      where apps.open
    )
    select grouping(name) as "all", name, count(distinct id)::int as applications, count(distinct id) filter (where status <> 'VERIFIED')::int as waiting,
           count(*) filter (where status = 'MISSING')::int as missing, count(*) filter (where status = 'PENDING')::int as "toCheck",
           count(*) filter (where status = 'REJECTED')::int as rejected, count(*) filter (where status = 'EXPIRED')::int as expired, count(*) filter (where status = 'VERIFIED')::int as verified
    from needed group by grouping sets ((), (name))`);
  const { all: _all, name: _name, ...total } = rows.find((row) => Number(row.all) === 1) ?? { applications: 0, waiting: 0 };
  return { total: total as Row, rows: rows.filter((row) => Number(row.all) === 0).map(({ all: _drop, name, ...row }): Row => ({ document: name, ...row })).sort(byMost("waiting", "document")).slice(0, GROUP_LIMIT) };
}

async function longestWaiting(env: MoreEnv) {
  const sql = new ReportSql(env);
  const { text, tenant } = applicationsSql(sql);
  const now = sql.bind(env.now.toISOString(), "timestamptz");
  const limit = sql.bind(LIST_LIMIT, "int");
  // An applicant is named only for who may have the lead's name, as in the applications list.
  const mayName = contactLeadSql(env.user as any, sql.values, "lead") ?? "true";
  return sql.run(`${text}, waiting as (
      select apps.*, coalesce(moved.at, apps."createdAt") as since
      from apps left join lateral (
        select max(history."changedAt") as at from "ApplicationStageHistory" history
        where history."tenantId" = ${tenant} and history."applicationId" = apps.id and history."toStageId" = apps."stageId") moved on true
      where apps.open
    ), timed as (select *, extract(epoch from ${now} - since) / 86400 as days from waiting)
    select timed.id, timed."applicationNumber", timed."ownerId", timed.stage, timed."slaDays", timed.days::float8 as days, lead.name as applicant, ${mayName} as "named", lead.id is not null as "hasLead", program.name as program,
           count(*) filter (where timed."slaDays" > 0 and timed.days > timed."slaDays") over ()::int as "overLimit", bool_or(timed."slaDays" > 0) over () as "hasLimits"
    from timed join "Program" program on program.id = timed."programId" and program."tenantId" = ${tenant}
    left join "Lead" lead on lead.id = timed."leadId" and lead."tenantId" = ${tenant}
    order by timed.days desc, timed.id limit ${limit}`);
}

async function names(env: MoreEnv, table: "Program" | "Intake", ids: string[]) {
  if (!ids.length) return new Map<string, string>();
  const sql = new ReportSql(env);
  const rows = await sql.run<{ id: string; name: string }>(
    table === "Program"
      ? `select program.id, program.name || case when count(*) over (partition by lower(program.name)) > 1 then ' (' || university.name || ')' else '' end as name
         from "Program" program join "University" university on university.id = program."universityId" and university."tenantId" = program."tenantId"
         where program."tenantId" = ${sql.bind(env.tenantId)} and program.id = any(${sql.bind(ids, "text[]")})`
      : `select id, name from "Intake" where "tenantId" = ${sql.bind(env.tenantId)} and id = any(${sql.bind(ids, "text[]")})`,
  );
  return new Map(rows.map((row) => [row.id, row.name]));
}

export async function admissionsFunnel(env: MoreEnv) {
  const sourceHidden = isLeadFieldHidden(env, "source");
  const [rows, stageRows, documentRows, waiting] = await Promise.all([groups(env, sourceHidden), stages(env), documents(env), longestWaiting(env)]);
  const is = (row: Row, name: string) => Number(row[name]) === 0;
  const programs = rows.filter((row) => is(row, "noProgram") && !is(row, "noIntake"));
  const intakes = rows.filter((row) => is(row, "noProgram") && is(row, "noIntake"));
  const owners = rows.filter((row) => is(row, "noOwner"));
  const [people, programNames, intakeNames] = await Promise.all([
    loadPeople(env, [...owners, ...waiting].map((row) => row.ownerId)),
    names(env, "Program", programs.map((row) => row.programId)),
    names(env, "Intake", intakes.map((row) => row.intakeId).filter(Boolean)),
  ]);
  const figures = (row: Row | undefined) => ({ started: row?.started ?? 0, open: row?.open ?? 0, enrolled: row?.enrolled ?? 0, closed: row?.closed ?? 0, medianDaysToEnrol: row?.medianDaysToEnrol ?? null });
  const hideName = isLeadFieldHidden(env, "name");
  return {
    totals: {
      ...figures(rows.find((row) => !is(row, "noProgram") && !is(row, "noOwner") && !is(row, "noSource"))),
      documentsWaiting: documentRows.total.waiting ?? 0,
      overStageLimit: waiting[0]?.hasLimits ? waiting[0].overLimit : null,
    },
    stages: stageRows,
    programs: programs.map((row): Row => ({ program: programNames.get(row.programId) ?? "Former program", ...figures(row) })).sort(byMost("started", "program")).slice(0, GROUP_LIMIT),
    intakes: intakes.map((row): Row => ({ program: programNames.get(row.programId) ?? "Former program", intake: row.intakeId ? intakeNames.get(row.intakeId) ?? "Former intake" : "No intake chosen", ...figures(row) })).sort(byMost("started", "program")).slice(0, GROUP_LIMIT),
    people: owners.map((row): Row => ({ ...personCells(people, row.ownerId), ...figures(row) })).sort(byMost("started")),
    sources: sourceHidden ? null : rows.filter((row) => is(row, "noSource")).map((row): Row => ({ source: row.source || "No source", ...figures(row) })).sort(byMost("started", "source")).slice(0, GROUP_LIMIT),
    documents: documentRows.rows,
    waiting: waiting.map((row): Row => ({ applicationId: row.id, number: row.applicationNumber, applicant: hideName ? null : row.hasLead && !row.named ? CLOSED_LEAD : hideContactsInText(env.user as any, row.applicant as string | null), program: row.program, stage: row.stage, ...personCells(people, row.ownerId), days: row.days, limitDays: row.slaDays > 0 ? row.slaDays : null })),
  };
}
