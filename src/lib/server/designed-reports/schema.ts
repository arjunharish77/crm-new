import { z } from "zod";
import { DESIGN_OPERATORS, DESIGN_RECORDS } from "@/lib/designed-report";

// The shape of a report an AI app may design. Every object is strict: something the CRM doesn't know is
// refused with its place in the design, never skipped. What the words mean for this workspace (does the
// field exist, is that a stage) is checked in check.ts.

const fieldKey = z.string().regex(/^(?:customFields\.)?[A-Za-z][A-Za-z0-9_-]{0,79}$/).describe("A field's key, from describe_report_fields");
const label = (what: string) => z.string().trim().min(1).max(80).describe(what);
const scalar = z.union([z.string().max(200), z.number(), z.boolean()]);

const condition = z.strictObject({
  field: fieldKey,
  operator: z.enum(DESIGN_OPERATORS),
  value: z.union([scalar, z.array(scalar).min(1).max(50)]).optional()
    .describe('Left out for is_empty and is_not_empty. Several values mean any of them. People: "@me", "@myteam", an id or a full name. in_period: @today, @yesterday, @this_week, @last_7_days, @last_30_days, @this_month, @last_month, @this_year, @tomorrow, @next_7_days. The _days operators take a number of days and are worked out again each time the report is opened.'),
});
const conditions = z.array(z.union([condition, z.strictObject({ anyOf: z.array(condition).min(2).max(10) })])).max(12).describe("All must be true; use anyOf inside for either-or");

const measure = {
  label: label("What the figure is called on the page"),
  of: z.enum(["count", "share", "sum", "average", "lowest", "highest"]).describe("count: how many records. share: the part of the records that meets `where`. The others add up or compare a number field"),
  field: fieldKey.optional().describe("The number field, for sum, average, lowest and highest"),
  where: conditions.optional().describe("Counts only the records that also meet these; required for share"),
};
const setKey = z.string().regex(/^[a-z][a-z0-9_]{0,29}$/).describe("A set's key");
const group = z.strictObject({ field: fieldKey, by: z.enum(["day", "week", "month"]).optional().describe("Only for a date field, and required there") });
const sort = z.strictObject({ by: z.string().min(1).max(120).describe('In a table: a measure\'s label, or "group". In a list: a field\'s key'), direction: z.enum(["asc", "desc"]).default("desc") });

export const reportDesignSchema = z.strictObject({
  version: z.literal(1).default(1),
  period: z.enum(["TODAY", "YESTERDAY", "LAST_7_DAYS", "LAST_30_DAYS", "LAST_90_DAYS", "THIS_MONTH", "LAST_MONTH", "THIS_YEAR", "ALL_TIME"]).default("ALL_TIME").describe("The dates the report opens on; people can change them on the page"),
  sets: z.array(z.strictObject({
    key: setKey,
    label: label('What these records are, in the plural: "Deals at risk"'),
    records: z.enum(DESIGN_RECORDS),
    date: fieldKey.nullable().describe("The date field the page's date filter works on, or null when these records are about now, whatever the dates"),
    conditions: conditions.optional(),
  })).min(1).max(5).describe("Which records the report reads. Each figure, chart, table and list names one set"),
  figures: z.array(z.strictObject({ set: setKey, ...measure, hint: z.string().trim().max(120).optional() })).max(6).optional().describe("Headline figures, up to 6"),
  charts: z.array(z.strictObject({
    title: label("The chart's title"), kind: z.enum(["bar", "line", "funnel"]).describe("line needs a date to group by. A funnel without groupBy shows its measures as the steps, first to last"),
    set: setKey, groupBy: group.optional(), measures: z.array(z.strictObject(measure)).min(1).max(8),
  })).max(4).optional().describe("Up to 4"),
  tables: z.array(z.strictObject({
    title: label("The table's title"), set: setKey, groupBy: z.array(group).min(1).max(2), measures: z.array(z.strictObject(measure)).min(1).max(8), sort: sort.optional(), limit: z.int().min(1).max(200).optional(),
  })).max(4).optional().describe("Totals per person, stage, source and so on, up to 4"),
  lists: z.array(z.strictObject({
    title: label("The list's title"), set: setKey, columns: z.array(fieldKey).min(1).max(12), sort: sort.optional(), limit: z.int().min(1).max(100).optional().describe("25 if left out; the page opens the rest"),
  })).max(3).optional().describe("The records themselves, one per row, up to 3"),
});

export type ReportDesignInput = z.output<typeof reportDesignSchema>;
