import { randomUUID } from "crypto";
import { appBaseUrlString } from "@/lib/app-url";
import { canUseApplications } from "@/lib/application-access";
import { query, queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { fieldPermissionMap, type FieldPermissionModule } from "@/lib/field-permission-map";
import { canUseModule } from "@/lib/module-access";
import { deniedTypeIds } from "@/lib/template-actions";
import { canFilterByOwnerTeam } from "@/lib/owner-team-filter";
import { datasetStatus } from "@/lib/report-datasets";
import { getActingUserById } from "@/lib/server/acting-user";
import { getCallReportSettings } from "@/lib/server/call-report-settings";
import { getLeadForTenant, listOpportunitiesForTenantByType } from "@/lib/server/crm";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isFeatureEnabledForTenant } from "@/lib/server/entitlements";
import type { McpCaller } from "@/lib/server/mcp/access";
import { hideForCaller } from "@/lib/server/mcp/hide";
import { hideContactsStrictly } from "@/lib/server/mcp/hide-text";
import { withOpenLinks } from "@/lib/server/mcp/open-links";
import { checkTargets } from "@/lib/server/mcp/targets";
import { createUserNotification } from "@/lib/server/notifications";
import { recordAccessLevel } from "@/lib/server/record-scope";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { NO_REPORT_FILTERS, scopedRecordsSql, type ReportFilters, type ReportRecordKind } from "@/lib/server/report-scope";
import { FIRST_RESPONSE_DEFINITION, loadFirstResponses } from "@/lib/server/reports/first-response";
import { visiblePeople } from "@/lib/server/reports/people";
import { addDays, startOfWorkspaceDay, workspaceDay } from "@/lib/server/reports/period";
import { listTasksPageForTenant } from "@/lib/server/tasks";
import { workingDayNumbers } from "@/lib/working-days";
import { leadShape, opportunityShape, taskShape } from "@/mcp/shapes";
import { ToolError } from "@/mcp/types";

// The morning brief for AI apps: the numbers to write it from, and the note that leaves it in the CRM. The
// numbers use the CRM's own lists and the rows its reports count, so they are the ones on the screens. The
// note only ever goes to the account's own person: there is no input that names somebody else.

type User = McpCaller["user"];

const EXAMPLES = 5;
const NEW_LEAD_DAYS = 7;
const CLOSING_DAYS = 7;
const QUIET_DAYS = 7;

export type BriefAsk = { whose: "own" | "all"; teamId?: string };

/** The last day people worked before this one, by the workspace's hours for reports. No hours set: every day counts. */
export function workingDayBefore(day: string, workingDays: number[]) {
  let before = addDays(day, -1);
  for (let step = 0; workingDays.length && step < 6 && !workingDays.includes(new Date(`${before}T00:00:00Z`).getUTCDay()); step += 1) before = addDays(before, -1);
  return before;
}

const pick = (row: Record<string, any>, keys: string[]) => Object.fromEntries(keys.filter((key) => row[key] !== undefined).map((key) => [key, row[key]]));

/** A team this account may ask about; for any other the answer is the one for a team that isn't there. */
async function teamFor(user: User, teamId: string) {
  const isOpen = canFilterByOwnerTeam(user as any) || (recordAccessLevel(user as any) === "TEAM" && user.teamId === teamId);
  const team = isOpen ? await queryOne<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and id::text = $2 and "isActive"`, [user.tenantId, teamId]) : null;
  if (!team) throw new Error("TEAM_NOT_FOUND");
  const people = await query<{ id: string }>(`select id from "User" where "tenantId" = $1 and "teamId"::text = $2`, [user.tenantId, teamId]);
  // A team without people has no records: an empty list would be read as "no condition".
  return { ...team, people: people.length ? people.map((person) => person.id) : ["nobody"] };
}

export async function briefNumbers(caller: McpCaller, reader: User, ask: BriefAsk, now = new Date()) {
  const user = reader as any;
  const { tenantId } = caller;
  const [timeZone, settings, team, opportunitiesOn] = await Promise.all([getTenantTimeZone(tenantId), getCallReportSettings(tenantId), ask.teamId ? teamFor(reader, ask.teamId) : null, isFeatureEnabledForTenant(tenantId, "opportunityEnabled")]);
  const today = workspaceDay(now, timeZone);
  const workingDays = workingDayNumbers(settings.workingHours?.days);
  const lastDay = workingDayBefore(today, workingDays);
  const dayBefore = workingDayBefore(lastDay, workingDays);

  const owners = team ? team.people : ask.whose === "own" ? [reader.id] : null;
  const whose: ReportFilters = { ...NO_REPORT_FILTERS, ownerIds: owners };
  // A part whose fields are hidden from the account is left out: its count alone would say what is in them.
  const isOpen = (kind: "lead" | "opportunity" | "activity" | "task", module?: FieldPermissionModule, fields: string[] = []) =>
    datasetStatus(user, kind) === "open" && !(module && [...fields, ...(team ? ["ownerId"] : [])].some((field) => isFieldHidden(user, module, field)));
  const open = {
    tasks: isOpen("task"), activities: isOpen("activity"), leads: isOpen("lead", "leads"), openLeads: isOpen("lead", "leads", ["status"]),
    opportunities: opportunitiesOn && isOpen("opportunity", "opportunities", ["stageId"]), closing: opportunitiesOn && isOpen("opportunity", "opportunities", ["stageId", "expectedCloseDate"]),
  };

  const ofOwners = owners ? [{ field: "ownerId", operator: "in", value: owners }] : [];
  const tasks = async (due: "overdue" | "today") => {
    const found = await listTasksPageForTenant(user, { due, ...(ofOwners.length ? { groups: [{ logic: "AND", conditions: ofOwners }] } : {}), strict: true }, 1, EXAMPLES);
    const rows = await withOpenLinks(reader, found.data as any[]);
    return { total: found.meta.total, first: rows.map((row) => pick(taskShape(row), ["id", "title", "dueAt", "priority", "owner", "lead", "opportunity", "url"])) };
  };
  const opportunities = async (sort: { id: string; desc: boolean }, conditions: object[]) => {
    const found = await listOpportunitiesForTenantByType(user, EXAMPLES, null, [{ logic: "AND", conditions: [{ field: "stageCategory", operator: "equals", value: "OPEN" }, ...ofOwners, ...conditions] }] as any, 1, { sort, strictFilters: true });
    const rows = await withOpenLinks(reader, found.data as any[]);
    return { total: found.meta.total, first: rows.map((row) => pick(opportunityShape(caller, row), ["id", "title", "stage", "amount", "expectedCloseDate", "owner", "lead", "url"])) };
  };

  // The rows the CRM's reports count (report-scope.ts): the same people, records and days.
  const count = async (kind: ReportRecordKind, day: string, more: { date?: string; where?: string } = {}) => {
    const { sql, values } = await scopedRecordsSql(user, kind, { ...whose, from: day, to: day }, "*", { dateExpression: more.date, timeZone });
    return Number((await queryOne<{ count: number }>(`select count(*)::int as count from (${sql}) counted ${more.where ? `where ${more.where}` : ""}`, values))?.count ?? 0);
  };
  const onBothDays = async (kind: ReportRecordKind, more?: Parameters<typeof count>[2]) => {
    const [lastDayCount, before] = await Promise.all([count(kind, lastDay, more), count(kind, dayBefore, more)]);
    return { count: lastDayCount, dayBefore: before };
  };

  const [overdue, dueToday, overdueByPerson, untouched, closing, late, quiet, leadsAdded, activitiesLogged, tasksCompleted, opportunitiesWon, targets] = await Promise.all([
    open.tasks ? tasks("overdue") : null,
    open.tasks ? tasks("today") : null,
    open.tasks && (team || ask.whose === "all") ? overduePeople(user, whose, now) : null,
    open.openLeads && open.activities ? leadsNobodyContacted(caller, reader, { ...whose, from: addDays(today, -NEW_LEAD_DAYS), to: today }) : null,
    open.closing ? opportunities({ id: "expectedCloseDate", desc: false }, [{ field: "expectedCloseDate", operator: "between", value: [today, addDays(today, CLOSING_DAYS)] }]) : null,
    open.closing ? opportunities({ id: "expectedCloseDate", desc: false }, [{ field: "expectedCloseDate", operator: "before", value: today }]) : null,
    open.opportunities && open.activities ? opportunities({ id: "createdAt", desc: false }, [{ field: "lastActivityAt", operator: "not_in_last_days", value: QUIET_DAYS }, { field: "createdAt", operator: "not_in_last_days", value: QUIET_DAYS }]) : null,
    open.leads ? onBothDays("lead") : null,
    open.activities ? onBothDays("activity") : null,
    open.tasks ? onBothDays("task", { date: '"completedAt"', where: "status = 'COMPLETED'" }) : null,
    open.opportunities ? onBothDays("opportunity", { date: '"closedAt"', where: `exists (select 1 from "StageDefinition" s where s.id = counted."stageId" and s."isClosed" and s."isWon")` }) : null,
    checkTargets(caller, reader, { show: "BEHIND", ...(team ? { team: team.id } : ask.whose === "own" ? { person: reader.id } : {}) }),
  ]);

  const behind = targets.data.targets.filter((target) => (target.people?.length ?? 0) + (target.teams?.length ?? 0) > 0);
  const parts = {
    overdueTasks: overdue && { ...overdue, ...(overdueByPerson?.length ? { mostOverdue: overdueByPerson } : {}) },
    tasksDueToday: dueToday,
    newLeadsNotContacted: untouched,
    opportunitiesClosingSoon: closing && { ...closing, note: `Open, expected to close by ${addDays(today, CLOSING_DAYS)}` },
    opportunitiesPastClosingDate: late,
    opportunitiesWithoutActivity: quiet && { ...quiet, note: `Open, with no activity for ${QUIET_DAYS} days` },
    targetsBehind: behind.length ? { total: behind.length, first: behind.slice(0, EXAMPLES).map((target) => ({ ...pick(target, ["name", "counts", "unit", "periodName", "periodPassedPercent", "daysLeft", "url"]), teams: target.teams?.slice(0, EXAMPLES), people: target.people?.slice(0, EXAMPLES), peopleBehind: target.peopleSummary?.behind })), howToRead: targets.data.howToRead } : { total: 0 },
  };
  const results = { leadsAdded, activitiesLogged, tasksCompleted, opportunitiesWon };
  const closed = [...Object.entries(parts), ...Object.entries(results)].filter(([, part]) => !part).map(([key]) => key);
  const present = (all: Record<string, unknown>) => Object.fromEntries(Object.entries(all).filter(([, part]) => part));
  const ids = [overdue, dueToday, untouched, closing, late, quiet].flatMap((part) => part?.first ?? []).map((row) => row.id as string);
  return {
    data: {
      today, timeZone, for: caller.user.name ?? null, about: team ? `The records of the team ${team.name} that this account can see` : ask.whose === "own" ? "This person's own records" : "All records this account can see",
      ...present(parts),
      lastWorkingDay: { day: lastDay, comparedWith: dayBefore, ...present(results) },
      ...(closed.length ? { notOpenToThisAccount: closed } : {}),
      howToRead: `total counts everything, first holds up to ${EXAMPLES} examples. dayBefore is the same count on the working day before. A task that was due earlier today is in overdueTasks and in tasksDueToday: don't add the two totals.`, url: `${appBaseUrlString()}/dashboard`,
    },
    recordType: "MIXED", recordIds: [...new Set(ids)],
  };
}

/** Who has the most overdue tasks, for somebody who looks at more people than themselves. */
async function overduePeople(user: any, whose: ReportFilters, now: Date) {
  const { sql, values } = await scopedRecordsSql(user, "task", whose, '"ownerId", "dueAt", status');
  return query<{ person: string; overdue: number }>(
    `select coalesce(nullif(btrim(u.name), ''), 'No name') as person, count(*)::int as overdue from (${sql}) task join "User" u on u.id = task."ownerId" and u."tenantId" = $${values.length + 1}
      where task."dueAt" < $${values.length + 2} and task.status not in ('COMPLETED', 'CANCELLED') group by u.id, u.name order by 2 desc, 1 limit ${EXAMPLES}`, [...values, user.tenantId, now.toISOString()]);
}

/** Open new leads without a first response, as the first-response reports count it. Who waits longest comes first. */
async function leadsNobodyContacted(caller: McpCaller, reader: User, filters: ReportFilters) {
  const { sql, values } = await scopedRecordsSql(reader as any, "lead", filters, 'id, "createdAt", status, "tenantId"');
  const [leads, responses] = await Promise.all([
    query<{ id: string }>(`select id from (${sql}) lead where crm_lead_status_category("tenantId", status) = 'OPEN' order by "createdAt", id`, values),
    loadFirstResponses(reader as any, filters, { bounded: true }),
  ]);
  const waiting = leads.filter((lead) => !responses.has(lead.id));
  const first = (await Promise.all(waiting.slice(0, EXAMPLES).map((lead) => getLeadForTenant(reader as any, lead.id)))).flatMap((lead) => (lead ? [pick(leadShape(caller, lead), ["id", "name", "status", "source", "owner", "createdAt", "nextTask", "url"])] : []));
  return { total: waiting.length, first, note: `Open leads added in the last ${NEW_LEAD_DAYS} days without a first contact. First contact: ${FIRST_RESPONSE_DEFINITION}` };
}

// --- Leaving the brief ---

export const MAX_BRIEF = 700;
export const BRIEFS_PER_DAY = 3;

const UNSEEN = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u00AD\u034F\u061C\u180B-\u180E\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFE00-\uFE0F\uFEFF]/g;
const ADDRESS = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']+|\bwww\.[^\s<>"']+|\b(?:[a-z0-9-]+\.)+[a-z]{2,}\/[^\s<>"']*/gi;

/** One line of plain text: the CRM shows a notification as it is, without line breaks or links to press. */
export function plainBrief(text: string): string {
  const line = text.replace(UNSEEN, "").replace(/\s+/g, " ").trim();
  const base = `${appBaseUrlString()}/`;
  if ((line.match(ADDRESS) ?? []).some((address) => !address.startsWith(base))) throw new ToolError("Nothing was left: a brief can't hold addresses of other websites. Leave them out.");
  return line;
}

const RECORDS = { leads: "lead", opportunities: "opportunity", activities: "activity" } as const;
/** Fields hidden from the person and open to the agent, except phone and email, which are taken out of the text. */
function seesHiddenField(agent: User, person: User) {
  return (Object.keys(RECORDS) as Array<keyof typeof RECORDS>).some((module) => {
    const scope = `${RECORDS[module]}:`;
    const types = [agent, person].flatMap((user) => (user.permissionTemplates ?? []) as any[]).flatMap((template) => Object.keys(template?.permissions?.fieldPermissions ?? {}))
      .filter((key) => key.startsWith(scope)).map((key) => key.slice(scope.length));
    return [null, ...new Set(types)].some((type) => {
      const theirs = fieldPermissionMap(person as never, module, type);
      const its = fieldPermissionMap(agent as never, module, type);
      return Object.keys(theirs).some((field) => theirs[field] === "hidden" && its[field] !== "hidden" && !(module === "leads" && (field === "phone" || field === "email")));
    });
  });
}

/**
 * An agent writes for one person. What that person may not see in the CRM must not reach them through it, so
 * everything that narrows what a person sees is compared here, and nowhere else:
 *   - the parts of the CRM: the role's levels with the templates', leads whose View is off, and applications;
 *   - what each tool it reads with needs (Reports, marketing results, WhatsApp...): the person must have that too;
 *   - opportunity and activity types whose View is off, and hidden fields, also for one type only;
 *   - whose records: own, team or all, and the reporting line. Cases follow from these.
 */
export async function agentSeesMore(caller: McpCaller, person: User): Promise<boolean> {
  const agent = caller.user;
  const mayRead = (user: User, module: string) => canUseModule(user as never, module, "read");
  if (["leads", "opportunities", "activities", "tasks"].some((module) => mayRead(agent, module) && !mayRead(person, module))) return true;
  if (canUseApplications(agent as never, "read") && !canUseApplications(person as never, "read")) return true;
  // Loaded here: the list of tools includes this module's own.
  const [{ findTool }, { mayUseTool }] = await Promise.all([import("@/mcp/registry"), import("@/lib/server/mcp/run-tool")]);
  const asPerson = { ...caller, user: person };
  const isOn = () => true; // the workspace's modules are the same for both
  if ((caller.tools ?? []).some((name) => { const tool = findTool(name); return tool?.level === "read" && mayUseTool(caller, tool, isOn) && !mayUseTool(asPerson, tool, isOn); })) return true;
  if ((["opportunities", "activities"] as const).some((module) => {
    if (!mayRead(agent, module)) return false;
    const closed = new Set(deniedTypeIds(agent as never, module, "view"));
    return deniedTypeIds(person as never, module, "view").some((type) => !closed.has(type));
  })) return true;
  if (seesHiddenField(agent, person)) return true;
  const [its, theirs] = await Promise.all([visiblePeople(agent as never), visiblePeople(person as never)]);
  return !!theirs && (!its || [...its].some((id) => !theirs.has(id)));
}

export async function leaveBrief(caller: McpCaller, text: string) {
  const { tenantId, user } = caller;
  const person = caller.kind === "AGENT" ? await getActingUserById(user.id) as User | null : user;
  if (!person) throw new Error("USER_NOT_FOUND");
  if (caller.kind === "AGENT" && await agentSeesMore(caller, person)) {
    throw new ToolError(`Nothing was left: this agent can read more than ${person.name || "the person"} may see in the CRM. An admin can give the agent only that person's own records, only tools for what the person may open, and a permission template with the same limits.`);
  }
  const written = plainBrief(text);
  const message = hideContactsStrictly(hideForCaller(caller, written), { phone: isFieldHidden(person as never, "leads", "phone"), email: isFieldHidden(person as never, "leads", "email") });
  const timeZone = await getTenantTimeZone(tenantId);
  const dayStart = startOfWorkspaceDay(workspaceDay(new Date(), timeZone), timeZone);
  const briefId = randomUUID();
  const left = await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async (client) => {
    await client.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`mcp-brief:${tenantId}:${user.id}`]);
    const { rows } = await client.query(`select count(*)::int as count from "Notification" where "tenantId" = $1 and "userId" = $2 and data ->> 'event' = 'MCP_BRIEF' and "createdAt" >= $3`, [tenantId, user.id, dayStart.toISOString()]);
    if (Number(rows[0]?.count ?? 0) >= BRIEFS_PER_DAY) throw new ToolError(`Nothing was left: this person got ${BRIEFS_PER_DAY} briefs today already.`);
    await createUserNotification({ tenantId, userId: user.id, title: `Morning brief from ${caller.appName}`, message, category: "TASKS", data: { event: "MCP_BRIEF", briefId } }, client);
    // Nothing is stored for somebody who switched this kind of notification off.
    return (await client.query(`select 1 from "Notification" where "tenantId" = $1 and "userId" = $2 and data ->> 'briefId' = $3`, [tenantId, user.id, briefId])).rows.length > 0;
  });
  if (!left) throw new ToolError("Nothing was left: this person switched off 'Task reminders and SLA alerts' in their notification settings, and a brief is one of them.");
  return { left: true, for: person.name ?? null, length: message.length, ...(message !== written ? { note: "Phone numbers or email addresses were taken out, because they are hidden here." } : {}), url: `${appBaseUrlString()}/dashboard/notifications` };
}
