import { callReportDefinition, CALL_LIST_SHOWS, type CallListName, type CallReportKey } from "@/lib/call-report-keys";
import { DEFAULT_CALLBACK_MINUTES, DEFAULT_FIRST_RESPONSE_MINUTES, hoursLabel } from "@/lib/call-report-settings";
import { formatReportDay, formatReportValue } from "@/lib/report-format";
import { bars, figure, lines, list, n, ratio, table, type ColumnSpec, type Parts, type ReportFigure, type ReportTable, type Row } from "@/lib/report-presentation";

// What the call, disposition and counsellor reports show (CP1–CP12). Every row links to the same
// report narrowed to it: team, then person, then day, with the calls or dispositions listed below
// the tables and each of those linked to its lead. Calls and dispositions are never added together,
// and an outcome is never called good or bad (owner decisions, 23 Dec 2026).

export const CALL_REPORT_PATH = "/dashboard/reports/standard";

/** The filters in use, as the page's address has them. */
export function callFilterParams(filters: Row | null | undefined): Record<string, string> {
    const chosen = filters ?? {};
    const params: Record<string, string> = {};
    if (chosen.from || chosen.to) {
        params.range = "CUSTOM";
        if (chosen.from) params.from = chosen.from;
        if (chosen.to) params.to = chosen.to;
    } else params.range = "ALL_TIME";
    if (Array.isArray(chosen.ownerIds) && chosen.ownerIds.length) params.owner = chosen.ownerIds.join(",");
    if (chosen.teamId) params.team = chosen.teamId;
    if (chosen.direction) params.direction = chosen.direction;
    if (chosen.outcomeId) params.outcome = chosen.outcomeId;
    if (typeof chosen.source === "string") params.source = chosen.source || "__none";
    if (chosen.typeId) params.type = chosen.typeId;
    for (const name of ["hour", "weekday", "attempts"]) if (typeof chosen[name] === "number") params[name] = String(chosen[name]);
    return params;
}

export function callReportHref(key: CallReportKey, filters: Row | null | undefined, change: Record<string, string> = {}): string {
    return `${CALL_REPORT_PATH}/${key}?${new URLSearchParams({ ...callFilterParams(filters), ...change })}`;
}

/** A headline figure that opens the records it counts. */
function opens(report: Row, list: CallListName, show: string, shown: ReportFigure): ReportFigure {
    return { ...shown, href: callReportHref(report.key, report.filters, { list, show }), hrefLabel: `${CALL_LIST_SHOWS[list].label}: ${(CALL_LIST_SHOWS[list].shows as Record<string, string>)[show]}` };
}

/** Where an admin sets the hours and limits the reports use. */
export const REPORT_HOURS_SETTING = "/dashboard/settings/data/lead-statuses?section=limits#report-working-hours";

/** Some first responses were measured day and night because no working hours are set. */
export const usesClockHours = (report: Row | null | undefined) => ["CLOCK_HOURS", "MIXED"].includes(report?.firstResponse?.basis);

/** The workspace's first-response limit and which hours it is measured in, in one sentence. */
export function firstResponseLimitText(report: Row): string {
    const minutes = n(report.thresholdMinutes ?? report.firstResponseMinutes) || DEFAULT_FIRST_RESPONSE_MINUTES;
    const basis = report.firstResponse?.basis;
    const start = `A first response is late after ${hoursLabel(minutes)}`;
    if (basis === "WORKING_HOURS") return report.firstResponse.workspaceHours ? `${start} of working hours: the owner's team's, or the workspace's hours for reports when there are none.` : `${start} of the owner's team's working hours.`;
    if (basis === "MIXED") return `${start}, counted in the owner's team's working hours. Teams without working hours, and leads without an owner, are measured in clock hours, day and night, because the workspace has no working hours for reports.`;
    if (basis === "CLOCK_HOURS") return `${start}, counted in clock hours, day and night, because no working hours are set for these leads' teams or for the workspace.`;
    return `${start}.`;
}

// ---------------------------------------------------------------------------------------------
// Shared parts
// ---------------------------------------------------------------------------------------------
const PERSONAL_PHONE = "Calls made from a personal phone outside click-to-call aren't in the CRM; only their dispositions are.";
const WORKING_TIME = "Working time runs from the first to the last call or disposition of each day. The CRM doesn't keep when someone was online or on a break.";
/** The workspace's limit for a promised callback, in words. */
export function callbackLimitText(report: Row): string {
    const minutes = Number(report.callbackMinutes ?? DEFAULT_CALLBACK_MINUTES);
    return minutes === 0 ? "A promised callback is on time only up to the promised time." : `A promised callback is on time up to ${formatReportValue(minutes, "count")} ${minutes === 1 ? "minute" : "minutes"} after the promised time.`;
}
/** Which days the follow-up limits count. */
export function followUpDaysText(report: Row): string {
    if (report.followUpDays === "WORKING_DAYS") return "Limits count working days only: the owner's team's own days, or the workspace's days for reports when the team has none.";
    return report.followUpDays === "MIXED" ? "Limits count working days for teams that have their own, and every day for everyone else." : "Limits count every day, because no days off are set.";
}
const connectedRule = (report: Row) => `Connected means the lead answered and there was some talk time. A good conversation lasts at least ${report.goodConversationSeconds ?? 60} seconds.`;
const lengthName = (report: Row) => (report.talkTimeOnly ? "Talk time" : "Call length");
const lengthNote = (report: Row) => (report.talkTimeOnly || !list(report.people).some((row) => n(row.connected) > 0) ? [] : ["Call length is what the phone system reported or someone typed in. It can include ringing, so it isn't shown as talk time."]);

function notes(report: Row, ...own: string[]): string[] {
    const ignored: string[] = Array.isArray(report.ignored) ? report.ignored : [];
    return [
        ...own,
        ...(ignored.length ? [`This report can't be filtered by ${ignored.join(" or ")}, so ${ignored.length > 1 ? "those choices don't" : "that choice doesn't"} apply.`] : []),
    ];
}

const withRates = (row: Row): Row => ({ ...row, connectRate: ratio(n(row.connected), n(row.finished)) });

function people(report: Row, title: string, columns: ColumnSpec[], options: { rows?: Row[]; change?: Record<string, string>; totals?: Row } = {}): ReportTable {
    const rows = options.rows ?? list(report.people);
    const showTeam = rows.some((row) => row.team);
    return table("people", title, rows, [["person", "Person"], ...(showTeam ? [["team", "Team"] as ColumnSpec] : []), ...columns], {
        link: (row) => (row.personId ? callReportHref(report.key, report.filters, { owner: row.personId, ...options.change }) : undefined),
        linkLabel: (row) => `Open ${row.person}'s records`,
        totals: options.totals,
        emptyText: "Nobody has anything to count in these dates.",
    });
}

// Teams appear when there is more than one to compare.
function teams(report: Row, columns: ColumnSpec[], totals?: Row): ReportTable[] {
    const rows = list(report.teams).map(withRates);
    if (rows.length < 2) return [];
    return [table("teams", "Teams", rows, [["team", "Team"], ...columns], { link: (row) => (row.teamId ? callReportHref(report.key, report.filters, { team: row.teamId }) : undefined), linkLabel: (row) => `Open ${row.team}'s records`, totals })];
}

function days(report: Row, columns: ColumnSpec[], totals?: Row): ReportTable[] {
    const rows = list(report.days).map(withRates);
    if (rows.length < 2) return [];
    return [table("days", "By day", rows, [["day", "Day", "date"], ...columns], { link: (row) => callReportHref(report.key, report.filters, { range: "CUSTOM", from: row.day, to: row.day }), linkLabel: (row) => `Open the records of ${formatReportDay(String(row.day))}`, totals })];
}

const oldestFirst = (report: Row) => [...list(report.days)].reverse();
const rate = (part: unknown, whole: unknown) => formatReportValue(ratio(n(part), n(whole)), "rate");
const callTotals = (report: Row) => ({ connectRate: ratio(n(report.totals?.connected), n(report.totals?.finished)), leadsCalled: report.totals?.leadsCalled });

const callColumns = (report: Row): ColumnSpec[] => [
    ["made", "Calls made", "count", "sum"], ["received", "Calls received", "count", "sum"], ["connected", "Connected", "count", "sum"], ["connectRate", "Connect rate", "rate"], ["good", "Good conversations", "count", "sum"],
    ["talkSeconds", lengthName(report), "seconds", "sum"], ["leadsCalled", "Different leads called", "count"],
];

/** Every record of a log, when the report was loaded for a file. */
const records = (report: Row, title: string): ReportTable[] => (report.records ? [{
    key: "records", title, columns: report.records.columns, rows: list(report.records.rows).map((row) => ({ id: row.id, cells: row.cells, ...(row.types ? { types: row.types } : {}) })),
}] : []);

const hourName = (hour: number) => `${String(hour).padStart(2, "0")}:00 to ${String((hour + 1) % 24).padStart(2, "0")}:00`;
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
export const weekdayName = (weekday: number) => WEEKDAYS[weekday] ?? "";
export { hourName };

// ---------------------------------------------------------------------------------------------
// The reports
// ---------------------------------------------------------------------------------------------
export const CALL_PRESENTATIONS: Record<CallReportKey, (report: Row) => Parts> = {
    counsellor_day_summary(report) {
        const totals = report.totals ?? {};
        const oneDay = !!report.filters?.from && report.filters.from === report.filters.to;
        const columns: ColumnSpec[] = [
            ...callColumns(report), ["dispositions", "Dispositions", "count", "sum"], ["followUpsSet", "Follow-ups set", "count", "sum"], ["due", "Follow-ups due", "count", "sum"], ["done", "Follow-ups done", "count", "sum"], ["missed", "Overdue", "count", "sum"],
        ];
        const work: ColumnSpec[] = [["workSeconds", "Working time", "seconds"], ["callsPerHour", "Calls per hour", "decimal"], ["longestGapSeconds", "Longest gap", "seconds"]];
        const firstLast: ColumnSpec[] = [["firstCallAt", "First call", "datetime"], ["lastCallAt", "Last call", "datetime"]];
        const rows = list(report.people).map(withRates);
        const single = rows.filter((row) => row.personId).length === 1;
        return {
            figures: [
                opens(report, "calls", "all", figure("Calls", totals.calls, "count", `${formatReportValue(n(totals.made), "count")} made, ${formatReportValue(n(totals.received), "count")} received`)),
                opens(report, "calls", "connected", figure("Connected", totals.connected, "count", `${rate(totals.connected, totals.finished)} of finished calls`)),
                figure(lengthName(report), totals.talkSeconds, "seconds"),
                opens(report, "dispositions", "all", figure("Dispositions", totals.dispositions, "count", `${formatReportValue(n(totals.followUpsSet), "count")} follow-ups set`)),
                opens(report, "callbacks", "missed", figure("Follow-ups overdue", totals.missed, "count", `Of ${formatReportValue(n(totals.due), "count")} due`)),
            ],
            charts: list(report.days).length > 1 ? lines("Calls and dispositions by day", oldestFirst(report), "day", [{ key: "calls", label: "Calls" }, { key: "dispositions", label: "Dispositions" }])
                : bars("Calls by person", rows, "person", [{ key: "calls", label: "Calls" }, { key: "connected", label: "Connected" }]),
            tables: [
                ...teams(report, columns, callTotals(report)),
                people(report, "People", [...columns, ...(oneDay ? firstLast : [["workDays", "Days worked", "count"] as ColumnSpec]), ...work], { rows, totals: callTotals(report) }),
                ...days(report, [...columns, ...(single ? [...firstLast, ...work] : [])], callTotals(report)),
            ],
            method: `${connectedRule(report)} Calls and dispositions are counted separately. A follow-up is overdue when its time passed with no call or disposition for the lead.`,
            notes: notes(report, WORKING_TIME, ...lengthNote(report), PERSONAL_PHONE, "Voice bot calls aren't counted here."),
            empty: !rows.length,
        };
    },

    counsellor_performance(report) {
        const totals = report.totals ?? {};
        const before = report.previousPeriod;
        const average: Row | null = report.average ?? null;
        const change = (row: Row, now: string, then: string) => (before && n(row[then]) > 0 ? ((n(row[now]) - n(row[then])) / n(row[then])) * 100 : null);
        const extended = (row: Row): Row => ({ ...withRates(row), callChange: change(row, "calls", "previousCalls"), previousConnectRate: ratio(n(row.previousConnected), n(row.previousFinished)), dispositionChange: change(row, "dispositions", "previousDispositions") });
        const rows = list(report.people).map(extended);
        const all = extended(totals);
        const columns: ColumnSpec[] = [
            ["calls", "Calls", "count", "sum"], ...(before ? [["callChange", "Calls, change", "change"] as ColumnSpec] : []), ["connected", "Connected", "count", "sum"], ["connectRate", "Connect rate", "rate"], ...(before ? [["previousConnectRate", "Connect rate before", "rate"] as ColumnSpec] : []),
            ["good", "Good conversations", "count", "sum"], ["talkSeconds", lengthName(report), "seconds", "sum"], ["leadsCalled", "Different leads called", "count"], ["dispositions", "Dispositions", "count", "sum"], ...(before ? [["dispositionChange", "Dispositions, change", "change"] as ColumnSpec] : []),
            ["onTime", "Follow-ups on time", "count", "sum"], ["missed", "Follow-ups missed", "count", "sum"], ["firstResponseMinutes", "Average first response", "minutes"], ["lateFirstResponses", "Late first responses", "count", "sum"],
            ["movedForward", "Leads moved forward", "count", "sum"], ["won", "Won", "count", "sum"], ["lost", "Lost", "count", "sum"],
        ];
        const compared: Row[] = ([["Calls", "calls", "previousCalls", "count"], ["Connected", "connected", "previousConnected", "count"], [lengthName(report), "talkSeconds", "previousTalkSeconds", "seconds"], ["Dispositions", "dispositions", "previousDispositions", "count"]] as const)
            .map(([measure, now, then, type]) => ({ measure, now: totals[now], before: totals[then], change: change(totals, now, then), average: average?.[now], __types: { now: type, before: type, average: type === "count" ? "decimal" : type } }));
        return {
            figures: [
                opens(report, "calls", "all", figure("Calls", totals.calls, "count", all.callChange === null || all.callChange === undefined ? undefined : `${formatReportValue(all.callChange, "change")} on the period before`)),
                figure("Connect rate", all.connectRate, "rate", before ? `${formatReportValue(all.previousConnectRate, "rate")} before` : undefined),
                opens(report, "dispositions", "all", figure("Dispositions", totals.dispositions, "count", all.dispositionChange === null || all.dispositionChange === undefined ? undefined : `${formatReportValue(all.dispositionChange, "change")} on the period before`)),
                figure("Leads moved forward", totals.movedForward),
                figure("Won", totals.won, "count", `${formatReportValue(n(totals.lost), "count")} lost`),
            ],
            charts: bars("Calls and dispositions by person", rows, "person", [{ key: "calls", label: "Calls" }, { key: "dispositions", label: "Dispositions" }]),
            tables: [
                ...(before ? [table("compare", "Compared with the period before", compared, [["measure", "Measure"], ["now", "This period", "count"], ["before", "Period before", "count"], ["change", "Change", "change"], ...(average ? [["average", "Average per person", "decimal"] as ColumnSpec] : [])])] : []),
                people(report, "People", columns, { rows: average && rows.length > 1 ? [...rows, { person: "Average per person", ...withRates(average) }] : rows, totals: Object.fromEntries(columns.map(([name]) => [name, all[name]])) }),
            ],
            method: `${connectedRule(report)} Leads and opportunities count for their current owner; calls and dispositions for the person who made them.`,
            notes: notes(report,
                ...(before ? [`The period before is ${formatReportDay(before.from)} to ${formatReportDay(before.to)}, the same number of days.`] : ["Choose a start and an end date to compare with the period before."]),
                ...(average ? [`The average is over the ${average.people} people with a call or disposition in these dates.`] : []),
                firstResponseLimitText(report), ...lengthNote(report), PERSONAL_PHONE),
            empty: !rows.length,
        };
    },

    call_log(report) {
        const totals = report.totals ?? {};
        return {
            figures: [
                opens(report, "calls", "all", figure("Calls", totals.calls)),
                opens(report, "calls", "made", figure("Made", totals.made)),
                opens(report, "calls", "received", figure("Received", totals.received)),
                opens(report, "calls", "connected", figure("Connected", totals.connected, "count", `${rate(totals.connected, totals.finished)} of finished calls`)),
                opens(report, "calls", "good", figure("Good conversations", totals.good)),
            ],
            charts: lines("Calls by day", oldestFirst(report), "day", [{ key: "calls", label: "Calls" }, { key: "connected", label: "Connected" }]),
            tables: [...records(report, "Calls"), people(report, "People", callColumns(report), { rows: list(report.people).map(withRates), totals: callTotals(report) }), ...days(report, callColumns(report), callTotals(report))],
            method: connectedRule(report),
            notes: notes(report, ...lengthNote(report), PERSONAL_PHONE, "Voice bot calls aren't counted here."),
            empty: n(totals.calls) === 0,
        };
    },

    calls_by_hour(report) {
        const totals = report.totals ?? {};
        const hours = list(report.hours).map((row): Row => ({ ...withRates(row), label: hourName(n(row.hour)) }));
        const weekdays = list(report.weekdays).map((row): Row => ({ ...withRates(row), label: weekdayName(n(row.weekday)) }));
        const cells = new Map(list(report.cells).map((row) => [`${row.hour}:${row.weekday}`, row]));
        const best = [...hours].filter((row) => n(row.finished) >= 10).sort((a, b) => n(b.connectRate) - n(a.connectRate))[0];
        const incoming = report.filters?.direction === "INBOUND";
        const columns: ColumnSpec[] = [["calls", incoming ? "Calls received" : "Calls made", "count", "sum"], ["connected", "Connected", "count", "sum"], ["connectRate", "Connect rate", "rate"]];
        const order = [1, 2, 3, 4, 5, 6, 0].filter((weekday) => weekdays.some((row) => row.weekday === weekday));
        return {
            figures: [
                opens(report, "calls", "all", figure(incoming ? "Calls received" : "Calls made", totals.calls)),
                opens(report, "calls", "connected", figure("Connected", totals.connected)),
                figure("Connect rate", ratio(n(totals.connected), n(totals.finished)), "rate"),
                figure("Best hour", best ? best.label : null, "text", best ? `${formatReportValue(best.connectRate, "rate")} connected` : "Needs 10 finished calls in an hour"),
            ],
            charts: [
                ...bars("Connect rate by hour", hours, "label", [{ key: "connectRate", label: "Connect rate" }], "rate", { sort: false }),
                ...bars("Connect rate by weekday", weekdays, "label", [{ key: "connectRate", label: "Connect rate" }], "rate", { sort: false }),
            ],
            tables: [
                table("hours", "By hour", hours, [["label", "Hour"], ...columns], { link: (row) => callReportHref(report.key, report.filters, { hour: String(row.hour) }), linkLabel: (row) => `Open the calls from ${row.label}`, totals: callTotals(report) }),
                table("weekdays", "By weekday", weekdays, [["label", "Day"], ...columns], { link: (row) => callReportHref(report.key, report.filters, { weekday: String(row.weekday) }), linkLabel: (row) => `Open ${row.label}'s calls`, totals: callTotals(report) }),
                ...(order.length > 1 ? [table("grid", "Connect rate by hour and weekday", hours.map((row): Row => ({ label: row.label, ...Object.fromEntries(order.map((weekday) => { const cell = cells.get(`${row.hour}:${weekday}`); return [`d${weekday}`, cell ? ratio(n(cell.connected), n(cell.finished)) : null]; })) })), [["label", "Hour"], ...order.map((weekday): ColumnSpec => [`d${weekday}`, weekdayName(weekday), "rate"])])] : []),
                people(report, "People", columns, { rows: list(report.people).map(withRates), totals: callTotals(report) }),
                ...teams(report, columns, callTotals(report)),
            ],
            method: `${connectedRule(report)} Hours are in the workspace's time zone. The connect rate is connected calls out of finished ones.`,
            notes: notes(report, ...(incoming ? [] : ["Only calls made are counted. Choose Calls received to see incoming ones."]), PERSONAL_PHONE),
            empty: n(totals.calls) === 0,
        };
    },

    disposition_summary(report) {
        const totals = report.totals ?? {};
        const all = n(totals.dispositions);
        const share = (row: Row): Row => ({ ...row, share: ratio(n(row.count), all) });
        const outcomes = list(report.outcomes).map(share);
        // One column for each outcome, the most used first.
        const spread = (row: Row): Row => ({ ...share(row), ...Object.fromEntries(outcomes.map((outcome, index) => [`o${index}`, n(row.byOutcome?.[outcome.outcomeId ?? ""])])) });
        const matrix: ColumnSpec[] = [["count", "Dispositions", "count", "sum"], ["share", "Share", "rate"], ...outcomes.map((outcome, index): ColumnSpec => [`o${index}`, String(outcome.outcome), "count", "sum"])];
        const names: Record<string, string> = { HOT: "Hot", WARM: "Warm", COLD: "Cold" };
        const group = (name: string, title: string, rows: Row[], label: ColumnSpec, change: (row: Row) => Record<string, string> | null) => (rows.length ? [table(name, title, rows.map(spread), [label, ...matrix], { link: (row) => { const to = change(row); return to ? callReportHref(report.key, report.filters, to) : undefined; } })] : []);
        return {
            figures: [
                opens(report, "dispositions", "all", figure("Dispositions", all)),
                figure("Outcomes used", outcomes.length),
                ...(outcomes.length ? [figure("Most common", outcomes[0].outcome, "text", `${formatReportValue(outcomes[0].share, "rate")} of dispositions`)] : []),
                opens(report, "dispositions", "follow_up", figure("Follow-ups set", totals.followUpsSet)),
            ],
            charts: bars("Dispositions by outcome", outcomes, "outcome", [{ key: "count", label: "Dispositions" }]),
            tables: [
                table("outcomes", "Outcomes", outcomes, [["outcome", "Outcome"], ["count", "Dispositions", "count", "sum"], ["share", "Share", "rate"], ["leads", "Leads", "count"]], { link: (row) => (row.outcomeId ? callReportHref(report.key, report.filters, { outcome: row.outcomeId }) : undefined), linkLabel: (row) => `Open the dispositions: ${row.outcome}` }),
                ...(list(report.subOutcomes).length ? [table("subOutcomes", "Sub-outcomes", list(report.subOutcomes).map(share), [["subOutcome", "Sub-outcome"], ["outcome", "Outcome"], ["count", "Dispositions", "count", "sum"], ["share", "Share", "rate"], ["leads", "Leads", "count"]], { link: (row) => callReportHref(report.key, report.filters, { outcome: row.subOutcomeId }), linkLabel: (row) => `Open the dispositions: ${row.subOutcome}` })] : []),
                people(report, "People", matrix, { rows: list(report.people).map(spread) }),
                ...group("sources", "Lead sources", list(report.sources).map((row) => ({ ...row, label: row.source ?? "No source" })), ["label", "Source"], (row) => ({ source: row.source ?? "__none" })),
                ...group("types", "Opportunity types", list(report.types), ["type", "Opportunity type"], (row) => (row.typeId ? { type: row.typeId } : null)),
                ...(list(report.interest).length ? [table("interest", "Interest level", list(report.interest).map((row) => ({ ...share(row), label: names[row.interest] ?? row.interest })), [["label", "Interest"], ["count", "Dispositions", "count", "sum"], ["share", "Share", "rate"]])] : []),
                ...(list(report.lostReasons).length ? [table("lostReasons", "Reasons for losing", list(report.lostReasons).map(share), [["reason", "Reason"], ["count", "Dispositions", "count", "sum"], ["share", "Share", "rate"]])] : []),
            ],
            method: "Each disposition counts once, on the day it was logged, for the person who logged it. A lead with several dispositions counts in each outcome it was given.",
            notes: notes(report),
            empty: all === 0,
        };
    },

    disposition_log(report) {
        const totals = report.totals ?? {};
        const columns: ColumnSpec[] = [["dispositions", "Dispositions", "count", "sum"], ["linked", "With a call", "count", "sum"], ["unlinked", "Without a call", "count", "sum"], ["followUpsSet", "Follow-ups set", "count", "sum"]];
        return {
            figures: [
                opens(report, "dispositions", "all", figure("Dispositions", totals.dispositions)),
                opens(report, "dispositions", "linked", figure("With a call", totals.linked)),
                opens(report, "dispositions", "unlinked", figure("Without a call", totals.unlinked)),
                opens(report, "dispositions", "follow_up", figure("Follow-ups set", totals.followUpsSet)),
            ],
            charts: lines("Dispositions by day", oldestFirst(report), "day", [{ key: "dispositions", label: "Dispositions" }]),
            tables: [...records(report, "Dispositions"), people(report, "People", columns), ...days(report, columns)],
            method: "A disposition can stand alone or belong to a call. It counts on the day it was logged.",
            notes: notes(report),
            empty: n(totals.dispositions) === 0,
        };
    },

    call_disposition_gaps(report) {
        const totals = report.totals ?? {};
        const extended = (row: Row): Row => ({ ...row, gapShare: ratio(n(row.undisposed), n(row.connected)) });
        const columns: ColumnSpec[] = [["connected", "Connected calls", "count", "sum"], ["undisposed", "Connected, no disposition", "count", "sum"], ["gapShare", "Share without one", "rate"], ["dispositions", "Dispositions", "count", "sum"], ["unlinked", "Dispositions without a call", "count", "sum"]];
        const sum = { gapShare: extended(totals).gapShare };
        const rows = list(report.people).map(extended);
        return {
            figures: [
                opens(report, "calls", "connected", figure("Connected calls", totals.connected)),
                opens(report, "calls", "without_disposition", figure("Connected, no disposition", totals.undisposed, "count", `${rate(totals.undisposed, totals.connected)} of connected calls`)),
                opens(report, "dispositions", "all", figure("Dispositions", totals.dispositions)),
                opens(report, "dispositions", "unlinked", figure("Dispositions without a call", totals.unlinked)),
            ],
            charts: bars("Connected calls without a disposition, by person", rows, "person", [{ key: "undisposed", label: "Connected, no disposition" }]),
            tables: [people(report, "People", columns, { rows, totals: sum }), ...days({ ...report, days: list(report.days).map(extended) }, columns, sum)],
            method: connectedRule(report),
            notes: notes(report, `A disposition without a call isn't a mistake by itself. ${PERSONAL_PHONE}`),
            empty: n(totals.connected) === 0 && n(totals.dispositions) === 0,
        };
    },

    lead_coverage(report) {
        const totals = report.totals ?? {};
        const limits = list(report.limits);
        const columns: ColumnSpec[] = [["leads", "Open leads", "count", "sum"], ["neverCalled", "Never called", "count", "sum"], ["neverConnected", "Tried, never connected", "count", "sum"], ["notFollowedUp", "Not followed up in time", "count", "sum"], ["callbackMissed", "Promised callback missed", "count", "sum"], ["averageAgeDays", "Average since assigned", "days"], ["oldestNeverCalledDays", "Oldest never called", "days"]];
        const sums = { averageAgeDays: totals.averageAgeDays, oldestNeverCalledDays: totals.oldestNeverCalledDays };
        return {
            figures: [
                opens(report, "coverage", "all", figure("Open leads", totals.leads)),
                opens(report, "coverage", "never_called", figure("Never called", totals.neverCalled, "count", `${rate(totals.neverCalled, totals.leads)} of open leads`)),
                opens(report, "coverage", "never_connected", figure("Tried, never connected", totals.neverConnected)),
                opens(report, "coverage", "not_followed_up", figure("Not followed up in time", totals.notFollowedUp, "count", `${rate(totals.notFollowedUp, totals.leads)} of open leads`)),
                opens(report, "coverage", "callback_missed", figure("Promised callback missed", totals.callbackMissed)),
            ],
            charts: bars("Leads being missed, by owner", list(report.people), "person", [{ key: "notFollowedUp", label: "Not followed up in time" }, { key: "neverCalled", label: "Never called" }]),
            tables: [
                people(report, "Owners", columns, { totals: sums }), ...teams(report, columns, sums),
                table("stages", "Lead stages", list(report.stages), [["stage", "Stage"], ["limitDays", "Follow-up limit", "days"], ...columns], { totals: sums }),
            ],
            method: `A lead isn't followed up when it has had no call or disposition for longer than its stage's limit, or a promised callback was missed. A lead with a later callback waits until then. Never called means no call to the lead, no connected call from it and no disposition. ${callbackLimitText(report)}`,
            notes: notes(report, `Limits: ${limits.map((row) => `${row.stage}, ${formatReportValue(row.days, "days")}`).join("; ")}. An admin can change them in Settings, Lead statuses.`, followUpDaysText(report), "Days since assigned count every day. Closed stages are left out.", PERSONAL_PHONE),
            empty: n(totals.leads) === 0,
        };
    },

    call_attempts(report) {
        const totals = report.totals ?? {};
        const buckets = list(report.buckets).map((row) => ({ ...row, label: row.attempts >= 6 ? "6 or more" : String(row.attempts), share: ratio(n(row.leads), n(totals.leads)) }));
        const columns: ColumnSpec[] = [["leads", "Leads called", "count", "sum"], ["reached", "Reached", "count", "sum"], ["averageAttempts", "Average calls to reach", "decimal"], ["givenUp", "Given up", "count", "sum"], ["attemptsWhenGivenUp", "Average calls before giving up", "decimal"], ["trying", "Still trying", "count", "sum"]];
        const sums = { averageAttempts: totals.averageAttempts, attemptsWhenGivenUp: totals.attemptsWhenGivenUp };
        return {
            figures: [
                opens(report, "attempts", "all", figure("Leads called", totals.leads)),
                opens(report, "attempts", "reached", figure("Reached", totals.reached, "count", `${rate(totals.reached, totals.leads)} of leads called`)),
                figure("Average calls to reach", totals.averageAttempts, "decimal"),
                opens(report, "attempts", "given_up", figure("Given up", totals.givenUp, "count", totals.attemptsWhenGivenUp === null || totals.attemptsWhenGivenUp === undefined ? undefined : `After ${formatReportValue(totals.attemptsWhenGivenUp, "decimal")} calls on average`)),
                opens(report, "attempts", "trying", figure("Still trying", totals.trying)),
            ],
            charts: bars("Leads by number of calls made", buckets, "label", [{ key: "reached", label: "Reached" }, { key: "givenUp", label: "Given up" }], "count", { sort: false }),
            tables: [
                table("buckets", "Calls made to a lead", buckets, [["label", "Calls made"], ["leads", "Leads", "count", "sum"], ["share", "Share", "rate"], ["reached", "Reached", "count", "sum"], ["givenUp", "Given up", "count", "sum"], ["trying", "Still trying", "count", "sum"]], { link: (row) => callReportHref(report.key, report.filters, { attempts: String(row.attempts) }), linkLabel: (row) => `Open the leads called ${row.label} times` }),
                people(report, "Owners", columns, { totals: sums }), ...teams(report, columns, sums),
            ],
            method: "Leads first called in these dates, with the calls made up to and including the first connected one. A lead is given up when nobody was reached and it is closed, or past its stage's follow-up limit with no later callback.",
            notes: notes(report, followUpDaysText(report), PERSONAL_PHONE),
            empty: n(totals.leads) === 0,
        };
    },

    callback_follow_up(report) {
        const totals = report.totals ?? {};
        const past = (row: Row) => n(row.due) - n(row.upcoming);
        const extended = (row: Row): Row => ({ ...row, keptRate: ratio(n(row.onTime), past(row)) });
        const columns: ColumnSpec[] = [["due", "Due", "count", "sum"], ["onTime", "Done on time", "count", "sum"], ["late", "Done late", "count", "sum"], ["missed", "Missed", "count", "sum"], ["upcoming", "Still to come", "count", "sum"], ["keptRate", "On time", "rate"]];
        const sums = { keptRate: extended(totals).keptRate };
        const rows = list(report.people).map(extended);
        return {
            figures: [
                opens(report, "callbacks", "all", figure("Follow-ups due", totals.due, "count", `${formatReportValue(n(totals.upcoming), "count")} still to come`)),
                opens(report, "callbacks", "on_time", figure("Done on time", totals.onTime, "count", `${rate(totals.onTime, past(totals))} of those past their time`)),
                opens(report, "callbacks", "late", figure("Done late", totals.late)),
                opens(report, "callbacks", "missed", figure("Missed", totals.missed)),
            ],
            charts: bars("Follow-ups by person", rows, "person", [{ key: "onTime", label: "Done on time", colour: 3 }, { key: "late", label: "Done late", colour: 1 }, { key: "missed", label: "Missed", colour: 2 }]),
            tables: [people(report, "People", columns, { rows, totals: sums }), ...teams({ ...report, teams: list(report.teams).map(extended) }, columns, sums), ...days({ ...report, days: list(report.days).map(extended) }, columns, sums)],
            method: `A follow-up is a callback time given with a disposition. It is done by the first call to the lead from that day on, the lead's next disposition, or its task being completed. ${callbackLimitText(report)}`,
            notes: notes(report, "Follow-ups count on the day they were promised for, for the person who promised them."),
            empty: n(totals.due) === 0,
        };
    },

    missed_calls(report) {
        const totals = report.totals ?? {};
        const columns: ColumnSpec[] = [["missedCalls", "Missed calls", "count", "sum"], ["calledBack", "Called back", "count", "sum"], ["gotThrough", "Rang again and got through", "count", "sum"], ["waiting", "Still waiting", "count", "sum"], ["withinHour", "Called back within an hour", "count", "sum"], ["minutesToCallBack", "Usual time to call back", "minutes"]];
        const sums = { minutesToCallBack: totals.minutesToCallBack };
        const rows = list(report.people);
        return {
            figures: [
                opens(report, "missed", "all", figure("Missed calls", totals.missedCalls)),
                opens(report, "missed", "called_back", figure("Called back", totals.calledBack, "count", `${rate(totals.calledBack, totals.missedCalls)} of missed calls`)),
                opens(report, "missed", "got_through", figure("Rang again and got through", totals.gotThrough)),
                opens(report, "missed", "waiting", figure("Still waiting", totals.waiting)),
                figure("Usual time to call back", totals.minutesToCallBack, "minutes"),
            ],
            charts: bars("Missed calls by person", rows, "person", [{ key: "calledBack", label: "Called back" }, { key: "waiting", label: "Still waiting" }]),
            tables: [people(report, "People", columns, { totals: sums }), ...teams(report, columns, sums), ...days(report, columns, sums)],
            method: "An incoming call nobody took, voicemail included. It is called back by the next call anyone made to the same lead or number. The usual time is the middle one, so half were quicker.",
            notes: notes(report, "\"Nobody\" is a call that wasn't given to a person."),
            empty: n(totals.missedCalls) === 0,
        };
    },

    disposition_results(report) {
        const totals = report.totals ?? {};
        const extended = (row: Row): Row => ({ ...row, movedShare: ratio(n(row.moved), n(row.leads)), wonShare: ratio(n(row.won), n(row.leads)) });
        const rows = list(report.outcomes).map(extended);
        return {
            figures: [
                opens(report, "results", "all", figure("Outcomes given to leads", totals.leads, "count", "A lead counts once for each outcome")),
                opens(report, "results", "moved", figure("Moved forward later", totals.moved, "count", `${rate(totals.moved, totals.leads)} of them`)),
                opens(report, "results", "won", figure("Won later", totals.won, "count", `${rate(totals.won, totals.leads)} of them`)),
                opens(report, "results", "lost", figure("Lost later", totals.lost)),
            ],
            charts: bars("What happened after each outcome", rows, "outcome", [{ key: "moved", label: "Moved forward" }, { key: "won", label: "Won", colour: 3 }, { key: "lost", label: "Lost", colour: 2 }]),
            tables: [table("outcomes", "Outcomes", rows, [["outcome", "Outcome"], ["leads", "Leads", "count"], ["moved", "Moved forward later", "count"], ["movedShare", "Moved, share", "rate"], ["daysToMove", "Days to move", "days"], ["won", "Won later", "count"], ["wonShare", "Won, share", "rate"], ["daysToWin", "Days to win", "days"], ["lost", "Lost later", "count"]], { link: (row) => callReportHref(report.key, report.filters, { outcome: row.outcomeId }), linkLabel: (row) => `Open the leads: ${row.outcome}` })],
            method: "Counts a lead once for each outcome, from the first time it was given in these dates, and looks at what happened to the lead since. Days are averages. An outcome that came before a result didn't necessarily cause it.",
            notes: notes(report, "A stage change that the outcome made by itself doesn't count as moving forward later."),
            empty: n(totals.leads) === 0,
        };
    },
};

/** The lists a report opens, for the records part of its page. */
export function callReportLists(key: CallReportKey): Array<{ list: CallListName; label: string; shows: Array<[value: string, label: string]> }> {
    return callReportDefinition(key).lists.map((name) => ({ list: name, label: CALL_LIST_SHOWS[name].label, shows: Object.entries(CALL_LIST_SHOWS[name].shows) }));
}
