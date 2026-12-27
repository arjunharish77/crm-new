import { DESIGN_RECORD_LABEL, type DesignCondition, type DesignConditions, type DesignGroup, type DesignMeasure, type DesignOperator, type DesignRecords, type DesignSort, type ReportDesign } from "@/lib/designed-report";
import { RELATIVE_DATE_LABELS } from "@/lib/query-filters";
import { datasetName, datasetStatus } from "@/lib/report-datasets";
import { closedReason, fieldCatalog, teamConditionClosed, type Field, type FieldCatalog, type FieldType } from "@/lib/server/designed-reports/fields";
import { DesignProblemError } from "@/lib/server/designed-reports/problem";
import { nameLists, resolveOption, type NameLists } from "@/lib/server/designed-reports/names";

// Checks a design before it is saved or tried: every field, choice and condition must mean something in this
// workspace, and to the person saving it. What can't be worked out is said, all of it at once and with its
// place in the design, so the AI app can correct it; nothing is left out in silence.

const EMPTY: DesignOperator[] = ["is_empty", "is_not_empty"];
const CHOICE: DesignOperator[] = ["is", "is_not", ...EMPTY];
const AMOUNT: DesignOperator[] = ["is", "is_not", "more_than", "less_than", "at_least", "at_most", ...EMPTY];
const DATE: DesignOperator[] = ["before", "after", "on", "in_period", "in_last_days", "not_in_last_days", "older_than_days", "in_next_days", ...EMPTY];
export const OPERATORS: Partial<Record<FieldType, DesignOperator[]>> = {
  text: ["contains", ...CHOICE], choice: CHOICE, person: CHOICE, team: CHOICE, number: AMOUNT, money: AMOUNT, days: AMOUNT, minutes: AMOUNT, date: DATE, yesno: ["is", ...EMPTY],
};
const DAY_COUNTS = new Set<DesignOperator>(["in_last_days", "not_in_last_days", "older_than_days", "in_next_days"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const isDay = (value: unknown) => typeof value === "string" && DAY.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().startsWith(value);

export const choicesOf = (options: unknown) => (Array.isArray(options) ? options : [])
  .map((option) => (option && typeof option === "object" ? (option as any).value ?? (option as any).label : option)).filter((option) => typeof option === "string" || typeof option === "number").map(String);

type Checker = { user: any; names: NameLists; catalogs: Map<DesignRecords, FieldCatalog>; problems: string[] };

function fieldOf(check: Checker, records: DesignRecords, key: string, use: Field["uses"][number], at: string): Field | null {
  const catalog = check.catalogs.get(records)!;
  const field = catalog.fields.get(key);
  const say = (text: string) => { check.problems.push(`${at}: ${text}`); return null; };
  if (!field) {
    const custom = catalog.custom.get(key);
    return say(custom ? `"${custom.label}" holds several choices at once, which a saved report can't use yet` : `${DESIGN_RECORD_LABEL[records].toLowerCase()} have no field "${key}". describe_report_fields lists them`);
  }
  const closed = closedReason(check.user, field);
  if (closed) return say(closed);
  if (!field.uses.includes(use)) {
    const why = { filter: "can't be used in a condition", group: "can't be grouped by", measure: "isn't a number that can be added up", column: "can't be shown in a list" }[use];
    return say(`"${field.label}" ${why}`);
  }
  return field;
}

async function condition(check: Checker, records: DesignRecords, input: DesignCondition, at: string): Promise<DesignCondition> {
  const field = fieldOf(check, records, input.field, "filter", at);
  if (!field) return input;
  const say = (text: string) => { check.problems.push(`${at}: ${text}`); return input; };
  const { operator } = input;
  const allowed = OPERATORS[field.type] ?? [];
  if (!allowed.includes(operator)) return say(`"${field.label}" can't be compared with ${operator}. It takes ${allowed.join(", ")}`);
  const team = teamConditionClosed(check.user, field);
  if (team) return say(team);
  if (EMPTY.includes(operator)) return input.value === undefined ? input : { field: input.field, operator };
  if (input.value === undefined) return say(`${operator} needs a value`);
  const several = Array.isArray(input.value);
  const values = several ? input.value as Array<string | number | boolean> : [input.value as string | number | boolean];
  if (several && operator !== "is" && operator !== "is_not") return say(`${operator} takes one value`);

  if (DAY_COUNTS.has(operator)) return typeof values[0] === "number" && Number.isInteger(values[0]) && values[0] >= 0 && values[0] <= 3650 ? input : say(`${operator} takes a whole number of days, up to 3650`);
  if (operator === "in_period") return typeof values[0] === "string" && Object.hasOwn(RELATIVE_DATE_LABELS, values[0]) ? input : say(`in_period takes one of ${Object.keys(RELATIVE_DATE_LABELS).join(", ")}`);
  if (field.type === "date") return isDay(values[0]) || Object.hasOwn(RELATIVE_DATE_LABELS, String(values[0])) ? input : say(`${operator} takes a date such as 2026-12-31`);
  if (field.type === "yesno") return !several && typeof values[0] === "boolean" ? input : say("takes true or false");
  if (AMOUNT === allowed) return values.every((value) => typeof value === "number" && Number.isFinite(value)) ? input : say(`"${field.label}" is compared with a number`);
  if (operator === "contains") return typeof values[0] === "string" && values[0].trim() ? input : say("contains takes the words to look for");

  const texts = values.map(String);
  const done = (next: string[]) => ({ ...input, value: several ? [...new Set(next)] : next[0] });
  if (field.names) {
    const list = await check.names(field.names);
    const found = texts.map((value) => {
      if (field.type === "person" && (value === "@me" || value === "@myteam")) return { id: value };
      return resolveOption(list, field.names!, value);
    });
    const wrong = found.flatMap((result) => ("problem" in result ? [result.problem] : []));
    if (wrong.length) return say(`"${field.label}": ${wrong.join("; ")}`);
    return done(found.map((result) => (result as { id: string }).id));
  }
  const codes = field.codes ?? choicesOf(check.catalogs.get(records)!.custom.get(field.key)?.options);
  if (!codes.length) return done(texts);
  const matched = texts.map((value) => codes.find((code) => code.toLowerCase() === value.trim().toLowerCase()) ?? null);
  const missing = texts.filter((_, index) => matched[index] === null);
  return missing.length ? say(`"${field.label}" is never ${missing.map((value) => `"${value}"`).join(" or ")}. It can be: ${codes.slice(0, 40).join(", ")}`) : done(matched as string[]);
}

async function conditions(check: Checker, records: DesignRecords, list: DesignConditions | undefined, at: string): Promise<DesignConditions | undefined> {
  if (!list?.length) return undefined;
  const result: DesignConditions = [];
  for (const [index, item] of list.entries()) {
    const place = `${at}[${index}]`;
    if ("anyOf" in item) {
      const anyOf: DesignCondition[] = [];
      for (const [inner, part] of item.anyOf.entries()) anyOf.push(await condition(check, records, part, `${place}.anyOf[${inner}]`));
      result.push({ anyOf });
    } else result.push(await condition(check, records, item, place));
  }
  return result;
}

/** What kind of figure a measure gives; measures of one chart must agree. */
export function measureType(measure: DesignMeasure, field: Field | null) {
  if (measure.of === "count") return "count" as const;
  if (measure.of === "share") return "rate" as const;
  return field?.type === "money" ? "money" as const : field?.type === "days" ? "days" as const : field?.type === "minutes" ? "minutes" as const : "decimal" as const;
}

async function measure<T extends DesignMeasure>(check: Checker, records: DesignRecords, input: T, at: string): Promise<{ measure: T; type: ReturnType<typeof measureType> }> {
  const needsField = input.of !== "count" && input.of !== "share";
  let field: Field | null = null;
  if (needsField && !input.field) check.problems.push(`${at}: ${input.of} needs a number field`);
  else if (needsField) field = fieldOf(check, records, input.field!, "measure", at);
  else if (input.field) check.problems.push(`${at}: ${input.of} takes no field`);
  if (input.of === "share" && !input.where?.length) check.problems.push(`${at}: share needs \`where\`, the part to measure`);
  const where = await conditions(check, records, input.where, `${at}.where`);
  return { measure: { ...input, ...(where ? { where } : { where: undefined }) }, type: measureType(input, field) };
}

function group(check: Checker, records: DesignRecords, input: DesignGroup, at: string) {
  const field = fieldOf(check, records, input.field, "group", at);
  if (field?.type === "date" && !input.by) check.problems.push(`${at}: "${field.label}" is a date; say \`by\` day, week or month`);
  if (field && field.type !== "date" && input.by) check.problems.push(`${at}: \`by\` is only for dates`);
  return field;
}

const repeated = (values: string[]) => values.find((value, index) => values.findIndex((other) => other.toLowerCase() === value.toLowerCase()) !== index);
const SORTABLE: FieldType[] = ["text", "number", "money", "days", "minutes", "date"];

const MOST_CONDITIONS = 200;
const MOST_VALUES = 1_000;
/** Every condition of the design, the ones inside a measure and an anyOf included. */
const allConditions = (design: ReportDesign): DesignCondition[] => {
  const measures: DesignMeasure[] = [...(design.figures ?? []), ...(design.charts ?? []).flatMap((chart) => chart.measures), ...(design.tables ?? []).flatMap((table) => table.measures)];
  return [...design.sets.map((set) => set.conditions), ...measures.map((item) => item.where)].flatMap((list) => list ?? []).flatMap((item) => ("anyOf" in item ? item.anyOf : [item]));
};

/** The design with names turned into ids, or a DesignProblemError with everything that is wrong. */
export async function checkDesign(user: any, input: ReportDesign): Promise<ReportDesign> {
  const problems: string[] = [];
  const kinds = [...new Set(input.sets.map((set) => set.records))];
  for (const kind of kinds) if (datasetStatus(user, kind) !== "open") problems.push(`this account can't open ${datasetName(kind)}`);
  if (problems.length) throw new DesignProblemError(problems);
  const tests = allConditions(input);
  if (tests.length > MOST_CONDITIONS || tests.reduce((sum, item) => sum + (Array.isArray(item.value) ? item.value.length : 1), 0) > MOST_VALUES) {
    throw new DesignProblemError([`the report has too many conditions: up to ${MOST_CONDITIONS}, with ${MOST_VALUES.toLocaleString("en-IN")} values in all. Make two reports of it`]);
  }
  const check: Checker = { user, names: nameLists(user), problems, catalogs: new Map(await Promise.all(kinds.map(async (kind) => [kind, await fieldCatalog(user.tenantId, kind)] as const))) };
  const twice = repeated(input.sets.map((set) => set.key));
  if (twice) problems.push(`sets: the key "${twice}" is used twice`);
  const setOf = (key: string, at: string) => {
    const set = input.sets.find((item) => item.key === key);
    if (!set) problems.push(`${at}: there is no set "${key}"`);
    return set;
  };
  const blocks = [...(input.figures ?? []), ...(input.charts ?? []), ...(input.tables ?? []), ...(input.lists ?? [])];
  if (!blocks.length) problems.push("the report shows nothing: give it figures, charts, tables or lists");
  const sameTitle = repeated([...(input.charts ?? []), ...(input.tables ?? []), ...(input.lists ?? [])].map((block) => block.title));
  if (sameTitle) problems.push(`two parts are called "${sameTitle}"; give each its own title`);
  for (const set of input.sets) if (!blocks.some((block) => block.set === set.key)) problems.push(`sets: nothing uses "${set.key}"`);

  const sets: ReportDesign["sets"] = [];
  for (const [index, set] of input.sets.entries()) {
    const at = `sets[${index}]`;
    if (set.date) {
      const field = fieldOf(check, set.records, set.date, "filter", `${at}.date`);
      if (field && field.type !== "date") problems.push(`${at}.date: "${field.label}" isn't a date`);
    }
    sets.push({ ...set, conditions: await conditions(check, set.records, set.conditions, `${at}.conditions`) });
  }

  const figures: NonNullable<ReportDesign["figures"]> = [];
  for (const [index, item] of (input.figures ?? []).entries()) {
    const set = setOf(item.set, `figures[${index}]`);
    figures.push(set ? (await measure(check, set.records, item, `figures[${index}]`)).measure : item);
  }
  const charts: NonNullable<ReportDesign["charts"]> = [];
  for (const [index, chart] of (input.charts ?? []).entries()) {
    const at = `charts[${index}]`;
    const set = setOf(chart.set, at);
    if (!set) continue;
    const grouped = chart.groupBy ? group(check, set.records, chart.groupBy, `${at}.groupBy`) : null;
    const measured = [];
    for (const [place, item] of chart.measures.entries()) measured.push(await measure(check, set.records, item, `${at}.measures[${place}]`));
    if (new Set(measured.map((item) => item.type)).size > 1) problems.push(`${at}: its measures are different kinds of figure (a count and an amount, say); use one chart for each`);
    if (chart.kind !== "funnel" && !chart.groupBy) problems.push(`${at}: a ${chart.kind} chart needs groupBy`);
    if (chart.kind === "line" && grouped && grouped.type !== "date") problems.push(`${at}: a line chart is grouped by a date`);
    if (chart.kind === "funnel" && chart.groupBy && chart.measures.length > 1) problems.push(`${at}: a funnel with groupBy takes one measure`);
    if (chart.kind === "funnel" && !chart.groupBy && chart.measures.length < 2) problems.push(`${at}: a funnel needs at least two steps`);
    if (chart.groupBy && chart.measures.length > 4) problems.push(`${at}: a chart shows at most 4 measures`);
    const same = repeated(chart.measures.map((item) => item.label));
    if (same) problems.push(`${at}: two measures are called "${same}"`);
    charts.push({ ...chart, measures: measured.map((item) => item.measure) });
  }
  const tables: NonNullable<ReportDesign["tables"]> = [];
  for (const [index, table] of (input.tables ?? []).entries()) {
    const at = `tables[${index}]`;
    const set = setOf(table.set, at);
    if (!set) continue;
    for (const [place, item] of table.groupBy.entries()) group(check, set.records, item, `${at}.groupBy[${place}]`);
    if (table.groupBy.length === 2 && table.groupBy[0].field === table.groupBy[1].field) problems.push(`${at}: it is grouped by the same field twice`);
    const measured = [];
    for (const [place, item] of table.measures.entries()) measured.push((await measure(check, set.records, item, `${at}.measures[${place}]`)).measure);
    const same = repeated(table.measures.map((item) => item.label));
    if (same) problems.push(`${at}: two measures are called "${same}"`);
    if (table.sort && table.sort.by !== "group" && !table.measures.some((item) => item.label === table.sort!.by)) problems.push(`${at}.sort: there is no measure "${table.sort.by}"`);
    tables.push({ ...table, measures: measured });
  }
  for (const [index, list] of (input.lists ?? []).entries()) {
    const at = `lists[${index}]`;
    const set = setOf(list.set, at);
    if (!set) continue;
    list.columns.forEach((key, place) => fieldOf(check, set.records, key, "column", `${at}.columns[${place}]`));
    const same = repeated(list.columns);
    if (same) problems.push(`${at}: the column "${same}" is there twice`);
    const by = list.sort ? fieldOf(check, set.records, list.sort.by, "column", `${at}.sort`) : null;
    if (by && !SORTABLE.includes(by.type)) problems.push(`${at}.sort: a list can be sorted by a name, a number or a date, not by "${by.label}"`);
  }
  if (problems.length) throw new DesignProblemError(problems.slice(0, 30));
  // Kept in this shape and nothing else: what is saved is only what was checked.
  return JSON.parse(JSON.stringify({ version: 1, period: input.period, sets, ...(figures.length ? { figures } : {}), ...(charts.length ? { charts } : {}), ...(tables.length ? { tables } : {}), ...(input.lists?.length ? { lists: input.lists } : {}) })) as ReportDesign;
}

export type { DesignSort };
