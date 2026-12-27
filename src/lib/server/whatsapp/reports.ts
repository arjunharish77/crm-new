import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { assertReportAccess, REPORT_ACCESS_DENIED, REPORT_ACCESS_MESSAGE } from "@/lib/server/reports/access";
import { WhatsAppError } from "@/lib/server/whatsapp/access";
import { createResponseClock, loadWorkingHoursByUser, type WorkingHoursByUser } from "@/lib/server/reports/first-response";
import { loadPeople, personCells, trend, type MoreEnv } from "@/lib/server/reports/more/env";
import { reportPeriod } from "@/lib/server/reports/period";
import { ReportTooLargeError } from "@/lib/server/report-too-large";
import { WAITING_SQL } from "@/lib/server/whatsapp/inbox";
import { answerSql } from "@/lib/server/whatsapp/waiting";
import {
  loadWaEnv, MESSAGES_FROM, NO_WHATSAPP_FILTERS, PERSON_SQL, REPLIED_SQL, SOURCE_SQL, WaSql, WENT_OUT_SQL, type WaEnv, type WhatsAppFilters, type WhatsAppReportUser,
} from "@/lib/server/whatsapp/report-scope";
import { usableReportFilters } from "@/lib/server/report-scope";
import { templateTitle } from "@/lib/whatsapp/chat-types";
import {
  billingCategoryName, billingOrder, outRates, REPLY_BANDS, SOURCE_KEYS, SOURCES, stepRates, STOP_PATTERN_SQL, waitFigures, WHATSAPP_REPORTS, type MessageSource, type WhatsAppReportKey,
} from "@/lib/whatsapp/reports";
import { sendErrorMessage } from "@/lib/whatsapp/rules";

// The WhatsApp reports (owner decision W17, 25 Dec 2026). Every figure is counted in the database from
// the messages as they are now, so a message that is read tomorrow moves from Delivered to Read in the
// day it was sent. A message counts on the day it was written or received, in the workspace's time zone.
// Whose messages are counted: report-scope.ts.

type Row = Record<string, any>;
type Counts = { waiting: number; sent: number; delivered: number; read: number; replied: number; failed: number; notConfirmed: number; received: number };

// How far each message got. "Sent" counts every message WhatsApp took, so a delivered or read one is in
// Sent too: the columns read as steps of the same message (as the campaign results do).
const MEASURES = (replied: boolean) => `
  count(*) filter (where direction = 'OUT' and status in ('QUEUED', 'SENDING'))::int as waiting,
  count(*) filter (where status in ${WENT_OUT_SQL})::int as sent,
  count(*) filter (where status in ('DELIVERED', 'READ'))::int as delivered,
  count(*) filter (where status = 'READ')::int as read,
  ${replied ? "count(*) filter (where replied)::int" : "0"} as replied,
  count(*) filter (where status = 'FAILED')::int as failed,
  count(*) filter (where status = 'UNKNOWN')::int as "notConfirmed",
  count(*) filter (where direction = 'IN')::int as received`;

const counts = (row: Row | undefined): Counts => ({
  waiting: Number(row?.waiting ?? 0), sent: Number(row?.sent ?? 0), delivered: Number(row?.delivered ?? 0), read: Number(row?.read ?? 0), replied: Number(row?.replied ?? 0),
  failed: Number(row?.failed ?? 0), notConfirmed: Number(row?.notConfirmed ?? 0), received: Number(row?.received ?? 0),
});
const withRates = (row: Row | undefined) => { const figures = counts(row); return { ...figures, ...outRates(figures) }; };

/** The messages of the report as one named set, each with what the figures group by. */
function facts(sql: WaSql, options: { replied?: boolean; where?: string[] } = {}) {
  return `facts as materialized (
    select m.direction, m.status, m.kind, m."errorCode", m."templateId", m."templateSnapshot" ->> 'name' as "templateName", c."numberId", ${PERSON_SQL} as person, ${SOURCE_SQL} as src,
           ${sql.day(`m."occurredAt"`)} as day${options.replied ? `, (m.direction = 'OUT' and ${REPLIED_SQL}) as replied` : ""}
      from ${MESSAGES_FROM}
     where ${sql.messagesWhere(options.where)})`;
}

/** The period's days, weeks or months with every measure, quiet ones as 0 (the shared report trend). */
const overTime = (env: WaEnv, rows: Row[], measures: string[]) => trend({ now: env.now, timeZone: env.timeZone, filters: env.filters } as unknown as MoreEnv, rows, measures);

async function numberNames(env: WaEnv): Promise<Map<string, string>> {
  const sql = new WaSql(env);
  const rows = await sql.run<{ id: string; phone: string; name: string | null }>(`select n.id, n."displayPhone" as phone, n."verifiedName" as name from public."WhatsAppNumber" n where n."tenantId" = $1`);
  return new Map(rows.map((row) => [row.id, [row.phone, row.name].filter(Boolean).join(" · ")]));
}

const narrowed = (env: WaEnv) => (env.filters.templateId || env.filters.source || env.filters.direction === "OUT" || (env.filters.status && env.filters.status !== "RECEIVED")
  ? ["Received messages aren't counted while a template, a source or a status of our own messages is chosen."] : []);

// ---- Messages: by day, by our number, by source ----------------------------------------------------

async function messages(env: WaEnv) {
  const sql = new WaSql(env);
  const groups = await sql.run<Row>(`with ${facts(sql, { replied: true })}
    select grouping(day) as "noDay", grouping("numberId") as "noNumber", grouping(src) as "noSource", day, "numberId", src, ${MEASURES(true)}
      from facts group by grouping sets ((), (day), ("numberId"), (src))`);
  const is = (row: Row, day: number, number: number, source: number) => Number(row.noDay) === day && Number(row.noNumber) === number && Number(row.noSource) === source;
  const names = await numberNames(env);
  return {
    totals: withRates(groups.find((row) => is(row, 1, 1, 1))),
    trend: overTime(env, groups.filter((row) => is(row, 0, 1, 1)), ["sent", "delivered", "read", "failed", "received", "replied"]),
    numbers: groups.filter((row) => is(row, 1, 0, 1)).map((row) => ({ number: names.get(row.numberId) ?? "A number that was removed", ...withRates(row) })).sort((a, b) => b.sent + b.received - (a.sent + a.received) || a.number.localeCompare(b.number)),
    sources: SOURCE_KEYS.map((source) => ({ source, label: SOURCES[source], ...withRates(groups.find((row) => is(row, 1, 1, 0) && row.src === source)) })),
    notes: narrowed(env),
  };
}

// ---- Templates -------------------------------------------------------------------------------------

async function templates(env: WaEnv) {
  const sql = new WaSql(env);
  const rows = await sql.run<Row>(`with ${facts(sql, { replied: true, where: [`m.direction = 'OUT'`, `m.kind = 'TEMPLATE'`] })}
    select f.*, t.name, t.language, t.category from (
      select "templateId", max("templateName") as "templateName", ${MEASURES(true)} from facts group by "templateId", case when "templateId" is null then "templateName" end
    ) f left join public."WhatsAppTemplate" t on t."tenantId" = $1 and t.id = f."templateId"`);
  const list = rows.map((row) => {
    const name = row.name ?? row.templateName;
    return { template: name ? `${templateTitle(String(name))}${row.language ? ` (${row.language})` : ""}` : "A template whose name wasn't kept", category: row.category ? billingCategoryName(row.category) : null, ...withRates(row), ...stepRates(counts(row)) };
  }).sort((a, b) => b.sent - a.sent || a.template.localeCompare(b.template));
  const total = list.reduce((sum, row) => ({ ...sum, sent: sum.sent + row.sent, delivered: sum.delivered + row.delivered, read: sum.read + row.read, replied: sum.replied + row.replied, failed: sum.failed + row.failed, notConfirmed: sum.notConfirmed + row.notConfirmed, waiting: sum.waiting + row.waiting }), counts(undefined));
  // Both ways: each rate as a share of Sent (outRates) and as a share of the step before (stepRates).
  return { totals: { ...total, ...outRates(total), ...stepRates(total) }, templates: list };
}

// ---- People and teams ------------------------------------------------------------------------------

async function people(env: WaEnv) {
  const sql = new WaSql(env);
  const rows = await sql.run<Row>(`with ${facts(sql, { replied: true })}
    select person, ${MEASURES(true)}, count(*) filter (where src = 'CHAT' and status in ${WENT_OUT_SQL})::int as "byHand" from facts group by person`);
  const names = await loadPeople({ tenantId: env.tenantId } as MoreEnv, rows.map((row) => row.person));
  const list = rows.map((row) => ({ ...personCells(names, row.person), ...withRates(row), byHand: Number(row.byHand ?? 0) }))
    // Nobody's: chats that aren't leads yet, and leads without an owner. Only people who see everything get this row.
    .map((row) => (row.personId ? row : { ...row, person: "Nobody (no lead or no owner)" }))
    .sort((a, b) => b.sent + b.received - (a.sent + a.received) || a.person.localeCompare(b.person));
  const teams = new Map<string, Counts & { byHand: number; people: number }>();
  for (const row of list) {
    if (!row.personId) continue;
    const key = row.team ?? "";
    const have = teams.get(key) ?? { ...counts(undefined), byHand: 0, people: 0 };
    teams.set(key, {
      waiting: have.waiting + row.waiting, sent: have.sent + row.sent, delivered: have.delivered + row.delivered, read: have.read + row.read, replied: have.replied + row.replied,
      failed: have.failed + row.failed, notConfirmed: have.notConfirmed + row.notConfirmed, received: have.received + row.received, byHand: have.byHand + row.byHand, people: have.people + 1,
    });
  }
  const total = list.reduce((sum, row) => ({ ...sum, sent: sum.sent + row.sent, delivered: sum.delivered + row.delivered, read: sum.read + row.read, replied: sum.replied + row.replied, failed: sum.failed + row.failed, notConfirmed: sum.notConfirmed + row.notConfirmed, waiting: sum.waiting + row.waiting, received: sum.received + row.received }), counts(undefined));
  return {
    totals: { ...total, ...outRates(total) },
    people: list,
    teams: [...teams].map(([team, figures]) => ({ team: team || "No team", ...figures, ...outRates(figures) })).sort((a, b) => b.sent + b.received - (a.sent + a.received) || a.team.localeCompare(b.team)),
    // A team's row adds up the people this viewer may see, which can be fewer than the team.
    everyone: env.people === null,
    notes: narrowed(env),
  };
}

// ---- Not delivered, by reason ----------------------------------------------------------------------

async function failures(env: WaEnv) {
  const sql = new WaSql(env);
  const groups = await sql.run<Row>(`with ${facts(sql, { where: [`m.direction = 'OUT'`] })}
    select grouping(day) as "noDay", grouping("errorCode") as "noCode", day, "errorCode", count(*) filter (where status = 'FAILED')::int as failed,
           count(*) filter (where status in ${WENT_OUT_SQL})::int as sent, count(*) filter (where status = 'UNKNOWN')::int as "notConfirmed"
      from facts group by grouping sets ((), (day), ("errorCode"))`);
  const total = groups.find((row) => Number(row.noDay) === 1 && Number(row.noCode) === 1);
  const figures = { ...counts(undefined), sent: Number(total?.sent ?? 0), failed: Number(total?.failed ?? 0), notConfirmed: Number(total?.notConfirmed ?? 0) };
  // Several of WhatsApp's codes say the same thing to a person: one line for each sentence.
  const reasons = new Map<string, number>();
  for (const row of groups.filter((item) => Number(item.noDay) === 1 && Number(item.noCode) === 0 && Number(item.failed) > 0)) {
    const words = sendErrorMessage(row.errorCode) ?? "WhatsApp gave no reason.";
    reasons.set(words, (reasons.get(words) ?? 0) + Number(row.failed));
  }
  return {
    totals: { sent: figures.sent, failed: figures.failed, notConfirmed: figures.notConfirmed, failureRate: outRates(figures).failureRate },
    reasons: [...reasons].map(([reason, failed]) => ({ reason, failed, share: figures.failed ? failed / figures.failed : null })).sort((a, b) => b.failed - a.failed || a.reason.localeCompare(b.reason)),
    trend: overTime(env, groups.filter((row) => Number(row.noDay) === 0 && Number(row.noCode) === 1), ["failed", "sent"]),
  };
}

// ---- Reply times -----------------------------------------------------------------------------------

/**
 * What ends a customer's wait: the inbox's own "answer" (waiting.ts; owner's answers 1 and 16, 25 Dec 2026).
 * A person's reply that didn't fail; an automation's or a campaign's message doesn't count.
 */
const PERSON_REPLY = answerSql;

type WaitRow = { day: string; person: string | null; owner: string | null; answered: boolean; waited: number | null; startedMs: number | null; repliedMs: number | null };
type WaitGroup = { answered: number; unanswered: number; clock: number[]; working: number[] };

/**
 * Whose working hours a wait is measured in: the lead's owner's team's, else the workspace's hours for
 * reports, else none. The same rule, read by the same code, as the First response report
 * (loadWorkingHoursByUser in reports/first-response.ts): there is one calendar, not two.
 */
async function hoursByOwner(env: WaEnv, owners: string[]): Promise<WorkingHoursByUser> {
  const sql = new WaSql(env);
  const users = owners.length ? await sql.run<{ id: string; teamId: string | null }>(`select u.id, u."teamId"::text as "teamId" from "User" u where u."tenantId" = $1 and u.id = any(${sql.bind(owners, "text[]")})`) : [];
  return loadWorkingHoursByUser(env.tenantId, users);
}

async function replyTimes(env: WaEnv) {
  const sql = new WaSql(env);
  // A wait starts with the customer's first message since a person last replied (or their first ever):
  // the message before it in the chat, among the customer's own and people's replies, is not the customer's.
  // It ends with the first reply from a person after it.
  const rows = await sql.run<WaitRow>(`with starts as materialized (
      select m."conversationId", m."occurredAt" as at, ld."ownerId" as owner
        from ${MESSAGES_FROM}
       where m."tenantId" = $1 and m.direction = 'IN' and ${sql.period(`m."occurredAt"`)}${sql.numberConditions().map((part) => ` and ${part}`).join("")}
         and coalesce((select p.direction from public."WhatsAppMessage" p where p."tenantId" = $1 and p."conversationId" = m."conversationId" and (p."occurredAt", p.id) < (m."occurredAt", m.id)
                and (p.direction = 'IN' or (${PERSON_REPLY("p")})) order by p."occurredAt" desc, p.id desc limit 1), 'OUT') = 'OUT'
    ), waits as materialized (
      select ${sql.day("s.at")} as day, coalesce(reply."sentBy", s.owner) as person, s.owner, reply.at is not null as answered, case when reply.at is not null then greatest(0, extract(epoch from reply.at - s.at))::float8 end as waited,
             (extract(epoch from s.at) * 1000)::float8 as "startedMs", (extract(epoch from reply.at) * 1000)::float8 as "repliedMs"
        from starts s left join lateral (
          select r."occurredAt" as at, r."sentBy" from public."WhatsAppMessage" r
           where r."tenantId" = $1 and r."conversationId" = s."conversationId" and ${PERSON_REPLY("r")} and r."occurredAt" >= s.at order by r."occurredAt", r.id limit 1) reply on true
    )
    select day, person, owner, answered, waited, "startedMs", "repliedMs" from waits where ${sql.people("person").join(" and ") || "true"}`);

  // Each answered wait twice: by the clock (as the database measured it) and in working hours. A wait whose
  // lead's owner's team has no hours, in a workspace without hours for reports, has no working-hours figure.
  const hours = await hoursByOwner(env, [...new Set(rows.filter((row) => row.answered && row.owner).map((row) => row.owner!))]);
  const workingMinutes = createResponseClock();
  const group = (): WaitGroup => ({ answered: 0, unanswered: 0, clock: [], working: [] });
  const total = group(), byPerson = new Map<string, WaitGroup>(), byDay = new Map<string, { day: string; answered: number; unanswered: number }>();
  for (const row of rows) {
    const key = row.person ?? "";
    const person = byPerson.get(key) ?? group();
    byPerson.set(key, person);
    const day = byDay.get(row.day) ?? { day: row.day, answered: 0, unanswered: 0 };
    byDay.set(row.day, day);
    if (!row.answered) { total.unanswered++; person.unanswered++; day.unanswered++; continue; }
    total.answered++; person.answered++; day.answered++;
    const waited = Number(row.waited ?? 0);
    total.clock.push(waited); person.clock.push(waited);
    const measuredIn = (row.owner ? hours.get(row.owner) : undefined) ?? hours.workspace ?? null;
    if (!measuredIn) continue;
    const working = Math.round(workingMinutes(new Date(Number(row.startedMs)), new Date(Number(row.repliedMs)), measuredIn) * 60_000) / 1000;
    total.working.push(working); person.working.push(working);
  }
  const figures = (waits: WaitGroup) => {
    const [clock, working] = [waitFigures(waits.clock), waitFigures(waits.working)];
    return {
      answered: waits.answered, unanswered: waits.unanswered, medianSeconds: clock.medianSeconds, averageSeconds: clock.averageSeconds, slowestSeconds: clock.slowestSeconds,
      // In working hours: of the answered waits that could be measured so (`workingMeasured`); null when none could.
      workingMeasured: working.waits, workingMedianSeconds: working.medianSeconds, workingAverageSeconds: working.averageSeconds, workingSlowestSeconds: working.slowestSeconds,
    };
  };
  const [clock, working] = [waitFigures(total.clock), waitFigures(total.working)];
  const names = await loadPeople({ tenantId: env.tenantId } as MoreEnv, byPerson.keys());

  // Waiting now: the inbox's own rule (the customer wrote last), for the chats of the people this viewer may see.
  const now = new WaSql(env);
  const waiting = await now.run<{ count: number }>(`select count(*)::int as count from public."WhatsAppConversation" c
      left join "Lead" ld on ld."tenantId" = c."tenantId" and ld.id = c."leadId" and ld."deletedAt" is null
     where ${[`c."tenantId" = $1`, `c."lastMessageAt" is not null`, WAITING_SQL, ...now.numberConditions(), ...now.people(`ld."ownerId"`)].join(" and ")}`);
  return {
    totals: { ...figures(total), waitingNow: Number(waiting[0]?.count ?? 0) },
    bands: REPLY_BANDS.map((band) => ({
      band: band.label, chats: clock.bands[band.key], share: clock.waits ? clock.bands[band.key] / clock.waits : null,
      workingChats: working.waits ? working.bands[band.key] : null, workingShare: working.waits ? working.bands[band.key] / working.waits : null,
    })),
    people: [...byPerson].map(([person, waits]) => ({ ...personCells(names, person || null), ...figures(waits) })).map((row) => (row.personId ? row : { ...row, person: "Nobody (no lead or no owner)" }))
      .sort((a, b) => b.answered - a.answered || a.person.localeCompare(b.person)),
    trend: overTime(env, [...byDay.values()], ["answered", "unanswered"]),
    // How many answered waits have a working-hours figure, and whether the workspace has hours for reports.
    workingHours: { measured: total.working.length, notMeasured: total.answered - total.working.length, workspaceHours: !!hours.workspace },
  };
}

// ---- Opt-outs --------------------------------------------------------------------------------------

async function optOuts(env: WaEnv) {
  const [stop, flags] = [new WaSql(env), new WaSql(env)];
  // Each lead counts once a day, the workspace's day (owner's answer of 26 Dec 2026): a lead marked, unmarked
  // and marked again on one day is one, and so is a customer who writes STOP three times that day. On another
  // day the same lead counts again.
  //
  // "STOP" typed, or tapped as a button under a template (optOutRequest in rules.ts): a short message of nothing
  // else. Counted for the lead, or for the chat when it isn't a lead's.
  const stops = stop.run<Row>(`select day, count(*)::int as stops from (
      select distinct ${stop.day(`m."occurredAt"`)} as day, coalesce(c."leadId", 'chat:' || c.id) as who from ${MESSAGES_FROM}
       where ${[`m."tenantId" = $1`, `m.direction = 'IN'`, `m.kind in ('TEXT', 'REPLY')`, `length(m.body) <= 60`, `m.body ~* ${stop.bind(STOP_PATTERN_SQL)}`,
         stop.period(`m."occurredAt"`), ...stop.numberConditions(), ...stop.people(`ld."ownerId"`)].join(" and ")}) once group by day`);
  // "Do not WhatsApp" switched on for a lead, whoever or whatever did it (every change is kept in "LeadContactFlagChange").
  const marked = flags.run<Row>(`select day, count(*)::int as marked from (
      select distinct ${flags.day(`f."createdAt"`)} as day, f."leadId" as who from "LeadContactFlagChange" f
        join "Lead" ld on ld."tenantId" = f."tenantId" and ld.id = f."leadId"
       where ${[`f."tenantId" = $1`, `f.flag = 'doNotWhatsapp'`, `f."newValue"`, `not f."oldValue"`, flags.period(`f."createdAt"`), ...flags.people(`ld."ownerId"`)].join(" and ")}) once group by day`);
  const days = new Map<string, { day: string; stops: number; marked: number }>();
  for (const row of [...(await stops), ...(await marked)]) {
    const have = days.get(row.day) ?? { day: row.day, stops: 0, marked: 0 };
    days.set(row.day, { day: row.day, stops: have.stops + Number(row.stops ?? 0), marked: have.marked + Number(row.marked ?? 0) });
  }
  const rows = [...days.values()];
  return {
    totals: { stops: rows.reduce((sum, row) => sum + row.stops, 0), marked: rows.reduce((sum, row) => sum + row.marked, 0) },
    trend: overTime(env, rows, ["stops", "marked"]),
    notes: env.filters.numberId || env.filters.connectionId ? ["Do not WhatsApp is set on the lead, so it isn't narrowed by our number or account."] : [],
  };
}

// ---- Meta's billing categories: counts, never money -----------------------------------------------

async function billing(env: WaEnv) {
  const sql = new WaSql(env);
  const rows = await sql.run<Row>(`select coalesce(lower(m.pricing ->> 'category'), '') as category, count(*)::int as messages, count(*) filter (where m.pricing ->> 'billable' = 'true')::int as billable
      from ${MESSAGES_FROM} where ${sql.messagesWhere([`m.direction = 'OUT'`, `m.status in ${WENT_OUT_SQL}`])} group by 1`);
  const known = rows.filter((row) => row.category).map((row) => ({ key: String(row.category), category: billingCategoryName(row.category) ?? "Other", messages: Number(row.messages), billable: Number(row.billable), free: Number(row.messages) - Number(row.billable) }))
    .sort((a, b) => billingOrder(a.key) - billingOrder(b.key) || a.category.localeCompare(b.category));
  const without = Number(rows.find((row) => !row.category)?.messages ?? 0);
  const total = known.reduce((sum, row) => sum + row.messages, 0);
  return {
    totals: { withCategory: total, billable: known.reduce((sum, row) => sum + row.billable, 0), withoutCategory: without },
    categories: known.map(({ key: _key, ...row }) => ({ ...row, share: total ? row.messages / total : null })),
  };
}

const BUILDERS: Record<WhatsAppReportKey, (env: WaEnv) => Promise<Row>> = {
  whatsapp_messages: messages, whatsapp_templates: templates, whatsapp_people: people, whatsapp_failures: failures,
  whatsapp_reply_times: replyTimes, whatsapp_opt_outs: optOuts, whatsapp_billing: billing,
};

/**
 * The most messages one report goes through. The figures are counted in the database (reply times alone
 * bring one short row for each wait, to measure it in working hours), so memory isn't the worry; time is: past this a report asks for a shorter period, as the other reports do, so that one
 * request can't hold the database for the whole workspace (about a second for every 250,000 messages, measured 26 Dec 2026).
 */
export const WHATSAPP_REPORT_MESSAGE_LIMIT = 1_000_000;

async function assertNotTooLarge(env: WaEnv, limit: number) {
  const sql = new WaSql(env);
  const counted = await sql.run<{ count: number }>(`select count(*)::int as count from (select 1 from public."WhatsAppMessage" m where m."tenantId" = $1 and ${sql.period(`m."occurredAt"`)} limit ${Math.trunc(limit) + 1}) counted`);
  if (Number(counted[0]?.count ?? 0) > limit) throw new ReportTooLargeError(limit);
}

/** The way in: the route, files, schedules and widgets all come through here, so the same checks and filters apply everywhere. */
export async function getWhatsAppReportForTenant(user: WhatsAppReportUser, key: WhatsAppReportKey, filters: WhatsAppFilters = NO_WHATSAPP_FILTERS, now = new Date(), options: { messageLimit?: number } = {}): Promise<Row> {
  if (!user.tenantId) throw new Error("TENANT_CONTEXT_REQUIRED");
  assertReportAccess(user as never, key);
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin ?? undefined });
  filters = usableReportFilters(user, key, filters);
  // Said the way the report engine says it, so the report page, files, schedules and the checks that walk
  // every report treat "WhatsApp is off" and "your role can't" as they do for any other report.
  const env = await loadWaEnv(user, filters, now).catch((error: unknown) => {
    if (error instanceof WhatsAppError && error.code === "WHATSAPP_OFF") throw new Error("MODULE_DISABLED:COMMUNICATIONS_WHATSAPP");
    if (error instanceof WhatsAppError && error.code === "NOT_ALLOWED") throw new AccessDeniedError(REPORT_ACCESS_MESSAGE, REPORT_ACCESS_DENIED);
    throw error;
  });
  await assertNotTooLarge(env, options.messageLimit ?? WHATSAPP_REPORT_MESSAGE_LIMIT);
  const report = await BUILDERS[key](env);
  const note = key === "whatsapp_reply_times" ? "Waiting now is how things stand at this moment, whatever dates are chosen." : null;
  return { reportKey: key, generatedAt: now.toISOString(), period: reportPeriod(filters, { dates: WHATSAPP_REPORTS[key].dates, owner: true, team: true }, null, note), ...report };
}

export type { MessageSource };
