// The single numbers dashboard widgets take from a report's rows. Counts and amounts are added up;
// a rate or an average is worked out again from the counts behind it, or has no total (null, drawn
// as "—") when those counts aren't in the report. Adding rates gave "250% converted".

type Row = Record<string, any>;

// rate = Σ part / Σ whole, per report.
const RATIOS: Record<string, Record<string, [part: string, whole: string]>> = {
  rep_performance: { conversionRate: ["convertedLeads", "leadsOwned"] },
  sla_response_breaches: { breachRate: ["responseBreaches", "totalLeads"] },
  reassignment_impact: {
    wonConversionRate: ["convertedLeads", "leads"],
    opportunityConversionRate: ["leadsWithOpportunity", "leads"],
    responseBreachRate: ["responseBreaches", "leads"],
  },
};

// average = Σ (row average × row count) / Σ row count, per report.
const AVERAGES: Record<string, Record<string, string>> = {
  rep_performance: { avgFirstResponseMinutes: "respondedLeads" },
  sla_response_breaches: { avgFirstResponseMinutes: "respondedLeads" },
};

const NOT_ADDITIVE = /(?:^|_)(?:rate|ratio|share|percent|probability|average|median|avg|pct)(?:$|_)/;
const words = (metric: string) => metric.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase();

/** True for a measure that means nothing when several rows are added together. */
export function isNotAdditive(metric: string, type?: string | null) {
  return NOT_ADDITIVE.test(words(metric)) || /^(?:rate|percent|percentage|change)$/i.test(type ?? "");
}

const numberOrNull = (value: unknown) => {
  if (value === null || value === undefined || value === "" || typeof value === "boolean" || typeof value === "object") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
};

/** One row's own figure; null when the row has none. Saved widgets may say "totals.leads". */
export function widgetRowValue(row: Row, metric: string): number | null {
  const path = metric.replace(/^totals\./, "");
  return numberOrNull(path.split(".").reduce<any>((current, key) => current?.[key], row));
}

/** One number for the whole report; null when there isn't an honest one. */
export function widgetTotal(reportKey: string, rows: Row[], metric: string): number | null {
  const name = metric.replace(/^totals\./, "");
  const ratio = RATIOS[reportKey]?.[name];
  if (ratio) {
    const [part, whole] = ratio.map((key) => rows.reduce((sum, row) => sum + (widgetRowValue(row, key) ?? 0), 0));
    return whole > 0 ? part / whole : null;
  }
  const weight = AVERAGES[reportKey]?.[name];
  if (weight) {
    let total = 0;
    let count = 0;
    for (const row of rows) {
      const value = widgetRowValue(row, name);
      const size = widgetRowValue(row, weight) ?? 0;
      if (value === null || size <= 0) continue;
      total += value * size;
      count += size;
    }
    return count > 0 ? Math.round((total / count) * 10) / 10 : null;
  }
  if (isNotAdditive(name)) return null;
  if (rows.length === 0) return 0;
  const values = rows.map((row) => widgetRowValue(row, name));
  return values.some((value) => value !== null) ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : null;
}

/** The report's own total where it has one, otherwise worked out from its rows. */
export function reportFigure(reportKey: string, report: Row, rows: Row[], metric: string): number | null {
  const name = metric.replace(/^totals\./, "");
  return numberOrNull(report?.totals?.[name]) ?? widgetTotal(reportKey, rows, name);
}

/** Bars for the rows, one per row; a row without a figure stays empty instead of reading 0. */
export function widgetBars(rows: Row[], metric: string, group: (row: Row) => unknown) {
  return rows.map((row) => ({ group: group(row), value: widgetRowValue(row, metric) }));
}

/** The highest bars first, rows without a figure last. */
export function topBars<T extends { value: number | null }>(bars: T[], limit: number): T[] {
  return [...bars].sort((a, b) => Number(b.value !== null) - Number(a.value !== null) || (b.value ?? 0) - (a.value ?? 0)).slice(0, limit);
}
