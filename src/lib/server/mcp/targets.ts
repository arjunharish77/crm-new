import { appBaseUrlString } from "@/lib/app-url";
import { query } from "@/lib/db/query";
import { UnsupportedFilterError } from "@/lib/query-filters";
import { listOpportunitiesForTenantByType } from "@/lib/server/crm";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { assertFeatureEnabled } from "@/lib/server/entitlements";
import type { McpCaller } from "@/lib/server/mcp/access";
import { assertOpenFields } from "@/lib/server/mcp/open-fields";
import { withOpenLinks } from "@/lib/server/mcp/open-links";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { workspaceDay } from "@/lib/server/reports/period";
import { targetDescriber } from "@/lib/server/targets/definition";
import { TargetError } from "@/lib/server/targets/errors";
import { targetPeople } from "@/lib/server/targets/people";
import { definitionsByTarget, targetPage, targetResults, type ResultRow } from "@/lib/server/targets/progress";
import { periodEnd, periodStart, shiftPeriod, TARGET_PERIODS, type TargetDefinition, type TargetPeriodType } from "@/lib/targets";
import { compact, filterGroups, pageOf } from "@/mcp/inputs";
import { opportunityShape } from "@/mcp/shapes";
import { ToolError } from "@/mcp/types";

// Targets for AI apps: how far people and teams are, next to how much of the week or month has passed, and
// the open opportunities that could still count. The numbers and who may see whose are the CRM's own
// (server/targets/progress.ts). Nothing here says how a period will end.

type User = McpCaller["user"];

const DAY_MS = 86_400_000;
const days = (from: string, to: string) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);

/** How much of a week or month has passed: whole days before today, so nobody is behind on the first morning. */
export function periodGone(start: string, type: TargetPeriodType, today: string) {
  const total = days(start, shiftPeriod(start, type, 1));
  const passed = Math.min(total, Math.max(0, days(start, today)));
  return { percent: Math.floor((passed / total) * 100), daysLeft: total - passed, isOver: passed === total };
}

export type Standing = "reached" | "on pace" | "behind" | "not reached";
export function standingOf(share: number, isReached: boolean, gone: { percent: number; isOver: boolean }): Standing {
  if (isReached) return "reached";
  if (gone.isOver) return "not reached";
  return share >= gone.percent ? "on pace" : "behind";
}

/** A sum of ten digits or more is written with its commas: a bare one would be hidden as a phone number. */
const plain = (value: number) => (Math.abs(value) >= 1e9 ? value.toLocaleString("en-IN", { maximumFractionDigits: 2 }) : value);
const missingFrom = (value: number, goal: number) => Math.max(0, Math.round((goal - value) * 100) / 100);

const pageUrl = (id: string, type: TargetPeriodType, start: string) => `${appBaseUrlString()}/dashboard/targets/${encodeURIComponent(id)}?period=${type}&start=${start}`;

/** The targets' own refusals, in the words an AI app gets for everything it can't open. */
async function asked<T>(work: Promise<T>): Promise<T> {
  try {
    return await work;
  } catch (error) {
    if (error instanceof TargetError) throw error.status === 403 || error.status === 404 ? new Error("TARGET_NOT_FOUND") : new ToolError(error.message);
    throw error;
  }
}

export const PACE = "behind means the percent reached is lower than the percent of the period that has passed, counted in calendar days up to yesterday. It is not a forecast.";
const MAX_READ = 2_000;
const MAX_TARGETS = 25;
const MAX_ROWS = 300;
const MAX_ROWS_EACH = 40;
const CUT = {
  ALL: "The list was cut. The people and teams who are furthest behind are shown; the ones who are further along are missing.",
  BEHIND: "The list was cut. The people and teams who are furthest behind are shown; some who are less far behind are missing.",
  REACHED: "The list was cut. The people and teams with the highest percent are shown; some who reached their number with a lower percent are missing.",
};

export type TargetAsk = { target?: string; period?: TargetPeriodType; day?: string; person?: string; team?: string; show: "ALL" | "BEHIND" | "REACHED" };

function rowShape(caller: McpCaller, row: ResultRow, gone: ReturnType<typeof periodGone>) {
  const goal = row.goal!;
  return compact({
    id: row.id, name: row.name, ...(row.kind === "PERSON" ? { team: row.team } : {}), you: (caller.kind === "PERSON" && row.kind === "PERSON" && row.id === caller.user.id) || null,
    result: plain(row.value), toReach: plain(goal), stillMissing: row.reached ? null : plain(missingFrom(row.value, goal)), reachedPercent: row.share, standing: standingOf(row.share ?? 0, row.reached, gone),
  });
}

type Gone = ReturnType<typeof periodGone>;
/** The part of the number that is reached, not rounded. A number of 0 is reached from the start. */
const reach = (row: ResultRow) => (row.goal && row.goal > 0 ? row.value / row.goal : Infinity);
const isShown = (show: TargetAsk["show"], standing: Standing) => show === "ALL" || (show === "REACHED" ? standing === "reached" : standing === "behind" || standing === "not reached");

/**
 * What an answer has room for. In order of the percent reached against the percent of the time passed, furthest
 * behind first (REACHED: the highest percent first), over all targets: so what is left out is always the other end.
 */
export function chooseRows(lists: Array<{ rows: ResultRow[]; gone: Gone }>, show: TargetAsk["show"], room = MAX_ROWS, each = MAX_ROWS_EACH, most = MAX_TARGETS) {
  const place = (row: ResultRow, gone: Gone) => (show === "REACHED" ? -reach(row) : reach(row) - gone.percent / 100);
  const byPlace = (a: { place: number }, b: { place: number }) => (a.place < b.place ? -1 : a.place > b.place ? 1 : 0);
  const all = lists.map(({ rows, gone }) => {
    const items = rows.map((row) => ({ row, place: place(row, gone), standing: standingOf(row.share ?? 0, row.reached, gone) }));
    const wanted = items.filter((item) => isShown(show, item.standing)).sort((a, b) => byPlace(a, b) || a.row.name.localeCompare(b.row.name));
    return { rows, gone, items, wanted, place: wanted[0]?.place ?? Infinity };
  }).sort(byPlace);
  const targets = all.slice(0, most);
  const kept = new Set(targets.flatMap(({ wanted }) => (["TEAM", "PERSON"] as const).flatMap((kind) => wanted.filter((item) => item.row.kind === kind).slice(0, each)))
    .sort(byPlace).slice(0, room).map((item) => item.row));
  const pick = (wanted: Array<{ row: ResultRow }>, kind: ResultRow["kind"]) => {
    const list = wanted.filter((item) => item.row.kind === kind).map((item) => item.row);
    const shown = list.filter((row) => kept.has(row));
    return { shown, leftOut: list.length - shown.length };
  };
  return {
    targetsLeftOut: all.length - targets.length,
    isCut: all.some(({ wanted }) => wanted.some((item) => !kept.has(item.row))),
    targets: targets.map(({ rows, gone, items, wanted }) => ({
      rows, gone, teams: pick(wanted, "TEAM"), people: pick(wanted, "PERSON"),
      count: (standing: Standing) => items.filter((item) => item.row.kind === "PERSON" && item.standing === standing).length,
    })),
  };
}

/** Everyone the caller may see, target by target, whoever is furthest behind first. */
export async function checkTargets(caller: McpCaller, reader: User, ask: TargetAsk) {
  const tenantId = caller.tenantId;
  const timeZone = await getTenantTimeZone(tenantId);
  const today = workspaceDay(new Date(), timeZone);
  const day = ask.day ?? today;
  const types = ask.period ? [ask.period] : TARGET_PERIODS;
  const person = ask.person === "me" ? reader.id : ask.person;
  const found = (await asked(Promise.all(types.map((type) => targetResults(reader as any, {
    targetId: ask.target, type, start: periodStart(day, type), ownerIds: person ? [person] : null, teamId: ask.team ?? null,
    // Without a number there is nothing to be behind of. A deleted target only when it is asked for.
    withNumber: true, current: !ask.target,
  }, MAX_READ, ask.show === "REACHED" ? "aheadFirst" : "behindFirst"))))).map((rows, index) => ({ type: types[index], rows: rows.slice(0, MAX_READ), isCut: rows.length > MAX_READ }));

  const groups = new Map<string, ResultRow[]>();
  for (const row of found.flatMap((part) => part.rows)) {
    const key = `${row.targetId} ${row.periodType}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  const lists = [...groups.values()];
  const ids = [...new Set(lists.map(([row]) => row.targetId))];
  const [definitionIn, periods] = await Promise.all([
    definitionsByTarget(tenantId, timeZone),
    ids.length ? query<{ targetId: string; type: TargetPeriodType; start: string; countedAt: Date | null; problem: string | null }>(
      `select "targetId", "periodType" as type, "periodStart"::text as start, "countedAt", problem from "TargetPeriod" where "tenantId" = $1 and "targetId" = any($2::text[]) and "periodStart" = any($3::date[])`,
      [tenantId, ids, types.map((type) => periodStart(day, type))]) : [],
  ]);
  const describe = targetDescriber(reader);
  const goneOf = (row: ResultRow) => periodGone(row.periodStart, row.periodType, today);
  const chosen = chooseRows(lists.map((rows) => ({ rows, gone: goneOf(rows[0]) })), ask.show);
  // Rows that weren't read: only when the last one read is still one that was asked for.
  const unread = found.some(({ isCut, rows }) => { const last = rows.at(-1); return isCut && last && isShown(ask.show, standingOf(last.share ?? 0, last.reached, goneOf(last))); });
  const uncounted = new Set(found.filter((part) => part.isCut).map((part) => part.type));
  const targets = [];
  for (const { rows, gone, teams, people, count } of chosen.targets) {
    const [{ targetId, target, archived, unit, periodType, periodStart: start, label, closed }] = rows;
    const state = periods.find((period) => period.targetId === targetId && period.type === periodType && period.start === start);
    const definition = definitionIn(targetId, start);
    targets.push(compact({
      id: targetId, name: target, counts: definition ? await describe(definition) : null, unit, deleted: archived || null, period: periodType, periodName: label, firstDay: start, lastDay: periodEnd(start, periodType),
      periodPassedPercent: gone.percent, daysLeft: gone.daysLeft, final: closed || null, countedAt: state?.countedAt, problem: state?.problem,
      peopleSummary: uncounted.has(periodType) ? null : { reached: count("reached"), onPace: count("on pace"), behind: count("behind"), notReached: count("not reached") },
      teams: teams.shown.map((row) => rowShape(caller, row, gone)), people: people.shown.map((row) => rowShape(caller, row, gone)),
      teamsLeftOut: teams.leftOut || null, peopleLeftOut: people.leftOut || null, url: pageUrl(targetId, periodType, start),
    }));
  }
  const notes = [
    ...(targets.length ? [] : ["No target with a number was found for this. Either none is set for these dates, or this account can't see it."]),
    ...(chosen.isCut || unread ? [CUT[ask.show]] : []),
    ...(unread ? ["There are more results than were read, so whole targets may be missing too."] : []),
    ...(chosen.targetsLeftOut ? [`${chosen.targetsLeftOut} more ${chosen.targetsLeftOut === 1 ? "target isn't" : "targets aren't"} shown at all.`] : []),
    ...(chosen.isCut || unread || chosen.targetsLeftOut ? ["Choose one target, one team or one person to see the rest."] : []),
    ...(uncounted.size ? ["There are too many results to count everybody, so the summary of people is left out."] : []),
  ];
  return { data: { today, targets, howToRead: PACE, ...(notes.length ? { note: notes.join(" ") } : {}) }, count: 0 };
}

/** Which open opportunities could count for a target, or why none can. */
export function openThatCount(definition: TargetDefinition | null): { typeId?: string; notInStages?: string[]; caution?: string } | { why: string } {
  if (!definition) return { why: "The CRM no longer knows what this target counts." };
  if (definition.kind === "CUSTOM") {
    if (definition.records !== "opportunity") return { why: "This target doesn't count opportunities, so winning an open opportunity doesn't close the gap." };
    return { caution: "This target has conditions of its own. The CRM can't say beforehand which of these would count: check what the target counts." };
  }
  switch (definition.metric) {
    case "OPPORTUNITIES_WON":
    case "WON_VALUE":
      return definition.opportunityTypeId ? { typeId: definition.opportunityTypeId } : {};
    case "OPPORTUNITIES_MOVED":
      return { notInStages: definition.stageIds ?? [], caution: "They count when they reach one of the target's stages for the first time in this period." };
    case "OPPORTUNITIES_CREATED":
      return { why: "This target counts new opportunities, so the ones that are open already don't close the gap." };
    default:
      return { why: "This target doesn't count opportunities, so winning an open opportunity doesn't close the gap." };
  }
}

export type GapAsk = { target: string; period?: TargetPeriodType; day?: string; person?: string; team?: string; page: number; limit: number };

/** What one person or team still misses, and the open opportunities the caller can see that could fill it. */
export async function targetGap(caller: McpCaller, reader: User, ask: GapAsk) {
  if (ask.person && ask.team) throw new ToolError("Choose a person or a team, not both.");
  if (!ask.person && !ask.team && caller.kind === "AGENT") throw new ToolError("Give the person or the team this is about: check_targets has their ids.");
  const tenantId = caller.tenantId;
  const who = ask.team ? { kind: "TEAM" as const, id: ask.team } : { kind: "PERSON" as const, id: !ask.person || ask.person === "me" ? reader.id : ask.person };
  const page = await asked(targetPage(reader as any, ask.target, ask.period ?? null, ask.day ?? null));
  const { periodType, periodStart: start } = page;
  if ((ask.period && ask.period !== periodType) || (ask.day && periodStart(ask.day, periodType) !== start)) throw new ToolError("This target has no numbers for that week or month. check_targets shows the ones it has.");
  // Only people and teams this account may see are in the page: anyone else reads like one that isn't there.
  const row = (who.kind === "PERSON" ? page.people : page.teams).find((item) => item.id === who.id);
  if (!row) throw new Error("TARGET_NOT_FOUND");

  const timeZone = await getTenantTimeZone(tenantId);
  const gone = periodGone(start, periodType, workspaceDay(new Date(), timeZone));
  const about = {
    target: compact({ id: page.target.id, name: page.target.name, counts: page.target.counts, unit: page.target.unit, period: periodType, periodName: page.label, periodPassedPercent: gone.percent, daysLeft: gone.daysLeft, final: page.closed || null, countedAt: page.countedAt, problem: page.problem, url: pageUrl(page.target.id, periodType, start) }),
    [who.kind === "PERSON" ? "person" : "team"]: row.goal === null ? { id: row.id, name: row.name, result: plain(row.value) } : rowShape(caller, row, gone),
  };
  const nothing = (note: string) => ({ data: { ...about, note }, count: 0 });
  if (row.goal === null) return nothing("No number is set for them in this period, so there is no gap.");
  if (row.reached) return nothing("The number is reached already.");
  if (gone.isOver) return nothing("This period is over, so nothing can close the gap any more.");

  const which = openThatCount((await definitionsByTarget(tenantId, timeZone))(ask.target, start));
  if ("why" in which) return nothing(which.why);
  await assertFeatureEnabled(tenantId, "opportunityEnabled");
  const owners = who.kind === "PERSON" ? [who.id] : (await targetPeople(tenantId)).filter((member) => member.teamId === who.id).map((member) => member.id);
  if (!owners.length) return nothing("Nobody is in this team now, so it has no open opportunities.");
  const filters = filterGroups({}, [
    { field: "stageCategory", value: "OPEN" }, { field: "ownerId", operator: "in", value: owners }, which.notInStages?.length ? { field: "stageId", operator: "not_in", value: which.notInStages } : null,
    which.typeId ? { field: "opportunityTypeId", value: which.typeId } : null,
  ]);
  try {
    await assertOpenFields(caller, "opportunities", filters);
  } catch (error) {
    if (error instanceof UnsupportedFilterError) return nothing("This account can't see some fields of the opportunities, so the CRM can't tell it which ones could close the gap.");
    throw error;
  }
  const isMoney = page.target.unit === "money";
  // The list drops a sort by a field this account can't see and puts the newest first.
  const sort = isMoney ? { id: "amount", desc: true, name: "amount, highest first" } : { id: "expectedCloseDate", desc: false, name: "expected closing date, soonest first" };
  const sortedBy = isFieldHidden(reader as never, "opportunities", sort.id) ? "date created, newest first" : sort.name;
  const found = await listOpportunitiesForTenantByType(reader as any, ask.limit, which.typeId ?? null, filters, ask.page, { sort: { id: sort.id, desc: sort.desc }, strictFilters: true });
  const opportunities = (await withOpenLinks(reader, found.data as any[])).map((item) => opportunityShape(caller, item));
  const amounts = opportunities.flatMap((item) => (typeof item.amount === "number" ? [item.amount] : []));
  return {
    data: {
      ...about,
      openOpportunities: { ...pageOf(found.meta), sortedBy, ...(isMoney && amounts.length ? { amountOnThisPage: plain(Math.round(amounts.reduce((sum, amount) => sum + amount, 0) * 100) / 100) } : {}), list: opportunities },
      note: `These are open and could count if they are won or moved in time. The CRM doesn't say how likely that is.${which.caution ? ` ${which.caution}` : ""} Only opportunities this account can open are listed.`,
    },
    recordType: "OPPORTUNITY", recordIds: found.data.map((item: any) => item.id as string),
  };
}
