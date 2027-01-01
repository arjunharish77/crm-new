import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { callSettings, FIRST_CALL_STARTS, readCallSettings, readRuleSettings, ruleInput, type FirstCallMessage, type RuleInput, type RuleSettings } from "@/lib/first-call/rules";
import type { FirstCallOptions, FirstCallSetup, RuleShown, TryAnswer } from "@/lib/first-call/settings-view";
import { nextOpen } from "@/lib/first-call/times";
import { openBlanks } from "@/lib/portals/news";
import { smsReady } from "@/lib/server/sms/code";
import { writeAuditRow } from "@/lib/server/audit-write";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { newsTemplates } from "@/lib/server/portals/news";
import { portalInputError } from "@/lib/server/portals/errors";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { telephonyProviderKind } from "@/lib/telephony-config";
import { whatsAppState } from "@/lib/server/whatsapp/access";
import type { Staff } from "./access";
import { peopleFor } from "./people";
import { ruleFor, type StoredRule } from "./start";
import { FirstCallError, loadCallSettings, loadClock, openCallOf } from "./store";
import { liveLead } from "@/lib/server/live-lead";

// Settings › Calling › First calls: the rules, their order, what counts for the whole workspace, and the test with a
// real lead. For admins only: the routes ask for that.

const MOST_RULES = 50;
const PERSON = `coalesce(nullif(trim(u.name), ''), u.email)`;
/** Somebody who can be asked: never a partner. */
const CAN_CALL = `u.status = 'ACTIVE' and u."deletedAt" is null and not exists (select 1 from "Role" r where r.id = u."roleId" and r.permissions->>'isPartnerRole' = 'true')`;

type RuleRow = StoredRule & { isActive: boolean; version: number; open: number };
const RULES = `select r.id, r.name, r."isActive", r.module, r."opportunityTypeId", r.starts, r.conditions, r.settings, r.version, (select count(*)::int from "FirstCall" f where f."tenantId" = r."tenantId" and f."ruleId" = r.id and f."endedAt" is null) as open
  from "FirstCallRule" r where r."tenantId" = $1`;
const loadRules = async (tenantId: string, client?: Queryable) => (await query<RuleRow>(`${RULES} order by r.position, r."createdAt", r.id`, [tenantId], client)).map((row) => ({ ...row, settings: readRuleSettings(row.settings) }));

async function phoneState(tenantId: string): Promise<FirstCallOptions["phone"]> {
  const row = await queryOne<{ provider: string | null; url: string | null; isActive: boolean }>(`select config->>'provider' as provider, config->>'clickToCallUrl' as url, "isActive" from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`, [tenantId]);
  const kind = telephonyProviderKind(row?.provider ?? "");
  if (kind !== "plivo" && kind !== "custom") return "BY_HAND";
  return !row?.isActive ? "OFF" : kind === "plivo" || row.url ? "DIALS" : "BY_HAND";
}

/** `reader`: whoever sees them. Nobody from whom the lead's source is hidden gets the names of the sources; a check doesn't need them. */
async function firstCallOptions(tenantId: string, reader?: Staff): Promise<FirstCallOptions> {
  const [teams, people, opportunityTypes, bots, templates, phone, sms, whatsapp, counts, sources] = await Promise.all([
    query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 and "isActive" order by name limit 1000`, [tenantId]),
    query<{ id: string; name: string }>(`select u.id, ${PERSON} as name from "User" u where u."tenantId" = $1 and ${CAN_CALL} order by 2 limit 2000`, [tenantId]),
    query<{ id: string; name: string }>(`select id, name from "OpportunityType" where "tenantId" = $1 and "isActive" order by name limit 500`, [tenantId]),
    isModuleEnabledForTenant(tenantId, "VOICE_BOT").then((on) => (on ? query<{ id: string; name: string }>(`select id, name from "VoiceBot" where "tenantId" = $1 and status = 'LIVE' and "archivedAt" is null order by lower(name) limit 200`, [tenantId]) : [])),
    newsTemplates(tenantId), phoneState(tenantId), smsReady(tenantId).catch(() => false),
    withTransaction({ id: "", tenantId }, async (tx) => (await whatsAppState(tx, tenantId)) === "ON").catch(() => false),
    queryOne<{ pages: number; holidays: number }>(`select (select count(*)::int from "BookingPage" where "tenantId" = $1 and "isActive") as pages, (select count(*)::int from "VoiceBotHoliday" where "tenantId" = $1 and date >= current_date) as holidays`, [tenantId]),
    !reader || isFieldHidden(reader as never, "leads", "source") ? [] : query<{ source: string }>(`select trim(source) as source from "Lead" where "tenantId" = $1 and ${liveLead()} and nullif(trim(source), '') is not null group by 1 order by count(*) desc, 1 limit 100`, [tenantId]),
  ]);
  return { sources: sources.map((row) => row.source), teams, people, opportunityTypes, bots, templates, phone, sms, whatsapp, bookingPages: !!counts?.pages, holidays: counts?.holidays ?? 0 };
}

const MESSAGES = [["missed", "After a call nobody answered"], ["afterHours", "After hours"], ["bot", "With the voice bot"]] as const;
const messageOf = (settings: RuleSettings, key: (typeof MESSAGES)[number][0]): FirstCallMessage => (key === "bot" ? settings.bot.message : settings[key]);
const pathOf = (key: (typeof MESSAGES)[number][0]) => (key === "bot" ? "bot.message" : key);

/** What is wrong with one message as it is chosen now, in words, or null. */
function messageProblem(channel: "sms" | "whatsapp", choice: NonNullable<FirstCallMessage["sms"]> & { numberId?: string | null }, options: FirstCallOptions): string | null {
  const template = options.templates[channel].find((entry) => entry.id === choice.templateId);
  if (!template) return "Its template can't be sent any more. Choose another one.";
  if (template.note) return template.note;
  if (openBlanks(template.fields.map((field) => field.key), choice as never).length) return "Choose what fills every blank of the template.";
  if (choice.numberId && !template.numbers?.some((number) => number.id === choice.numberId)) return "This template can't be sent from the chosen number.";
  return Object.values(choice.blanks).some((blank) => blank.from === "link" || blank.from === "linkEnd") && !options.bookingPages ? "It holds a booking link, but no booking page is open." : null;
}

/** What the rule names that isn't there, by the box it belongs to. */
function wrongIn(rule: RuleInput, options: FirstCallOptions): Record<string, string> {
  const wrong: Record<string, string> = {}, { settings } = rule, has = (list: Array<{ id: string }>, id: string | null) => !!id && list.some((one) => one.id === id);
  if (rule.module === "OPPORTUNITY" && !has(options.opportunityTypes, rule.opportunityTypeId)) wrong.opportunityTypeId = "Choose an opportunity type that is in use.";
  if (settings.people.from === "TEAM" && !has(options.teams, settings.people.teamId)) wrong["settings.people.teamId"] = "Choose a team that is there.";
  if (settings.people.from === "PEOPLE" && !settings.people.userIds.some((id) => has(options.people, id))) wrong["settings.people.userIds"] = "Choose people who work here.";
  if (settings.how === "BOT" && !has(options.bots, settings.bot.id)) wrong["settings.bot.id"] = "Choose a voice bot that is live.";
  for (const [key] of MESSAGES) for (const channel of ["whatsapp", "sms"] as const) {
    const choice = messageOf(settings, key)[channel], problem = choice && (key !== "bot" || settings.how === "BOT") ? messageProblem(channel, choice, options) : null;
    if (problem) wrong[`settings.${pathOf(key)}.${channel}`] = problem;
  }
  return wrong;
}

const LABELS: Record<string, string> = Object.fromEntries(MESSAGES.flatMap(([key, label]) => [[`settings.${pathOf(key)}.whatsapp`, `${label}, WhatsApp: `], [`settings.${pathOf(key)}.sms`, `${label}, SMS: `]]));
function shown(row: RuleRow, options: FirstCallOptions): RuleShown {
  const rule = { ...row, conditions: row.conditions as RuleInput["conditions"] }, problems = Object.entries(wrongIn(rule, options)).map(([path, words]) => `${LABELS[path] ?? ""}${words}`);
  if (row.settings.how === "RING" && options.phone !== "DIALS") problems.push("The phone system doesn't start calls, so no phone rings by itself.");
  if (row.settings.how === "BOT" && options.phone !== "DIALS") problems.push("The phone system doesn't start calls, so the voice bot can't call.");
  return { ...rule, problems };
}

export async function firstCallSetup(user: Staff): Promise<FirstCallSetup> {
  const { tenantId } = user;
  const [rows, row, options] = await Promise.all([loadRules(tenantId), queryOne<{ settings: unknown; version: number }>(`select settings, version from "FirstCallSetting" where "tenantId" = $1`, [tenantId]), firstCallOptions(tenantId, user)]);
  return { rules: rows.map((rule) => shown(rule, options)), settings: readCallSettings(row?.settings), settingsVersion: row?.version ?? 0, options };
}

const checked = <T>(schema: z.ZodType<T>, raw: unknown): T => { const result = schema.safeParse(raw); if (!result.success) throw portalInputError(result.error); return result.data; };
const CHANGED = () => new FirstCallError("Somebody else changed this in the meantime. Close the window and open it again.", 409);
const GONE = () => new FirstCallError("This rule isn't there any more.", 404);
const lockRules = (tx: Queryable, tenantId: string) => execute(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`first-call-rules:${tenantId}`], tx);

async function readRule(tenantId: string, raw: unknown): Promise<RuleInput> {
  const rule = checked(ruleInput, raw), wrong = wrongIn(rule, await firstCallOptions(tenantId));
  if (Object.keys(wrong).length) throw new FirstCallError(Object.keys(wrong).length === 1 ? Object.entries(wrong).map(([path, words]) => `${LABELS[path] ?? ""}${words}`)[0] : "Some of this can't be saved. Check the marked fields.", 400, { fields: wrong });
  return rule;
}
const valuesOf = (rule: RuleInput) => [rule.name, rule.isActive, rule.module, rule.module === "OPPORTUNITY" ? rule.opportunityTypeId : null, rule.starts, JSON.stringify(rule.conditions), JSON.stringify(rule.settings)];
const told = (rule: Pick<RuleRow, "name" | "isActive" | "module" | "opportunityTypeId" | "starts" | "conditions" | "settings">) => ({ name: rule.name, isActive: rule.isActive, module: rule.module, opportunityTypeId: rule.opportunityTypeId, starts: rule.starts, conditions: rule.conditions, settings: rule.settings });

export async function createRule(user: Staff, raw: unknown): Promise<string> {
  const rule = await readRule(user.tenantId, raw), id = randomUUID();
  await withTransaction(user as never, async (tx) => {
    await lockRules(tx, user.tenantId);
    const { count, last } = (await queryOne<{ count: number; last: number }>(`select count(*)::int as count, coalesce(max(position), 0)::int as last from "FirstCallRule" where "tenantId" = $1`, [user.tenantId], tx))!;
    if (count >= MOST_RULES) throw new FirstCallError(`There can be at most ${MOST_RULES} rules. Delete one you no longer need.`, 409);
    await execute(`insert into "FirstCallRule" (id, "tenantId", name, "isActive", module, "opportunityTypeId", starts, conditions, settings, position, "createdBy") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`, [id, user.tenantId, ...valuesOf(rule), last + 1, user.id], tx);
    await writeAuditRow(user as never, { action: "CREATE", entityType: "FIRST_CALL_RULE", entityId: id, after: told(rule) }, tx);
  });
  return id;
}

/** Calls that are waiting keep the rule as it was when they began. */
export async function saveRule(user: Staff, id: string, raw: unknown): Promise<void> {
  const { version, ...body } = checked(z.looseObject({ version: z.number().int() }), raw), rule = await readRule(user.tenantId, body);
  await withTransaction(user as never, async (tx) => {
    const before = await queryOne<RuleRow>(`select * from "FirstCallRule" where "tenantId" = $1 and id = $2 for update`, [user.tenantId, id], tx);
    if (!before) throw GONE();
    if (before.version !== version) throw CHANGED();
    await execute(`update "FirstCallRule" set name = $3, "isActive" = $4, module = $5, "opportunityTypeId" = $6, starts = $7, conditions = $8, settings = $9, version = version + 1, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [user.tenantId, id, ...valuesOf(rule)], tx);
    await writeAuditRow(user as never, { action: "UPDATE", entityType: "FIRST_CALL_RULE", entityId: id, before: told(before), after: told(rule) }, tx);
  });
}

/** On or off, from the list. A rule whose team, bot or template is gone can only be switched off. */
export async function switchRule(user: Staff, id: string, raw: unknown): Promise<void> {
  const { isActive } = checked(z.strictObject({ isActive: z.boolean() }), raw);
  const row = (await loadRules(user.tenantId)).find((rule) => rule.id === id);
  if (!row) throw GONE();
  if (isActive) {
    const wrong = Object.entries(wrongIn({ ...row, conditions: row.conditions as RuleInput["conditions"] }, await firstCallOptions(user.tenantId)));
    if (wrong.length) throw new FirstCallError(`This rule can't be switched on yet. ${LABELS[wrong[0][0]] ?? ""}${wrong[0][1]}`, 409);
  }
  await withTransaction(user as never, async (tx) => {
    const changed = await queryOne(`update "FirstCallRule" set "isActive" = $3, version = version + 1, "updatedAt" = now() where "tenantId" = $1 and id = $2 and "isActive" <> $3 returning id`, [user.tenantId, id, isActive], tx);
    if (changed) await writeAuditRow(user as never, { action: "UPDATE", entityType: "FIRST_CALL_RULE", entityId: id, before: { name: row.name, isActive: !isActive }, after: { name: row.name, isActive } }, tx);
  });
}

export async function deleteRule(user: Staff, id: string): Promise<void> {
  await withTransaction(user as never, async (tx) => {
    const before = await queryOne<RuleRow>(`delete from "FirstCallRule" where "tenantId" = $1 and id = $2 returning *`, [user.tenantId, id], tx);
    if (before) await writeAuditRow(user as never, { action: "DELETE", entityType: "FIRST_CALL_RULE", entityId: id, before: told(before) }, tx);
  });
}

/** The first rule that fits counts, so their order is part of what they do. */
export async function orderRules(user: Staff, raw: unknown): Promise<void> {
  const { ids } = checked(z.strictObject({ ids: z.array(z.string().max(64)).max(MOST_RULES) }), raw);
  await withTransaction(user as never, async (tx) => {
    await lockRules(tx, user.tenantId);
    const now = await query<{ id: string; name: string }>(`select id, name from "FirstCallRule" where "tenantId" = $1 order by position, "createdAt", id for update`, [user.tenantId], tx);
    if (now.length !== ids.length || new Set(ids).size !== ids.length || !now.every((rule) => ids.includes(rule.id))) throw new FirstCallError("The rules changed in the meantime. Reload the page and try again.", 409);
    if (now.every((rule, at) => rule.id === ids[at])) return;
    await execute(`update "FirstCallRule" r set position = o.place from unnest($2::text[]) with ordinality as o(id, place) where r."tenantId" = $1 and r.id = o.id`, [user.tenantId, ids], tx);
    const names = (order: string[]) => order.map((id) => now.find((rule) => rule.id === id)!.name);
    await writeAuditRow(user as never, { action: "UPDATE", entityType: "FIRST_CALL_RULE", entityId: "order", before: { order: names(now.map((rule) => rule.id)) }, after: { order: names(ids) } }, tx);
  });
}

export async function saveCallSettings(user: Staff, raw: unknown): Promise<void> {
  const { version, ...body } = checked(z.looseObject({ version: z.number().int().min(0) }), raw), next = checked(callSettings, body);
  await withTransaction(user as never, async (tx) => {
    await lockRules(tx, user.tenantId);
    const before = await queryOne<{ settings: unknown; version: number }>(`select settings, version from "FirstCallSetting" where "tenantId" = $1`, [user.tenantId], tx);
    if ((before?.version ?? 0) !== version) throw CHANGED();
    await execute(`insert into "FirstCallSetting" ("tenantId", settings, "updatedBy") values ($1, $2, $3) on conflict ("tenantId") do update set settings = excluded.settings, version = "FirstCallSetting".version + 1, "updatedBy" = excluded."updatedBy", "updatedAt" = now()`, [user.tenantId, JSON.stringify(next), user.id], tx);
    await writeAuditRow(user as never, { action: "UPDATE", entityType: "FIRST_CALL_SETTING", entityId: user.tenantId, before: readCallSettings(before?.settings), after: next }, tx);
  });
}

// ---- What would happen with this lead ------------------------------------------------------------------------------

const JUST_SPOKE = 30;
const tryInput = z.strictObject({ leadId: z.string().min(1).max(64), start: z.enum(FIRST_CALL_STARTS) });

/** Changes nothing: the same functions as a real first call, up to the first person who would be asked. */
export async function tryRules(user: Staff, raw: unknown): Promise<TryAnswer> {
  const { leadId, start } = checked(tryInput, raw), { tenantId } = user;
  const lead = await queryOne<{ name: string | null; phone: string | null; ownerId: string | null }>(`select name, phone, "ownerId" from "Lead" where "tenantId" = $1 and id::text = $2 and "deletedAt" is null`, [tenantId, leadId]);
  if (!lead) throw new FirstCallError("Choose a lead.", 400, { fields: { leadId: "Choose a lead" } });
  // A lead that comes in with an opportunity has one call for both: its newest one stands for that here.
  const opportunity = await queryOne<{ id: string; title: string | null }>(`select id, title from "Opportunity" where "tenantId" = $1 and "leadId" = $2 and "deletedAt" is null order by "createdAt" desc limit 1`, [tenantId, leadId]);
  const target = { leadId, opportunityId: opportunity?.id ?? null }, all = (await loadRules(tenantId)).filter((rule) => rule.starts.includes(start));
  const rule = await ruleFor(tenantId, all.filter((one) => one.isActive), target), off: string[] = [];
  for (const one of all) if (!one.isActive && (await ruleFor(tenantId, [one], target))) off.push(one.name);
  const answer: TryAnswer = { lead: lead.name || "This lead", start, opportunity: opportunity ? opportunity.title || "Opportunity" : null, rule: rule && { id: rule.id, name: rule.name }, off, at: null, people: [], stops: null };
  if (!rule) return answer;
  const [{ awayAfter }, clock, waiting, spoke] = await Promise.all([
    loadCallSettings(tenantId), loadClock(tenantId), openCallOf(tenantId, leadId),
    queryOne(`select id from "FirstCall" where "tenantId" = $1 and "leadId" = $2 and "reachedAt" > now() - make_interval(mins => $3)`, [tenantId, leadId, JUST_SPOKE]),
  ]);
  const now = new Date(), opens = nextOpen(rule.settings.hours, clock.holidays, clock.zone, now);
  const people = await peopleFor(undefined, { id: "", tenantId, leadId, opportunityId: target.opportunityId, ownerOf: rule.module, settings: rule.settings, takenBy: null, firstOwnerId: lead.ownerId }, awayAfter, now);
  answer.people = people.slice(0, 50).map(({ id, name, state, isOwner }) => ({ id, name, state, isOwner }));
  answer.at = opens && opens.getTime() > now.getTime() ? opens.toISOString() : null;
  answer.stops = waiting ? "They are waiting for a first call already, so no second one starts." : spoke ? "Somebody spoke to them in the last half hour, so no call starts." : !lead.phone?.trim() ? "They have no phone number, so they can't be called." : !opens ? "The rule has no working time in the next four weeks." : null;
  return answer;
}
