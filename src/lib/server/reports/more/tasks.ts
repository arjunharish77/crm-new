import { byMost, LIST_LIMIT, loadPeople, personCells, ReportSql, trend, type MoreEnv, type Row } from "@/lib/server/reports/more/env";
import { hideLeadInText } from "@/lib/server/record-privacy";

// Task productivity (#239): what was added and finished in the dates, and what is open and overdue
// today. A task counts for its owner, whoever ticked it off. "Overdue" is the tasks page's rule.
// Task deadlines (task_sla_performance) covers the response and completion targets.

const MEASURES = `
  count(*) filter (where created)::int as created,
  count(*) filter (where done)::int as done,
  count(*) filter (where done and "completedAt" <= "dueAt")::int as "onTime",
  count(*) filter (where done and "completedAt" > "dueAt")::int as late,
  count(*) filter (where done and "dueAt" is null)::int as "doneNoDue",
  count(*) filter (where open)::int as "openNow",
  count(*) filter (where overdue)::int as "overdueNow",
  count(*) filter (where open and "dueAt" is null)::int as "openNoDue",
  (percentile_cont(0.5) within group (order by extract(epoch from "completedAt" - "createdAt") / 60) filter (where done and "completedAt" >= "createdAt"))::float8 as "medianMinutes"`;

const PRIORITIES = ["URGENT", "HIGH", "MEDIUM", "LOW"];

async function tasks(env: MoreEnv) {
  const sql = new ReportSql(env);
  const scoped = await sql.records("task", `id, title, "leadId", "ownerId", priority, status, "dueAt", "createdAt", "completedAt"`);
  const [created, done, now] = [sql.inPeriod(`"createdAt"`), sql.inPeriod(`"completedAt"`), sql.bind(env.now.toISOString(), "timestamptz")];
  return {
    sql,
    text: `with flagged as (
        select *, ${created} as created, (status = 'COMPLETED' and "completedAt" is not null and ${done}) as done,
               status in ('OPEN', 'IN_PROGRESS') as open, (status in ('OPEN', 'IN_PROGRESS') and "dueAt" < ${now}) as overdue
        from (${scoped}) scoped
      ), counted as (select * from flagged where created or done or open)`,
  };
}

export async function taskProductivity(env: MoreEnv) {
  const [figures, days, overdue] = await Promise.all([tasks(env), tasks(env), tasks(env)]);
  const limit = overdue.sql.bind(LIST_LIMIT, "int");
  const [doneDay, createdDay] = [days.sql.dayOf(`"completedAt"`), days.sql.dayOf(`"createdAt"`)];
  const [groups, daily, waiting] = await Promise.all([
    figures.sql.run(`${figures.text}
      select grouping("ownerId") as "noPerson", grouping(priority) as "noPriority", "ownerId", priority, ${MEASURES}
      from counted group by grouping sets ((), ("ownerId"), (priority))`),
    days.sql.run(`${days.text}
      select day, sum(created)::int as created, sum(done)::int as done from (
        select ${createdDay} as day, 1 as created, 0 as done from counted where created
        union all select ${doneDay}, 0, 1 from counted where done) moments group by day`),
    overdue.sql.run(`${overdue.text} select counted.id, counted.title, counted."ownerId", counted.priority, counted."dueAt", lead.name as "leadName" from counted left join "Lead" lead on lead.id = counted."leadId" where overdue order by counted."dueAt", counted.id limit ${limit}`),
  ]);
  const total = groups.find((row) => Number(row.noPerson) === 1 && Number(row.noPriority) === 1) ?? {};
  const owners = groups.filter((row) => Number(row.noPerson) === 0);
  const names = await loadPeople(env, [...owners, ...waiting].map((row) => row.ownerId));
  const plain = ({ noPerson: _a, noPriority: _b, ownerId: _c, priority: _d, ...figures }: Row) => figures;
  return {
    totals: plain(total),
    people: owners.map((row): Row => ({ ...personCells(names, row.ownerId), ...plain(row) })).sort(byMost("done")),
    priorities: groups.filter((row) => Number(row.noPriority) === 0).map((row): Row => ({ priority: row.priority, ...plain(row) })).sort((a, b) => PRIORITIES.indexOf(a.priority) - PRIORITIES.indexOf(b.priority)),
    trend: trend(env, daily, ["created", "done"]),
    overdue: waiting.map((row): Row => ({ taskId: row.id, title: hideLeadInText(env.user as any, row.title, row.leadName), ...personCells(names, row.ownerId), priority: row.priority, dueAt: row.dueAt, overdueMinutes: (env.now.getTime() - new Date(row.dueAt).getTime()) / 60_000 })),
  };
}
