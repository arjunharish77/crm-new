import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { fillNews, NEWS_KINDS, openBlanks, PHONE_CHANNELS, type NewsKind, type NewsValues, type PhoneChannel, type PhoneNews } from "@/lib/portals/news";
import { smsFields } from "@/lib/sms/template-settings";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { logEvent } from "@/lib/server/logger";
import { whatsAppState } from "@/lib/server/whatsapp/access";
import { sendTemplateStep } from "@/lib/server/whatsapp/automation";
import { blankRules, idList } from "@/lib/whatsapp/blanks";
import { isLoginCodeTemplate, renderTemplate, templateBlockedReason, type TemplateComponent } from "@/lib/whatsapp/templates";
import { PortalError } from "./errors";
import { currentLead, ownLeadId, standIn } from "./people";
import type { AccountRow, SiteContext } from "./site";
import { addEvent, SYSTEM_ACTOR } from "./submission-row";

// News by SMS and WhatsApp. It goes to the phone number of the lead in the CRM, through the same two doors every other
// message of the workspace uses, so "Do not SMS", "Do not WhatsApp", blocked numbers, the pause for all messages and
// the monthly limit hold. Never on staging: a test must not write to a real chat.

export type SmsRow = { id: string; name: string; body: string };
export type WhatsAppRow = { id: string; name: string; language: string; category: string; status: string; components: TemplateComponent[] | null; variables: unknown; numberIds: unknown; connectionId: string };
export type NewsTemplate = { id: string; name: string; text: string; fields: Array<{ key: string; label: string }>; numbers?: Array<{ id: string; name: string }>; note?: string };

export const SMS_SQL = `select id, name, body from "CommunicationTemplate" where "tenantId" = $1 and channel = 'SMS' and "isActive"`;
export const WHATSAPP_SQL = `select t.id, t.name, t.language, t.category, t.status, t.components, t.variables, t."numberIds", t."connectionId" from "WhatsAppTemplate" t join "WhatsAppConnection" c on c."tenantId" = t."tenantId" and c.id = t."connectionId" and c.status = 'ACTIVE' where t."tenantId" = $1 and t.status = 'APPROVED' and not t."isHidden"`;
export const isCode = (row: SmsRow) => smsFields(row.body).includes("code");
const settingsOf = (row: WhatsAppRow) => ({ components: row.components ?? [], category: row.category, variables: row.variables, legacyBlanks: false });
/** A heading's picture or place and an offer's end are the template's own; the rest is filled in here. */
const isOwn = (kind: string) => kind === "file" || kind === "location" || kind === "expiry";
export const wordFields = (row: WhatsAppRow) => blankRules(settingsOf(row)).filter((rule) => !isOwn(rule.kind)).map(({ key, label }) => ({ key, label }));
export const canSend = (row: WhatsAppRow) => !isLoginCodeTemplate({ category: row.category, components: row.components ?? [] }) && !templateBlockedReason({ status: row.status, category: row.category, components: row.components ?? [] }, "campaign");

/** The templates the settings offer, with their text and their blanks. */
export async function newsTemplates(tenantId: string): Promise<{ sms: NewsTemplate[]; whatsapp: NewsTemplate[] }> {
  const [sms, whatsapp, numbers] = await Promise.all([
    query<SmsRow>(`${SMS_SQL} order by name limit 500`, [tenantId]), query<WhatsAppRow>(`${WHATSAPP_SQL} order by t.name, t.language limit 500`, [tenantId]),
    query<{ id: string; connectionId: string; displayPhone: string; verifiedName: string | null }>(`select id, "connectionId", "displayPhone", "verifiedName" from "WhatsAppNumber" where "tenantId" = $1 and "isActive" order by "isDefault" desc, "displayPhone"`, [tenantId]),
  ]);
  return {
    sms: sms.filter((row) => !isCode(row)).map((row) => ({ id: row.id, name: row.name, text: row.body, fields: smsFields(row.body).map((key) => ({ key, label: key })) })),
    whatsapp: whatsapp.filter(canSend).map((row) => {
      const only = idList(row.numberIds), missing = blankRules(settingsOf(row)).filter((rule) => isOwn(rule.kind) && !rule.hasDefault);
      return { id: row.id, name: `${row.name} (${row.language})`, text: renderTemplate(row.components ?? [], {}, row.category).body, fields: wordFields(row),
        numbers: numbers.filter((number) => number.connectionId === row.connectionId && (!only || only.includes(number.id))).map((number) => ({ id: number.id, name: [number.verifiedName, number.displayPhone].filter(Boolean).join(", ") })),
        ...(missing.length ? { note: "Its picture, file, place or offer end isn't set yet. Set it in Settings › WhatsApp › Templates." } : {}) };
    }),
  };
}

/** What is new in the settings has to work: the template is there, can be sent, and every blank has something in it. */
export async function assertNews(tenantId: string, before: PhoneNews, after: PhoneNews): Promise<void> {
  const changed = (Object.keys(after) as NewsKind[]).flatMap((kind) => (["sms", "whatsapp"] as const).filter((channel) => after[kind]?.[channel] && JSON.stringify(after[kind]![channel]) !== JSON.stringify(before[kind]?.[channel])).map((channel) => ({ kind, channel, choice: after[kind]![channel]! })));
  if (!changed.length) return;
  const known = await newsTemplates(tenantId);
  for (const { kind, channel, choice } of changed) {
    const refuse = (words: string) => new PortalError(`${NEWS_KINDS[kind].label}, ${PHONE_CHANNELS[channel === "sms" ? "SMS" : "WHATSAPP"]}: ${words}`, 400, { fields: { [`messages.phone.${kind}.${channel}`]: words } });
    const template = known[channel].find((entry) => entry.id === choice.templateId);
    if (!template) throw refuse("its template can't be sent any more. Choose another one.");
    if (template.note) throw refuse(template.note);
    const open = openBlanks(template.fields.map((field) => field.key), choice);
    if (open.length) throw refuse("choose what fills every blank of the template.");
    const numberId = "numberId" in choice ? choice.numberId : null;
    if (numberId && !template.numbers?.some((number) => number.id === numberId)) throw refuse("this template can't be sent from the chosen number.");
  }
}

export const REFUSALS: Record<string, string> = {
  DO_NOT_SMS: "The lead is marked Do not SMS.", SUPPRESSED: "This number is blocked.", OPTED_OUT: "They don't want these messages.", MONTHLY_MESSAGE_LIMIT_REACHED: "The monthly message limit is reached.", COMMUNICATIONS_PAUSED: "Sending is paused.",
};
type Outcome = { sent: boolean; reason?: string };
export type PhoneMessage = { kind: NewsKind; values: NewsValues; key: string; submission?: { id: string; opportunityId?: string | null } | null };
type Parts = Pick<SiteContext, "tenantId" | "portal" | "isTest" | "settings">;

async function sendSms(tx: Queryable, site: Parts, leadId: string, phone: string, message: PhoneMessage): Promise<Outcome | null> {
  const choice = site.settings.messages.phone[message.kind]?.sms;
  if (!choice) return null;
  const template = await queryOne<SmsRow>(`${SMS_SQL} and id = $2`, [site.tenantId, choice.templateId], tx);
  if (!template || isCode(template)) return { sent: false, reason: "The template isn't there any more." };
  const { filled, empty } = fillNews(smsFields(template.body), choice, message.values);
  if (empty.length) return { sent: false, reason: "A blank of the template has nothing to say here." };
  // The same news twice, for example after a round that stopped half way, goes out once.
  await execute(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`portal-news:${site.tenantId}:${message.key}`], tx);
  if (await queryOne(`select id from "CommunicationOutbox" where "tenantId" = $1 and channel = 'SMS' and "entityType" = 'LEAD' and "entityId" = $2 and "sourceType" = 'PORTAL_MESSAGE' and payload->>'portalKey' = $3 limit 1`, [site.tenantId, leadId, message.key], tx)) return null;
  const row = await queueCommunicationForTenant(await standIn(site.tenantId, site.portal, [], tx) as never, {
    channel: "SMS", recipient: phone, templateId: template.id, tokens: filled, sourceType: "PORTAL_MESSAGE", sourceId: site.portal.id, entityType: "LEAD", entityId: leadId, payload: { portalKey: message.key }, mergedFields: [],
  }, tx);
  if (row?.status !== "SUPPRESSED") return { sent: true };
  const why = await queryOne<{ reason: string | null }>(`select "providerPayload"->>'reason' as reason from "CommunicationDeliveryEvent" where "tenantId" = $1 and "outboxId" = $2 and "eventType" = 'SUPPRESSED' limit 1`, [site.tenantId, row.id], tx);
  return { sent: false, reason: REFUSALS[why?.reason || "SUPPRESSED"] ?? "It was held back." };
}

async function sendWhatsApp(tx: Queryable, site: Parts, leadId: string, message: PhoneMessage): Promise<Outcome | null> {
  const choice = site.settings.messages.phone[message.kind]?.whatsapp;
  if (!choice) return null;
  if ((await whatsAppState(tx, site.tenantId)) !== "ON") return { sent: false, reason: "WhatsApp isn't switched on." };
  const template = await queryOne<WhatsAppRow>(`${WHATSAPP_SQL} and t.id = $2`, [site.tenantId, choice.templateId], tx);
  if (!template || !canSend(template)) return { sent: false, reason: "The template can't be sent any more." };
  const { filled, empty } = fillNews(wordFields(template).map((field) => field.key), choice, message.values);
  if (empty.length) return { sent: false, reason: "A blank of the template has nothing to say here." };
  const result = await sendTemplateStep(tx, {
    tenantId: site.tenantId, leadId, opportunityId: message.submission?.opportunityId ?? null, idempotencyKey: `portal.${message.key}`.slice(0, 180),
    data: { templateId: template.id, numberId: choice.numberId ?? null, anyTime: true, variables: Object.fromEntries(Object.entries(filled).map(([key, value]) => [key, { source: "text", value }])) },
  });
  return "until" in result ? { sent: false, reason: "It is too late in the day." } : result.sent ? { sent: true } : { sent: false, reason: result.reason };
}

/** Sends one piece of news on the channels chosen for its kind. Never throws: news doesn't undo what it is about. */
export async function sendPhoneNews(site: Parts, account: Pick<AccountRow, "id" | "leadId" | "email" | "emailVerifiedAt" | "phone" | "phoneVerifiedAt"> | { leadId: string; isLead: true }, message: PhoneMessage, only?: PhoneChannel): Promise<Partial<Record<PhoneChannel, Outcome>>> {
  const chosen = site.settings.messages.phone[message.kind], done: Partial<Record<PhoneChannel, Outcome>> = {};
  if (site.isTest || !account.leadId || (!chosen?.sms && !chosen?.whatsapp)) return done;
  const { tenantId } = site;
  await runInWorkspace(tenantId, async () => {
    const lead = await currentLead(tenantId, account.leadId), isTheirs = !!lead && ("isLead" in account || !!(await ownLeadId(tenantId, account, lead.id))), phone = lead ? (await queryOne<{ phone: string | null }>(`select phone from "Lead" where "tenantId" = $1 and id = $2`, [tenantId, lead.id]))?.phone?.trim() : null;
    for (const channel of ["SMS", "WHATSAPP"] as const) {
      if ((only && only !== channel) || !chosen[channel === "SMS" ? "sms" : "whatsapp"]) continue;
      let outcome: Outcome | null;
      try {
        // The number is the lead's, so it has to be this person's lead: a duplicate rule can tie an account to somebody else's.
        outcome = lead && !isTheirs ? { sent: false, reason: "It isn't proven that this lead is the person of this account." } : !lead || !phone ? { sent: false, reason: "The lead has no phone number." } : await withTransaction({ id: "", tenantId }, (tx) => channel === "SMS" ? sendSms(tx, site, lead.id, phone, message) : sendWhatsApp(tx, site, lead.id, message));
      } catch (error) {
        logEvent("warn", "portal_news_failed", { tenantId, portalId: site.portal.id, channel, kind: message.kind, code: (error as { code?: string })?.code ?? (error instanceof Error ? error.message.slice(0, 80) : "ERROR") });
        outcome = { sent: false, reason: "It couldn't be sent." };
      }
      if (!outcome) continue;
      done[channel] = outcome;
      if (message.submission) await addEvent(undefined, { id: message.submission.id, tenantId }, "NEWS", SYSTEM_ACTOR, false, { channel, news: message.kind, sent: outcome.sent, ...(outcome.reason ? { reason: outcome.reason } : {}) });
    }
  }).catch((error) => logEvent("warn", "portal_news_failed", { tenantId, portalId: site.portal.id, kind: message.kind, code: error instanceof Error ? error.message.slice(0, 80) : "ERROR" }));
  return done;
}
