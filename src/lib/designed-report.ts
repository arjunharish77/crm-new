import type { ReportRangeKey } from "@/lib/report-filter-support";
import { formatReportValue, NUMERIC_TYPES, type ReportValueType } from "@/lib/report-format";
import type { ReportChart, ReportTable, ReportView } from "@/lib/report-presentation";

// Reports an AI app designs and saves in the CRM (owner decision, 27 Dec 2026; docs/crm/modules/mcp.md).
// What is saved is a description: which records, which conditions, which figures, charts and tables. It
// holds no numbers, names or page code. lib/server/designed-reports checks it and works it out again for
// each person who opens it; this file turns the answer into the same view every other report draws. It has
// no server imports, so the page, the file export and the AI app's answer all read a report alike.

export const DESIGN_RECORDS = ["lead", "opportunity", "activity", "task", "case", "application"] as const;
export type DesignRecords = (typeof DESIGN_RECORDS)[number];

export const DESIGN_OPERATORS = [
  "is", "is_not", "contains", "is_empty", "is_not_empty",
  "more_than", "less_than", "at_least", "at_most",
  "before", "after", "on", "in_period", "in_last_days", "not_in_last_days", "older_than_days", "in_next_days",
] as const;
export type DesignOperator = (typeof DESIGN_OPERATORS)[number];

type Scalar = string | number | boolean;
export type DesignCondition = { field: string; operator: DesignOperator; value?: Scalar | Scalar[] };
export type DesignConditions = Array<DesignCondition | { anyOf: DesignCondition[] }>;
export type DesignMeasure = {
  label: string;
  of: "count" | "share" | "sum" | "average" | "lowest" | "highest";
  field?: string;
  where?: DesignConditions;
};
export type DesignGroup = { field: string; by?: "day" | "week" | "month" };
export type DesignSet = { key: string; label: string; records: DesignRecords; date: string | null; conditions?: DesignConditions };
export type DesignSort = { by: string; direction: "asc" | "desc" };

export type ReportDesign = {
  version: 1;
  /** The dates the report opens on. */
  period: Exclude<ReportRangeKey, "CUSTOM">;
  sets: DesignSet[];
  figures?: Array<DesignMeasure & { set: string; hint?: string }>;
  charts?: Array<{ title: string; kind: "bar" | "line" | "funnel"; set: string; groupBy?: DesignGroup; measures: DesignMeasure[] }>;
  tables?: Array<{ title: string; set: string; groupBy: DesignGroup[]; measures: DesignMeasure[]; sort?: DesignSort; limit?: number }>;
  lists?: Array<{ title: string; set: string; columns: string[]; sort?: DesignSort; limit?: number }>;
};

/** The design of a saved report, or null when it was made in the report builder. */
export function designOf(config: unknown): ReportDesign | null {
  const design = (config as { design?: ReportDesign } | null | undefined)?.design;
  return design && design.version === 1 && Array.isArray(design.sets) ? design : null;
}

export const DESIGN_RECORD_LABEL: Record<DesignRecords, string> = { lead: "Leads", opportunity: "Opportunities", activity: "Activities", task: "Tasks", case: "Cases", application: "Applications" };

/** Which kinds of record a design reads, for the export rules and the saved report's line in the list. */
export const designRecords = (design: ReportDesign): DesignRecords[] => [...new Set(design.sets.map((set) => set.records))];

/** What the list of records behind a figure always shows; the fields they were chosen by come after. */
export const DRILL_COLUMNS: Record<DesignRecords, string[]> = {
  lead: ["name", "phone", "status", "source", "ownerId", "createdAt"],
  opportunity: ["title", "lead", "stageId", "amount", "ownerId", "createdAt"],
  activity: ["typeId", "lead", "outcome", "createdBy", "createdAt"],
  task: ["title", "lead", "status", "ownerId", "dueAt"],
  case: ["caseNumber", "subject", "statusId", "priorityId", "ownerId", "createdAt"],
  application: ["number", "lead", "programId", "stage", "ownerId", "createdAt"],
};

/**
 * For the export rules: which kinds of record a file names one by one. Totals alone name nobody; the
 * records behind a figure (`drill`) are named, with their lead or opportunity.
 */
export function designExportRecords(design: ReportDesign, drill: boolean): string[] {
  const recordsOf = new Map(design.sets.map((set) => [set.key, set.records]));
  const shown = drill ? designRecords(design).map((records) => ({ records, columns: DRILL_COLUMNS[records] }))
    : (design.lists ?? []).map((list) => ({ records: recordsOf.get(list.set) as DesignRecords, columns: list.columns }));
  return [...new Set(shown.flatMap(({ records, columns }) => [records, ...(["lead", "opportunity"] as const).filter((kind) => columns.includes(kind))]))];
}

/** The fields a file has something of, each with the kind of record it is asked of: list columns, groups and what is added up. */
export function designExportFields(design: ReportDesign, drill: boolean): Array<{ records: DesignRecords; field: string }> {
  const fields: Array<{ records: DesignRecords; field: string }> = [];
  const tested = (list: DesignConditions | undefined) => (list ?? []).flatMap((item) => ("anyOf" in item ? item.anyOf : [item])).map((item) => item.field);
  for (const set of design.sets) {
    const add = (...keys: Array<string | undefined>) => { for (const field of keys) if (field) fields.push({ records: set.records, field }); };
    const mine = <T extends { set: string }>(blocks: T[] | undefined) => (blocks ?? []).filter((block) => block.set === set.key);
    const measures: DesignMeasure[] = [...mine(design.figures), ...mine(design.charts).flatMap((chart) => chart.measures), ...mine(design.tables).flatMap((table) => table.measures)];
    add(...mine(design.lists).flatMap((list) => list.columns), ...mine(design.charts).map((chart) => chart.groupBy?.field), ...mine(design.tables).flatMap((table) => table.groupBy.map((group) => group.field)), ...measures.map((measure) => measure.field));
    // The records behind a figure come with whatever they were chosen by.
    if (drill) add(...DRILL_COLUMNS[set.records], ...tested(set.conditions), ...measures.flatMap((measure) => tested(measure.where)));
  }
  return fields;
}

/**
 * What the page needs of a design for someone who may not change the report: its dates, which filters work
 * and what a file of it would name. The conditions, with the people and values in them, stay on the server.
 */
export const designForViewers = (design: ReportDesign): ReportDesign => ({
  version: 1, period: design.period,
  // A set's key was written by whoever made it, and can say its condition.
  sets: design.sets.map(({ records, date }, index) => ({ key: `s${index}`, label: "", records, date: date ? "createdAt" : null })),
  ...(design.lists?.length ? { lists: design.lists.map(({ set, columns }) => ({ title: "", set: `s${design.sets.findIndex((item) => item.key === set)}`, columns: columns.filter((column) => column === "lead" || column === "opportunity") })) } : {}),
});

/** The filter bar: dates only when some part of the report follows them. */
export const designFilterSupport = (design: ReportDesign) => ({ dates: design.sets.some((set) => set.date), owner: true });

// --- What the server answers ---

/** `show`: which records are behind it (lib/server/designed-reports reads it back). */
export type DesignedResult = {
  figures: Array<{ label: string; value: number | null; type: ReportValueType; hint?: string; show?: string }>;
  charts: Array<{ title: string; kind: "bar" | "line" | "funnel"; type: ReportValueType; labelType: ReportValueType; series: Array<{ key: string; label: string }>; rows: Array<{ label: unknown; show?: string; values: Record<string, number | null> }> }>;
  tables: Array<Omit<ReportTable, "rows"> & { rows: Array<{ id: string; cells: Record<string, unknown>; show?: string; href?: string; name?: string }>; showAll?: string }>;
  /** What was left out for this person and why, and lists that were cut. */
  notes: string[];
  /** What each set of records is, in words. */
  sets?: Array<{ label: string; text: string }>;
  method: string;
  generatedAt: string;
};

export const DESIGNED_REPORT_PATH = "/dashboard/reports/custom";

/** The address of the records behind a figure, a bar or a row, with the filters the report has now. */
export function designedRecordsHref(reportId: string, show: string, filters: Record<string, string>): string {
  return `${DESIGNED_REPORT_PATH}/${encodeURIComponent(reportId)}?${new URLSearchParams({ ...filters, show })}`;
}

const MAX_BARS = 15;

/** The report as every report page draws it. Without `link` nothing opens (a file, a dashboard print). */
export function presentDesignedReport(result: DesignedResult, link?: (show: string) => string): ReportView {
  const opens = (show: string | undefined, label: string) => (link && show ? { href: link(show), hrefLabel: label } : {});
  const charts = result.charts.flatMap((chart): ReportChart[] => {
    const measured = chart.rows.some((row) => chart.series.some((series) => Number(row.values[series.key] ?? 0) !== 0));
    if (!measured || (chart.rows.length < 2 && chart.kind !== "bar")) return [];
    const rows = chart.kind === "bar" ? chart.rows.slice(0, MAX_BARS) : chart.rows;
    return [{
      kind: chart.kind, type: chart.type, series: chart.series,
      title: rows.length < chart.rows.length ? `${chart.title} (first ${MAX_BARS} of ${chart.rows.length})` : chart.title,
      rows: rows.map((row) => ({ label: formatReportValue(row.label, chart.labelType), ...row.values })),
      ...(link ? { links: rows.map((row) => (row.show ? { href: link(row.show), label: `Records for ${formatReportValue(row.label, chart.labelType)}` } : null)) } : {}),
    }];
  });
  const tables = result.tables.map(({ showAll, ...table }): ReportTable => ({
    ...table,
    rows: table.rows.map(({ show, href, name, ...row }) => {
      const first = table.columns[0];
      const label = name || formatReportValue(row.cells[first?.key], first?.type);
      return { ...row, ...(href ? { href, hrefLabel: `Open ${label}` } : opens(show, `Records for ${label}`)) };
    }),
    ...(showAll && link ? { more: { href: link(showAll), label: "See them all" } } : {}),
  }));
  return {
    figures: result.figures.map((item) => ({ label: item.label, value: formatReportValue(item.value, item.type), ...(item.hint ? { hint: item.hint } : {}), ...opens(item.show, item.label) })),
    charts, tables, method: result.method, notes: result.notes, definitions: result.sets ?? [], definitionsTitle: "How these records are chosen",
    empty: !result.figures.length && !charts.length && tables.every((table) => !table.rows.length),
  };
}

export const isFigureType = (type: ReportValueType) => NUMERIC_TYPES.has(type);
