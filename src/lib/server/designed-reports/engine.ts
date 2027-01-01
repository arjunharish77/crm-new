import { CLOSED_LEAD, CLOSED_OPPORTUNITY } from "@/lib/closed-links";
import { withTransaction } from "@/lib/db/transaction";
import {
  DESIGN_RECORD_LABEL, DRILL_COLUMNS, type DesignCondition, type DesignConditions, type DesignedResult, type DesignGroup, type DesignMeasure, type DesignRecords, type DesignSet, type DesignSort, type ReportDesign,
} from "@/lib/designed-report";
import { formatWorkspaceDate } from "@/lib/date-format";
import { humanizeEnum } from "@/lib/display/status";
import { applyFilterCondition, RELATIVE_DATE_LABELS, resolveRelativeDateRange } from "@/lib/query-filters";
import { datasetName, datasetStatus } from "@/lib/report-datasets";
import type { ReportColumn } from "@/lib/report-presentation";
import type { ReportValueType } from "@/lib/report-format";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { measureType } from "@/lib/server/designed-reports/check";
import { closedReason, fieldCatalog, OWNER_FIELD, RECORD, teamConditionClosed, VALUE_TYPE, type Field, type FieldCatalog, type Join } from "@/lib/server/designed-reports/fields";
import { nameLists, type NameLists } from "@/lib/server/designed-reports/names";
import { mayBeHiddenNumber, searchableText } from "@/lib/server/list-filters";
import { HIDDEN_NUMBER, hideContactsInText, isFieldHidden } from "@/lib/server/record-privacy";
import { contactLeadNames } from "@/lib/server/open-links";
import { NO_REPORT_FILTERS, scopedRecordsSql, type ReportFilters, type ReportRecordKind } from "@/lib/server/report-scope";
import { resolveTeamUserIds } from "@/lib/server/user-token-filters";
import { leadSourceSpellings } from "@/lib/server/lead-sources";
import { sourceKey } from "@/lib/source-match";

// Works a saved design out for the person who opens it. The records always come from scopedRecordsSql, the
// same rule as every list and report, and so do the leads, activities and tasks joined to them; a part that
// needs a field hidden from this person is left out and a note says so. Values are always bound; the only
// SQL text comes from fields.ts.

type User = any;
const MS_PER_DAY = 86_400_000;
const STATEMENT_MS = 15_000;
const WHOLE_REPORT_MS = 40_000;
const MAX_GROUPS = 500;
const TABLE_ROWS = 50;
const LIST_ROWS = 25;
export const RECORDS_PER_PAGE = 25;
/** What one file holds of a list. */
export const RECORDS_IN_FILE = 5_000;

type Context = {
  user: User; filters: ReportFilters; names: NameLists; timeZone: string; now: Date; until: number;
  catalogs: Map<DesignRecords, FieldCatalog>; team: () => Promise<string[]>;
  /** What each source is called, by what makes its spellings one. */
  sources: () => Promise<Map<string, string>>;
};

/** One read: the scoped records of a set with the columns it turns out to need. */
class RecordQuery {
  values: unknown[] = [];
  private columns = new Map<string, { sql: string; join?: Join; alias: string }>();
  constructor(private context: Context, readonly set: DesignSet) {}

  field(key: string): Field {
    const field = this.context.catalogs.get(this.set.records)!.fields.get(key);
    // Saved with a field the workspace has since deleted.
    if (!field) throw new MissingFieldError(key);
    return field;
  }

  /**
   * The column of a field. "compare": for conditions, groups and order, without the numbers, addresses and
   * names in people's own words that are hidden from this person, or a filter would find them out.
   */
  column(field: Field, mode: "compare" | "show"): string {
    const { user } = this.context;
    let sql = field.sql;
    if (field.typed && (mode === "compare" || (field.typed.leadId && isFieldHidden(user, "leads", "name")))) {
      if (field.type === "number") {
        if (isFieldHidden(user, "leads", "phone")) sql = `(select shown.value from (select ${sql} as value) shown where abs(shown.value) < 1000000000)`;
      } else if (field.type === "text" || field.type === "choice") sql = searchableText(user, sql, field.typed.leadId);
    }
    const known = this.columns.get(sql);
    if (known) return known.alias;
    const alias = `c${this.columns.size}`;
    this.columns.set(sql, { sql, join: field.join, alias });
    return `${alias}`;
  }

  async conditions(list: DesignConditions | undefined): Promise<string[]> {
    const result: string[] = [];
    for (const item of list ?? []) {
      if ("anyOf" in item) {
        const parts: string[] = [];
        for (const part of item.anyOf) parts.push(await this.condition(part));
        result.push(`(${parts.join(" or ")})`);
      } else result.push(await this.condition(item));
    }
    return result;
  }

  private async condition({ field: key, operator, value }: DesignCondition): Promise<string> {
    const { context, values } = this;
    const field = this.field(key);
    const column = this.column(field, "compare");
    const clauses: string[] = [];
    const add = (name: string, against: unknown) => applyFilterCondition(clauses, values, "", name, against, field.source ? "source" : field.type === "date" ? "date" : ["number", "money", "days", "minutes"].includes(field.type) ? "number" : "text", context.timeZone, column);
    const bind = (item: unknown) => { values.push(item); return `$${values.length}`; };
    const texts = [value].flat().map(String);
    // Digits compared with somebody's own words would confirm a hidden number, piece by piece.
    if (field.typed && operator !== "is_empty" && operator !== "is_not_empty" && (field.type === "text" || field.type === "choice") && texts.some((text) => mayBeHiddenNumber(context.user, text))) return "false";
    if (["in_last_days", "not_in_last_days", "older_than_days", "in_next_days"].includes(operator)) {
      const today = resolveRelativeDateRange("@today", context.timeZone, context.now)!;
      const at = (days: number) => bind(new Date(Date.parse(today.start) + days * MS_PER_DAY).toISOString());
      const days = Number(value);
      if (operator === "in_last_days") return `(${column} >= ${at(-days)} and ${column} < ${bind(today.end)})`;
      if (operator === "in_next_days") return `(${column} >= ${bind(today.start)} and ${column} < ${at(days + 1)})`;
      return operator === "older_than_days" ? `(${column} < ${at(-days)})` : `(${column} is null or ${column} < ${at(-days)})`;
    }
    if (field.type === "person" && (texts.includes("@me") || texts.includes("@myteam"))) {
      const team = texts.includes("@myteam") ? await context.team() : [];
      value = [...new Set(texts.flatMap((text) => (text === "@me" ? [String(context.user.id)] : text === "@myteam" ? team : [text])))];
      // Nobody else in the team, or no team: nothing matches, rather than everything.
      if (!(value as string[]).length) return operator === "is" ? "false" : "true";
    }
    if (field.type === "yesno" && operator === "is") return `(${column} is ${value ? "" : "not "}true)`;
    const isText = !["number", "money", "days", "minutes", "date"].includes(field.type);
    const against = isText && value !== undefined ? (Array.isArray(value) ? value.map(String) : String(value)) : value;
    switch (operator) {
      case "is": add(Array.isArray(against) ? "in" : "equals", against); break;
      case "is_not": add("not_equals_or_empty", against); break;
      case "on": case "in_period": add("equals", against); break;
      case "more_than": add("greater_than", against); break;
      case "at_least": add("gte", against); break;
      case "at_most": add("lte", against); break;
      default: add(operator, against);
    }
    // Never a wider answer than the design asks for.
    if (!clauses.length) throw new MissingFieldError(key);
    return `(${clauses.join(" and ")})`;
  }

  group({ field: key, by }: DesignGroup): string {
    const field = this.field(key);
    const column = this.column(field, "compare");
    if (field.type !== "date") return field.source ? `lower(${column}::text)` : `${column}::text`;
    this.values.push(this.context.timeZone);
    return `to_char(date_trunc('${by === "month" ? "month" : by === "week" ? "week" : "day"}', ${column} at time zone $${this.values.length}), 'YYYY-MM-DD')`;
  }

  async measure(measure: DesignMeasure): Promise<string> {
    const where = await this.conditions(measure.where);
    const filter = where.length ? ` filter (where ${where.join(" and ")})` : "";
    if (measure.of === "count") return `(count(*)${filter})::float8`;
    if (measure.of === "share") return `((count(*)${filter})::float8 / nullif(count(*), 0))`;
    const column = this.column(this.field(measure.field!), "compare");
    const what = { sum: "sum", average: "avg", lowest: "min", highest: "max" }[measure.of];
    const total = `(${what}(${column})${filter})::float8`;
    return measure.of === "sum" ? `coalesce(${total}, 0)` : total;
  }

  /** `with … rows as (…)`: call last, when every column has been asked for. */
  async source(): Promise<string> {
    const { context: { user, filters, timeZone }, set } = this;
    const { table, lead, opportunity } = RECORD[set.records];
    const own = [...this.columns.values()].filter((column) => !column.join);
    const joins = new Set([...this.columns.values()].flatMap((column) => (column.join ? [column.join] : [])));
    const dates = set.date ? this.field(set.date) : null;
    const scoped = async (kind: ReportRecordKind, filter: ReportFilters, columns: string, dateExpression?: string) => {
      const { sql, values } = await scopedRecordsSql(user, kind, filter, columns, { startIndex: this.values.length, timeZone, ...(dateExpression ? { dateExpression } : {}) });
      this.values.push(...values);
      return sql;
    };
    const base = await scoped(set.records, dates && !dates.join ? filters : { ...filters, from: null, to: null },
      [`${table}.id as id`, `${lead ?? "null::text"} as lead_id`, `${opportunity ?? "null::text"} as opportunity_id`, ...own.map((column) => `${column.sql} as ${column.alias}`)].join(", "), dates?.sql);
    const parts = [`base as (${base})`];
    const links: string[] = [];
    if (joins.has("lead")) {
      parts.push(`lk_lead as (${await scoped("lead", NO_REPORT_FILTERS, "id, name, source, status")})`);
      links.push("left join lk_lead on lk_lead.id = base.lead_id");
    }
    if (joins.has("opportunity")) {
      parts.push(`lk_opportunity as (${await scoped("opportunity", NO_REPORT_FILTERS, "id, title")})`);
      links.push("left join lk_opportunity on lk_opportunity.id = base.opportunity_id");
    }
    const key = set.records === "lead" ? '"leadId"' : '"opportunityId"';
    if (joins.has("activity")) {
      parts.push(`lk_activity as (select link_id, max(at) as last_at, count(*) as total from (${await scoped("activity", NO_REPORT_FILTERS, `${key} as link_id, "createdAt" as at`)}) seen where link_id is not null group by link_id)`);
      links.push("left join lk_activity on lk_activity.link_id = base.id");
    }
    if (joins.has("task")) {
      parts.push(`lk_task as (select link_id, min(due) as next_at, count(*) as open from (${await scoped("task", NO_REPORT_FILTERS, `${key} as link_id, "dueAt" as due, status`)}) seen where link_id is not null and status in ('OPEN', 'IN_PROGRESS') group by link_id)`);
      links.push("left join lk_task on lk_task.link_id = base.id");
    }
    const linked = [...this.columns.values()].filter((column) => column.join);
    parts.push(`report_rows as (select base.*${joins.has("lead") ? ", lk_lead.id as open_lead_id" : ""}${joins.has("opportunity") ? ", lk_opportunity.id as open_opportunity_id" : ""}${linked.map((column) => `, ${column.sql} as ${column.alias}`).join("")} from base ${links.join(" ")})`);
    return `with ${parts.join(", ")}`;
  }

  /** The set's own conditions, and the page's dates when they work on something joined. */
  async setConditions(): Promise<string[]> {
    const { filters, timeZone } = this.context;
    const clauses = await this.conditions(this.set.conditions);
    const dates = this.set.date && (filters.from || filters.to) ? this.field(this.set.date) : null;
    if (dates?.join) {
      const column = this.column(dates, "compare");
      const found: string[] = [];
      if (filters.from) applyFilterCondition(found, this.values, "", "between", [filters.from, filters.to ?? "2999-12-31"], "date", timeZone, column);
      else applyFilterCondition(found, this.values, "", "between", ["1900-01-01", filters.to], "date", timeZone, column);
      clauses.push(...found);
    }
    return clauses;
  }

  async run<T extends Record<string, any>>(select: string): Promise<T[]> {
    const { user, until } = this.context;
    // Built first: it may ask the database for names or teams, and a report that kept one connection while
    // waiting for another could stop everybody's once enough of them are open.
    const source = await this.source();
    const left = until - Date.now();
    if (left <= 0) throw new Error("REPORT_QUERY_TIMEOUT");
    try {
      return await withTransaction({ id: user.id, tenantId: user.tenantId, roleId: user.roleId ?? null }, async (tx) => {
        await tx.query("set transaction read only");
        await tx.query(`set local statement_timeout = ${Math.max(100, Math.min(STATEMENT_MS, Math.floor(left)))}`);
        return (await tx.query(`${source} ${select}`, this.values as any[])).rows as T[];
      });
    } catch (error) {
      throw (error as { code?: string })?.code === "57014" ? new Error("REPORT_QUERY_TIMEOUT") : error;
    }
  }
}

/** A field, stage or type the design names is no longer there. */
export class MissingFieldError extends Error {
  constructor(public key: string) { super("DESIGN_FIELD_MISSING"); }
}

const whereSql = (clauses: string[]) => (clauses.length ? ` where ${clauses.join(" and ")}` : "");

/**
 * The records a target counts, for the whole workspace: SQL giving id, at, owner_id and value. Nobody's view:
 * it is read as the workspace itself, and what one person may see of the records behind it is decided where
 * they are shown. `from` and `to` are workspace days, both included.
 */
export async function workspaceRecordsSql(tenantId: string, input: { records: DesignRecords; date: string; conditions: DesignConditions; field?: string }, from: string, to: string, timeZone: string, now = new Date()): Promise<{ sql: string; values: unknown[] }> {
  const user = { id: "system", tenantId };
  const filters: ReportFilters = { from, to, ownerIds: null, teamId: null };
  const context: Context = {
    user, filters, names: nameLists(user), timeZone, now, until: Number.POSITIVE_INFINITY,
    catalogs: new Map([[input.records, await fieldCatalog(tenantId, input.records)]]), team: async () => [], sources: async () => new Map(),
  };
  const read = new RecordQuery(context, { key: "target", label: "Target", records: input.records, date: input.date, conditions: input.conditions });
  const at = read.column(read.field(input.date), "show");
  const owner = read.column(read.field(OWNER_FIELD[input.records]), "show");
  const value = input.field ? `coalesce(${read.column(read.field(input.field), "show")}, 0)` : "1";
  const where = await read.setConditions();
  const source = await read.source();
  return { sql: `${source} select id::text as id, ${at} as at, ${owner}::text as owner_id, ${value}::numeric as value from report_rows${whereSql(where)}`, values: read.values };
}

const conditionFields = (list: DesignConditions | undefined): string[] => (list ?? []).flatMap((item) => ("anyOf" in item ? item.anyOf.map((part) => part.field) : [item.field]));

/** Why this person can't be shown something that uses these fields, or null. */
function closedFor(context: Context, set: DesignSet, shown: string[], tested: string[]): string | null {
  if (datasetStatus(context.user, set.records) !== "open") return `it uses ${datasetName(set.records)}, which you can't open`;
  const catalog = context.catalogs.get(set.records)!;
  const dates = set.date && (context.filters.from || context.filters.to) ? [set.date] : [];
  const conditions = [...conditionFields(set.conditions), ...tested];
  for (const key of [...conditions, ...dates, ...shown]) {
    const field = catalog.fields.get(key);
    if (!field) return "it uses a field that is no longer in this workspace";
    const reason = closedReason(context.user, field);
    if (reason) return reason;
  }
  for (const key of conditions) {
    const reason = teamConditionClosed(context.user, catalog.fields.get(key)!);
    if (reason) return reason;
  }
  // Narrowed to one person, the figures would say whose records they are.
  const { ownerIds, teamId } = context.filters;
  if ((ownerIds || teamId) && closedReason(context.user, catalog.fields.get(OWNER_FIELD[set.records])!)) return "it is filtered by owner, which is hidden from you";
  return null;
}
const measureClosed = (context: Context, set: DesignSet, measures: DesignMeasure[], groups: DesignGroup[] = []) =>
  closedFor(context, set, [...measures.flatMap((measure) => (measure.field ? [measure.field] : [])), ...groups.map((group) => group.field)], measures.flatMap((measure) => conditionFields(measure.where)));

/**
 * Whether this design holds something that is closed to this person: its conditions are read by whoever has a
 * copy of it. A name or field that is no longer there says nothing about them, so it doesn't count.
 */
export async function designClosedTo(user: User, design: ReportDesign): Promise<boolean> {
  for (const records of new Set(design.sets.map((set) => set.records))) {
    if (datasetStatus(user, records) !== "open") return true;
    const { fields } = await fieldCatalog(user.tenantId, records);
    const keys = new Set(design.sets.filter((set) => set.records === records).map((set) => set.key));
    const own = <T extends { set: string }>(blocks: T[] | undefined) => (blocks ?? []).filter((block) => keys.has(block.set));
    const measures: DesignMeasure[] = [...own(design.figures), ...own(design.charts).flatMap((chart) => chart.measures), ...own(design.tables).flatMap((table) => table.measures)];
    const conditions = [...design.sets.filter((set) => keys.has(set.key)).map((set) => set.conditions), ...measures.map((measure) => measure.where)].flatMap((list) => list ?? []).flatMap((item) => ("anyOf" in item ? item.anyOf : [item]));
    const shown = [
      ...design.sets.flatMap((set) => (keys.has(set.key) && set.date ? [set.date] : [])),
      ...measures.flatMap((measure) => (measure.field ? [measure.field] : [])),
      ...own(design.charts).flatMap((chart) => (chart.groupBy ? [chart.groupBy.field] : [])), ...own(design.tables).flatMap((table) => table.groupBy.map((group) => group.field)),
      ...own(design.lists).flatMap((list) => [...list.columns, ...(list.sort ? [list.sort.by] : [])]),
    ];
    for (const key of [...shown, ...conditions.map((item) => item.field)]) { const field = fields.get(key); if (field && closedReason(user, field)) return true; }
    for (const { field: key, value } of conditions) {
      const field = fields.get(key);
      if (field && teamConditionClosed(user, field)) return true;
      if (field?.typed && field.type !== "money" && [value].flat().some((item) => (typeof item === "string" || typeof item === "number") && mayBeHiddenNumber(user, String(item)))) return true;
    }
  }
  return false;
}

const valueType = (field: Field): ReportValueType => (field.codes ? "code" : VALUE_TYPE[field.type]);

/** What a stored value is called; dates stay as they are for the page to write. */
async function shownValue(context: Context, field: Field, value: unknown, empty: string | null = null): Promise<unknown> {
  if (value === null || value === undefined || value === "") return empty;
  if (field.names) return hideContactsInText(context.user, (await context.names(field.names)).label(String(value)));
  if (field.type === "yesno") return value === true || value === "true";
  if (field.type === "date") return value instanceof Date ? value.toISOString() : value;
  if (typeof value === "string") return field.typed || field.type === "lead" || field.type === "opportunity" || field.key === "company" ? hideContactsInText(context.user, value) : value;
  if (field.type !== "number" && field.type !== "money" && field.type !== "days" && field.type !== "minutes") return value;
  // A number field somebody keeps phone numbers in; `column` leaves the same ones out of conditions and totals.
  return field.typed && field.type === "number" && Math.abs(Number(value)) >= 1_000_000_000 && isFieldHidden(context.user, "leads", "phone") ? HIDDEN_NUMBER : Number(value);
}

async function groupLabel(context: Context, field: Field, value: string | null): Promise<unknown> {
  const shown = await shownValue(context, field, field.source && value ? (await context.sources()).get(sourceKey(value)) ?? value : value, field.none ?? "Not set");
  return field.type === "yesno" && typeof shown === "boolean" ? (shown ? "Yes" : "No") : field.codes && typeof shown === "string" && value !== null ? humanizeEnum(shown) : shown;
}

// --- Which records are behind a figure ---

/** f: a figure, c: a chart, t: a table, l: a list; its place in the design, the measure, and the group's values. */
type Show = { p: "f" | "c" | "t" | "l"; i: number; m?: number; g?: Array<string | null> };
const showOf = (show: Show) => JSON.stringify(show);
export function parseShow(value: unknown): Show | null {
  if (typeof value !== "string" || value.length > 1_000) return null;
  try {
    const parsed = JSON.parse(value) as Show;
    const isPlace = (item: unknown) => typeof item === "number" && Number.isInteger(item) && item >= 0 && item < 20;
    const isGroups = parsed.g === undefined || (Array.isArray(parsed.g) && parsed.g.length <= 2 && parsed.g.every((item) => item === null || (typeof item === "string" && item.length <= 300)));
    return ["f", "c", "t", "l"].includes(parsed.p) && isPlace(parsed.i) && (parsed.m === undefined || isPlace(parsed.m)) && isGroups ? parsed : null;
  } catch {
    return null;
  }
}

function shownPart(design: ReportDesign, show: Show): { title: string; set: DesignSet; measure: DesignMeasure | null; groups: DesignGroup[] } | null {
  const block = show.p === "f" ? design.figures?.[show.i] : show.p === "c" ? design.charts?.[show.i] : show.p === "t" ? design.tables?.[show.i] : design.lists?.[show.i];
  const set = block && design.sets.find((item) => item.key === block.set);
  if (!block || !set) return null;
  const groups = "groupBy" in block && block.groupBy ? [block.groupBy].flat() : [];
  if ((show.g?.length ?? 0) !== groups.length) return null;
  const measure = show.p === "f" ? block as DesignMeasure : show.m === undefined || !("measures" in block) ? null : block.measures[show.m] ?? null;
  if (show.m !== undefined && !measure) return null;
  return { title: "title" in block ? block.title : (block as { label: string }).label, set, measure, groups };
}

// --- Running ---

async function withContext<T>(user: User, design: ReportDesign, filters: ReportFilters, work: (context: Context) => Promise<T>): Promise<T> {
  const kinds = [...new Set(design.sets.map((set) => set.records))];
  const [timeZone, catalogs] = await Promise.all([getTenantTimeZone(user.tenantId), Promise.all(kinds.map(async (kind) => [kind, await fieldCatalog(user.tenantId, kind)] as const))]);
  let team: Promise<string[]> | null = null, sources: Promise<Map<string, string>> | null = null;
  const names = nameLists(user);
  return work({
    user, filters, names, timeZone, now: new Date(), until: Date.now() + WHOLE_REPORT_MS, catalogs: new Map(catalogs),
    team: () => (team ??= resolveTeamUserIds(user.tenantId, user.id)),
    sources: () => (sources ??= leadSourceSpellings(user as any)),
  });
}

type GroupRow = { groups: Array<string | null>; labels: unknown[]; values: Array<number | null> };

async function grouped(context: Context, set: DesignSet, groups: DesignGroup[], measures: DesignMeasure[]): Promise<{ rows: GroupRow[]; totals: Array<number | null>; cut: boolean }> {
  const build = async (by: DesignGroup[]) => {
    const query = new RecordQuery(context, set);
    const keys = by.map((group) => query.group(group));
    const columns: string[] = [];
    for (const measure of measures) columns.push(await query.measure(measure));
    const where = whereSql(await query.setConditions());
    const select = [...keys.map((key, index) => `${key} as g${index}`), ...columns.map((column, index) => `${column} as m${index}`)].join(", ");
    const places = keys.map((_, index) => index + 1);
    return query.run<Record<string, any>>(`select ${select} from report_rows${where}${keys.length ? ` group by ${places.join(", ")} order by count(*) desc, ${places.join(", ")} limit ${MAX_GROUPS + 1}` : ""}`);
  };
  const found = await build(groups);
  const [whole] = groups.length ? await build([]) : [];
  const fields = groups.map((group) => context.catalogs.get(set.records)!.fields.get(group.field)!);
  const numbers = (row: Record<string, any> | undefined) => measures.map((_, index) => (row?.[`m${index}`] === null || row?.[`m${index}`] === undefined ? null : Number(row[`m${index}`])));
  const rows: GroupRow[] = [];
  for (const row of found.slice(0, MAX_GROUPS)) {
    const keys = groups.map((_, index) => (row[`g${index}`] ?? null) as string | null);
    rows.push({ groups: keys, labels: await Promise.all(fields.map((field, index) => groupLabel(context, field, keys[index]))), values: numbers(row) });
  }
  return { rows, totals: numbers(whole), cut: found.length > MAX_GROUPS };
}

/** Stages in the pipeline's order, dates in time, fixed choices as they are listed; null for anything else. */
async function naturalOrder(context: Context, field: Field): Promise<((value: string | null) => number | string) | null> {
  if (field.type === "date") return (value) => value ?? "9999";
  if (field.names === "stage" || field.names === "casePriority" || field.names === "caseStatus" || field.names === "leadStatus" || field.names === "applicationStage" || field.names === "intake") {
    const list = await context.names(field.names);
    return (value) => (value === null ? Number.MAX_SAFE_INTEGER : list.order(value));
  }
  if (field.codes) return (value) => { const place = field.codes!.indexOf(value ?? ""); return place < 0 ? field.codes!.length : place; };
  return null;
}
const ascending = (a: number | string, b: number | string) => (a < b ? -1 : a > b ? 1 : 0);

async function sorted(context: Context, set: DesignSet, groups: DesignGroup[], measures: DesignMeasure[], rows: GroupRow[], sort: DesignSort | undefined): Promise<GroupRow[]> {
  const field = context.catalogs.get(set.records)!.fields.get(groups[0].field)!;
  const natural = await naturalOrder(context, field);
  const place = sort && sort.by !== "group" ? measures.findIndex((measure) => measure.label === sort.by) : -1;
  const turn = sort?.direction === "asc" ? 1 : -1;
  if (place >= 0 || (!sort && !natural)) {
    const index = Math.max(place, 0);
    return [...rows].sort((a, b) => Number(a.values[index] === null) - Number(b.values[index] === null) || (Number(a.values[index]) - Number(b.values[index])) * (sort ? turn : -1));
  }
  // By the group itself: in its own order, or by name.
  const direction = sort ? turn : 1;
  return [...rows].sort((a, b) => (natural ? ascending(natural(a.groups[0]), natural(b.groups[0])) : String(a.labels[0]).localeCompare(String(b.labels[0]), "en-IN", { numeric: true })) * direction);
}

/** The days, weeks or months between the first and the last without any record, so a line doesn't skip them. */
function withEmptyDates(rows: GroupRow[], by: DesignGroup["by"], measures: DesignMeasure[]): GroupRow[] {
  const dated = rows.filter((row) => row.groups[0]);
  if (dated.length < 2) return dated;
  const have = new Map(dated.map((row) => [row.groups[0]!, row]));
  const result: GroupRow[] = [];
  const at = new Date(`${dated[0].groups[0]}T00:00:00Z`);
  const last = dated[dated.length - 1].groups[0]!;
  // A year typed wrongly (12026) is still a record; there is just no line of days to draw up to it.
  if (Number.isNaN(at.getTime()) || !/^\d{4}-\d{2}-\d{2}$/.test(last)) return dated;
  for (let step = 0; step < 1_000; step += 1) {
    const day = at.toISOString().slice(0, 10);
    if (day > last) return result;
    result.push(have.get(day) ?? { groups: [day], labels: [day], values: measures.map((measure) => (measure.of === "count" || measure.of === "sum" ? 0 : null)) });
    if (by === "month") at.setUTCMonth(at.getUTCMonth() + 1);
    else at.setUTCDate(at.getUTCDate() + (by === "week" ? 7 : 1));
  }
  return dated;
}

type Listed = { columns: ReportColumn[]; rows: DesignedResult["tables"][number]["rows"]; total: number; ids: string[]; hidden: string[] };

/** The records themselves, one page of them. */
async function listed(context: Context, set: DesignSet, keys: string[], options: { sort?: DesignSort; limit: number; offset?: number; measure?: DesignMeasure | null; groups?: DesignGroup[]; values?: Array<string | null> }): Promise<Listed> {
  const query = new RecordQuery(context, set);
  const fields = keys.map((key) => query.field(key));
  const open = fields.filter((field) => !closedReason(context.user, field));
  const columns = open.map((field) => query.column(field, "show"));
  const where = await query.setConditions();
  where.push(...await query.conditions(options.measure?.where));
  for (const [index, group] of (options.groups ?? []).entries()) {
    const key = query.group(group);
    query.values.push(options.values?.[index] ?? null);
    where.push(`${key} is not distinct from $${query.values.length}::text`);
  }
  // A hidden field gives no order either.
  const by = options.sort ? query.field(options.sort.by) : null;
  const order = by && !closedReason(context.user, by) ? `${query.column(by, "compare")} ${options.sort!.direction === "asc" ? "asc" : "desc"} nulls last, ` : "";
  const created = query.column(context.catalogs.get(set.records)!.fields.get("createdAt")!, "compare");
  const linked = (join: Join) => (open.some((field) => field.join === join) ? `, open_${join}_id` : "");
  const found = await query.run<Record<string, any>>(
    `select id, lead_id, opportunity_id${linked("lead")}${linked("opportunity")}${columns.map((column, index) => `, ${column} as v${index}`).join("")}, count(*) over () as total from report_rows${whereSql(where)} order by ${order}${created} desc nulls last, id limit ${options.limit} offset ${options.offset ?? 0}`);
  const rows: Listed["rows"] = [];
  // A lead they can't open is named only where they have an opportunity of it, and never linked.
  const names = open.some((field) => field.type === "lead") ? await contactLeadNames(context.user, found.filter((row) => row.lead_id && !row.open_lead_id).map((row) => row.lead_id)) : new Map<string, string>();
  for (const row of found) {
    const cells: Record<string, unknown> = {};
    for (const [index, field] of open.entries()) {
      const closed = field.type === "lead" ? row.lead_id && !row.open_lead_id && (names.get(row.lead_id) ?? CLOSED_LEAD) : field.type === "opportunity" ? row.opportunity_id && !row.open_opportunity_id && CLOSED_OPPORTUNITY : null;
      cells[`v${index}`] = closed || await shownValue(context, field, row[`v${index}`]);
    }
    const id = encodeURIComponent(row.id);
    const href = set.records === "lead" ? `/dashboard/leads/${id}` : set.records === "opportunity" ? `/dashboard/opportunities/${id}` : set.records === "task" ? `/dashboard/tasks?taskId=${id}` : set.records === "case" ? `/dashboard/cases/${id}` : set.records === "application" ? `/dashboard/applications/${id}`
      : row.open_lead_id ? `/dashboard/leads/${encodeURIComponent(row.open_lead_id)}` : row.open_opportunity_id ? `/dashboard/opportunities/${encodeURIComponent(row.open_opportunity_id)}` : undefined;
    rows.push({ id: row.id, cells, ...(href ? { href, name: set.records === "activity" ? "the record" : `the ${RECORD[set.records].one}` } : {}) });
  }
  return {
    columns: open.map((field, index) => ({ key: `v${index}`, label: field.label, type: valueType(field) })),
    rows, ids: found.map((row) => row.id), total: Number(found[0]?.total ?? 0), hidden: fields.filter((field) => !open.includes(field)).map((field) => field.label),
  };
}

// --- In words ---

const OPERATOR_WORDS: Record<string, string> = {
  is: "is", is_not: "isn't", contains: "contains", is_empty: "is empty", is_not_empty: "is filled in", more_than: "is more than", less_than: "is less than", at_least: "is at least", at_most: "is at most", before: "is before", after: "is after", on: "is on", in_period: "is in",
};
async function conditionWords(context: Context, records: DesignRecords, { field: key, operator, value }: DesignCondition): Promise<string> {
  const field = context.catalogs.get(records)!.fields.get(key)!;
  const label = `"${field.label}"`;
  if (operator === "in_last_days") return `${label} is in the last ${value} days`;
  if (operator === "not_in_last_days") return `${label} isn't in the last ${value} days`;
  if (operator === "older_than_days") return `${label} is more than ${value} days ago`;
  if (operator === "in_next_days") return `${label} is in the next ${value} days`;
  if (value === undefined) return `${label} ${OPERATOR_WORDS[operator]}`;
  const shown = await Promise.all([value].flat().map(async (item) => {
    if (item === "@me") return "the person looking";
    if (item === "@myteam") return "the team of the person looking";
    if (typeof item === "string" && Object.hasOwn(RELATIVE_DATE_LABELS, item)) return RELATIVE_DATE_LABELS[item].toLowerCase();
    if (field.type === "date") return formatWorkspaceDate(String(item));
    return String(await groupLabel(context, field, String(item)));
  }));
  return `${label} ${OPERATOR_WORDS[operator]} ${shown.join(" or ")}`;
}
async function setWords(context: Context, set: DesignSet): Promise<string> {
  const parts: string[] = [];
  for (const item of set.conditions ?? []) parts.push("anyOf" in item ? `(${(await Promise.all(item.anyOf.map((part) => conditionWords(context, set.records, part)))).join(", or ")})` : await conditionWords(context, set.records, item));
  const dates = set.date ? `the dates above go by "${context.catalogs.get(set.records)!.fields.get(set.date)?.label ?? "a deleted field"}"` : "as things are now, whatever the dates above";
  return `${DESIGN_RECORD_LABEL[set.records]}${parts.length ? ` where ${parts.join(", and ")}` : ""}; ${dates}.`;
}

// --- The report ---

export type RunResult = DesignedResult & { sets: Array<{ label: string; text: string }> };

/** The whole report for this person. `everyRow`: lists as long as a file holds. */
export async function runDesign(user: User, design: ReportDesign, filters: ReportFilters, options: { everyRow?: boolean } = {}): Promise<RunResult> {
  return withContext(user, design, filters, async (context) => {
    const notes: string[] = [];
    const setOf = (key: string) => design.sets.find((set) => set.key === key)!;
    const fieldOf = (set: DesignSet, key: string) => context.catalogs.get(set.records)!.fields.get(key) ?? null;
    const typeOf = (set: DesignSet, measure: DesignMeasure) => measureType(measure, measure.field ? fieldOf(set, measure.field) : null);
    const leftOut = (title: string, reason: string) => notes.push(`"${title}" is left out: ${reason}.`);
    // `column` leaves them out of totals and conditions; a smaller total has to say so.
    if (isFieldHidden(user, "leads", "phone")) {
      const measured = [...(design.figures ?? []).map((item) => [item.set, item] as const), ...[...(design.charts ?? []), ...(design.tables ?? [])].flatMap((block) => block.measures.map((item) => [block.set, item] as const))];
      const numbers = measured.flatMap(([key, item]) => { const field = item.field ? fieldOf(setOf(key), item.field) : null; return field?.typed && field.type === "number" ? [field.label] : []; });
      for (const label of new Set(numbers)) notes.push(`Values of ten digits or more in "${label}" are not counted: they may be phone numbers, which are hidden from you.`);
    }
    const result: RunResult = { figures: [], charts: [], tables: [], notes, sets: [], method: "Counted from the records you can open.", generatedAt: context.now.toISOString() };

    // Figures of one set are read together.
    const figures = (design.figures ?? []).map((item, index) => ({ item, index, set: setOf(item.set) }));
    const values = new Map<number, number | null>();
    for (const set of design.sets) {
      const own = figures.filter((entry) => entry.set === set && !measureClosed(context, set, [entry.item]));
      if (!own.length) continue;
      const { rows } = await grouped(context, set, [], own.map((entry) => entry.item));
      own.forEach((entry, place) => values.set(entry.index, rows[0]?.values[place] ?? null));
    }
    for (const { item, index, set } of figures) {
      const closed = measureClosed(context, set, [item]);
      if (closed) leftOut(item.label, closed);
      else result.figures.push({ label: item.label, value: values.get(index) ?? null, type: typeOf(set, item), ...(item.hint ? { hint: item.hint } : {}), show: showOf({ p: "f", i: index }) });
    }

    const tableOf = async (title: string, key: string, set: DesignSet, groups: DesignGroup[], measures: DesignMeasure[], found: { totals: Array<number | null>; cut: boolean }, rows: GroupRow[], limit: number, part: "c" | "t", index: number) => {
      const fields = groups.map((group) => fieldOf(set, group.field)!);
      const single = measures.length === 1 ? { m: 0 } : {};
      result.tables.push({
        key, title,
        columns: [...fields.map((field, place) => ({ key: `g${place}`, label: field.label, type: field.type === "date" ? "date" as const : "text" as const })), ...measures.map((measure, place) => ({ key: `m${place}`, label: measure.label, type: typeOf(set, measure) }))],
        rows: rows.slice(0, limit).map((row, place) => ({
          id: `${key}-${place}`, show: showOf({ p: part, i: index, ...single, g: row.groups }),
          cells: Object.fromEntries([...row.labels.map((label, at) => [`g${at}`, label]), ...row.values.map((value, at) => [`m${at}`, value])]),
        })),
        ...(rows.length > 1 ? { totals: Object.fromEntries(found.totals.map((value, place) => [`m${place}`, value])) } : {}),
      });
      if (rows.length > limit || found.cut) notes.push(`"${title}" shows ${limit < rows.length ? limit : rows.length} of ${found.cut ? `more than ${MAX_GROUPS}` : rows.length} rows; its total counts them all.`);
    };

    for (const [index, chart] of (design.charts ?? []).entries()) {
      const set = setOf(chart.set);
      const groups = chart.groupBy ? [chart.groupBy] : [];
      const closed = measureClosed(context, set, chart.measures, groups);
      if (closed) { leftOut(chart.title, closed); continue; }
      const found = await grouped(context, set, groups, chart.measures);
      const type = typeOf(set, chart.measures[0]);
      if (!chart.groupBy) {
        const steps = chart.measures.map((measure, place) => ({ label: measure.label, value: found.rows[0]?.values[place] ?? 0, show: showOf({ p: "c", i: index, m: place }) }));
        result.charts.push({ title: chart.title, kind: "funnel", type, labelType: "text", series: [{ key: "m0", label: chart.title }], rows: steps.map((step) => ({ label: step.label, show: step.show, values: { m0: step.value } })) });
        result.tables.push({ key: `chart${index}`, title: `${chart.title}: figures`, columns: [{ key: "g0", label: "Step", type: "text" }, { key: "m0", label: "Records", type }], rows: steps.map((step, place) => ({ id: `chart${index}-${place}`, cells: { g0: step.label, m0: step.value }, show: step.show })) });
        continue;
      }
      let rows = await sorted(context, set, groups, chart.measures, found.rows, undefined);
      if (chart.kind === "line") {
        const without = rows.filter((row) => !row.groups[0]).length;
        if (without) notes.push(`"${chart.title}" leaves out records without a date.`);
        rows = withEmptyDates(rows, chart.groupBy.by, chart.measures);
      }
      const single = chart.measures.length === 1 ? { m: 0 } : {};
      result.charts.push({
        title: chart.title, kind: chart.kind, type, labelType: fieldOf(set, chart.groupBy.field)!.type === "date" ? "date" : "text",
        series: chart.measures.map((measure, place) => ({ key: `m${place}`, label: measure.label })),
        rows: rows.map((row) => ({ label: row.labels[0], show: showOf({ p: "c", i: index, ...single, g: row.groups }), values: Object.fromEntries(row.values.map((value, place) => [`m${place}`, value])) })),
      });
      // Every chart's figures can be read as a table too, unless the design has that table already.
      const covered = (design.tables ?? []).some((table) => table.set === chart.set && table.groupBy.length === 1 && table.groupBy[0].field === chart.groupBy!.field && table.groupBy[0].by === chart.groupBy!.by && chart.measures.every((measure) => table.measures.some((other) => other.label === measure.label)));
      if (!covered) await tableOf(`${chart.title}: figures`, `chart${index}`, set, groups, chart.measures, found, rows, MAX_GROUPS, "c", index);
    }

    for (const [index, table] of (design.tables ?? []).entries()) {
      const set = setOf(table.set);
      const closed = measureClosed(context, set, table.measures, table.groupBy);
      if (closed) { leftOut(table.title, closed); continue; }
      const found = await grouped(context, set, table.groupBy, table.measures);
      const rows = await sorted(context, set, table.groupBy, table.measures, found.rows, table.sort);
      await tableOf(table.title, `table${index}`, set, table.groupBy, table.measures, found, rows, options.everyRow ? MAX_GROUPS : table.limit ?? TABLE_ROWS, "t", index);
    }

    for (const [index, list] of (design.lists ?? []).entries()) {
      const set = setOf(list.set);
      const closed = closedFor(context, set, [], []) ?? (list.columns.every((key) => { const field = fieldOf(set, key); return !field || closedReason(user, field); }) ? "all its columns are hidden from you" : null)
        ?? ([...list.columns, ...(list.sort ? [list.sort.by] : [])].some((key) => !fieldOf(set, key)) ? "it uses a field that is no longer in this workspace" : null);
      if (closed) { leftOut(list.title, closed); continue; }
      const limit = options.everyRow ? RECORDS_IN_FILE : list.limit ?? LIST_ROWS;
      const found = await listed(context, set, list.columns, { sort: list.sort, limit });
      const more = found.total > found.rows.length;
      result.tables.push({ key: `list${index}`, title: more ? `${list.title} (${found.rows.length} of ${found.total.toLocaleString("en-IN")})` : list.title, columns: found.columns, rows: found.rows, emptyText: "None now", ...(more ? { showAll: showOf({ p: "l", i: index }) } : {}) });
      if (found.hidden.length) notes.push(`"${list.title}" is shown without ${found.hidden.join(", ")}, hidden from you.`);
      if (more && options.everyRow) notes.push(`"${list.title}" has the first ${RECORDS_IN_FILE.toLocaleString("en-IN")} of ${found.total.toLocaleString("en-IN")} records.`);
    }
    for (const set of design.sets) if (!closedFor(context, set, [], [])) result.sets.push({ label: set.label, text: await setWords(context, set) });
    return result;
  });
}

export type DesignedRecords = { title: string; records: DesignRecords; columns: ReportColumn[]; rows: Listed["rows"]; total: number; page: number; limit: number; words: string };

/** The records behind a figure, bar or row; null when the report no longer has that part. */
export async function runDesignRecords(user: User, design: ReportDesign, filters: ReportFilters, show: Show, page: number, limit = RECORDS_PER_PAGE): Promise<DesignedRecords | { closed: string } | null> {
  const part = shownPart(design, show);
  if (!part) return null;
  return withContext(user, design, filters, async (context) => {
    const { set, measure, groups, title } = part;
    const closed = closedFor(context, set, [...groups.map((group) => group.field), ...(measure?.field ? [measure.field] : [])], conditionFields(measure?.where));
    if (closed) return { closed };
    const catalog = context.catalogs.get(set.records)!;
    // The usual columns, then what these records were chosen by, so it is plain why they are here.
    const list = show.p === "l" ? design.lists![show.i] : null;
    const chosenBy = [...conditionFields(set.conditions), ...conditionFields(measure?.where), ...(measure?.field ? [measure.field] : []), ...groups.map((group) => group.field)];
    const keys = list?.columns ?? [...new Set([...DRILL_COLUMNS[set.records], ...chosenBy])].filter((key) => catalog.fields.get(key)?.uses.includes("column") && !(key === "stageCategory" || key === "statusCategory" || key === "isOpen")).slice(0, 9);
    const found = await listed(context, set, keys, { sort: list?.sort, limit, offset: (page - 1) * limit, measure, groups, values: show.g });
    const labels = await Promise.all(groups.map((group, index) => groupLabel(context, catalog.fields.get(group.field)!, show.g?.[index] ?? null)));
    const named = labels.map((label, index) => (catalog.fields.get(groups[index].field)!.type === "date" && show.g?.[index] ? formatWorkspaceDate(String(label)) : String(label)));
    return { title: [title, ...named].join(": "), records: set.records, columns: found.columns, rows: found.rows, total: found.total, page, limit, words: await setWords(context, set) };
  });
}
