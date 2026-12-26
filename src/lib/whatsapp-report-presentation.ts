import { formatReportValue } from "@/lib/report-format";
import { bars, figure, lines, list, n, table, type ColumnSpec, type Parts, type ReportContext, type ReportFigure, type Row } from "@/lib/report-presentation";
import { INBOX_PATH } from "@/lib/whatsapp/inbox";
import { REPLIED_WITHIN_DAYS, WHATSAPP_LOG_PATH, type WhatsAppReportKey } from "@/lib/whatsapp/reports";

// What the WhatsApp reports show (owner decision W17, 25 Dec 2026): a few headline figures, one chart
// where it helps, and the same figures in tables. The figures are counted in
// src/lib/server/whatsapp/reports.ts; this file only words them.

const count = (value: unknown) => formatReportValue(n(value), "count");
const rate = (value: unknown) => (value === null || value === undefined ? undefined : `${formatReportValue(value, "rate")} of sent`);
const bad = (value: unknown) => (n(value) > 0 ? "bad" as const : undefined);
const linked = (shown: ReportFigure, href: string | undefined, hrefLabel: string): ReportFigure => (href ? { ...shown, href, hrefLabel } : shown);
const withTeam = (rows: Row[], columns: ColumnSpec[]): ColumnSpec[] => [["person", "Person"], ...(rows.some((row) => row.team) ? [["team", "Team"] as ColumnSpec] : []), ...columns];

const DAY_RULE = "A message counts on the day it was written or received, in the workspace's time zone, and its figures follow it: a message read tomorrow counts as read on the day it was sent.";
const SENT_RULE = "Sent counts every message WhatsApp took, so a delivered or read message is in Sent too.";
const REPLIED_RULE = `Replied: the customer wrote in that chat within ${REPLIED_WITHIN_DAYS} days after our message.`;
const WHOSE_RULE = "You see your own figures; a manager also sees their team's and the people below them.";
const RATES = [
    { label: "Delivery rate", text: "Delivered messages as a share of the messages WhatsApp took (Sent)." },
    { label: "Read rate", text: "Read messages as a share of Sent. Customers who switched read receipts off never show as read." },
    { label: "Reply rate", text: `Messages the customer answered within ${REPLIED_WITHIN_DAYS} days, as a share of Sent.` },
    { label: "Failure rate", text: "Messages not delivered as a share of the messages tried: taken by WhatsApp, refused, or never confirmed." },
];

/** The log, on the same dates and filters, for the messages behind a figure. */
function logHref(context: ReportContext, more: Record<string, string> = {}) {
    const params = new URLSearchParams({ ...(context.from ? { from: context.from } : {}), ...(context.to ? { to: context.to } : {}), ...(context.teamId ? { team: context.teamId } : {}), ...more });
    return `${WHATSAPP_LOG_PATH}${params.size ? `?${params}` : ""}`;
}

const STEPS: ColumnSpec[] = [["sent", "Sent", "count", "sum"], ["delivered", "Delivered", "count", "sum"], ["read", "Read", "count", "sum"], ["replied", "Replied", "count", "sum"], ["failed", "Not delivered", "count", "sum"]];

function messages(report: Row, context: ReportContext): Parts {
    const totals: Row = report.totals ?? {};
    const days = list(report.trend?.rows);
    const grain = report.trend?.grain ?? "day";
    return {
        figures: [
            figure("Sent", totals.sent, "count", n(totals.waiting) ? `${count(totals.waiting)} more waiting to send` : undefined),
            figure("Delivered", totals.delivered, "count", rate(totals.deliveryRate)),
            figure("Read", totals.read, "count", rate(totals.readRate)),
            figure("Replied", totals.replied, "count", rate(totals.replyRate)),
            linked(figure("Not delivered", totals.failed, "count", n(totals.notConfirmed) ? `${count(totals.notConfirmed)} more not confirmed` : undefined, bad(totals.failed)), n(totals.failed) ? logHref(context, { status: "FAILED" }) : undefined, "Open these messages in the log"),
            figure("Received", totals.received),
        ],
        charts: lines(`Messages by ${grain}`, days, "day", [{ key: "sent", label: "Sent" }, { key: "delivered", label: "Delivered" }, { key: "read", label: "Read" }, { key: "received", label: "Received" }]),
        tables: [
            table("days", `By ${grain}`, days, [["day", grain === "day" ? "Day" : grain === "week" ? "Week from" : "Month from", "date"], ...STEPS, ["received", "Received", "count", "sum"]]),
            table("numbers", "By our number", list(report.numbers), [["number", "Our number"], ...STEPS, ["received", "Received", "count", "sum"]]),
            table("sources", "By source", list(report.sources).filter((row) => n(row.sent) + n(row.failed) + n(row.notConfirmed) + n(row.waiting) > 0), [["label", "Source"], ...STEPS, ["deliveryRate", "Delivery rate", "rate"], ["replyRate", "Reply rate", "rate"]]),
        ],
        empty: !n(totals.sent) && !n(totals.received) && !n(totals.failed) && !n(totals.waiting) && !n(totals.notConfirmed),
        method: `${DAY_RULE} ${SENT_RULE} ${REPLIED_RULE} ${WHOSE_RULE}`,
        notes: Array.isArray(report.notes) ? report.notes : [],
        definitions: RATES.slice(0, 3),
    };
}

// The templates report shows every rate both ways (owner's answer of 26 Dec 2026): as a share of Sent, and as a
// share of the step before it. Each label names what the share is of, so the two can't be confused.
const TEMPLATE_RATES = [
    { label: "Delivered, of sent", text: "Delivered messages as a share of the messages WhatsApp took (Sent). Sent is the first step, so this is the same figure either way." },
    { label: "Read, of sent", text: "Read messages as a share of Sent. Customers who switched read receipts off never show as read." },
    { label: "Read, of delivered", text: "Read messages as a share of the messages that were delivered: the step before." },
    { label: "Replied, of sent", text: `Messages the customer answered within ${REPLIED_WITHIN_DAYS} days, as a share of Sent.` },
    { label: "Replied, of read", text: "The same replies as a share of the messages that were read: the step before. A customer with read receipts off can reply to a message that never shows as read, so this can reach 100% while fewer are read." },
    { label: "Not delivered, of tried", text: "Messages not delivered as a share of the messages tried: taken by WhatsApp, refused, or never confirmed." },
];

function templates(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const rows = list(report.templates);
    const of = (value: unknown, step: string, counted: string) => (value === null || value === undefined ? counted : `${formatReportValue(value, "rate")} of ${step} · ${counted}`);
    return {
        figures: [
            figure("Templates sent", totals.sent),
            figure("Delivered, of sent", totals.deliveryRate, "rate", `${count(totals.delivered)} delivered`),
            figure("Read, of sent", totals.readRate, "rate", of(totals.readOfDelivered, "delivered", `${count(totals.read)} read`)),
            figure("Replied, of sent", totals.replyRate, "rate", of(totals.repliedOfRead, "read", `${count(totals.replied)} replied`)),
            figure("Not delivered, of tried", totals.failureRate, "rate", `${count(totals.failed)} not delivered`, bad(totals.failed)),
        ],
        charts: bars("Templates sent", rows, "template", [{ key: "sent", label: "Sent" }, { key: "replied", label: "Replied" }]),
        // Two tables that each fit a laptop screen, not one of thirteen columns: the rates side by side, then the counts behind them.
        tables: [
            table("templates", "Templates: each rate, of sent and of the step before", rows, [
                ["template", "Template"], ["sent", "Sent", "count", "sum"], ["deliveryRate", "Delivered, of sent", "rate"], ["readRate", "Read, of sent", "rate"], ["readOfDelivered", "Read, of delivered", "rate"],
                ["replyRate", "Replied, of sent", "rate"], ["repliedOfRead", "Replied, of read", "rate"],
            ], { totals: { deliveryRate: totals.deliveryRate ?? null, readRate: totals.readRate ?? null, readOfDelivered: totals.readOfDelivered ?? null, replyRate: totals.replyRate ?? null, repliedOfRead: totals.repliedOfRead ?? null } }),
            table("counts", "Templates: how many messages", rows, [
                ["template", "Template"], ...(rows.some((row) => row.category) ? [["category", "Kind"] as ColumnSpec] : []), ["sent", "Sent", "count", "sum"], ["delivered", "Delivered", "count", "sum"], ["read", "Read", "count", "sum"],
                ["replied", "Replied", "count", "sum"], ["failed", "Not delivered", "count", "sum"], ["failureRate", "Not delivered, of tried", "rate"],
            ], { totals: { failureRate: totals.failureRate ?? null } }),
        ],
        empty: !rows.length,
        method: `Template messages from chats, automations and campaigns. ${SENT_RULE} ${REPLIED_RULE} Each rate is shown twice: as a share of Sent, and as a share of the step before it (delivered of sent, read of delivered, replied of read). ${WHOSE_RULE}`,
        definitions: TEMPLATE_RATES,
    };
}

function people(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const rows = list(report.people);
    const teams = list(report.teams);
    const columns: ColumnSpec[] = [["sent", "Sent", "count", "sum"], ["byHand", "Written by the person", "count", "sum"], ["delivered", "Delivered", "count", "sum"], ["read", "Read", "count", "sum"], ["replied", "Replied", "count", "sum"], ["failed", "Not delivered", "count", "sum"], ["received", "Received", "count", "sum"]];
    return {
        figures: [
            figure("Sent", totals.sent),
            figure("Written by people", rows.reduce((sum, row) => sum + n(row.byHand), 0), "count", "The rest came from automations and campaigns"),
            figure("Replied", totals.replied, "count", rate(totals.replyRate)),
            figure("Not delivered", totals.failed, "count", undefined, bad(totals.failed)),
            figure("Received", totals.received),
        ],
        charts: bars("Messages by person", rows, "person", [{ key: "sent", label: "Sent" }, { key: "received", label: "Received" }]),
        tables: [
            table("people", "People", rows, withTeam(rows, columns)),
            table("teams", "Teams", teams, [["team", "Team"], ["people", "People", "count"], ...columns]),
        ],
        empty: !rows.length,
        method: `A message a person wrote in a chat is that person's. Every other message (the customer's, an automation's, a campaign's) belongs to the chat, and a chat is its lead's owner's. ${SENT_RULE} ${REPLIED_RULE}`,
        notes: [...(report.everyone === false && teams.length ? ["A team's line adds up the people you can see, which can be fewer than the whole team."] : []), ...(Array.isArray(report.notes) ? report.notes : [])],
    };
}

function failures(report: Row, context: ReportContext): Parts {
    const totals: Row = report.totals ?? {};
    const reasons = list(report.reasons);
    const days = list(report.trend?.rows);
    const grain = report.trend?.grain ?? "day";
    return {
        figures: [
            linked(figure("Not delivered", totals.failed, "count", undefined, bad(totals.failed)), n(totals.failed) ? logHref(context, { status: "FAILED" }) : undefined, "Open these messages in the log"),
            figure("Failure rate", totals.failureRate, "rate", "Of the messages tried"),
            figure("Not confirmed", totals.notConfirmed, "count", n(totals.notConfirmed) ? "WhatsApp never answered, so they may or may not have arrived" : undefined),
            figure("Sent", totals.sent),
        ],
        charts: bars("Not delivered, by reason", reasons, "reason", [{ key: "failed", label: "Messages", colour: 2 }]),
        tables: [
            table("reasons", "Reasons, most common first", reasons, [["reason", "Why it wasn't delivered"], ["failed", "Messages", "count", "sum"], ["share", "Share", "rate"]]),
            table("days", `By ${grain}`, days.filter((row) => n(row.failed) > 0 || n(row.sent) > 0), [["day", grain === "day" ? "Day" : grain === "week" ? "Week from" : "Month from", "date"], ["failed", "Not delivered", "count", "sum"], ["sent", "Sent", "count", "sum"]]),
        ],
        empty: !n(totals.failed) && !n(totals.notConfirmed),
        method: `Messages WhatsApp refused or couldn't deliver, in the words the chat shows under the message. ${WHOSE_RULE}`,
        definitions: [RATES[3]],
    };
}

// Reply times are shown both ways (owner's answer of 26 Dec 2026): by the clock, and in working hours only.
// Every label says which, so a figure can't be read as the other.
const CLOCK = "by the clock";
const WORKING = "in working hours";
/** Where the hours come from, for the people who can set them. */
const HOURS_SETTINGS = "A workspace admin sets them in Settings › Lead statuses › Report limits and working hours, or for one team in Settings › Teams.";

/** What the report says when some or all answered waits can't be measured in working hours. Never a made-up figure. */
export function workingHoursNote(report: Row): string | null {
    const answered = n(report.totals?.answered);
    const measured = n(report.workingHours?.measured);
    const missing = n(report.workingHours?.notMeasured);
    if (!report.workingHours || !answered || !missing) return null;
    if (!measured) return `No working hours are set for this workspace or for these leads' owners' teams, so there are no working-hours figures: only the waits by the clock are shown. ${HOURS_SETTINGS}`;
    return `${count(missing)} of the ${count(answered)} answered waits ${missing === 1 ? "has" : "have"} no working-hours figure: the lead's owner's team has no working hours and the workspace has none for reports (this includes chats without a lead or an owner). The working-hours figures count the other ${count(measured)}. ${HOURS_SETTINGS}`;
}

function replyTimes(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const bands = list(report.bands);
    const rows = list(report.people);
    const days = list(report.trend?.rows);
    const grain = report.trend?.grain ?? "day";
    const measured = n(report.workingHours?.measured) > 0;
    const average = (value: unknown) => (value === null || value === undefined ? undefined : `Average ${formatReportValue(value, "seconds")}`);
    const times: ColumnSpec[] = [
        ["answered", "Answered", "count", "sum"],
        ["medianSeconds", `Usual wait, ${CLOCK}`, "seconds"], ["workingMedianSeconds", `Usual wait, ${WORKING}`, "seconds"],
        ["averageSeconds", `Average, ${CLOCK}`, "seconds"], ["workingAverageSeconds", `Average, ${WORKING}`, "seconds"],
        ["slowestSeconds", `Slowest tenth over, ${CLOCK}`, "seconds"], ["workingSlowestSeconds", `Slowest tenth over, ${WORKING}`, "seconds"],
        ["unanswered", "Not answered", "count", "sum"],
    ];
    const note = workingHoursNote(report);
    return {
        figures: [
            linked(figure("Waiting now", totals.waitingNow, "count", "Chats where the customer wrote last", bad(totals.waitingNow)), n(totals.waitingNow) ? `${INBOX_PATH}?view=WAITING` : undefined, "Open the chats waiting for a reply"),
            figure("Answered", totals.answered, "count", "Waits a person ended with a reply"),
            figure(`Usual wait, ${CLOCK}`, totals.medianSeconds, "seconds", average(totals.averageSeconds) ?? "Half were answered sooner"),
            figure(`Usual wait, ${WORKING}`, totals.workingMedianSeconds, "seconds", measured ? average(totals.workingAverageSeconds) : n(totals.answered) ? "No working hours are set" : undefined),
            figure("Not answered", totals.unanswered, "count", n(totals.unanswered) ? "No person has replied yet" : undefined, bad(totals.unanswered)),
        ],
        // The working-hours bars are drawn only when some wait could be measured so: an empty series would read as "none waited".
        charts: bars("How long customers waited", bands, "band", [{ key: "chats", label: `Waits, ${CLOCK}` }, ...(measured ? [{ key: "workingChats", label: `Waits, ${WORKING}` }] : [])], "count", { sort: false }),
        tables: [
            table("bands", "How long customers waited", bands, [["band", "Wait"], ["chats", `Waits, ${CLOCK}`, "count", "sum"], ["share", `Share, ${CLOCK}`, "rate"], measured ? ["workingChats", `Waits, ${WORKING}`, "count", "sum"] : ["workingChats", `Waits, ${WORKING}`, "count"], ["workingShare", `Share, ${WORKING}`, "rate"]]),
            table("people", "Who replied", rows, withTeam(rows, times), { totals: {
                medianSeconds: totals.medianSeconds ?? null, averageSeconds: totals.averageSeconds ?? null, slowestSeconds: totals.slowestSeconds ?? null,
                workingMedianSeconds: totals.workingMedianSeconds ?? null, workingAverageSeconds: totals.workingAverageSeconds ?? null, workingSlowestSeconds: totals.workingSlowestSeconds ?? null,
            } }),
            table("days", `By ${grain}`, days.filter((row) => n(row.answered) > 0 || n(row.unanswered) > 0), [["day", grain === "day" ? "Day" : grain === "week" ? "Week from" : "Month from", "date"], ["answered", "Answered", "count", "sum"], ["unanswered", "Not answered", "count", "sum"]]),
        ],
        empty: !n(totals.answered) && !n(totals.unanswered) && !n(totals.waitingNow),
        method: "A wait starts with the customer's first message since a person last replied, and ends with the next reply from a person. A message from an automation or a campaign doesn't end it, nor does a reply that wasn't delivered. A wait counts on the day it started. Each answered wait is measured twice: by the clock, nights and days off included, and in working hours, which counts only the time inside the working hours of the lead's owner's team, or of the workspace's hours for reports when the team has none (the hours the First response report uses; a public holiday is a working day unless it falls on a day off). Waiting now and Not answered are counts and are the same either way. An answered wait is the replier's; one nobody answered is the lead owner's.",
        notes: note ? [note] : [],
        definitions: [
            { label: "Usual wait", text: "The middle value: half of the waits were shorter." },
            { label: "Slowest tenth over", text: "One wait in ten was longer than this." },
            { label: "By the clock", text: "From the customer's message to the reply, every hour of the day and every day of the week." },
            { label: "In working hours", text: "Only the time inside working hours between the customer's message and the reply. A message that arrives at night and is answered when work starts shows almost no wait; one answered entirely outside working hours shows none. \"Over a day\" is more than 24 working hours here." },
        ],
    };
}

function optOuts(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const days = list(report.trend?.rows);
    const grain = report.trend?.grain ?? "day";
    return {
        figures: [
            figure("STOP replies", totals.stops, "count", "Customers who asked for no more messages, each once a day"),
            figure("Marked Do not WhatsApp", totals.marked, "count", "Leads switched to Do not WhatsApp, each once a day"),
        ],
        charts: lines(`Opt-outs by ${grain}`, days, "day", [{ key: "stops", label: "STOP replies" }, { key: "marked", label: "Marked Do not WhatsApp" }]),
        tables: [table("days", `By ${grain}`, days.filter((row) => n(row.stops) > 0 || n(row.marked) > 0), [["day", grain === "day" ? "Day" : grain === "week" ? "Week from" : "Month from", "date"], ["stops", "STOP replies", "count", "sum"], ["marked", "Marked Do not WhatsApp", "count", "sum"]])],
        empty: !n(totals.stops) && !n(totals.marked),
        method: "A STOP reply is a customer's message that says only stop, unsubscribe or the like, typed or tapped as a button; it blocks templates to that number until they write START. Do not WhatsApp is the lead's own switch, counted on the day it was turned on. Each lead counts once a day, in the workspace's time zone: a lead switched on, off and on again in one day is one, and so is a customer who writes STOP several times that day; on another day the same lead counts again. Both count for the lead's owner.",
        notes: Array.isArray(report.notes) ? report.notes : [],
    };
}

function billing(report: Row): Parts {
    const totals: Row = report.totals ?? {};
    const rows = list(report.categories);
    return {
        figures: [
            figure("Messages with a category", totals.withCategory),
            figure("Billable", totals.billable, "count", "Meta counted these towards the bill"),
            figure("No category from Meta", totals.withoutCategory, "count", n(totals.withoutCategory) ? "Meta sends it with the delivery update" : undefined),
        ],
        charts: bars("Messages by Meta's billing category", rows, "category", [{ key: "messages", label: "Messages" }], "count", { sort: false }),
        tables: [table("categories", "Meta's billing categories", rows, [["category", "Category"], ["messages", "Messages", "count", "sum"], ["billable", "Billable", "count", "sum"], ["free", "Not billable", "count", "sum"], ["share", "Share", "rate"]])],
        empty: !rows.length && !n(totals.withoutCategory),
        method: "How many of the messages WhatsApp took fall in each of Meta's billing categories, as Meta reported it for each message. Counts only: Meta sets the prices and bills the owner of the WhatsApp Business account directly.",
    };
}

export const WHATSAPP_PRESENTATIONS: Record<WhatsAppReportKey, (report: Row, context: ReportContext) => Parts> = {
    whatsapp_messages: messages,
    whatsapp_templates: templates,
    whatsapp_people: people,
    whatsapp_failures: failures,
    whatsapp_reply_times: replyTimes,
    whatsapp_opt_outs: optOuts,
    whatsapp_billing: billing,
};
