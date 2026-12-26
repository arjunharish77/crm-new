import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Follow-ups the owner decided on 26 Dec 2026 for the WhatsApp reports and the connection log: an event
// from Meta keeps its kind, reply times by the clock and in working hours, template rates of sent and of
// the step before, and opt-outs counted once a day for each lead. The same rules run against a real
// database, with figures written out by hand, in scripts/whatsapp-reports-smoke.ts.

import { EVENT_KINDS, eventKindName, eventKindOf, keptKindName, KIND_NOT_KEPT } from "@/lib/whatsapp/connection-log";

const source = (path: string) => readFileSync(path, "utf8");
const body = (...changes: Array<{ field?: unknown; value?: unknown }>) => ({ object: "whatsapp_business_account", entry: [{ id: "1", changes }] });

describe("the kind of an event from Meta", () => {
  it("is read from the names of the event's parts", () => {
    expect(eventKindOf(body({ field: "messages", value: { messages: [{ text: { body: "hello" } }] } }))).toBe("customer_messages");
    expect(eventKindOf(body({ field: "messages", value: { statuses: [{ status: "read" }] } }))).toBe("delivery_updates");
    expect(eventKindOf(body({ field: "messages", value: { messages: [{}], statuses: [{}] } }))).toBe("customer_messages,delivery_updates");
    expect(eventKindOf(body({ field: "messages", value: { contacts: [{}] } }))).toBe("chat_update");
    expect(eventKindOf(body({ field: "messages", value: { messages: [] } }))).toBe("chat_update");
    expect(eventKindOf(body({ field: "message_template_status_update", value: { event: "APPROVED" } }))).toBe("message_template_status_update");
    // Several parts in one event: each kind once, always in the same order.
    expect(eventKindOf(body({ field: "account_update" }, { field: "messages", value: { statuses: [{}] } }, { field: "account_update" }))).toBe("delivery_updates,account_update");
    expect(eventKindOf({ entry: [{ changes: [{ field: "security" }] }, { changes: [{ field: "messages", value: { messages: [{}] } }] }] })).toBe("customer_messages,security");
  });
  it("keeps only words from its own list: a name it doesn't know is 'other', whatever it says", () => {
    for (const field of ["something_new", "919876543210", "Asha's secret", "", 42, null, { a: 1 }, "toString", "constructor"]) {
      expect(eventKindOf(body({ field, value: { note: "private" } })), JSON.stringify(field)).toBe("other");
    }
    const every = new Set(Object.values(EVENT_KINDS).flatMap((group) => [...group.kinds]));
    for (const sample of [body({ field: "messages", value: { messages: [{}], statuses: [{}] } }), body({ field: "x" }, { field: "history" }, { field: "messages" })]) {
      for (const word of eventKindOf(sample)!.split(",")) expect(every.has(word), word).toBe(true);
    }
  });
  it("is nothing for a body with no part it can name", () => {
    for (const nothing of [null, undefined, "text", 7, [], {}, { entry: [] }, { entry: [{ id: "1" }] }, { entry: [{ changes: [] }] }, { entry: [{ changes: [{ value: { note: "x" } }] }] }]) {
      expect(eventKindOf(nothing), JSON.stringify(nothing)).toBeNull();
    }
  });
  it("walks the body as the database does for an event from before the kind was kept: a part that isn't a list counts as one", () => {
    expect(eventKindOf({ entry: { changes: { field: "messages", value: { messages: { text: "one" } } } } })).toBe("customer_messages");
    expect(eventKindOf(body({ field: "messages", value: { statuses: null } }))).toBe("delivery_updates");
  });
  it("is put into the same words the log used for an event whose body was still stored", () => {
    expect(keptKindName("customer_messages")).toBe("Messages from customers");
    expect(keptKindName("customer_messages,delivery_updates")).toBe("Messages from customers, Delivery updates");
    expect(keptKindName("message_template_status_update")).toBe("Template review");
    expect(keptKindName("chat_update")).toBe("Chat update");
    expect(keptKindName("other")).toBe("Another notice from Meta");
    expect(keptKindName("other,other")).toBe("Another notice from Meta");
    // The same event, named from its kept kind and from its stored body.
    const sample = body({ field: "messages", value: { messages: [{}], statuses: [{}] } }, { field: "phone_number_quality_update" });
    expect(keptKindName(eventKindOf(sample))).toBe(eventKindName({ fields: ["messages", "phone_number_quality_update"], messages: true, statuses: true, state: "PENDING" }));
  });
  it("an event from before the kind was kept has none, and keeps the wording it had", () => {
    for (const none of [null, undefined, "", "not_in_the_list", "Asha Sharma", "toString"]) expect(keptKindName(none)).toBeNull();
    expect(eventKindName({ fields: [], messages: false, statuses: false, state: "PROCESSED" })).toBe(KIND_NOT_KEPT);
    expect(KIND_NOT_KEPT).toBe("Not kept once it is processed");
  });
  it("every kept word belongs to exactly one choice of the log's filter", () => {
    const groups = Object.entries(EVENT_KINDS).filter(([key]) => key !== "ALL");
    const words = groups.flatMap(([, group]) => [...group.kinds]);
    expect(new Set(words).size).toBe(words.length);
    for (const word of words) expect(keptKindName(word), word).not.toBeNull();
    expect(EVENT_KINDS.ALL.kinds).toEqual([]);
    expect(groups.map(([, group]) => group.label)).toEqual(["Messages from customers", "Delivery updates", "Template updates", "Account and number updates", "Everything else"]);
  });
  it("is set when the event is stored, read by the log, and never widens what the log returns", () => {
    const inbound = source("src/lib/server/whatsapp/inbound.ts");
    expect(inbound).toContain(`("id", "tenantId", "connectionId", "payloadHash", payload, kind) values ($1, $2, $3, $4, $5, $6)`.replace(`("id"`, "(id"));
    expect(inbound).toContain("JSON.stringify(body.payload), eventKindOf(body.payload)]");
    // Clearing the body leaves the kind alone.
    expect(inbound).toContain(`set state = 'PROCESSED', payload = null, "processedAt" = now(), "errorCode" = $2 where id = $1`);
    const log = source("src/lib/server/whatsapp/connection-log.ts");
    expect(log).toContain("kind: keptKindName(row.kind) ?? eventKindName(");
    expect(log).toContain("string_to_array(e.kind, ',') && $3::text[]");
    // The words to look for come from the fixed list, never from the address.
    expect(log).toContain("Object.hasOwn(EVENT_KINDS, kindAsked) ? [...EVENT_KINDS[kindAsked as EventKindFilter].kinds] : []");
    const migration = source("migrations/0212_whatsapp_settings_waiting_and_reports.sql");
    expect(migration).toContain(`alter table public."WhatsAppWebhookEvent" add column if not exists "kind" text;`);
  });
});

import { presentReport } from "@/lib/report-presentation";
import { createResponseClock, parseWorkingHours } from "@/lib/server/reports/first-response";
import { workingHoursNote } from "@/lib/whatsapp-report-presentation";
import { outRates, percentileSeconds, REPLY_BANDS, stepRates, waitFigures } from "@/lib/whatsapp/reports";

const REAL: Record<string, any> = JSON.parse(readFileSync("tests/fixtures/inbuilt-reports.json", "utf8"));

describe("reply times, by the clock and in working hours", () => {
  // The ten waits of scripts/whatsapp-reports-smoke.ts, in seconds, as worked out by hand there.
  const CLOCK = [58_500, 234_000, 240, 7200, 318_600, 9000, 64_800, 600, 9000, 9000];
  const WORKING = [4500, 7200, 240, 0, 37_800, 9000, 7200, 3600];
  it("the usual wait is the middle one, the slowest tenth is nine tenths of the way up, as the database's own sum would give", () => {
    expect([percentileSeconds([60, 120, 240, 360, 7140], 0.5), percentileSeconds([60, 120, 240, 7140], 0.5), percentileSeconds([42], 0.9), percentileSeconds([], 0.5)]).toEqual([240, 180, 42, null]);
    expect(percentileSeconds([60, 120, 240, 360, 7140], 0.9)).toBeCloseTo(4428, 6);
    expect(percentileSeconds([7140, 60, 360, 240, 120], 0.9)).toBeCloseTo(4428, 6);
  });
  it("gives the same kinds of figure for both measures of the same waits", () => {
    const [clock, working] = [waitFigures(CLOCK), waitFigures(WORKING)];
    expect([clock.waits, clock.medianSeconds, clock.averageSeconds]).toEqual([10, 9000, 71_094]);
    expect(clock.slowestSeconds).toBeCloseTo(242_460, 6);
    expect(REPLY_BANDS.map((band) => clock.bands[band.key])).toEqual([1, 1, 0, 6, 2]);
    expect([working.waits, working.medianSeconds, working.averageSeconds]).toEqual([8, 5850, 8692.5]);
    expect(working.slowestSeconds).toBeCloseTo(17_640, 6);
    expect(REPLY_BANDS.map((band) => working.bands[band.key])).toEqual([2, 0, 2, 4, 0]);
  });
  it("no waits give no figure at all, never 0 seconds", () => {
    expect(waitFigures([])).toEqual({ waits: 0, medianSeconds: null, averageSeconds: null, slowestSeconds: null, bands: { under5: 0, under30: 0, under2h: 0, under24h: 0, over24h: 0 } });
  });
  it("working time comes from the First response report's own calendar: a night, a weekend, a holiday, past midnight, another time zone", () => {
    const seconds = (from: string, to: string, hours: unknown, zone = "Asia/Kolkata") => createResponseClock()(new Date(`${from}:00+05:30`), new Date(`${to}:00+05:30`), parseWorkingHours(hours, zone)) * 60;
    const DAY = { days: [1, 2, 3, 4, 5], start: "09:00", end: "18:00" };
    const NIGHT = { days: [], start: "22:00", end: "06:00" };
    expect(seconds("2026-12-10T17:30", "2026-12-11T09:45", DAY)).toBe(4500); // Thursday evening to Friday morning
    expect(seconds("2026-12-11T17:00", "2026-12-14T10:00", DAY)).toBe(7200); // Friday evening to Monday morning
    expect(seconds("2026-12-12T10:00", "2026-12-12T12:00", DAY)).toBe(0); // wholly on a Saturday
    // No list of holidays: Friday 2 October counts as the working day it is in the team's week.
    expect(seconds("2026-10-01T17:00", "2026-10-05T09:30", DAY)).toBe(37_800);
    expect(seconds("2026-12-13T23:00", "2026-12-14T01:30", NIGHT)).toBe(9000);
    expect(seconds("2026-12-14T05:00", "2026-12-14T23:00", NIGHT)).toBe(7200);
    expect(seconds("2026-12-14T09:00", "2026-12-14T11:30", DAY, "Asia/Dubai")).toBe(3600);
    // The report reads the hours through that code and writes no calendar of its own.
    const server = source("src/lib/server/whatsapp/reports.ts");
    expect(server).toContain(`import { createResponseClock, loadWorkingHoursByUser, type WorkingHoursByUser } from "@/lib/server/reports/first-response";`);
    expect(server).toContain("(row.owner ? hours.get(row.owner) : undefined) ?? hours.workspace ?? null");
    expect(server).not.toMatch(/getUTCDay|workingDayNumbers|startOfWorkspaceDay/);
  });

  const report = (working: Partial<Record<string, unknown>>, hours: { measured: number; notMeasured: number }) => ({
    totals: { answered: 10, unanswered: 1, medianSeconds: 9000, averageSeconds: 71_094, slowestSeconds: 242_460, waitingNow: 3, workingMeasured: hours.measured, workingMedianSeconds: null, workingAverageSeconds: null, workingSlowestSeconds: null, ...working },
    bands: REPLY_BANDS.map((band, index) => ({ band: band.label, chats: [1, 1, 0, 6, 2][index], share: [1, 1, 0, 6, 2][index] / 10, workingChats: hours.measured ? [2, 0, 2, 4, 0][index] : null, workingShare: hours.measured ? [2, 0, 2, 4, 0][index] / 8 : null })),
    people: [
      { personId: "u1", person: "Dev Day", team: "Day team", answered: 4, unanswered: 1, medianSeconds: 32_850, averageSeconds: 96_135, slowestSeconds: 240_570, workingMeasured: hours.measured ? 4 : 0, workingMedianSeconds: hours.measured ? 2370 : null, workingAverageSeconds: hours.measured ? 10_635 : null, workingSlowestSeconds: hours.measured ? 27_810 : null },
      { personId: "u2", person: "Tara No-hours", team: "No hours team", answered: 1, unanswered: 0, medianSeconds: 600, averageSeconds: 600, slowestSeconds: 600, workingMeasured: 0, workingMedianSeconds: null, workingAverageSeconds: null, workingSlowestSeconds: null },
    ],
    trend: { grain: "day", rows: [{ day: "2026-12-14", answered: 10, unanswered: 1 }] },
    workingHours: { ...hours, workspaceHours: false },
  });
  it("shows the two side by side, each named, in the figures, the chart and the tables", () => {
    const view = presentReport("whatsapp_reply_times", report({ workingMedianSeconds: 5850, workingAverageSeconds: 8692.5, workingSlowestSeconds: 17_640 }, { measured: 8, notMeasured: 2 }));
    expect(view.figures.map((figure) => [figure.label, figure.value, figure.hint])).toEqual([
      ["Waiting now", "3", "Chats where the customer wrote last"], ["Answered", "10", "Waits a person ended with a reply"],
      ["Usual wait, by the clock", "2 h 30 min", "Average 19 h 45 min"], ["Usual wait, in working hours", "1 h 38 min", "Average 2 h 25 min"], ["Not answered", "1", "No person has replied yet"],
    ]);
    expect(view.charts[0].series.map((series) => series.label)).toEqual(["Waits, by the clock", "Waits, in working hours"]);
    const [bands, people] = view.tables;
    expect(bands.columns.map((column) => column.label)).toEqual(["Wait", "Waits, by the clock", "Share, by the clock", "Waits, in working hours", "Share, in working hours"]);
    expect([bands.totals?.chats, bands.totals?.workingChats]).toEqual([10, 8]);
    expect(people.columns.map((column) => column.label)).toEqual([
      "Person", "Team", "Answered", "Usual wait, by the clock", "Usual wait, in working hours", "Average, by the clock", "Average, in working hours", "Slowest tenth over, by the clock", "Slowest tenth over, in working hours", "Not answered",
    ]);
    // No label is used for both measures, and every duration column says which it is.
    const labels = people.columns.filter((column) => column.type === "seconds").map((column) => column.label);
    expect(labels.every((label) => /, (by the clock|in working hours)$/.test(label)) && new Set(labels).size === 6).toBe(true);
    expect(people.totals).toMatchObject({ medianSeconds: 9000, workingMedianSeconds: 5850, workingAverageSeconds: 8692.5, workingSlowestSeconds: 17_640 });
    expect(view.method).toContain("measured twice: by the clock, nights and days off included, and in working hours");
    expect(view.definitions.map((item) => item.label)).toEqual(["Usual wait", "Slowest tenth over", "By the clock", "In working hours"]);
  });
  it("says so when some waits have no working hours to be measured in, and counts only the others", () => {
    const some = report({ workingMedianSeconds: 5850 }, { measured: 8, notMeasured: 2 });
    expect(workingHoursNote(some)).toMatch(/^2 of the 10 answered waits have no working-hours figure: the lead's owner's team has no working hours and the workspace has none for reports .* The working-hours figures count the other 8\. A workspace admin sets them in Settings › Lead statuses › Report limits and working hours, or for one team in Settings › Teams\.$/);
    expect(presentReport("whatsapp_reply_times", some).notes).toContain(workingHoursNote(some));
    expect(workingHoursNote(report({}, { measured: 9, notMeasured: 1 }))).toMatch(/^1 of the 10 answered waits has no working-hours figure/);
    expect(workingHoursNote(report({ workingMedianSeconds: 5850 }, { measured: 10, notMeasured: 0 }))).toBeNull();
  });
  it("with no working hours at all it shows a dash and the reason, never a made-up figure", () => {
    const none = report({}, { measured: 0, notMeasured: 10 });
    const view = presentReport("whatsapp_reply_times", none);
    expect(view.notes[0]).toMatch(/^No working hours are set for this workspace or for these leads' owners' teams, so there are no working-hours figures: only the waits by the clock are shown\./);
    expect([view.figures[3].label, view.figures[3].value, view.figures[3].hint]).toEqual(["Usual wait, in working hours", "—", "No working hours are set"]);
    expect(view.charts[0].series.map((series) => series.label)).toEqual(["Waits, by the clock"]);
    const [bands, people] = view.tables;
    expect(bands.rows.map((row) => row.cells.workingChats)).toEqual([null, null, null, null, null]);
    // No total of nothing: a 0 there would read as "nobody waited".
    expect("workingChats" in (bands.totals ?? {})).toBe(false);
    expect(people.totals).toMatchObject({ medianSeconds: 9000, workingMedianSeconds: null, workingAverageSeconds: null, workingSlowestSeconds: null });
  });
  it("an answer from before working hours were added, and a report with nothing in it, still draw", () => {
    // An older answer (a cached page, a widget) has no working-hours part: the clock figures show as before, with no note.
    const older = { totals: { answered: 5, unanswered: 3, medianSeconds: 240, averageSeconds: 1584, slowestSeconds: 4428, waitingNow: 3 }, bands: [{ band: "Under 5 minutes", chats: 3, share: 0.6 }, { band: "5 to 30 minutes", chats: 2, share: 0.4 }], people: [], trend: { grain: "day", rows: [] } };
    const view = presentReport("whatsapp_reply_times", older);
    expect([view.empty, view.notes, view.figures[2].value, view.figures[3].value]).toEqual([false, [], "4 min", "—"]);
    expect(presentReport("whatsapp_reply_times", {}).empty).toBe(true);
    expect(workingHoursNote({ totals: { answered: 0 }, workingHours: { measured: 0, notMeasured: 0 } })).toBeNull();
  });
  it("the real answer of a workspace without working hours says so", () => {
    const view = presentReport("whatsapp_reply_times", REAL.whatsapp_reply_times);
    expect(REAL.whatsapp_reply_times.workingHours).toEqual({ measured: 0, notMeasured: 5, workspaceHours: false });
    expect(view.notes.some((note) => note.startsWith("No working hours are set"))).toBe(true);
    expect(view.figures.map((figure) => figure.label)).toEqual(["Waiting now", "Answered", "Usual wait, by the clock", "Usual wait, in working hours", "Not answered"]);
  });
  it("Waiting now stays the inbox's own count", () => {
    const server = source("src/lib/server/whatsapp/reports.ts");
    expect(server).toContain(`[\`c."tenantId" = $1\`, \`c."lastMessageAt" is not null\`, WAITING_SQL, ...now.numberConditions(), ...now.people(\`ld."ownerId"\`)]`);
  });
});

describe("template rates, of sent and of the step before", () => {
  it("each step is a share of the step before it", () => {
    expect(stepRates({ sent: 8, delivered: 6, read: 4, replied: 2 })).toEqual({ deliveredOfSent: 0.75, readOfDelivered: 4 / 6, repliedOfRead: 0.5 });
    // The first step's "step before" is Sent itself: the same figure as the share of Sent.
    const counts = { sent: 8, delivered: 6, read: 4, replied: 2, failed: 1, notConfirmed: 0 };
    expect(stepRates(counts).deliveredOfSent).toBe(outRates(counts).deliveryRate);
  });
  it("nothing in the step before gives no rate, and more replies than reads stops at 100%", () => {
    expect(stepRates({ sent: 0, delivered: 0, read: 0, replied: 0 })).toEqual({ deliveredOfSent: null, readOfDelivered: null, repliedOfRead: null });
    expect(stepRates({ sent: 1, delivered: 1, read: 0, replied: 1 })).toEqual({ deliveredOfSent: 1, readOfDelivered: 0, repliedOfRead: null });
    expect(stepRates({ sent: 3, delivered: 2, read: 1, replied: 3 }).repliedOfRead).toBe(1);
  });
  it("the report shows both kinds side by side, with labels that say what each is a share of", () => {
    const row = { template: "Term dates (en)", category: "Utility", waiting: 1, sent: 8, delivered: 6, read: 4, replied: 2, failed: 1, notConfirmed: 0, received: 0, ...outRates({ sent: 8, delivered: 6, read: 4, replied: 2, failed: 1, notConfirmed: 0 }), ...stepRates({ sent: 8, delivered: 6, read: 4, replied: 2 }) };
    const view = presentReport("whatsapp_templates", { totals: row, templates: [row, { ...row, template: "Other (en)" }] });
    expect(view.figures.map((figure) => [figure.label, figure.value, figure.hint])).toEqual([
      ["Templates sent", "8", undefined], ["Delivered, of sent", "75%", "6 delivered"], ["Read, of sent", "50%", "66.7% of delivered · 4 read"], ["Replied, of sent", "25%", "50% of read · 2 replied"], ["Not delivered, of tried", "11.1%", "1 not delivered"],
    ]);
    const [rates, counts] = view.tables;
    expect([rates.title, counts.title]).toEqual(["Templates: each rate, of sent and of the step before", "Templates: how many messages"]);
    expect(rates.columns.map((column) => column.label)).toEqual(["Template", "Sent", "Delivered, of sent", "Read, of sent", "Read, of delivered", "Replied, of sent", "Replied, of read"]);
    expect(counts.columns.map((column) => column.label)).toEqual(["Template", "Kind", "Sent", "Delivered", "Read", "Replied", "Not delivered", "Not delivered, of tried"]);
    // Readable on a laptop: neither table has more than eight columns, and every rate names its whole.
    expect(Math.max(rates.columns.length, counts.columns.length)).toBeLessThanOrEqual(8);
    for (const column of [...rates.columns, ...counts.columns].filter((item) => item.type === "rate")) expect(column.label).toMatch(/, of (sent|delivered|read|tried)$/);
    expect(rates.totals).toMatchObject({ deliveryRate: 0.75, readRate: 0.5, readOfDelivered: 4 / 6, replyRate: 0.25, repliedOfRead: 0.5 });
    expect(view.definitions.map((item) => item.label)).toEqual(["Delivered, of sent", "Read, of sent", "Read, of delivered", "Replied, of sent", "Replied, of read", "Not delivered, of tried"]);
    expect(view.method).toContain("Each rate is shown twice: as a share of Sent, and as a share of the step before it (delivered of sent, read of delivered, replied of read).");
  });
  it("the real answer draws both, and a rate with nothing to divide by is a dash", () => {
    const view = presentReport("whatsapp_templates", REAL.whatsapp_templates);
    const reminder = view.tables[0].rows.find((row) => String(row.cells.template).startsWith("Fee"))!;
    expect([reminder.cells.readOfDelivered, reminder.cells.repliedOfRead]).toEqual([0, null]);
    expect(view.figures[2].hint).toBe("33.3% of delivered · 1 read");
    // An answer from before the second kind was added still draws, without the second part of the hint.
    const { readOfDelivered: _a, repliedOfRead: _b, deliveredOfSent: _c, ...older } = REAL.whatsapp_templates.totals;
    expect(presentReport("whatsapp_templates", { ...REAL.whatsapp_templates, totals: older }).figures[2].hint).toBe("1 read");
  });
  it("the server gives every template and the totals both kinds", () => {
    const server = source("src/lib/server/whatsapp/reports.ts");
    expect(server).toContain("...withRates(row), ...stepRates(counts(row)) }");
    expect(server).toContain("totals: { ...total, ...outRates(total), ...stepRates(total) }");
  });
});

describe("opt-outs: each lead once a day", () => {
  const oneLine = (text: string) => text.replace(/\s+/g, " ");
  it("Do not WhatsApp counts a lead once for each day of the workspace's calendar, however often it was switched on", () => {
    const server = oneLine(source("src/lib/server/whatsapp/reports.ts"));
    expect(server).toContain(`select day, count(*)::int as marked from ( select distinct \${flags.day(\`f."createdAt"\`)} as day, f."leadId" as who from "LeadContactFlagChange" f`);
    expect(server).toContain(") once group by day");
    // Still only a switch from off to on, and still the workspace's day (the time zone is bound by day()).
    expect(server).toContain("`f.flag = 'doNotWhatsapp'`, `f.\"newValue\"`, `not f.\"oldValue\"`");
    expect(source("src/lib/server/whatsapp/report-scope.ts")).toContain("`to_char(${column} at time zone ${this.bind(this.env.timeZone)}, 'YYYY-MM-DD')`");
  });
  it("STOP replies follow the same rule: the lead once a day, or the chat when it isn't a lead's", () => {
    const server = oneLine(source("src/lib/server/whatsapp/reports.ts"));
    expect(server).toContain(`select day, count(*)::int as stops from ( select distinct \${stop.day(\`m."occurredAt"\`)} as day, coalesce(c."leadId", 'chat:' || c.id) as who from \${MESSAGES_FROM}`);
  });
  it("the report says how it counts", () => {
    const view = presentReport("whatsapp_opt_outs", REAL.whatsapp_opt_outs);
    expect(view.figures.map((figure) => [figure.label, figure.hint])).toEqual([["STOP replies", "Customers who asked for no more messages, each once a day"], ["Marked Do not WhatsApp", "Leads switched to Do not WhatsApp, each once a day"]]);
    expect(view.method).toContain("Each lead counts once a day, in the workspace's time zone: a lead switched on, off and on again in one day is one, and so is a customer who writes STOP several times that day; on another day the same lead counts again.");
  });
});
