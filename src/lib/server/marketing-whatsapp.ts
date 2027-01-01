import { randomUUID } from "node:crypto";
import { query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { displayPhone } from "@/lib/phone-client";
import { CLOSED_LEAD, CLOSED_OPPORTUNITY } from "@/lib/closed-links";
import { countLeadAudienceForTenant, filterVisibleLeadIds, listLeadAudiencePageForTenant, type LeadAudienceQuery } from "@/lib/repositories/leads-postgres";
import { countOpportunityAudienceForTenant } from "@/lib/repositories/opportunities-postgres";
import { opportunitiesWithLeads, opportunityAudiencePage, readPerOpportunity, shownLeadName, shownOpportunityTitle, type CampaignOpportunity, type OpportunityAudience } from "@/lib/server/campaign-opportunities";
import { exclusionWindowToday, nextQuietHoursExit } from "@/lib/server/communications";
import { createAuditLog } from "@/lib/server/crm";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { isLeadPhoneHiddenFor } from "@/lib/server/field-permissions";
import { leadMarketingCounts } from "@/lib/server/marketing-frequency";
import { createUserNotification } from "@/lib/server/notifications";
import { getTenantPhoneSettings } from "@/lib/server/phone";
import { isFieldHidden } from "@/lib/server/record-privacy";
import { contactLeadIds, openRecordIds } from "@/lib/server/open-links";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { requireWhatsApp, WhatsAppError, whatsAppState, writesThroughOpportunity, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { openChatWithLead, shownText } from "@/lib/server/whatsapp/conversations";
import { campaignValuesFor } from "@/lib/server/whatsapp/shown-message";
import { dispatchMessage, storeMessage, withinSendLimit } from "@/lib/server/whatsapp/messages";
import { numberForNewChat } from "@/lib/server/whatsapp/numbers";
import { logEvent } from "@/lib/server/logger";
import { signalChat, syncTimeline } from "@/lib/server/whatsapp/store";
import { closedLeadSources, mergeCatalogue, offerHasEnded, systemTemplateSources, systemTemplateValues } from "@/lib/server/whatsapp/blanks";
import { TEMPLATE_COLUMNS, type TemplateRow } from "@/lib/server/whatsapp/templates";
import { blankRules, idList, sourceLabel, templateOnNumber, type BlankRule } from "@/lib/whatsapp/blanks";
import { blankSources, hiddenBlanksOf, valuesForViewer } from "@/lib/whatsapp/hidden-merge";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import {
  audienceCheck, campaignMessageKey, campaignPace, campaignRecords, campaignResults, CAMPAIGN_HOLDS, canTestCampaign, feedRoom, frequencyCaps, holdFromQueue, leftOutReason, overFrequencyLimit, recordWord, RECIPIENT_FILTERS, recipientStatus,
  sendablePhone, sendDelaySeconds, TEST_REFUSALS, TEST_SENDS_A_DAY, whatsAppCampaignRoute, WhatsAppCampaignError,
  type AudienceCheck, type CampaignHold, type CampaignRecords, type CampaignResults, type FrequencyCaps, type FrequencyCounts, type LeftOutReason, type RecipientFilter, type ResultGroup, type WhatsAppCampaignRoute,
} from "@/lib/whatsapp/campaigns";
import type { MessageStatus } from "@/lib/whatsapp/rules";
import { expiryWords, missingTemplateValues, renderTemplate, templateBlockedReason, type TemplateField, type TemplatePreview, type TemplateValue } from "@/lib/whatsapp/templates";
import { liveLead } from "@/lib/server/live-lead";

// A WhatsApp campaign through the workspace's own WhatsApp account (owner decision W11, 25 Dec 2026).
// The campaign engine (marketing-communications.ts) keeps what it had: the campaign, its approval, its
// audience, the launch that carries on in the worker, pause and stop. This file is the part that differs
// from the generic-provider route: each lead gets a normal WhatsApp message in its own chat
// (whatsapp/messages.ts stores and sends it), the campaign's figures are read from those messages, and
// only a minute's worth of messages waits in the WhatsApp queue at a time.
// It goes to leads, or to opportunities (owner decision, 27 Dec 2026): then the message goes to the opportunity's
// own phone, which is its lead's, in that lead's chat, once for each student, whether or not anyone here can
// open the lead.

type CampaignUser = { id: string; tenantId: string | null; isTenantAdmin?: boolean; isPlatformAdmin?: boolean; role?: unknown };
type CampaignRow = { id: string; name: string | null; channel: string; fallbackConfig?: unknown; throttlePerMinute?: unknown; quietHours?: Record<string, unknown> | null; audienceType?: string; audienceConfig?: unknown };
type LeadRow = { id: string; name: string | null; phone: string | null; phoneReviewReason: string | null; doNotWhatsapp: boolean | null; ownerId: string | null } & Record<string, unknown>;
/** Who a campaign goes to: leads, or the opportunities the person sending can see. */
export type WhatsAppAudience = { kind: "leads"; query: LeadAudienceQuery } | ({ kind: "opportunities" } & OpportunityAudience);
/** One record of the audience. An opportunity comes with its lead; a lead that is gone has no phone, so nothing is sent. */
type Subject = { entityType: "LEAD" | "OPPORTUNITY"; id: string; lead: LeadRow; opportunity: Pick<CampaignOpportunity, "title" | "typeId"> | null };
const leadSubject = (lead: LeadRow): Subject => ({ entityType: "LEAD", id: String(lead.id), lead, opportunity: null });
const opportunitySubject = ({ id, title, typeId, leadId, lead }: CampaignOpportunity): Subject => ({ entityType: "OPPORTUNITY", id, lead: (lead ?? { id: leadId }) as LeadRow, opportunity: { title, typeId } });
const recordsIn = (audience: WhatsAppAudience | null): CampaignRecords => (audience?.kind === "opportunities" ? "OPPORTUNITIES" : "LEADS");

/** One page of the audience in id order. `lastId`: the last one read; null when there are no more. */
async function audiencePage(user: CampaignUser, audience: WhatsAppAudience, afterId: string | null, size: number): Promise<{ subjects: Subject[]; lastId: string | null }> {
  if (audience.kind === "opportunities") {
    const page = await opportunityAudiencePage(user as never, audience, afterId, size);
    return { subjects: page.items.map(opportunitySubject), lastId: page.lastId };
  }
  const leads = (await listLeadAudiencePageForTenant(user as never, audience.query, afterId, size)) as LeadRow[];
  return { subjects: leads.map(leadSubject), lastId: leads.length === size ? String(leads[leads.length - 1].id) : null };
}

const NUMBERS = `from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c."tenantId" = n."tenantId" and c.status = 'ACTIVE' where n."tenantId" = $1 and n."isActive"`;
/** A campaign's own messages (alias m): the mark storeMessage leaves in the template snapshot. */
const OF_CAMPAIGN = `m."templateSnapshot" -> 'campaign' ->> 'id'`;
/** The message of a recipient row (alias r), by its primary key. */
const MESSAGE_JOIN = `left join public."WhatsAppMessage" m on m."tenantId" = r."tenantId" and m.id = r.metadata ->> 'whatsappMessageId'`;
/** The customer wrote in that chat after the campaign's message went out (within a week). */
const REPLIED = `(m."sentAt" is not null and exists (select 1 from public."WhatsAppMessage" i where i."tenantId" = m."tenantId" and i."conversationId" = m."conversationId" and i.direction = 'IN'
    and i."occurredAt" >= date_trunc('second', m."sentAt") and i."occurredAt" < m."sentAt" + interval '7 days'))`;
const AUDIENCE_PAGE = 200;
/** After the last message is queued, late refusals from Meta can still arrive: the campaign completes once the queue has been empty this long. */
const SETTLE_MS = 2 * 60_000;
const LEASE_MS = 2 * 60_000;
const FAILURE_STREAK = 5;

const inTenant = <T>(user: CampaignUser, fn: (tx: Queryable) => Promise<T>) => withTransaction({ id: user.id, tenantId: requireTenantId(user) } as never, fn);

// ---- The route: our number and an approved template -----------------------------------------------------

type RouteNumber = { id: string; connectionId: string; phone: string; name: string | null };
/** `offerEnded`: the template's limited-time offer ends at a date and time that has passed (W15). */
type LoadedRoute = { number: RouteNumber | null; template: TemplateRow | null; problem: CampaignHold | null; unmatched: TemplateField[]; offerEnded: boolean };

async function loadRoute(tx: Queryable, tenantId: string, route: WhatsAppCampaignRoute): Promise<LoadedRoute> {
  const number = (await tx.query<RouteNumber>(`select n.id, n."connectionId", n."displayPhone" as phone, n."verifiedName" as name ${NUMBERS} and n.id = $2`, [tenantId, route.numberId])).rows[0] ?? null;
  const template = (await tx.query<TemplateRow>(`select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t where t."tenantId" = $1 and t.id = $2`, [tenantId, route.templateId])).rows[0] ?? null;
  // The same rule as the chat's template list: approved, not hidden, nothing the CRM can't fill, from the number's own account.
  // A login-code template is never a campaign's, a catalogue template nobody's (W15).
  const sendable = !!template && !template.isHidden && !templateBlockedReason(template, "campaign") && (!number || template.connectionId === number.connectionId);
  // A campaign has nobody to type a value: every blank needs a default (W12), whatever its switch says.
  const unmatched = template ? blankRules(template).filter((rule) => !rule.hasDefault).map((rule) => ({ key: rule.key, label: rule.label, kind: rule.kind })) : [];
  // An admin can limit a template to some of its account's numbers (W14): said in its own words, not as "Meta no longer accepts it".
  const offNumber = sendable && !!template && !!number && !templateOnNumber(template, number);
  const offerEnded = sendable && !!template && (await offerHasEnded(tx, tenantId, template));
  return { number, template, problem: !number ? "NUMBER_UNAVAILABLE" : !sendable ? "TEMPLATE_UNAVAILABLE" : offNumber ? "TEMPLATE_NOT_ON_NUMBER" : null, unmatched, offerEnded };
}

/** Where a blank's value comes from, in words for the campaign form; null when it has no default yet. */
function blankFrom(rule: BlankRule, names: ReadonlyMap<string, string>): string | null {
  if (!rule.hasDefault) return null;
  if (rule.kind === "file") return `The file "${rule.file?.fileName ?? ""}"`;
  if (rule.kind === "location") return `The place ${rule.location?.name ? `"${rule.location.name}"` : `${rule.location?.latitude}, ${rule.location?.longitude}`}`;
  if (rule.kind === "expiry") return `Ends ${expiryWords(`${rule.source}:${rule.value}`) ?? "at a set time"}${rule.source === "at" ? " (workspace time)" : ""}`;
  return rule.source === "text" ? `The words "${rule.value}"` : `${sourceLabel(rule.source, names)}${rule.fallback ? `, or "${rule.fallback}" when that is empty` : ""}`;
}

const templateText = (template: TemplateRow) => { const text = renderTemplate(template.components, {}, template.category); return [text.header, text.body, text.footer].filter(Boolean).join("\n\n"); };

/**
 * Checked when a campaign is saved: the number and template are this workspace's and can send. Returns the
 * template's own words for the campaign's `body`, so the campaign's page has something to show.
 */
export async function assertWhatsAppRouteForSave(tx: Queryable, tenantId: string, input: { fallbackConfig?: unknown; audienceType?: unknown; campaignType?: unknown }): Promise<{ body: string } | null> {
  const route = whatsAppCampaignRoute({ channel: "WHATSAPP", fallbackConfig: input.fallbackConfig });
  if (!route) return null;
  if (String(input.audienceType ?? "LEAD_LIST").toUpperCase() === "MANUAL") throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_AUDIENCE");
  if (input.campaignType === "DRIP") throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_ONE_MESSAGE");
  if ((await whatsAppState(tx, tenantId)) === "OFF") throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_OFF");
  const loaded = await loadRoute(tx, tenantId, route);
  if (!loaded.number) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_NUMBER");
  if (loaded.problem === "TEMPLATE_NOT_ON_NUMBER") throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEMPLATE_NUMBER");
  if (loaded.problem || !loaded.template) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEMPLATE");
  return { body: templateText(loaded.template) };
}

/** Checked when a campaign is launched: everything a save checks, WhatsApp isn't paused, and every blank has a field. */
export async function assertWhatsAppCampaignLaunchable(user: CampaignUser, campaign: CampaignRow): Promise<void> {
  const route = whatsAppCampaignRoute(campaign);
  if (!route) return;
  if (campaign.audienceType === "MANUAL") throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_AUDIENCE");
  await inTenant(user, async (tx) => {
    const tenantId = requireTenantId(user);
    const state = await whatsAppState(tx, tenantId);
    if (state !== "ON") throw new WhatsAppCampaignError(state === "OFF" ? "WHATSAPP_CAMPAIGN_OFF" : "WHATSAPP_CAMPAIGN_PAUSED");
    const loaded = await loadRoute(tx, tenantId, route);
    if (!loaded.number) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_NUMBER");
    if (loaded.problem === "TEMPLATE_NOT_ON_NUMBER") throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEMPLATE_NUMBER");
    if (loaded.problem) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEMPLATE");
    if (loaded.unmatched.length) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_BLANKS");
    // A limited-time offer that is already over is not launched (W15).
    if (loaded.offerEnded) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_OFFER_ENDED");
  });
}

/** What the New campaign form offers for WhatsApp: whether the workspace's own account can send, its numbers and its templates. */
export async function whatsAppCampaignOptions(user: CampaignUser) {
  const tenantId = requireTenantId(user);
  return inTenant(user, async (tx) => {
    const state = await whatsAppState(tx, tenantId);
    if (state === "OFF") return { available: false as const, paused: false, numbers: [], templates: [] };
    const numbers = (await tx.query<RouteNumber & { isDefault: boolean }>(
      `select n.id, n."connectionId", n."displayPhone" as phone, n."verifiedName" as name, n."isDefault" ${NUMBERS} order by n."isDefault" desc, n."displayPhone"`, [tenantId])).rows;
    const rows = (await tx.query<TemplateRow>(
      `select ${TEMPLATE_COLUMNS} from public."WhatsAppTemplate" t join public."WhatsAppConnection" c on c.id = t."connectionId" and c."tenantId" = t."tenantId" and c.status = 'ACTIVE'
        where t."tenantId" = $1 and not t."isHidden" and t.status = 'APPROVED' order by t.name, t.language`, [tenantId])).rows;
    const names = new Map((await mergeCatalogue(tx, tenantId)).map((field) => [field.source, field.label]));
    const templates = rows.filter((row) => !templateBlockedReason(row, "campaign")).map((row) => ({
      id: row.id, connectionId: row.connectionId, name: row.name, language: row.language, category: row.category, components: row.components,
      /** The numbers it may be sent from; null for every number of its account (W14). */
      numberIds: idList(row.numberIds),
      // Where each blank's value comes from (its default, W12); null when it has none yet.
      fields: blankRules(row).map((rule) => ({ key: rule.key, label: rule.label, from: blankFrom(rule, names) })),
    }));
    return { available: numbers.length > 0, paused: state === "PAUSED", numbers, templates };
  });
}

// ---- Who gets it, and who is left out -------------------------------------------------------------------

type SendingRules = { caps: FrequencyCaps | null; noMarketingToday: boolean; timeZone: string };

async function sendingRules(client: Queryable, tenantId: string): Promise<SendingRules> {
  const row = (await client.query<{ dailyCapPerContact: unknown; weeklyCapPerContact: unknown; monthlyCapPerContact: unknown; channelCaps: unknown; exclusionWindows: unknown }>(
    `select "dailyCapPerContact", "weeklyCapPerContact", "monthlyCapPerContact", "channelCaps", "exclusionWindows" from "MarketingFatigueSettings" where "tenantId" = $1`, [tenantId])).rows[0];
  const timeZone = await getTenantTimeZone(tenantId, client);
  const today = exclusionWindowToday(timeZone);
  const windows = Array.isArray(row?.exclusionWindows) ? (row.exclusionWindows as Array<{ startDate?: string; endDate?: string }>) : [];
  return { caps: frequencyCaps(row), noMarketingToday: windows.some((window) => !!window?.startDate && !!window?.endDate && window.startDate <= today && today <= window.endDate), timeZone };
}

type Checker = { tenantId: string; numberId: string; template: TemplateRow; caps: FrequencyCaps | null; campaignId: string | null };
type Checked = Subject & { phone: string | null; reason: LeftOutReason | null; values: Record<string, TemplateValue> };

async function checker(tx: Queryable, tenantId: string, numberId: string, template: TemplateRow, rules: SendingRules, campaignId: string | null = null): Promise<Checker> {
  return { tenantId, numberId, template, caps: rules.caps, campaignId };
}

/**
 * One page of the audience, each lead or opportunity with the reason it is left out or the values that fill the template.
 * The same function answers the check before launch and decides at sending time, so the two agree.
 * `taken`: numbers already given to an earlier lead of the same audience (two leads can share a number;
 * the first one gets the message, in its chat). Of a lead's opportunities, the first one that isn't left out
 * for another reason gets it.
 */
async function checkLeads(tx: Queryable, check: Checker, subjects: Subject[], taken: Map<string, string>): Promise<Checked[]> {
  const { tenantId } = check;
  const leads = subjects.map((subject) => subject.lead);
  const phones = leads.map((lead) => sendablePhone(lead));
  const known = phones.filter((phone): phone is string => !!phone);
  const digits = (phone: string) => phone.replace(/\D/g, "");
  const chats = new Map<string, { optedOut: boolean; leadId: string | null; got: boolean }>();
  const stopped = new Set<string>();
  if (known.length) {
    // `got`: this chat already has a message of this campaign. The chat is the phone, so this holds when the
    // lead it went to was merged into another lead of the audience, or deleted, while the campaign runs.
    for (const row of (await tx.query<{ phone: string; optedOut: boolean; leadId: string | null; got: boolean }>(
      `select c."contactPhone" as phone, c."optedOutAt" is not null as "optedOut",
              (select l.id from "Lead" l where l.id = c."leadId" and l."tenantId" = $1 and l."deletedAt" is null) as "leadId",
              ($4::text is not null and exists (select 1 from public."WhatsAppMessage" m where m."tenantId" = $1 and m."conversationId" = c.id and ${OF_CAMPAIGN} = $4)) as got
         from public."WhatsAppConversation" c where c."tenantId" = $1 and c."numberId" = $2 and c."contactPhone" = any($3::text[])`, [tenantId, check.numberId, known, check.campaignId])).rows) chats.set(row.phone, row);
    for (const row of (await tx.query<{ digits: string }>(
      `select regexp_replace(address, '[^0-9]', '', 'g') as digits from "CommunicationSuppression" where "tenantId" = $1 and channel = 'WHATSAPP' and regexp_replace(address, '[^0-9]', '', 'g') = any($2::text[])`,
      [tenantId, known.map(digits)])).rows) stopped.add(row.digits);
  }
  const ids = [...new Set(leads.map((lead) => String(lead.id)))];
  const about = subjects.filter((subject) => subject.opportunity);
  // Opportunities: this campaign's message for that student exists already. Asked by lead as well as by phone
  // (`got`), as the phone can have changed while the campaign runs.
  const had = new Set(about.length && check.campaignId ? (await tx.query<{ key: string }>(
    `select "idempotencyKey" as key from public."WhatsAppMessage" where "tenantId" = $1 and "idempotencyKey" = any($2::text[])`, [tenantId, ids.map((id) => campaignMessageKey(check.campaignId!, id))])).rows.map((row) => row.key) : []);
  // What the limits count is said, and read, in one place for both WhatsApp routes (owner's answer 12):
  // every message the CRM queued for the lead, and the templates campaigns and automations sent through
  // the WhatsApp account. People's own chat messages are answers, not marketing, and are not counted.
  const counts: Map<string, FrequencyCounts> = check.caps && ids.length ? await leadMarketingCounts(tenantId, ids, "WHATSAPP", tx) : new Map();
  // Every blank's default (W12). Nobody is sending, so the lead's owner stands in for "the sender", and an
  // opportunity blank reads the lead's open opportunity that was changed most recently (W13). A campaign to
  // opportunities reads the very one it is for.
  const filled = about.length
    ? await readPerOpportunity(about, (group, opportunities) => systemTemplateValues(tx, tenantId, check.template, { leads: group, opportunities }))
    : await systemTemplateValues(tx, tenantId, check.template, { leads, opportunities: "LATEST_OPEN" });
  return subjects.map((subject, index) => {
    const { lead } = subject;
    const phone = phones[index];
    const chat = phone ? chats.get(phone) : undefined;
    const earlier = phone ? taken.get(phone) : undefined;
    const values = filled.get(subject.id) ?? {};
    const sameStudent = !!subject.opportunity && (earlier === String(lead.id) || (!!chat?.got && chat.leadId === lead.id) || (!!check.campaignId && had.has(campaignMessageKey(check.campaignId, String(lead.id)))));
    const reason = leftOutReason({
      phone, doNotWhatsapp: lead.doNotWhatsapp === true, optedOut: !!chat?.optedOut || (!!phone && stopped.has(digits(phone))),
      numberTaken: (!!chat?.leadId && chat.leadId !== lead.id) || !!chat?.got || (!!earlier && earlier !== lead.id), sameStudent,
      overLimit: overFrequencyLimit(check.caps, counts.get(String(lead.id))), emptyBlanks: missingTemplateValues(check.template.components, values, check.template.category).length,
    });
    if (!reason && phone) taken.set(phone, String(lead.id));
    return { ...subject, phone, reason, values };
  });
}

export type WhatsAppAudienceCheck = {
  /** What the audience holds. */
  records: CampaignRecords;
  check: AudienceCheck;
  /** The template as one real lead of the audience would get it. `leadName` is hidden where names are; `title`: the opportunity it is for. */
  /** `hiddenPart`: a blank is filled from a field hidden from the person asking, and shows a placeholder (the customer gets the real value). */
  preview: { leadName: string | null; title?: string; text: TemplatePreview; wouldGet: boolean; hiddenPart?: boolean } | null;
  /** What stops the campaign as a whole, in words; empty when it can go. */
  problems: string[];
  notes: string[];
  from: { phone: string; name: string | null } | null;
  template: { name: string; language: string; category: string } | null;
  pace: number;
};

/**
 * The check before launch: how many leads or opportunities get the template, and how many are left out and why. Reads the
 * whole audience, as the person asking may see it, in pages; a very large audience stops at the time limit
 * and says how many were looked at (the same rules apply to the rest when it sends).
 */
export async function checkWhatsAppCampaignAudience(user: CampaignUser, campaign: CampaignRow, audience: WhatsAppAudience | null, options: { timeBudgetMs?: number } = {}): Promise<WhatsAppAudienceCheck> {
  const tenantId = requireTenantId(user);
  const route = whatsAppCampaignRoute(campaign);
  const pace = campaignPace(campaign.throttlePerMinute);
  const records = recordsIn(audience);
  const empty: WhatsAppAudienceCheck = { records, check: audienceCheck(0, 0, {}), preview: null, problems: [], notes: [], from: null, template: null, pace };
  if (!route) return { ...empty, problems: ["Choose the number to send from and a template."] };
  const setup = await inTenant(user, async (tx) => {
    const state = await whatsAppState(tx, tenantId);
    const loaded = await loadRoute(tx, tenantId, route);
    const rules = await sendingRules(tx, tenantId);
    return { state, loaded, rules, check: loaded.template && loaded.number ? await checker(tx, tenantId, loaded.number.id, loaded.template, rules) : null };
  });
  const { loaded, rules } = setup;
  const problems: string[] = [];
  if (setup.state === "OFF") problems.push(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_OFF").userMessage);
  else if (setup.state === "PAUSED") problems.push(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_PAUSED").userMessage);
  if (!loaded.number) problems.push(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_NUMBER").userMessage);
  else if (loaded.problem) problems.push(new WhatsAppCampaignError(loaded.problem === "TEMPLATE_NOT_ON_NUMBER" ? "WHATSAPP_CAMPAIGN_TEMPLATE_NUMBER" : "WHATSAPP_CAMPAIGN_TEMPLATE").userMessage);
  // Words are matched to a field; a heading's file or place and an offer's end are set (W15).
  else if (loaded.unmatched.length) problems.push(loaded.unmatched.every((field) => (field.kind ?? "text") === "text")
    ? `${loaded.unmatched.map((field) => field.label).join(", ")}: not matched to a field yet, so nobody would get it. Match it in Settings › WhatsApp › Templates.`
    : `${loaded.unmatched.map((field) => field.label).join(", ")}: not set yet, so nobody would get it. Set it in Settings › WhatsApp › Templates.`);
  else if (loaded.offerEnded) problems.push(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_OFFER_ENDED").userMessage);
  const notes: string[] = [];
  if (rules.noMarketingToday) notes.push("Today is a no-marketing date in Sending rules. A campaign launched today waits and starts sending tomorrow.");
  if (campaign.quietHours?.enabled !== false && nextQuietHoursExit(new Date(), campaign.quietHours ?? {}, rules.timeZone)) notes.push("It is inside the campaign's quiet hours now. Sending starts when they end.");
  const result: WhatsAppAudienceCheck = {
    ...empty, problems, notes,
    from: loaded.number ? { phone: loaded.number.phone, name: loaded.number.name } : null,
    template: loaded.template ? { name: loaded.template.name, language: loaded.template.language, category: loaded.template.category } : null,
  };
  if (!audience || !setup.check || !loaded.template) return result;
  const template = loaded.template;
  const total = audience.kind === "opportunities" ? await countOpportunityAudienceForTenant(user as never, audience.filters) : await countLeadAudienceForTenant(user as never, audience.query);
  const started = Date.now(), budget = options.timeBudgetMs ?? 15_000;
  const counts: Partial<Record<LeftOutReason, number>> = {};
  const taken = new Map<string, string>();
  let checked = 0, afterId: string | null = null, sample: Checked | null = null, first: Checked | null = null;
  while (true) {
    const { subjects, lastId }: { subjects: Subject[]; lastId: string | null } = await audiencePage(user, audience, afterId, 500);
    const page = subjects.length ? await inTenant(user, (tx) => checkLeads(tx, setup.check!, subjects, taken)) : [];
    for (const item of page) {
      if (item.reason) counts[item.reason] = (counts[item.reason] ?? 0) + 1;
      else sample ??= item;
      first ??= item;
    }
    checked += subjects.length;
    afterId = lastId;
    if (!lastId || Date.now() - started > budget) break;
  }
  const shown: Checked | null = sample ?? first;
  const about = shown?.opportunity ?? null;
  const nameHidden = isFieldHidden(user as never, "leads", "name");
  // Of a lead this person can't open, only the name, phone and email are the opportunity's: the rest are placeholders.
  const leadClosed = !!shown && !!about && !(await openRecordIds(user as never, "LEAD", [String(shown.lead.id)])).has(String(shown.lead.id));
  const preview = shown ? (() => {
    // A blank filled from a field this person may not see is a placeholder here, as in the chat once it is
    // sent (owner, 26 Dec 2026): a permission template applies to whoever has it, a workspace admin too.
    const sources = systemTemplateSources(template);
    let forViewer = campaignValuesFor(user as never, shown.values, sources);
    if (leadClosed) {
      const counted = blankSources({ sources }, true);
      const without = valuesForViewer(forViewer.values, hiddenBlanksOf(counted, new Set(closedLeadSources(Object.values(counted), true))));
      forViewer = { values: without.values, hiddenPart: forViewer.hiddenPart || without.hiddenPart };
    }
    const text = renderTemplate(template.components, forViewer.values, template.category);
    const leadName = shown.lead.name ?? null;
    // As the chat would show it to this person: no number, address or name they may not see.
    const mask = (value: string | null) => (value === null ? null : shownText(user as never, value, leadName));
    return { leadName: nameHidden || !leadName ? null : shownLeadName(user as never, leadName), ...(about ? { title: shownOpportunityTitle(user as never, about) } : {}), text: { ...text, header: mask(text.header), body: mask(text.body) ?? "", ...(text.cards ? { cards: text.cards.map((card) => ({ ...card, body: mask(card.body) ?? "" })) } : {}) }, wouldGet: !shown.reason, ...(forViewer.hiddenPart ? { hiddenPart: true } : {}) };
  })() : null;
  if (checked < total) notes.push(`This is a large audience: the first ${checked.toLocaleString("en-IN")} of ${total.toLocaleString("en-IN")} ${recordWord(records, false)} were checked. The same rules apply to the rest as it sends.`);
  return { ...result, check: audienceCheck(Math.max(total, checked), checked, counts, records), preview };
}

// ---- A test send before launch -----------------------------------------------------------------------------------

/**
 * "Send a test to one of my leads" (owner's answer 13, 25 Dec 2026): the campaign's own message, filled as
 * the campaign would fill it for this lead (every blank's default; the lead's owner as "the sender"; the
 * open opportunity changed most recently), goes to that lead's number now, as a message of the person who
 * pressed the button, in that lead's chat. It is decided by the campaign's own check (checkLeads) and stored
 * and sent by the chat's own path (storeMessage, dispatchMessage), so Do not WhatsApp, STOP, a missing
 * number, an empty blank, the template's numbers (W14) and the person's numbers (W16) all hold.
 *
 * It is not one of the campaign's messages: no recipient row, the mark `campaignTest` instead of `campaign`,
 * and a person's message (source USER), which the frequency limits don't count. So it isn't in the results,
 * the lead still gets the campaign when it is launched, and nothing about the campaign's status (not yet
 * launched) holds or closes it.
 *
 * `about`: a lead's id, or an opportunity: "Send a test to one of my opportunities", for a campaign to opportunities (owner decision,
 * 27 Dec 2026): that opportunity's own values, to its phone, by whoever may change the opportunity; the lead
 * itself doesn't have to be open to them.
 *
 * `requestKey`: made by the page when the lead is picked and kept until the test has gone, so pressing the
 * button again after "Request timed out" finds the message of the first press instead of sending another.
 */
export async function sendWhatsAppCampaignTest(user: CampaignUser, campaign: CampaignRow, about: string | { opportunityId: string }, requestKey: string | null = null): Promise<{ messageId: string; conversationId: string; testsToday: number; testsAllowed: number }> {
  const tenantId = requireTenantId(user);
  const route = whatsAppCampaignRoute(campaign);
  if (!route) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_NO_TEST");
  const opportunityId = typeof about === "string" ? null : about.opportunityId;
  const records: CampaignRecords = opportunityId === null ? "LEADS" : "OPPORTUNITIES";
  const noRecord = () => new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LEAD", records);
  if (campaignRecords(campaign) !== records) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LEAD", campaignRecords(campaign));
  const opportunity = opportunityId && opportunityId.length <= 100 ? (await opportunitiesWithLeads(tenantId, [opportunityId]))[0] ?? null : null;
  if (opportunityId !== null && !opportunity) throw noRecord();
  const leadId = typeof about === "string" ? about : opportunity!.leadId;
  // The lead as this person may open it: record access applies, as in the lead picker.
  const { getLeadForTenant } = await import("@/lib/server/crm");
  if (!opportunity && (!leadId || leadId.length > 100 || !(await getLeadForTenant(user as never, leadId)))) throw noRecord();
  await withinSendLimit(user as WhatsAppUser);
  const stored = await inTenant(user, async (tx) => {
    await requireWhatsApp(tx, user as WhatsAppUser, "write");
    if (opportunity && !(await writesThroughOpportunity(tx, user as WhatsAppUser, leadId, opportunity.id))) throw noRecord();
    const state = await whatsAppState(tx, tenantId);
    if (state !== "ON") throw new WhatsAppCampaignError(state === "OFF" ? "WHATSAPP_CAMPAIGN_OFF" : "WHATSAPP_CAMPAIGN_PAUSED");
    // One test at a time for a campaign (the count below is exact), and only until it is launched.
    const now = (await tx.query<{ status: string; name: string | null; launchState: { startedAt?: unknown } | null }>(
      `select status, name, "launchState" from "MarketingCampaign" where "tenantId" = $1 and id = $2 for update`, [tenantId, campaign.id])).rows[0];
    if (!now) throw new Error("MARKETING_CAMPAIGN_NOT_FOUND");
    const key = `campaign-test:${campaign.id}:${user.id}:${requestKey && /^[A-Za-z0-9-]{8,64}$/.test(requestKey) ? requestKey : randomUUID()}`;
    const testsNow = async () => (await tx.query<{ count: number }>(
      `select count(*)::int as count from public."WhatsAppMessage" m where m."tenantId" = $1 and m."occurredAt" >= now() - interval '1 day' and m."templateSnapshot" -> 'campaignTest' ->> 'id' = $2`, [tenantId, campaign.id])).rows[0].count;
    const earlier = (await tx.query<{ id: string; conversationId: string; leadId: string | null }>(
      `select m.id, m."conversationId", c."leadId" from public."WhatsAppMessage" m join public."WhatsAppConversation" c on c.id = m."conversationId" and c."tenantId" = m."tenantId" where m."tenantId" = $1 and m."idempotencyKey" = $2`, [tenantId, key])).rows[0];
    if (earlier && earlier.leadId === leadId) return { messageId: earlier.id, conversationId: earlier.conversationId, testsToday: await testsNow(), testsAllowed: TEST_SENDS_A_DAY };
    if (!canTestCampaign(now)) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LAUNCHED");
    // Counted from the messages themselves, whatever became of them: Meta bills what it took.
    const tests = await testsNow();
    if (tests >= TEST_SENDS_A_DAY) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LIMIT");
    // What a launch checks: the number, the template on that number, a default for every blank.
    const loaded = await loadRoute(tx, tenantId, route);
    if (!loaded.number) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_NUMBER");
    if (loaded.problem === "TEMPLATE_NOT_ON_NUMBER") throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEMPLATE_NUMBER");
    if (loaded.problem || !loaded.template) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEMPLATE");
    if (loaded.unmatched.length) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_BLANKS");
    if (loaded.offerEnded) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_OFFER_ENDED");
    const lead = (await tx.query<LeadRow>(`select l.* from "Lead" l where l."tenantId" = $1 and l.id = $2 and ${liveLead("l")}`, [tenantId, leadId])).rows[0];
    if (!lead) throw noRecord();
    // The campaign's own decision for this lead or opportunity, without the frequency limits (a test isn't marketing volume).
    const [item] = await checkLeads(tx, { tenantId, numberId: loaded.number.id, template: loaded.template, caps: null, campaignId: null }, [opportunity ? opportunitySubject({ ...opportunity, lead }) : leadSubject(lead)], new Map());
    const refuse = (reason: LeftOutReason | null | undefined) => (reason && reason !== "FREQUENCY_LIMIT" && reason !== "SAME_STUDENT" ? new WhatsAppCampaignError(TEST_REFUSALS[reason], records) : null);
    const refused = refuse(item.reason);
    if (refused) throw refused;
    // A chat that exists can be written in by whoever may open it; a new one starts only from a number this
    // person's team may use (W16). Workspace admins use every number.
    const chat = (await tx.query(`select 1 from public."WhatsAppConversation" where "tenantId" = $1 and "leadId" = $2 and "numberId" = $3 and "contactPhone" = $4`, [tenantId, leadId, loaded.number.id, item.phone])).rows[0];
    if (!chat) await numberForNewChat(tx, user as WhatsAppUser, tenantId, loaded.number.id);
    try {
      const conversation = await openChatWithLead(tx, tenantId, leadId, loaded.number.id);
      const name = now.name?.trim() || "Campaign";
      const messageId = await storeMessage(tx, conversation, {
        source: "USER", sentBy: user.id, idempotencyKey: key, kind: "TEMPLATE", template: loaded.template, values: item.values, sources: systemTemplateSources(loaded.template), campaignTest: { id: campaign.id, name },
        ...(opportunity ? { opportunityId: opportunity.id } : {}),
      });
      await createAuditLog(user as never, "UPDATE", "MARKETING_CAMPAIGN", campaign.id, null, null, { whatsappTestSend: { leadId, ...(opportunity ? { opportunityId: opportunity.id } : {}), messageId } }, tx as never);
      return { messageId, conversationId: conversation.id, testsToday: tests + 1, testsAllowed: TEST_SENDS_A_DAY };
    } catch (error) {
      // Said with the reason about the lead where there is one; anything else keeps the chat's own words.
      const about = error instanceof WhatsAppError ? refuse(REASON_OF[error.code]) : null;
      throw about ?? error;
    }
  });
  // Sent before the answer goes back, as a message typed in the chat is; the worker takes over if this fails.
  await dispatchMessage(tenantId, stored.messageId).catch((error) => logEvent("warn", "whatsapp_dispatch_failed", { tenantId, messageId: stored.messageId, code: (error as { code?: string })?.code ?? "DISPATCH_ERROR" }));
  return stored;
}

// ---- Pause, resume, stop: the campaign's messages still waiting in the WhatsApp queue ---------------------------

/** Paused: what hasn't gone yet waits (a queued message with no send time is never picked up by the worker). */
async function holdQueued(tx: Queryable, tenantId: string, campaignId: string) {
  await tx.query(`update public."WhatsAppMessage" m set "nextAttemptAt" = null, "updatedAt" = now() where m."tenantId" = $1 and m.status = 'QUEUED' and m."nextAttemptAt" is not null and ${OF_CAMPAIGN} = $2`, [tenantId, campaignId]);
}

/**
 * Carrying on: held messages get a send time again, spread at the campaign's pace, and count as asked for
 * now (a message that waited longer than a day would otherwise be closed as too late). With `refused`,
 * the messages that were refused because of the account, the number or the template (Meta's sending limit,
 * an outage, a sign-in that ran out, a template Meta paused) are tried again too: Meta took none of them.
 */
/** Refusals where Meta took nothing because of the account, the number or the template, not the lead: tried again after Resume. */
const ACCOUNT_REFUSALS = ["SENDING_LIMIT", "UNAVAILABLE", "TOKEN_INVALID", "PERMISSION_MISSING", "PAYMENT_REQUIRED", "ACCOUNT_BLOCKED", "CONNECTION_OFF", "TEMPLATE_UNAVAILABLE"];
const ACCOUNT_REFUSALS_SQL = ACCOUNT_REFUSALS.map((code) => `'${code}'`).join(", ");
/** Closed because the template's offer was over: sent after Resume, with the later end an admin has set. Says nothing about the account. */
const RESUMED_SQL = `${ACCOUNT_REFUSALS_SQL}, 'OFFER_ENDED'`;
/** This campaign's messages that still need the offer to be on: waiting, or closed because it was over. */
const NEEDS_OFFER_SQL = `select 1 from "MarketingCampaignRecipient" r join public."WhatsAppMessage" m on m."tenantId" = r."tenantId" and m.id = r.metadata ->> 'whatsappMessageId'
  where r."tenantId" = $1 and r."campaignId" = $2 and (m.status in ('QUEUED', 'SENDING') or (m.status = 'FAILED' and m."errorCode" = 'OFFER_ENDED')) limit 1`;

async function releaseQueued(tx: Queryable, tenantId: string, campaignId: string, pace: number, refused: boolean) {
  const spread = `update public."WhatsAppMessage" m set status = 'QUEUED', "nextAttemptAt" = now() + make_interval(secs => least(3600, (x.n * 60 / $3::int))), "occurredAt" = clock_timestamp(), attempts = 0, "errorCode" = null,
      "providerMessageId" = null, "sentAt" = null, "claimId" = null, "leaseExpiresAt" = null, "updatedAt" = now()
    from (select id, row_number() over (order by "occurredAt", id) - 1 as n from public."WhatsAppMessage" m where m."tenantId" = $1 and WHICH) x where m."tenantId" = $1 and m.id = x.id returning m.id, m."conversationId"`;
  await tx.query(spread.replace("WHICH", `m.status = 'QUEUED' and m."nextAttemptAt" is null and ${OF_CAMPAIGN} = $2`), [tenantId, campaignId, pace]);
  if (!refused) return;
  // Found through the campaign's own recipient rows: there is no index on a message's status and reason.
  const again = (await tx.query<{ id: string; conversationId: string }>(spread.replace("WHICH", `m.status = 'FAILED' and m."errorCode" in (${RESUMED_SQL}) and m.id in (select r.metadata ->> 'whatsappMessageId' from "MarketingCampaignRecipient" r where r."tenantId" = $1 and r."campaignId" = $2)`), [tenantId, campaignId, pace])).rows;
  await refreshChats(tx, tenantId, again);
}

/** Stopped: what hasn't gone is closed with the reason, in the chat and on the lead's Activity tab. */
async function cancelQueued(tx: Queryable, tenantId: string, campaignId: string) {
  const closed = (await tx.query<{ id: string; conversationId: string }>(
    `update public."WhatsAppMessage" m set status = 'FAILED', "errorCode" = 'CAMPAIGN_STOPPED', "nextAttemptAt" = null, "claimId" = null, "leaseExpiresAt" = null, "updatedAt" = now()
      where m."tenantId" = $1 and m.status = 'QUEUED' and ${OF_CAMPAIGN} = $2 returning m.id, m."conversationId"`, [tenantId, campaignId])).rows;
  await refreshChats(tx, tenantId, closed);
}

async function refreshChats(tx: Queryable, tenantId: string, messages: Array<{ id: string; conversationId: string }>) {
  for (const message of messages) {
    await syncTimeline(tx, tenantId, message.conversationId, message.id);
    const leadId = (await tx.query<{ leadId: string | null }>(`select "leadId" from public."WhatsAppConversation" where "tenantId" = $1 and id = $2`, [tenantId, message.conversationId])).rows[0]?.leadId ?? null;
    await signalChat(tx, { id: message.conversationId, tenantId, leadId });
  }
}

/** Called by the campaign engine after a campaign's status changed, for a campaign through the WhatsApp account. */
export async function whatsAppCampaignStatusChanged(user: CampaignUser, campaign: CampaignRow & { status?: string; launchState?: unknown }, status: string) {
  if (!whatsAppCampaignRoute(campaign) || campaign.status === status) return;
  const tenantId = requireTenantId(user);
  await inTenant(user, async (tx) => {
    if (status === "PAUSED") await holdQueued(tx, tenantId, campaign.id);
    if (status === "CANCELLED") await cancelQueued(tx, tenantId, campaign.id);
    if (status === "RUNNING" && campaign.status === "PAUSED") {
      // Nothing is released here. The next round (within a minute) lets the held messages go, and tries the
      // refused ones again, after its own checks: quiet hours, a no-marketing date, WhatsApp switched off, the
      // template. Releasing in this request sent a held campaign at 10 pm, and lost messages for good when
      // the template or the connection was still not usable.
      // Someone looked at why most messages failed and chose to carry on: the campaign doesn't stop for failures
      // about the leads again (`failuresSeen`). `resumedAt`: only what fails from now on counts as new.
      const seen = (campaign.launchState as { hold?: { reason?: string } } | null | undefined)?.hold?.reason === "MANY_FAILURES";
      await tx.query(`update "MarketingCampaign" set "launchState" = coalesce("launchState", '{}'::jsonb) || $3::jsonb where "tenantId" = $1 and id = $2`,
        [tenantId, campaign.id, JSON.stringify({ retryRefused: true, resumedAt: new Date().toISOString(), leaseUntil: null, ...(seen ? { failuresSeen: true } : {}) })]);
    }
  });
}

/** The campaign stops by itself, says why, and waits for Resume. Nothing queued is lost. */
async function holdCampaign(user: CampaignUser, campaign: CampaignRow, reason: CampaignHold) {
  const tenantId = requireTenantId(user);
  const now = new Date().toISOString();
  const held = await inTenant(user, async (tx) => {
    const paused = (await tx.query<{ name: string | null }>(
      `update "MarketingCampaign" set status = 'PAUSED', "launchState" = coalesce("launchState", '{}'::jsonb) || $3::jsonb, "updatedAt" = now()
        where "tenantId" = $1 and id = $2 and status = 'RUNNING' returning name`,
      [tenantId, campaign.id, JSON.stringify({ hold: { reason, at: now }, leaseUntil: null, lastError: reason, lastErrorAt: now })])).rows[0];
    if (!paused) return null;
    await holdQueued(tx, tenantId, campaign.id);
    const admins = (await tx.query<{ id: string }>(
      `select u.id from "User" u join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [tenantId])).rows;
    for (const admin of admins) {
      await createUserNotification({
        tenantId, userId: admin.id, category: "MARKETING", title: "A WhatsApp campaign was paused",
        message: `"${paused.name ?? "A campaign"}" stopped before everyone got it. ${CAMPAIGN_HOLDS[reason]}`, data: { event: "WHATSAPP_CAMPAIGN_HELD", campaignId: campaign.id, reason },
      }, tx);
    }
    return paused;
  });
  if (held) await createAuditLog(user as never, "UPDATE", "MARKETING_CAMPAIGN", campaign.id, { status: "RUNNING" }, { status: "PAUSED" }, { status: "PAUSED", reason, by: "SYSTEM" }).catch(() => undefined);
}

// ---- Sending: a minute's worth at a time ---------------------------------------------------------------------

type FeedState = { queued: number; afterId: string | null; audienceDone?: boolean; lastFedAt?: string | null } & Record<string, unknown>;
export type FeedResult<S> = { state: S; queued: number; done: boolean; stopped: boolean };

/** What a refused message says about the lead; anything else is about the campaign (its number or template). */
const REASON_OF: Record<string, LeftOutReason> = { DO_NOT_WHATSAPP: "DO_NOT_WHATSAPP", OPTED_OUT: "OPTED_OUT", FIELDS_REQUIRED: "EMPTY_BLANK", VALUE_TOO_LONG: "EMPTY_BLANK", LEAD_HAS_NO_PHONE: "NO_PHONE", CHAT_LINKED: "SAME_NUMBER" };
class CampaignStopped extends Error { constructor(readonly hold: CampaignHold) { super(hold); } }

// Database and network errors are about the system, not the lead (the same rule as the campaign engine's).
function isSystemError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && /^2[23][0-9A-Z]{3}$/.test(code)) return false;
  if (typeof code === "string" && /^([0-9A-Z]{5}|E[A-Z]+)$/.test(code)) return true;
  return /timeout|timed out|connection terminated|too many clients/i.test(error instanceof Error ? error.message : String(error));
}

async function queueState(tx: Queryable, tenantId: string, campaignId: string, since: string | null) {
  // Two reads, each through the small index of messages in that state.
  const waiting = (await tx.query<{ waiting: number; limited: number; slowed: number }>(
    `select count(*)::int as waiting, count(*) filter (where "errorCode" = 'SENDING_LIMIT')::int as limited, count(*) filter (where "errorCode" = 'RATE_LIMITED' and attempts >= 3)::int as slowed from (
       select m."errorCode", m.attempts from public."WhatsAppMessage" m where m."tenantId" = $1 and m.status = 'QUEUED' and ${OF_CAMPAIGN} = $2
       union all select null, 0 from public."WhatsAppMessage" m where m."tenantId" = $1 and m.status = 'SENDING' and ${OF_CAMPAIGN} = $2) x`, [tenantId, campaignId])).rows[0];
  // Meta can also turn a message down a moment after taking it; those were queued a short while ago. The
  // same read counts how the last quarter hour's messages fared, whatever the reason.
  // `account`: not delivered for a reason about the account, the number or the template, or never answered
  // (an outage): these stop a campaign every time, also after someone resumed past failures about the leads.
  // Only messages last touched since the last Resume count, so what failed before it doesn't stop it again.
  const late = (await tx.query<{ limited: number; failed: number; sent: number; account: number }>(
    `select count(*) filter (where m.status = 'FAILED' and m."errorCode" = 'SENDING_LIMIT')::int as limited,
            count(*) filter (where m.status = 'FAILED' and coalesce(m."errorCode", '') not in ('SENDING_LIMIT', 'CAMPAIGN_STOPPED', 'LEAD_GONE', 'OFFER_ENDED') and r."updatedAt" >= now() - interval '15 minutes')::int as failed,
            count(*) filter (where m.status in ('ACCEPTED', 'SENT', 'DELIVERED', 'READ') and r."updatedAt" >= now() - interval '15 minutes')::int as sent,
            count(*) filter (where (m.status = 'UNKNOWN' or (m.status = 'FAILED' and m."errorCode" in (${ACCOUNT_REFUSALS_SQL}) and m."errorCode" <> 'SENDING_LIMIT'))
              and m."updatedAt" >= greatest(now() - interval '15 minutes', coalesce($3::timestamptz, '-infinity')))::int as account
       from "MarketingCampaignRecipient" r join public."WhatsAppMessage" m on m."tenantId" = r."tenantId" and m.id = r.metadata ->> 'whatsappMessageId'
      where r."tenantId" = $1 and r."campaignId" = $2 and r."updatedAt" >= now() - interval '6 hours'`, [tenantId, campaignId, since])).rows[0];
  return { waiting: waiting.waiting, limited: waiting.limited + late.limited, slowed: waiting.slowed, recentFailed: late.failed, recentSent: late.sent, recentAccount: late.account };
}

/** The recipient row of a lead or an opportunity; an opportunity's row also keeps its lead. */
async function recordLead(tx: Queryable, tenantId: string, campaignId: string, item: Checked, status: "PENDING" | "FAILED", metadata: Record<string, unknown>) {
  return (await tx.query<{ id: string }>(
    `insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "stepOrder", metadata, "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, 1, $8, now(), now())
     on conflict ("campaignId", "entityType", "entityId", "stepOrder") where "runId" is null do nothing returning id`,
    [randomUUID(), tenantId, campaignId, item.entityType, item.id, item.phone ?? "", status, JSON.stringify(item.opportunity ? { ...metadata, leadId: String(item.lead.id) } : metadata)])).rows[0] ?? null;
}

/** One lead or opportunity: its recipient row and, unless it is left out, its message, written together. */
async function sendToLead(user: CampaignUser, campaign: CampaignRow, check: Checker, item: Checked, delaySeconds: number): Promise<"QUEUED" | "LEFT_OUT" | "EARLIER"> {
  const tenantId = check.tenantId;
  return inTenant(user, async (tx) => {
    // Already handled for this campaign (an earlier or interrupted round): never twice.
    const slot = await recordLead(tx, tenantId, campaign.id, item, "PENDING", { stepOrder: 1 });
    if (!slot) return "EARLIER";
    let reason = item.reason, messageId: string | null = null;
    if (!reason) {
      // Undone as a whole when the message is refused, so no empty chat is left behind.
      await tx.query("savepoint campaign_message");
      try {
        const conversation = await openChatWithLead(tx, tenantId, String(item.lead.id), check.numberId);
        messageId = await storeMessage(tx, conversation, {
          source: "AUTOMATION", sentBy: null, idempotencyKey: campaignMessageKey(campaign.id, String(item.lead.id)), kind: "TEMPLATE", template: check.template, values: item.values, sources: systemTemplateSources(check.template),
          campaign: { id: campaign.id, name: campaign.name?.trim() || "Campaign" }, delaySeconds, ...(item.opportunity ? { opportunityId: item.id } : {}),
        });
        await tx.query("release savepoint campaign_message");
      } catch (error) {
        if (!(error instanceof WhatsAppError)) throw error;
        await tx.query("rollback to savepoint campaign_message");
        await tx.query("release savepoint campaign_message");
        reason = REASON_OF[error.code] ?? null;
        // The number or the template can't send any more: that is about the campaign, and this lead is tried again after Resume.
        if (!reason) throw new CampaignStopped(error.code === "TEMPLATE_UNAVAILABLE" || error.code === "TEMPLATE_NOT_ON_NUMBER" ? error.code : "NUMBER_UNAVAILABLE");
      }
    }
    await tx.query(`update "MarketingCampaignRecipient" set status = $3, metadata = metadata || $4::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, slot.id, reason ? "SUPPRESSED" : "QUEUED", JSON.stringify(reason ? { reason } : { whatsappMessageId: messageId, queuedAt: new Date().toISOString() })]);
    return reason ? "LEFT_OUT" : "QUEUED";
  });
}

/**
 * One round of a running launch, called by the campaign engine while it holds the launch's lease: in the
 * launch request, then by the worker every minute. It queues at most what the campaign's pace allows
 * that isn't already waiting, so the WhatsApp queue never holds more than a minute of one campaign.
 * `done`: everyone was handled and the queue is empty (the engine marks the campaign Completed).
 * `stopped`: the campaign is no longer running (paused by someone, stopped, or held by this round).
 */
export async function feedWhatsAppCampaign<S extends FeedState>(user: CampaignUser, campaign: CampaignRow, state: S, audience: WhatsAppAudience | null, options: { timeBudgetMs: number }): Promise<FeedResult<S>> {
  const tenantId = requireTenantId(user);
  const route = whatsAppCampaignRoute(campaign);
  const started = Date.now();
  const pace = campaignPace(campaign.throttlePerMinute);
  const result = (queued: number, more: Partial<FeedResult<S>> = {}): FeedResult<S> => ({ state, queued, done: false, stopped: false, ...more });
  // Written only while the campaign is still running: a pause or a stop meanwhile wins.
  const save = async (patch: Record<string, unknown>) => {
    state = { ...state, ...patch } as S;
    return !!(await queryOne<{ id: string }>(
      `update "MarketingCampaign" set "launchState" = "launchState" || $3::jsonb, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'RUNNING' returning id`, [tenantId, campaign.id, JSON.stringify(patch)]));
  };
  const hold = async (reason: CampaignHold) => { await holdCampaign(user, campaign, reason); return result(0, { stopped: true }); };
  if (!route) return hold("TEMPLATE_UNAVAILABLE");

  type Gate = { hold: CampaignHold } | { stopped: true } | { wait: { reason: string; until: string | null } } | { queue: Awaited<ReturnType<typeof queueState>>; check: Checker };
  const retryRefused = state.retryRefused === true;
  const gate = await inTenant(user, async (tx): Promise<Gate> => {
    const whatsapp = await whatsAppState(tx, tenantId);
    if (whatsapp === "OFF") return { hold: "WHATSAPP_OFF" };
    const loaded = await loadRoute(tx, tenantId, route);
    if (loaded.problem || !loaded.number || !loaded.template) return { hold: loaded.problem ?? "TEMPLATE_UNAVAILABLE" };
    if (loaded.unmatched.length) return { hold: "BLANKS_UNMATCHED" };
    // Everyone has it already and only the settling time is left: the offer being over stops nothing.
    if (loaded.offerEnded && (state.audienceDone !== true || (await tx.query(NEEDS_OFFER_SQL, [tenantId, campaign.id])).rows.length)) return { hold: "OFFER_ENDED" };
    const rules = await sendingRules(tx, tenantId);
    // A workspace that is paused (emergency stop, suspended) waits; so do a no-marketing date and quiet hours.
    if (whatsapp === "PAUSED") return { wait: { reason: "WHATSAPP_PAUSED", until: null } };
    if (rules.noMarketingToday) return { wait: { reason: "NO_MARKETING_DATE", until: null } };
    const quietUntil = campaign.quietHours?.enabled === false ? null : nextQuietHoursExit(new Date(), campaign.quietHours ?? {}, rules.timeZone);
    if (quietUntil) return { wait: { reason: "QUIET_HOURS", until: quietUntil.toISOString() } };
    // Read again, and kept from changing until this is written: a pause that landed after this round took the
    // launch's lease must not have its held messages let go again.
    const now = (await tx.query<{ status: string }>(`select status from "MarketingCampaign" where "tenantId" = $1 and id = $2 for share`, [tenantId, campaign.id])).rows[0];
    if (now?.status !== "RUNNING") return { stopped: true };
    // A running campaign holds nothing back: what a pause held goes again, and after a Resume also what was
    // refused because of the account, the number or the template.
    await releaseQueued(tx, tenantId, campaign.id, pace, retryRefused);
    if (retryRefused) await tx.query(`update "MarketingCampaign" set "launchState" = "launchState" || '{"retryRefused": false}'::jsonb where "tenantId" = $1 and id = $2`, [tenantId, campaign.id]);
    return { queue: await queueState(tx, tenantId, campaign.id, typeof state.resumedAt === "string" ? state.resumedAt : null), check: await checker(tx, tenantId, loaded.number.id, loaded.template, rules, campaign.id) };
  });
  if ("stopped" in gate) return result(0, { stopped: true });
  if (retryRefused && !("hold" in gate) && !("wait" in gate)) state = { ...state, retryRefused: false } as S;
  if ("hold" in gate) return hold(gate.hold);
  if ("wait" in gate) {
    const running = await save({ waiting: gate.wait, leaseUntil: null });
    return result(0, { stopped: !running });
  }
  const { queue, check } = gate;
  // Meta refused messages for its sending limit, keeps asking to slow down, or most of the last messages
  // were not delivered: stop here and say so.
  const limit = holdFromQueue({ ...queue, failuresSeen: state.failuresSeen === true });
  if (limit) return hold(limit);

  const settled = () => !state.lastFedAt || Date.now() - new Date(String(state.lastFedAt)).getTime() >= SETTLE_MS;
  if (state.audienceDone) return result(0, { done: queue.waiting === 0 && settled() });

  const room = feedRoom(pace, queue.waiting);
  const before = Number(state.queued) || 0;
  // A list that was deleted, or a view with no such tab, is an audience of nobody.
  let queued = 0, afterId = state.afterId, audienceDone = !audience;
  const taken = new Map<string, string>();
  const streak: string[] = [];
  try {
    while (audience && queued < room && !audienceDone && Date.now() - started < options.timeBudgetMs) {
      const size = Math.min(AUDIENCE_PAGE, Math.max(20, room - queued));
      const { subjects, lastId }: { subjects: Subject[]; lastId: string | null } = await audiencePage(user, audience, afterId, size);
      if (!subjects.length && !lastId) { audienceDone = true; break; }
      const page = subjects.length ? await inTenant(user, (tx) => checkLeads(tx, check, subjects, taken)) : [];
      let whole = true;
      for (const item of page) {
        if (queued >= room || Date.now() - started > options.timeBudgetMs) { whole = false; break; }
        try {
          const outcome = await sendToLead(user, campaign, check, item, sendDelaySeconds(queued, pace));
          if (outcome === "QUEUED") queued += 1;
          streak.length = 0;
        } catch (error) {
          if (error instanceof CampaignStopped || isSystemError(error)) throw error;
          // Something about this one lead: keep a row saying so and carry on. Five in a row points at the campaign.
          await inTenant(user, (tx) => recordLead(tx, tenantId, campaign.id, item, "FAILED", { stepOrder: 1, reason: "ERROR", error: (error instanceof Error ? error.message : String(error)).slice(0, 300) }));
          streak.push(item.id);
          if (streak.length >= FAILURE_STREAK) {
            await query(`delete from "MarketingCampaignRecipient" where "tenantId" = $1 and "campaignId" = $2 and status = 'FAILED' and "entityType" = $4 and "entityId" = any($3::text[])`, [tenantId, campaign.id, streak, item.entityType]);
            throw new Error(`CAMPAIGN_RECIPIENTS_FAILING: ${error instanceof Error ? error.message : String(error)}`);
          }
        }
        afterId = item.id;
      }
      // The whole page was handled: on from the last one read, or finished.
      if (whole && lastId) afterId = lastId;
      else if (whole) audienceDone = true;
      const running = await save({
        queued: before + queued, afterId, waiting: null,
        leaseUntil: new Date(Date.now() + LEASE_MS).toISOString(), ...(queued ? { lastFedAt: new Date().toISOString() } : {}),
      });
      if (!running) {
        // Paused or stopped while this round was writing: what it just queued follows the campaign.
        const now = await queryOne<{ status: string }>(`select status from "MarketingCampaign" where "tenantId" = $1 and id = $2`, [tenantId, campaign.id]);
        await inTenant(user, (tx) => (now?.status === "CANCELLED" ? cancelQueued(tx, tenantId, campaign.id) : holdQueued(tx, tenantId, campaign.id)));
        return result(queued, { stopped: true });
      }
    }
  } catch (error) {
    if (error instanceof CampaignStopped) {
      await save({ queued: before + queued, afterId });
      await holdCampaign(user, campaign, error.hold);
      return result(queued, { stopped: true });
    }
    throw error;
  }
  if (audienceDone && !(await save({ audienceDone: true, waiting: null }))) return result(queued, { stopped: true });
  // Everyone was handled and nothing is waiting or was just queued (as when everyone was left out): finished.
  return result(queued, { done: audienceDone && queued === 0 && queue.waiting === 0 && settled() });
}

// ---- Results, read from the messages as they are now --------------------------------------------------------

/** The figures of these campaigns. Counts move as Meta reports delivery and reading, and as people reply. */
export async function whatsAppCampaignResults(tenantId: string, campaignIds: string[], client?: Queryable): Promise<Map<string, CampaignResults>> {
  const results = new Map<string, CampaignResults>();
  if (!campaignIds.length) return results;
  const rows = await query<ResultGroup & { campaignId: string }>(
    `select r."campaignId", r."entityType", r.status as "recipientStatus", r.metadata ->> 'reason' as reason, m.status as "messageStatus", m."errorCode", count(*)::int as count, count(*) filter (where ${REPLIED})::int as replied
       from "MarketingCampaignRecipient" r ${MESSAGE_JOIN}
      where r."tenantId" = $1 and r."campaignId" = any($2::text[]) and r."runId" is null group by 1, 2, 3, 4, 5, 6`, [tenantId, campaignIds], client);
  for (const id of campaignIds) results.set(id, campaignResults(rows.filter((row) => row.campaignId === id)));
  return results;
}

const FILTER_SQL: Record<RecipientFilter, string> = {
  ALL: "true",
  WAITING: `((m.id is null and r.status not in ('SUPPRESSED', 'FAILED')) or m.status in ('QUEUED', 'SENDING'))`,
  SENT: `m.status in ('ACCEPTED', 'SENT', 'DELIVERED', 'READ')`,
  DELIVERED: `m.status in ('DELIVERED', 'READ')`,
  READ: `m.status = 'READ'`,
  REPLIED: REPLIED,
  NOT_DELIVERED: `m.status in ('FAILED', 'UNKNOWN')`,
  LEFT_OUT: `(m.id is null and r.status in ('SUPPRESSED', 'FAILED'))`,
};

export function parseRecipientQuery(params: URLSearchParams): { filter: RecipientFilter; page: number; pageSize: number } {
  const filter = String(params.get("status") ?? "ALL").toUpperCase() as RecipientFilter;
  const pageSize = Math.min(100, Math.max(1, Math.trunc(Number(params.get("pageSize"))) || 25));
  return { filter: RECIPIENT_FILTERS.includes(filter) ? filter : "ALL", page: Math.min(4000, Math.max(1, Math.trunc(Number(params.get("page"))) || 1)), pageSize };
}

type RecipientRow = {
  id: string; entityType: string; entityId: string; title: string | null; typeId: string | null; recipient: string; recipientStatus: string; reason: string | null; messageStatus: MessageStatus | null; errorCode: string | null;
  sentAt: Date | null; deliveredAt: Date | null; readAt: Date | null; replied: boolean; leadName: string | null; live: boolean;
};

/**
 * One page of a campaign's recipients with each one's status. A lead's name and number follow what this
 * person may see: a hidden number is never shown (it was still sent to), and a lead outside their
 * records is listed without its name or a link. An opportunity has the name and phone as its own (owner
 * decision, 27 Dec 2026): a row about one links to it, and a lead this person only knows through an
 * opportunity they can open keeps its name and phone, without a link to the lead.
 */
export async function listWhatsAppCampaignRecipients(user: CampaignUser, campaignId: string, input: { filter: RecipientFilter; page: number; pageSize: number }) {
  const tenantId = requireTenantId(user);
  const where = `r."tenantId" = $1 and r."campaignId" = $2 and r."runId" is null and ${FILTER_SQL[input.filter]}`;
  const total = (await queryOne<{ count: number }>(`select count(*)::int as count from "MarketingCampaignRecipient" r ${MESSAGE_JOIN} where ${where}`, [tenantId, campaignId]))?.count ?? 0;
  const rows = await query<RecipientRow>(
    `select r.id, r."entityType", r."entityId", o.title, o."opportunityTypeId" as "typeId", r.recipient, r.status as "recipientStatus", r.metadata ->> 'reason' as reason, m.status as "messageStatus", m."errorCode", m."sentAt", m."deliveredAt", m."readAt",
            coalesce(${REPLIED}, false) as replied, l.name as "leadName", case when r."entityType" = 'OPPORTUNITY' then o.id is not null and o."deletedAt" is null else l.id is not null and l."deletedAt" is null end as live
       from "MarketingCampaignRecipient" r ${MESSAGE_JOIN}
       left join "Opportunity" o on r."entityType" = 'OPPORTUNITY' and o."tenantId" = r."tenantId" and o.id = r."entityId"
       left join "Lead" l on l."tenantId" = r."tenantId" and l.id = case when r."entityType" = 'OPPORTUNITY' then o."leadId" else r."entityId" end
      where ${where} order by r."createdAt", r.id limit $3 offset $4`, [tenantId, campaignId, input.pageSize, (input.page - 1) * input.pageSize]);
  const live = (type: string) => rows.filter((row) => row.live && row.entityType === type).map((row) => row.entityId);
  const visible = new Set([...(await filterVisibleLeadIds(user as never, live("LEAD"))), ...(await openRecordIds(user as never, "OPPORTUNITY", live("OPPORTUNITY")))]);
  const contacts = await contactLeadIds(user as never, live("LEAD").filter((id) => !visible.has(id)));
  const { phoneDisplayFormat } = await getTenantPhoneSettings(tenantId);
  const hidePhone = isLeadPhoneHiddenFor(user as never);
  const iso = (value: Date | null) => (value ? new Date(value).toISOString() : null);
  return {
    total, page: input.page, pageSize: input.pageSize,
    recipients: rows.map((row) => {
      const open = row.live && visible.has(row.entityId), opportunity = row.entityType === "OPPORTUNITY";
      // Whether the name and phone are this person's to read; `open` is about the link.
      const known = open || (row.live && !opportunity && contacts.has(row.entityId));
      return {
        id: row.id, leadId: open && !opportunity ? row.entityId : null, opportunityId: open && opportunity ? row.entityId : null,
        name: !row.live ? (opportunity ? "Deleted opportunity" : "Deleted lead") : !known ? (opportunity ? CLOSED_OPPORTUNITY : CLOSED_LEAD) : shownLeadName(user as never, row.leadName),
        title: open && opportunity ? shownOpportunityTitle(user as never, row) : null,
        phone: !known || hidePhone || !row.recipient ? null : displayPhone(row.recipient, phoneDisplayFormat), phoneHidden: known && hidePhone && !!row.recipient,
        ...recipientStatus(row), replied: row.replied, sentAt: iso(row.sentAt), deliveredAt: iso(row.deliveredAt), readAt: iso(row.readAt),
      };
    }),
  };
}
