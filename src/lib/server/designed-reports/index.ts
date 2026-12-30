import { presentDesignedReport, type ReportDesign } from "@/lib/designed-report";
import { getCustomReportForTenant } from "@/lib/repositories/reports-dashboards-postgres";
import type { ExportCut } from "@/lib/export-labels";
import { checkDesign } from "@/lib/server/designed-reports/check";
import { designClosedTo, MissingFieldError, parseShow, RECORDS_IN_FILE, runDesign, runDesignRecords, type DesignedRecords, type RunResult } from "@/lib/server/designed-reports/engine";
import { reportDesignSchema } from "@/lib/server/designed-reports/schema";
import { DesignProblemError } from "@/lib/server/designed-reports/problem";
import { DESIGN_BROKEN, readDesign } from "@/lib/server/designed-reports/read";
import { canUseModule } from "@/lib/module-access";
import { isPartnerUser } from "@/lib/navigation-access";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { periodDates } from "@/lib/server/designed-reports/period";
import { reportSheet, type ReportSheet } from "@/lib/server/report-export";
import { parseReportFilters, type ReportFilters } from "@/lib/server/report-scope";
import { REPORT_ACCESS_DENIED, REPORT_ACCESS_MESSAGE } from "@/lib/server/reports/access";

// Saved reports an AI app designed: open one, see the records behind a figure, put it in a file. A design is
// checked against its shape each time it is read as well as when it is saved, because the saved reports'
// own route takes a configuration from the browser.

type User = any;
/** For saving: the shape, then what it means here. Throws DesignProblemError with everything that is wrong. */
export async function checkedDesign(user: User, input: unknown): Promise<ReportDesign> {
  const parsed = reportDesignSchema.safeParse(input);
  if (!parsed.success) throw new DesignProblemError(parsed.error.issues.slice(0, 20).map((issue) => `${issue.path.join(".") || "design"}: ${issue.message}`));
  return checkDesign(user, parsed.data as ReportDesign);
}

const brokenOr = (error: unknown) => (error instanceof MissingFieldError ? new AccessDeniedError(DESIGN_BROKEN, "REPORT_DESIGN_INVALID") : error);

async function openDesignedReport(user: User, id: string) {
  await assertFeatureEnabled(user.tenantId, "advancedReporting", { isPlatformAdmin: user.isPlatformAdmin });
  // Also reached from a dashboard and from a schedule, where nothing else asks: as for the built-in reports,
  // a role without Reports sees none of them, and a partner's login neither.
  if (isPartnerUser(user) || !canUseModule(user, "reports", "read")) throw new AccessDeniedError(REPORT_ACCESS_MESSAGE, REPORT_ACCESS_DENIED);
  const report = await getCustomReportForTenant(user, id);
  if (!report) return null;
  const design = readDesign(report.config);
  return design ? { report: report as { id: string; name: string; currentVersion: number }, design } : null;
}

/** The page's own choices, or the dates the report opens on when nothing was chosen. */
async function filtersFor(user: User, design: ReportDesign, params: URLSearchParams): Promise<ReportFilters> {
  const chosen = parseReportFilters(params, user.id);
  if (chosen.from || chosen.to) return chosen;
  // "All time" and "custom dates" left empty come with their name; an address with neither gets the report's own dates.
  return { ...chosen, ...(await periodDates(user.tenantId, params.get("range") ?? design.period)) };
}

/** For the MCP tools: the same dates, owner and team rules as the page. */
export const designFilters = filtersFor;

export async function runDesignFor(user: User, design: ReportDesign, filters: ReportFilters, options?: { everyRow?: boolean }): Promise<RunResult> {
  try {
    return await runDesign(user, design, filters, options);
  } catch (error) {
    throw brokenOr(error);
  }
}

export async function getDesignedReportForTenant(user: User, id: string, params: URLSearchParams) {
  const opened = await openDesignedReport(user, id);
  return opened && runDesignFor(user, opened.design, await filtersFor(user, opened.design, params));
}

export type DesignPart = { kind: "figure" | "chart" | "table" | "list"; title: string };
/** One figure, chart, table or list of a saved report, for a dashboard widget: worked out for whoever looks at the dashboard. */
export async function getDesignedPartForTenant(user: User, id: string, part: DesignPart, requested: ReportFilters) {
  const opened = await openDesignedReport(user, id);
  if (!opened) throw new AccessDeniedError("This report was deleted, or it isn't shared with you.", "REPORT_NOT_SHARED");
  const { design } = opened;
  const named = (item: { title?: string; label?: string }) => (item.title ?? item.label) === part.title;
  const only = <T extends { title?: string; label?: string }>(items: T[] | undefined) => (items ?? []).filter(named).slice(0, 1);
  const kept = part.kind === "figure" ? { figures: only(design.figures) } : part.kind === "chart" ? { charts: only(design.charts) } : part.kind === "table" ? { tables: only(design.tables) } : { lists: only(design.lists) };
  const used = Object.values(kept).flat().map((item) => item.set);
  if (!used.length) throw new AccessDeniedError(`The report no longer has "${part.title}".`, "REPORT_PART_GONE");
  const filters = requested.from || requested.to ? requested : { ...requested, ...(await periodDates(user.tenantId, design.period)) };
  const result = await runDesignFor(user, { version: 1, period: design.period, sets: design.sets.filter((set) => used.includes(set.key)), ...kept }, filters);
  // `show` counts places in the whole report, not in this part of it.
  const place = (design[`${part.kind}s` as "figures"] ?? []).findIndex(named);
  const placed = <T extends { show?: string }>(row: T): T => (row.show ? { ...row, show: JSON.stringify({ ...JSON.parse(row.show), i: place }) } : row);
  return {
    ...result, dates: { from: filters.from, to: filters.to },
    figures: result.figures.map(placed), charts: result.charts.map((chart) => ({ ...chart, rows: chart.rows.map(placed) })),
    tables: result.tables.map((table) => ({ ...table, rows: table.rows.map(placed), ...(table.showAll ? { showAll: placed({ show: table.showAll }).show } : {}) })),
  };
}

/** One page of the records behind a figure, bar or row. */
export async function getDesignedRecordsForTenant(user: User, id: string, params: URLSearchParams, page: number): Promise<DesignedRecords | null> {
  const show = parseShow(params.get("show"));
  const opened = show && await openDesignedReport(user, id);
  if (!show || !opened) return null;
  const found = await runDesignRecords(user, opened.design, await filtersFor(user, opened.design, params), show, page).catch((error) => { throw brokenOr(error); });
  if (found && "closed" in found) throw new AccessDeniedError(`These records can't be shown: ${found.closed}.`, "REPORT_PART_CLOSED");
  return found;
}

/** The report, or only the records behind one figure (`show`), ready for a file. Null when it isn't a designed report. */
export async function designedReportSheets(user: User, id: string, chosen: URLSearchParams, timeZone: string, mode: "data" | "words"): Promise<{ title: string; sheets: ReportSheet[]; cut: ExportCut | null } | null> {
  const opened = await openDesignedReport(user, id);
  if (!opened) return null;
  const filters = await filtersFor(user, opened.design, chosen);
  // Asked for one figure's records and not understood: no file, rather than the whole report in its place.
  const show = parseShow(chosen.get("show"));
  if (!show && chosen.has("show")) throw new Error("EXPORT_NOT_ALLOWED");
  if (show) {
    const found = await runDesignRecords(user, opened.design, filters, show, 1, RECORDS_IN_FILE).catch((error) => { throw brokenOr(error); });
    if (!found || "closed" in found) throw new Error("EXPORT_NOT_ALLOWED");
    const cut = found.total > found.rows.length ? { kind: "records" as const, most: RECORDS_IN_FILE } : null;
    return { title: found.title, sheets: [reportSheet({ key: "records", title: found.title, columns: found.columns, rows: found.rows }, timeZone, mode)], cut };
  }
  const result = await runDesignFor(user, opened.design, filters, { everyRow: true });
  const view = presentDesignedReport(result);
  const sheets = view.tables.map((table) => reportSheet(table, timeZone, mode));
  if (view.figures.length) sheets.unshift({ title: "Summary", rows: view.figures.map((figure) => ({ Measure: figure.label, Value: figure.value })) });
  // What was left out for this person has to be in the file too: nobody sees the page's notes there.
  if (view.notes.length) sheets.push({ title: "Notes", rows: view.notes.map((Note) => ({ Note })) });
  const cut = (opened.design.lists ?? []).length && result.tables.some((table) => table.showAll) ? { kind: "records" as const, most: RECORDS_IN_FILE } : null;
  return { title: opened.report.name, sheets, cut };
}

const MODULE = { lead: "LEADS", opportunity: "OPPORTUNITIES", activity: "ACTIVITIES", task: "TASKS", case: "CASES", application: "APPLICATIONS" } as const;
/** What a saved report's row holds for a design: only what was checked. */
export async function designedContent(user: User, input: unknown) {
  const design = await checkedDesign(user, input);
  return { module: MODULE[design.sets[0].records] as string, config: { design } as Record<string, unknown>, chartType: "TABLE" };
}

export { DesignProblemError, designClosedTo };
