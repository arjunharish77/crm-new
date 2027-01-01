import { execute, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction } from "@/lib/db/transaction";
import { fillMessage, type FirstCallMessage, type MessageValues } from "@/lib/first-call/rules";
import { smsFields } from "@/lib/sms/template-settings";
import { makeBookingLink } from "@/lib/server/booking/links";
import { queueCommunicationForTenant } from "@/lib/server/communications";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { giveBackEntry, holdContact, takeEntry, tellAdmins } from "@/lib/server/entry-hold";
import { entryOriginOfCall } from "@/lib/server/entry-origin";
import { canSend, isCode, SMS_SQL, WHATSAPP_SQL, wordFields, type SmsRow, type WhatsAppRow } from "@/lib/server/portals/news";
import { activeStandIn } from "@/lib/server/stand-in";
import { whatsAppState } from "@/lib/server/whatsapp/access";
import { sendTemplateStep } from "@/lib/server/whatsapp/automation";
import type { Zone } from "@/lib/first-call/times";
import { loadClock, type CallRow } from "./store";

// Messages to the student: after hours, after a call nobody answered, and after the voice bot. They go through the same
// two doors as every other message of the workspace, so "Do not SMS", "Do not WhatsApp", blocked numbers, the pause for
// all messages and the monthly limit hold.

export type MessageKind = "afterHours" | "missed" | "bot";
const choiceOf = (call: CallRow, kind: MessageKind): FirstCallMessage => (kind === "bot" ? call.settings.bot.message : call.settings[kind]);

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
/** "today at 9:00 am", "tomorrow at 9:00 am", "on Monday at 9:00 am", in the workspace's time. */
export function dayWords(at: Date, zone: Zone, now = new Date()): string {
  const day = zone.parts(at), today = zone.parts(now), date = (part: typeof day) => Date.UTC(part.year, part.month - 1, part.day), ahead = Math.round((date(day) - date(today)) / 86_400_000);
  const clock = `${day.hour % 12 || 12}:${String(day.minute).padStart(2, "0")} ${day.hour < 12 ? "am" : "pm"}`;
  return `${ahead === 0 ? "today" : ahead === 1 ? "tomorrow" : `on ${DAYS[new Date(date(day)).getUTCDay()]}`} at ${clock}`;
}

const uses = (choice: FirstCallMessage, value: keyof MessageValues) => [choice.whatsapp, choice.sms].some((one) => one && Object.values(one.blanks).some((blank) => blank.from === value));

async function valuesFor(call: CallRow, choice: FirstCallMessage, when: Date | undefined): Promise<{ values: MessageValues; phone: string | null } | null> {
  const lead = await queryOne<{ name: string | null; phone: string | null; ownerId: string | null; agent: string | null }>(
    `select l.name, l.phone, l."ownerId", (select u.name from "User" u where u."tenantId" = l."tenantId" and u.id = coalesce($3::text, l."ownerId")) as agent from "Lead" l where l."tenantId" = $1 and l.id = $2 and l."deletedAt" is null`, [call.tenantId, call.leadId, call.takenBy]);
  if (!lead) return null;
  const { people } = call.settings, link = uses(choice, "link") || uses(choice, "linkEnd") ? await makeBookingLink(call.tenantId, { leadId: call.leadId, opportunityId: call.opportunityId, ownerId: lead.ownerId ?? call.takenBy, teamId: people.from === "TEAM" ? people.teamId : null }) : null;
  const at = when ?? call.nextAt, name = lead.name?.trim() ?? "";
  return {
    phone: lead.phone?.trim() || null,
    values: { name, firstName: name.split(/\s+/)[0] ?? "", agent: lead.agent ?? "", when: at ? dayWords(new Date(at), (await loadClock(call.tenantId)).zone) : "", link: link ?? "", linkEnd: link?.split("/book/")[1] ?? "" },
  };
}

type Outcome = { sent: boolean; reason?: string };

async function sendSms(tx: Queryable, call: CallRow, choice: NonNullable<FirstCallMessage["sms"]>, values: MessageValues, phone: string, key: string): Promise<Outcome> {
  const { tenantId, leadId } = call, template = await queryOne<SmsRow>(`${SMS_SQL} and id = $2`, [tenantId, choice.templateId], tx);
  if (!template || isCode(template)) return { sent: false, reason: "TEMPLATE_GONE" };
  const { filled, empty } = fillMessage(smsFields(template.body), choice, values);
  if (empty.length) return { sent: false, reason: "EMPTY_BLANK" };
  await execute(`select pg_advisory_xact_lock(hashtextextended($1, 0))`, [`first-call-message:${key}`], tx);
  if (await queryOne(`select id from "CommunicationOutbox" where "tenantId" = $1 and channel = 'SMS' and "entityType" = 'LEAD' and "entityId" = $2 and "sourceType" = 'FIRST_CALL' and payload->>'firstCallKey' = $3 limit 1`, [tenantId, leadId, key], tx)) return { sent: true };
  const actor = await activeStandIn(tenantId, [call.takenBy, call.firstOwnerId], tx);
  if (!actor) return { sent: false, reason: "NOBODY_ACTIVE" };
  const row = await queueCommunicationForTenant({ id: actor, tenantId, isTenantAdmin: true, changeSource: { kind: "SYSTEM", label: `First call: ${call.ruleName}` } } as never, {
    channel: "SMS", recipient: phone, templateId: template.id, tokens: filled, sourceType: "FIRST_CALL", sourceId: call.id, entityType: "LEAD", entityId: leadId, payload: { firstCallKey: key }, mergedFields: [],
  }, tx);
  return row?.status === "SUPPRESSED" ? { sent: false, reason: "HELD_BACK" } : { sent: true };
}

async function sendWhatsApp(tx: Queryable, call: CallRow, choice: NonNullable<FirstCallMessage["whatsapp"]>, values: MessageValues, key: string): Promise<Outcome> {
  if ((await whatsAppState(tx, call.tenantId)) !== "ON") return { sent: false, reason: "WHATSAPP_OFF" };
  const template = await queryOne<WhatsAppRow>(`${WHATSAPP_SQL} and t.id = $2`, [call.tenantId, choice.templateId], tx);
  if (!template || !canSend(template)) return { sent: false, reason: "TEMPLATE_GONE" };
  const { filled, empty } = fillMessage(wordFields(template).map((field) => field.key), choice, values);
  if (empty.length) return { sent: false, reason: "EMPTY_BLANK" };
  const result = await sendTemplateStep(tx, {
    tenantId: call.tenantId, leadId: call.leadId, opportunityId: call.opportunityId, idempotencyKey: `first-call.${key}`.slice(0, 180),
    data: { templateId: template.id, numberId: choice.numberId ?? null, anyTime: true, variables: Object.fromEntries(Object.entries(filled).map(([field, value]) => [field, { source: "text", value }])) },
  });
  return "until" in result ? { sent: false, reason: "TOO_LATE" } : result.sent ? { sent: true } : { sent: false, reason: result.reason };
}

/**
 * Sends it on the channels the rule chose, once per first call. Never throws: a message doesn't hold up the calls.
 * `released`: an admin released this one, above the day's number of unproven entries; it isn't counted again.
 */
export async function sendFirstCallMessage(call: CallRow, kind: MessageKind, more: { when?: Date; released?: "sms" | "whatsapp" } = {}): Promise<Partial<Record<"sms" | "whatsapp", Outcome>>> {
  const { tenantId } = call, choice = choiceOf(call, kind), done: Partial<Record<"sms" | "whatsapp", Outcome>> = {};
  if (!choice.sms && !choice.whatsapp) return done;
  const failed = (channel: string, reason: string) => logEvent("warn", "first_call_message_not_sent", { tenantId, firstCallId: call.id, kind, channel, reason });
  try {
    await runInWorkspace(tenantId, async () => {
      const filled = await valuesFor(call, choice, more.when), key = `${call.id}.${kind}`;
      if (!filled?.phone) return failed("all", "NO_PHONE");
      const { values, phone } = filled;
      // For a lead that came in through an entry without a code, each message counts against the day's number (ATK-03).
      const entry = !more.released && (call.start === "NEW" || call.start === "REPEAT") ? await entryOriginOfCall(call) : null;
      for (const channel of ["sms", "whatsapp"] as const) {
        if (!choice[channel] || (more.released && more.released !== channel)) continue;
        const taken = entry ? await takeEntry(tenantId, "MESSAGE") : null;
        if (entry && !taken) {
          await withTransaction({ id: "", tenantId }, (tx) => holdContact(tx, { tenantId, origin: entry, kind: "MESSAGE", what: "FIRST_CALL", leadId: call.leadId, payload: { firstCallId: call.id, message: kind, channel } }));
          await tellAdmins(tenantId, "MESSAGE");
          done[channel] = { sent: false, reason: "WAITS_FOR_ADMIN" };
          continue;
        }
        done[channel] = await withTransaction({ id: "", tenantId }, (tx) => (channel === "sms" ? sendSms(tx, call, choice.sms!, values, phone, key) : sendWhatsApp(tx, call, choice.whatsapp!, values, key)))
          .catch((error) => ({ sent: false, reason: error instanceof Error ? error.message.slice(0, 120) : "ERROR" }));
        if (!done[channel]!.sent) {
          failed(channel, done[channel]!.reason ?? "");
          if (taken) await giveBackEntry(taken);
        }
      }
    });
  } catch (error) {
    logEvent("error", "first_call_message_failed", { tenantId, firstCallId: call.id, kind, error: errorDetail(error) });
  }
  return done;
}
