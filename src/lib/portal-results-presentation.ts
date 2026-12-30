import { figure, list, n, ratio, table, type ColumnSpec, type ReportChart, type ReportContext, type ReportFigure, type ReportView, type Row } from "@/lib/report-presentation";
import { formatReportDay, formatReportValue } from "@/lib/report-format";
import type { FunnelBar, PlaceKind, PortalResults } from "@/lib/portals/results";

// The results of a portal, as its Results tab, the ready-made report and the file show them (lib/server/portals/results.ts).

const PLACE: Record<Exclude<PlaceKind, "STEP">, string> = { FEE_FIRST: "Fee before the form", SEND: "Check and send in", CONFIRM: "The person's own yes", PAY: "Payment before it goes in", PAY_AFTER: "Fee after sending in", OTHER: "Something else" };
const placeName = (kind: PlaceKind, title: string | null | undefined, form?: string | null) => (kind === "STEP" ? `${title || "A step"}${form ? ` (${form})` : ""}` : PLACE[kind] ?? PLACE.OTHER);
const BAR: Record<Exclude<FunnelBar["key"], "STEP">, string> = { STARTED: "Started", COMPLETE: "Form complete", SENT: "Sent in", PAID: "Sent in and paid" };
const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
export const portalSubmissionHref = (portalId: string, submissionId?: string) => `/dashboard/portals/${encodeURIComponent(portalId)}?${new URLSearchParams({ tab: "submissions", ...(submissionId ? { submission: submissionId } : { state: "IN_PROGRESS" }) })}`;

export function presentPortalResults(row: Row, _context?: ReportContext): Partial<ReportView> & Pick<ReportView, "method"> {
    const report = row as PortalResults, totals = report.totals ?? {}, many = report.words?.many ?? "submissions", portalId = report.portal?.id, period = report.dayBy ?? "day";
    const count = (value: unknown) => formatReportValue(n(value), "count"), share = (part: number, whole: number) => formatReportValue(ratio(part, whole), "rate");
    const figures: ReportFigure[] = [
        ...(typeof totals.visits === "number" ? [figure("Visits", totals.visits, "count", "Pages opened, not people")] : []),
        ...(typeof totals.signedUp === "number" ? [figure("Signed up", totals.signedUp, "count", `${count(totals.signedUpStarted)} of them started`)] : []),
        figure("Started", totals.started, "count", `${count(totals.unfinished)} not finished`),
        figure("Sent in", totals.sent, "count", `${share(n(totals.sent), n(totals.started))} of started`),
        ...(list(report.points).some((point) => point.kind === "PAY_AFTER") ? [figure("Sent in and paid", totals.paid, "count", `${share(n(totals.paid), n(totals.sent))} of sent in`)] : []),
    ];

    // Two steps can have the same title; the chart tells its rows apart by their names.
    const seen = new Map<string, number>();
    const bars = list(report.bars).map((bar) => {
        const name = bar.key === "STEP" ? `Finished: ${bar.title}` : BAR[bar.key as "SENT"] ?? "", before = seen.get(name) ?? 0;
        seen.set(name, before + 1);
        return { label: before ? `${name} (${before + 1})` : name, count: n(bar.count) };
    });
    // A portal without fees has no line for them.
    const days = list(report.days), fees = days.some((day) => n(day.paid) > 0) || list(report.points).some((point) => ["PAY_AFTER", "PAY", "FEE_FIRST"].includes(point.kind)), charts: ReportChart[] = [
        ...(bars.length > 1 ? [{ kind: "funnel" as const, title: `From started to ${list(report.bars).some((bar) => bar.key === "PAID") ? "paid" : "sent in"}`, type: "count" as const, series: [{ key: "count", label: capital(many) }], rows: bars }] : []),
        ...(days.length > 1 ? [{ kind: "line" as const, title: `Started${fees ? ", sent in and paid" : " and sent in"} by ${period}`, type: "count" as const, series: [{ key: "started", label: "Started" }, { key: "sent", label: "Sent in" }, ...(fees ? [{ key: "paid", label: "Paid" }] : [])], rows: days.map((day) => ({ label: formatReportDay(day.day), started: n(day.started), sent: n(day.sent), paid: n(day.paid) })) }] : []),
    ];

    const points: Row[] = [
        ...(typeof totals.signedUp === "number" ? [{ point: "Signed up", came: totals.signedUp, passed: totals.signedUpStarted, lost: ratio(totals.signedUp - n(totals.signedUpStarted), totals.signedUp), waiting: null, idleDays: null }] : []),
        ...list(report.points).map((point) => ({ ...point, point: placeName(point.kind, point.title, point.formName) })),
    ];
    const POINTS: ColumnSpec[] = [["point", "Point"], ["came", "Came to it", "count"], ["passed", "Went on", "count"], ["lost", "Stopped here", "rate"], ["waiting", "Wait here now", "count"], ["idleDays", "Typical wait", "days"]];
    const waiting = report.unfinished, people = list(waiting?.rows).map((person) => ({ ...person, number: String(person.number), place: placeName(person.place?.kind, person.place?.title) }));
    const PEOPLE: ColumnSpec[] = [["person", "Person"], ["number", "No."], ["about", "About"], ["place", "Waits at"], ["idle", "No change for", "days"], ["ownerName", "Lead owner"], ...(people.some((person: Row) => person.partnerName) ? [["partnerName", "Partner"] as ColumnSpec] : [])];
    const hidden = waiting ? n(totals.unfinished) - n(waiting.total) : 0;
    const total = waiting && waiting.total > people.length ? ` (last ${count(people.length)} of ${count(waiting.total)})` : "";
    const waits = table("unfinished", `Not finished${total}`, people, PEOPLE, { link: (person) => (portalId ? portalSubmissionHref(portalId, person.id) : undefined), linkLabel: (person) => `Open no. ${person.number}` });
    const dayTable = table("days", `By ${period}`, [...days].reverse(), [["day", period === "day" ? "Day" : `${capital(period)} starting`, "date"], ["started", "Started", "count", "sum"], ["sent", "Sent in", "count", "sum"], ["paid", "Paid", "count", "sum"], ["open", "Not sent in at the end", "count"]]);
    return {
        figures, charts,
        tables: [table("points", "Where people stop", n(totals.started) || n(totals.signedUp) ? points : [], POINTS), portalId && total ? { ...waits, more: { href: portalSubmissionHref(portalId), label: "See them all" } } : waits, dayTable],
        method: `Visits are pages opened, so one person can count more than once. Everything else counts people's own accounts and ${many}: the ones started in these dates, and where each of them is now. The days count what happened on that day. Tests never count.`,
        notes: [
            ...(list(report.forms).length > 1 && !report.chosen?.form ? ["Choose a form to see each of its steps in the chart."] : []),
            ...(hidden > 0 ? [`${count(hidden)} more ${hidden === 1 ? "isn't" : "aren't"} finished. You see the names of those whose lead you can open.`] : []),
        ],
        definitions: [
            { label: "Came to it, went on", text: "How many reached this step, and how many finished it. A step counts only for people whose form had it, also when the form was changed since." },
            { label: "Stopped here", text: `The share that came to this point and hasn't gone on. It includes ${many} that were withdrawn or closed there.` },
            { label: "Typical wait", text: "Days since the last change. Half of those waiting here wait shorter, half longer." },
            { label: "Paid", text: "At least one fee is paid in full." },
        ],
        empty: !n(totals.visits) && !n(totals.signedUp) && !n(totals.started) && !days.length,
    };
}
