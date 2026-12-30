import type { DesignConditions, DesignRecords } from "@/lib/designed-report";

// Targets for people and teams (owner, 27 Dec 2026; docs/crm/modules/reports-analytics.md). What the screens
// and the server share: what a target can count, its weeks and months, and which number applies to whom.

export const TARGET_PERIODS = ["WEEK", "MONTH"] as const;
export type TargetPeriodType = (typeof TARGET_PERIODS)[number];
/** Whose the result is when a record changed hands: whoever owned it then, or whoever owns it now. */
export type TargetCredit = "THEN" | "NOW";
export type TargetUnit = "count" | "money" | "minutes" | "number";

/** What can be narrowed for a ready-made figure. */
export type TargetChoice = "statuses" | "stages" | "opportunityType" | "outcomes";
export type TargetMetricInfo = {
  key: string;
  label: string;
  group: "Leads" | "Opportunities" | "Calls" | "Follow-up" | "Applications";
  unit: TargetUnit;
  /** The records behind the number. */
  records: "lead" | "opportunity" | "application" | "call" | "disposition" | "task";
  /** The record has an owner who can change, so "credit" is asked. Otherwise it is whoever did the work. */
  owned: boolean;
  choice?: TargetChoice;
  /** Counts what happened to a record, which is noted only since this release. */
  fromHistory?: boolean;
  help: string;
};

const metric = <const T extends TargetMetricInfo>(info: T) => info;
export const TARGET_METRICS = [
  metric({ key: "LEADS_CREATED", label: "Leads created", group: "Leads", unit: "count", records: "lead", owned: true, help: "Every new lead, however it came in" }),
  metric({ key: "LEADS_MOVED", label: "Leads moved to a status", group: "Leads", unit: "count", records: "lead", owned: true, choice: "statuses", fromHistory: true, help: "Leads that reached one of the statuses you choose" }),
  metric({ key: "LEADS_CONVERTED", label: "Leads converted", group: "Leads", unit: "count", records: "lead", owned: true, fromHistory: true, help: "Leads that reached a converted status, for as long as they stay converted" }),
  metric({ key: "OPPORTUNITIES_CREATED", label: "Opportunities created", group: "Opportunities", unit: "count", records: "opportunity", owned: true, choice: "opportunityType", help: "Every new opportunity" }),
  metric({ key: "OPPORTUNITIES_MOVED", label: "Opportunities moved to a stage", group: "Opportunities", unit: "count", records: "opportunity", owned: true, choice: "stages", fromHistory: true, help: "Opportunities that reached one of the stages you choose" }),
  metric({ key: "OPPORTUNITIES_WON", label: "Opportunities won", group: "Opportunities", unit: "count", records: "opportunity", owned: true, choice: "opportunityType", fromHistory: true, help: "Opportunities that were won, for as long as they stay won" }),
  metric({ key: "WON_VALUE", label: "Value won", group: "Opportunities", unit: "money", records: "opportunity", owned: true, choice: "opportunityType", fromHistory: true, help: "The amounts of the opportunities that were won, for as long as they stay won" }),
  metric({ key: "CALLS_MADE", label: "Calls made", group: "Calls", unit: "count", records: "call", owned: false, help: "Outgoing calls made by a person, answered or not" }),
  metric({ key: "CALLS_CONNECTED", label: "Calls connected", group: "Calls", unit: "count", records: "call", owned: false, help: "Calls made and received that were answered and had some talk time" }),
  metric({ key: "TALK_TIME", label: "Talk time", group: "Calls", unit: "minutes", records: "call", owned: false, help: "Minutes spent on connected calls, made and received" }),
  metric({ key: "DISPOSITIONS", label: "Dispositions saved", group: "Calls", unit: "count", records: "disposition", owned: false, choice: "outcomes", help: "Call results saved, all of them or the outcomes you choose" }),
  metric({ key: "TASKS_COMPLETED", label: "Tasks completed", group: "Follow-up", unit: "count", records: "task", owned: false, help: "Tasks completed in the period, credited to whoever completed them" }),
  metric({ key: "APPLICATIONS_STARTED", label: "Applications started", group: "Applications", unit: "count", records: "application", owned: true, help: "Every new application" }),
  metric({ key: "APPLICATIONS_ENROLLED", label: "Applications enrolled", group: "Applications", unit: "count", records: "application", owned: true, fromHistory: true, help: "Applications that reached an enrolled stage, for as long as they stay there" }),
] as const;
export type TargetMetricKey = (typeof TARGET_METRICS)[number]["key"];
export const targetMetric = (key: string): TargetMetricInfo | null => TARGET_METRICS.find((item) => item.key === key) ?? null;

export type ReadyDefinition = {
  kind: "READY";
  metric: TargetMetricKey;
  credit: TargetCredit;
  statuses?: string[];
  stageIds?: string[];
  opportunityTypeId?: string;
  outcomeIds?: string[];
  /** Only for "moved to": count a record only while it stays there. */
  mustStay?: boolean;
};
export type CustomDefinition = {
  kind: "CUSTOM";
  records: DesignRecords;
  /** The date that says which week or month a record belongs to. */
  date: string;
  conditions: DesignConditions;
  of: "count" | "sum";
  field?: string;
  /** Kept with the definition, as the field may be deleted later. */
  unit: TargetUnit;
  credit: TargetCredit;
};
export type TargetDefinition = ReadyDefinition | CustomDefinition;

export const targetUnit = (definition: TargetDefinition): TargetUnit =>
  definition.kind === "READY" ? targetMetric(definition.metric)?.unit ?? "count" : definition.of === "count" ? "count" : definition.unit;
/** Whether whose record it is can differ between then and now. */
export const hasOwnerHistory = (definition: TargetDefinition) =>
  definition.kind === "READY" ? Boolean(targetMetric(definition.metric)?.owned) : definition.records === "lead" || definition.records === "opportunity" || definition.records === "application";

// ---- Weeks and months, as days "2027-01-04" in the workspace's time zone ----

const day = (value: Date) => value.toISOString().slice(0, 10);
const utc = (value: string) => new Date(`${value}T00:00:00Z`);
export const isDay = (value: unknown): value is string => typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(utc(value).getTime()) && day(utc(value)) === value;
export const addDays = (value: string, count: number) => day(new Date(utc(value).getTime() + count * 86_400_000));
/** The first day of the week (Monday) or month that holds this day. */
export function periodStart(value: string, type: TargetPeriodType): string {
  if (type === "MONTH") return `${value.slice(0, 7)}-01`;
  return addDays(value, -((utc(value).getUTCDay() + 6) % 7));
}
export function shiftPeriod(start: string, type: TargetPeriodType, count: number): string {
  if (type === "WEEK") return addDays(start, count * 7);
  const at = utc(start);
  return day(new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + count, 1)));
}
export const periodEnd = (start: string, type: TargetPeriodType) => addDays(shiftPeriod(start, type, 1), -1);

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const shortDay = (value: string, year: boolean) => `${Number(value.slice(8))} ${MONTHS[Number(value.slice(5, 7)) - 1]}${year ? ` ${value.slice(0, 4)}` : ""}`;
/** "4 Jan 2027", from the day itself, so no time zone moves it. */
export const dayLabel = (value: string) => shortDay(value, true);
/** "Jan 2027", or "4 to 10 Jan 2027". */
export function periodLabel(start: string, type: TargetPeriodType): string {
  if (type === "MONTH") return `${MONTHS[Number(start.slice(5, 7)) - 1]} ${start.slice(0, 4)}`;
  const end = periodEnd(start, type);
  return start.slice(0, 7) === end.slice(0, 7) ? `${Number(start.slice(8))} to ${shortDay(end, true)}` : `${shortDay(start, start.slice(0, 4) !== end.slice(0, 4))} to ${shortDay(end, true)}`;
}

// ---- Which number applies ----

export const TARGET_SCOPES = ["EVERYONE", "TEAM_EACH", "PERSON", "TEAM"] as const;
export type TargetScope = (typeof TARGET_SCOPES)[number];
export type TargetNumber = { periodType: TargetPeriodType; scope: TargetScope; subjectId: string; repeats: boolean; periodStart: string; amount: number | null; /** A repeating row that stopped: from this period on it says nothing. */ endsBefore?: string | null };

/** The row of one scope that applies to a period: its own, else the newest repeating one. Undefined: it says nothing. */
export function numberRow(numbers: readonly TargetNumber[], type: TargetPeriodType, start: string, scope: TargetScope, subjectId: string): TargetNumber | undefined {
  let found: TargetNumber | undefined;
  for (const row of numbers) {
    if (row.periodType !== type || row.scope !== scope || row.subjectId !== subjectId) continue;
    if (!row.repeats) { if (row.periodStart === start) return row; continue; }
    if (row.periodStart <= start && !(row.endsBefore && row.endsBefore <= start) && (!found || row.periodStart > found.periodStart)) found = row;
  }
  return found;
}
/** What a person has to reach: their own number, else their team's, else everyone's. Null: none is set for them. */
export function numberForPerson(numbers: readonly TargetNumber[], type: TargetPeriodType, start: string, person: { id: string; teamId: string | null }): { amount: number | null; from: TargetScope | null } {
  const row = numberRow(numbers, type, start, "PERSON", person.id) ?? (person.teamId ? numberRow(numbers, type, start, "TEAM_EACH", person.teamId) : undefined) ?? numberRow(numbers, type, start, "EVERYONE", "");
  return { amount: row?.amount ?? null, from: row?.scope ?? null };
}
/** A team's number: the one typed for it, else its people's added up. */
export function numberForTeam(numbers: readonly TargetNumber[], type: TargetPeriodType, start: string, teamId: string, people: ReadonlyArray<{ id: string; teamId: string | null }>): number | null {
  const typed = numberRow(numbers, type, start, "TEAM", teamId);
  if (typed?.amount != null) return typed.amount;
  const amounts = people.filter((person) => person.teamId === teamId).flatMap((person) => numberForPerson(numbers, type, start, person).amount ?? []);
  return amounts.length ? Math.round(amounts.reduce((sum, amount) => sum + amount, 0) * 100) / 100 : null;
}

export type TargetStep = { periodType: TargetPeriodType; percent: number; points: number; badgeId: string | null };
/** The result a step needs. Rounded up to the cent, so 120% of a number is never given a hair early. */
export const stepNeeds = (goal: number, percent: number) => Math.ceil(Math.round(goal * percent * 1000) / 1000) / 100;
/** Share of the number reached, whole percent, rounded down so 99.6% never reads as reached. */
export const targetShare = (value: number, goal: number | null) => (goal && goal > 0 ? Math.floor((value / goal) * 100 + 1e-9) : null);
