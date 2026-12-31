import { createHash, randomUUID } from "node:crypto";
import { queryAsSystem, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";
import { makesLead, metaErrorCode, nextStatus, optOutRequest, type MessageStatus } from "@/lib/whatsapp/rules";
import { eventKindOf } from "@/lib/whatsapp/connection-log";
import { PRIVACY_DO_NOT_CONTACT_REASON } from "@/lib/privacy-requests";
import { parseMetaWebhook, readWebhookBody, type WhatsAppEvent } from "@/lib/whatsapp/meta-events";
import { logEvent } from "@/lib/server/logger";
import { getActingUserById } from "@/lib/server/acting-user";
import { backgroundStep } from "@/lib/server/background-step";
import { asWorkspace, chatScopeSql, closedLeads, inWorkspace, leadOpenSql, mayUseWhatsApp, partnersAllowed, whatsAppState, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { forgetUploads } from "@/lib/server/whatsapp/template-files";
import { WITHOUT_SEALED_SQL } from "@/lib/server/whatsapp/template-send";
import { openConnectionSecrets, sameToken, type ConnectionRow } from "@/lib/server/whatsapp/connections";
import { applyBatch, doneItems, failureCode } from "@/lib/server/whatsapp/event-batch";
import { signatureMatches } from "@/lib/server/whatsapp/meta-client";
import { chatRecipients, ensureConversation, findConversation, leadsWithPhone, linkLead, loadConversation, lockNumber, notifyNewMessage, signalChat, syncTimeline, updateContact, type Conversation } from "@/lib/server/whatsapp/store";
import { answerSql, syncWaiting } from "@/lib/server/whatsapp/waiting";

// Receiving. The route checks the signature over the raw body and stores the event before it answers;
// processing happens right after, or in the worker, and is safe to repeat.

const MAX_ATTEMPTS = 8;
/** Old events are cleared this often, not on every five-second run of the worker. */
const PURGE_EVERY_MS = 60 * 60 * 1000;

// Before a workspace is known: a webhook names only the connection (as the other provider webhooks do).
const connectionForWebhook = (id: string) => /^[0-9a-f-]{36}$/.test(id)
  ? queryOneAsSystem<ConnectionRow>(`select id, "tenantId", provider, name, status, "accountId", secrets from public."WhatsAppConnection" where id = $1 and provider = 'META'`, [id])
  : Promise.resolve(null);

/** Meta's one-time check of the webhook address: returns the challenge to echo, or null. */
export async function verifyWebhook(connectionId: string, params: URLSearchParams): Promise<string | null> {
  const challenge = params.get("hub.challenge") ?? "";
  if (params.get("hub.mode") !== "subscribe" || !/^[A-Za-z0-9_-]{1,200}$/.test(challenge)) return null;
  const row = await connectionForWebhook(connectionId);
  if (!row || !sameToken(params.get("hub.verify_token") ?? "", openConnectionSecrets(row).verifyToken ?? "")) return null;
  await executeAsSystem(`update public."WhatsAppConnection" set "webhookVerifiedAt" = now(), "updatedAt" = now() where id = $1`, [row.id]);
  return challenge;
}

/** PostgreSQL saying "I can't hold this content" (a data error, or a body nested too deep), as opposed to "I can't answer now". */
const unstorable = (error: unknown) => /^(22|54001$)/.test(String((error as { code?: unknown } | null)?.code ?? ""));

/**
 * Stores one signed event. REFUSED for an unknown connection or a wrong signature (the caller can't tell
 * which). UNREADABLE for a signed body that can't be read or kept: it is recorded (without content) and
 * answered, because Meta would otherwise send the same body again for days.
 */
export async function receiveWebhook(connectionId: string, rawBody: Buffer, signature: string | null): Promise<{ result: "STORED"; eventId: string; tenantId: string } | { result: "IGNORED" | "REFUSED" | "UNREADABLE" }> {
  const row = await connectionForWebhook(connectionId);
  if (!row || !signatureMatches(rawBody, signature, openConnectionSecrets(row).appSecret)) return { result: "REFUSED" };
  if (row.status !== "ACTIVE") return { result: "IGNORED" };
  const payloadHash = createHash("sha256").update(rawBody).digest("hex");
  const unreadable = async () => {
    await executeAsSystem(
      `insert into public."WhatsAppWebhookEvent" (id, "tenantId", "connectionId", "payloadHash", payload, state, "errorCode", "processedAt") values ($1, $2, $3, $4, null, 'FAILED', 'UNREADABLE', now())
       on conflict ("connectionId", "payloadHash") do nothing`, [randomUUID(), row.tenantId, row.id, payloadHash]);
    logEvent("warn", "whatsapp_event_unreadable", { tenantId: row.tenantId, connectionId: row.id, bytes: rawBody.length });
    return { result: "UNREADABLE" as const };
  };
  const body = readWebhookBody(rawBody);
  if (!body) return unreadable();
  let stored: { id: string } | null;
  try {
    stored = await queryOneAsSystem<{ id: string }>(
      // "kind": what sort of event it is, in words from a fixed list (never content). It outlives the body, which is cleared once processed.
      `insert into public."WhatsAppWebhookEvent" (id, "tenantId", "connectionId", "payloadHash", payload, kind) values ($1, $2, $3, $4, $5, $6)
       on conflict ("connectionId", "payloadHash") do nothing returning id`,
      [randomUUID(), row.tenantId, row.id, payloadHash, JSON.stringify(body.payload), eventKindOf(body.payload)]);
  } catch (error) {
    // Only content the database can't hold. A database that is down must still make Meta send it again.
    if (!unstorable(error)) throw error;
    return unreadable();
  }
  await executeAsSystem(`update public."WhatsAppConnection" set "lastWebhookAt" = now() where id = $1 and ("lastWebhookAt" is null or "lastWebhookAt" < now() - interval '1 minute')`, [row.id]);
  return stored ? { result: "STORED", eventId: stored.id, tenantId: row.tenantId } : { result: "IGNORED" };
}

type StoredEvent = { id: string; tenantId: string; connectionId: string; accountId: string; payload: unknown; attempts: number };

/** Processes stored events: one by id (right after it arrived) or everything that is due (the worker). */
export async function processWebhookEvents(options: { eventId?: string; limit?: number } = {}) {
  // Claiming moves the next attempt two minutes ahead, so a second worker leaves the event alone.
  const claimed = await queryAsSystem<StoredEvent>(
    // Chosen once in a materialised step: `e.id in (select … limit $2 for update skip locked)` can be run again
    // for every outer row and then claims every waiting event, not $2.
    `with due as materialized (select x.id from public."WhatsAppWebhookEvent" x where x.state = 'PENDING' and x."nextAttemptAt" <= now() and ($1::text is null or x.id = $1)
                      order by x."receivedAt" limit $2 for update skip locked)
     update public."WhatsAppWebhookEvent" e set attempts = e.attempts + 1, "nextAttemptAt" = now() + interval '2 minutes'
       from public."WhatsAppConnection" c, due
      where c.id = e."connectionId" and e.id = due.id
      returning e.id, e."tenantId", e."connectionId", c."accountId", e.payload, e.attempts`, [options.eventId ?? null, options.limit ?? 100]);
  const result = { processed: 0, failed: 0, skipped: 0 };
  for (const event of claimed) {
    try {
      const parsed = parseMetaWebhook(event.payload);
      // Each item by itself: one that fails is the only one tried again, and never holds back the rest.
      const outcome = await applyBatch({
        accountIds: parsed.accountIds, items: parsed.events, alreadyDone: doneItems(event.payload),
        connectionFor: (accountId) => (accountId === event.accountId ? Promise.resolve(event.connectionId) : workspaceConnection(event.tenantId, accountId)),
        apply: (connectionId, item) => applyEvent({ ...event, connectionId }, item),
      });
      if (outcome.failed.length) {
        result.failed++;
        await retryLater(event, outcome.failed[0].code, outcome.done);
        continue;
      }
      // Something in it was for an account this workspace hasn't connected: said on the connection, not hidden.
      const skipped = outcome.skippedAccounts.length > 0;
      await executeAsSystem(`update public."WhatsAppWebhookEvent" set state = 'PROCESSED', payload = null, "processedAt" = now(), "errorCode" = $2 where id = $1`, [event.id, skipped ? "ACCOUNT_NOT_CONNECTED" : null]);
      if (skipped) {
        result.skipped++;
        logEvent("warn", "whatsapp_event_skipped", { eventId: event.id, tenantId: event.tenantId, connectionId: event.connectionId, code: "ACCOUNT_NOT_CONNECTED", accounts: outcome.skippedAccounts.length });
      }
      result.processed++;
    } catch (error) {
      result.failed++;
      await retryLater(event, failureCode(error), doneItems(event.payload));
    }
  }
  if (!options.eventId) await purgeEvents();
  return result;
}

/** Another active Meta connection of the SAME workspace with this account id; never another workspace's. */
async function workspaceConnection(tenantId: string, accountId: string): Promise<string | null> {
  return (await queryOneAsSystem<{ id: string }>(
    `select id from public."WhatsAppConnection" where "tenantId" = $1 and provider = 'META' and status = 'ACTIVE' and "accountId" = $2 limit 1`, [tenantId, accountId]))?.id ?? null;
}

// Tried again with a growing wait; after the last try it is FAILED and counted on the connection's
// health line. What was already done is kept with the body, so only the failing items are repeated.
async function retryLater(event: StoredEvent, code: string, done: number[]) {
  await executeAsSystem(
    `update public."WhatsAppWebhookEvent" set state = case when attempts >= $2 then 'FAILED' else 'PENDING' end, "errorCode" = $3, "nextAttemptAt" = now() + make_interval(secs => least(1800, 10 * power(2, attempts))),
        payload = case when jsonb_typeof(payload) = 'object' then payload || jsonb_build_object('_done', $4::jsonb) else payload end where id = $1`,
    [event.id, MAX_ATTEMPTS, code, JSON.stringify(done)]);
  logEvent(event.attempts >= MAX_ATTEMPTS ? "error" : "warn", "whatsapp_event_failed", { eventId: event.id, tenantId: event.tenantId, code, attempts: event.attempts });
}

// A processed event keeps only its fingerprint (30 days, so a repeat is recognised); a failed one keeps
// its content for 7 days so it can be looked into. At most once an hour in each process: the worker
// runs every five seconds, and neither statement needs to.
let purgedAt = 0;
/** Whether the purge is due; claims the hour when it is. */
export function purgeDue(now: number = Date.now()): boolean {
  if (purgedAt && now - purgedAt < PURGE_EVERY_MS) return false;
  purgedAt = now;
  return true;
}
async function purgeEvents() {
  if (!purgeDue()) return;
  await executeAsSystem(`delete from public."WhatsAppWebhookEvent" where "receivedAt" < now() - interval '30 days'`);
  await executeAsSystem(`update public."WhatsAppWebhookEvent" set payload = null where state = 'FAILED' and payload is not null and "receivedAt" < now() - interval '7 days'`);
}

async function applyEvent(stored: StoredEvent, event: WhatsAppEvent) {
  const { tenantId, connectionId } = stored;
  if (event.type === "TEMPLATE_STATUS" || event.type === "TEMPLATE_CATEGORY") {
    if (event.type === "TEMPLATE_CATEGORY" && !["MARKETING", "UTILITY", "AUTHENTICATION"].includes(event.category)) return;
    const column = event.type === "TEMPLATE_STATUS" ? "status" : "category";
    await inWorkspace(tenantId, (tx) => tx.query(
      `update public."WhatsAppTemplate" set ${column} = $5, "updatedAt" = now() where "tenantId" = $1 and "connectionId" = $2 and name = $3 and language = $4`,
      [tenantId, connectionId, event.name, event.language, event.type === "TEMPLATE_STATUS" ? event.status : event.category]));
    return;
  }
  const received = await inWorkspace(tenantId, async (tx) => {
    // A number that isn't this connection's is not this workspace's message.
    const number = (await tx.query<{ id: string }>(`select id from public."WhatsAppNumber" where "tenantId" = $1 and "connectionId" = $2 and "externalId" = $3 and "isActive"`, [tenantId, connectionId, event.numberId])).rows[0];
    if (!number) return null;
    await lockNumber(tx, number.id);
    if (event.type === "MESSAGE") return applyMessage(tx, tenantId, number.id, event);
    if (event.type === "STATUS") await applyStatus(tx, tenantId, event);
    else {
      const conversation = await findConversation(tx, tenantId, number.id, { userId: event.previousUserId, phone: event.previousPhone });
      if (conversation) await signalChat(tx, await updateContact(tx, conversation, event.contact));
    }
    return null;
  });
  if (!received) return;
  // The message is stored: a problem here must not have it handled again.
  await backgroundStep("whatsapp-tell-writer", () => tellLastWriter(received.conversation, received.told), { tenantId }).catch(() => undefined);
  if (received.makeLead) await createLead(received.conversation);
  else if (received.conversation.leadId) {
    const { studentCameBack } = await import("@/lib/server/first-call/signals");
    await studentCameBack(tenantId, received.conversation.leadId, "REPLIED");
  }
}

/**
 * The person of ours who wrote to this customer last is told of the answer too, beside the lead's owner
 * (owner, 27 Dec 2026), when they may still open the chat. Unread stays with the lead's owner. Read after
 * the message is saved: their role and records are read anew, on a connection of their own.
 */
async function tellLastWriter(conversation: Conversation, told: readonly string[]) {
  const { tenantId, id } = conversation;
  const writer = (await inWorkspace(tenantId, (tx) => tx.query<{ userId: string }>(
    `select m."sentBy" as "userId" from public."WhatsAppMessage" m where m."tenantId" = $1 and m."conversationId" = $2 and m."sentBy" is not null and ${answerSql("m")} order by m."occurredAt" desc, m.id desc limit 1`, [tenantId, id]))).rows[0]?.userId;
  if (!writer || told.includes(writer)) return;
  const user = (await asWorkspace(tenantId, () => getActingUserById(writer))) as (WhatsAppUser & { status?: string | null }) | null;
  if (!user || user.tenantId !== tenantId || (user.status ?? "ACTIVE") !== "ACTIVE") return;
  await inWorkspace(tenantId, async (tx) => {
    if (!mayUseWhatsApp(user, "read", await partnersAllowed(tx, tenantId))) return;
    const values: unknown[] = [tenantId, id];
    const open = chatScopeSql(user, values);
    const chat = (await tx.query<{ leadId: string | null; leadOpen: boolean }>(
      `select c."leadId", (${leadOpenSql(user, values)}) as "leadOpen" from public."WhatsAppConversation" c where c."tenantId" = $1 and c.id = $2 and ${open}`, values)).rows[0];
    if (!chat) return;
    const closed = chat.leadId ? (await closedLeads(tx, user, [chat])).get(chat.leadId) : undefined;
    await notifyNewMessage(tx, conversation, [writer], closed?.opportunityId);
  });
}

/** A stored message's chat, who was told of it, and whether its number becomes a lead. */
type Received = { conversation: Conversation; told: string[]; makeLead: boolean };

async function applyMessage(tx: Queryable, tenantId: string, numberId: string, event: Extract<WhatsAppEvent, { type: "MESSAGE" }>): Promise<Received | null> {
  const known = (await tx.query(`select 1 from public."WhatsAppMessage" where "tenantId" = $1 and "providerMessageId" = $2`, [tenantId, event.providerId])).rows[0];
  if (known) return null;
  const conversation = await ensureConversation(tx, tenantId, numberId, event.contact);
  // A clock ahead of ours must not keep the reply time open longer than it is.
  const at = event.at.getTime() > Date.now() ? new Date() : event.at;
  await tx.query(
    // "createdAt" is when the message reached us, taken as it is stored (the chat is locked by then) and not
    // when this transaction began: "waiting for a reply" compares it with when a person's reply was written.
    `insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, media, "replyToProviderId", "providerMessageId", status, source, "occurredAt", "createdAt")
     values ($1, $2, $3, 'IN', $4, $5, $6, $7, $8, 'RECEIVED', 'CUSTOMER', $9, clock_timestamp())`,
    [randomUUID(), tenantId, conversation.id, event.kind, event.body, event.media ? JSON.stringify({ ...event.media, state: "PENDING" }) : null, event.replyTo, event.providerId, at]);
  await tx.query(
    `update public."WhatsAppConversation" set "lastInboundAt" = greatest("lastInboundAt", $3), "lastReceivedAt" = clock_timestamp(), "lastMessageAt" = greatest("lastMessageAt", $3), "updatedAt" = now() where "tenantId" = $1 and id = $2`,
    [tenantId, conversation.id, at]);
  // The customer waits for a reply from now, or still does from an earlier message nobody answered.
  await syncWaiting(tx, tenantId, conversation.id);
  // Typed, or the tap of a "Stop" button under a template.
  const asked = optOutRequest(event.kind, event.body);
  if (asked === "STOP") await recordStop(tx, conversation);
  if (asked === "START") await recordStart(tx, conversation);
  await syncTimeline(tx, tenantId, conversation.id);
  const recipients = await chatRecipients(tx, tenantId, conversation.leadId);
  await signalChat(tx, conversation, recipients);
  if ((await whatsAppState(tx, tenantId)) === "OFF") return null;
  await notifyNewMessage(tx, conversation, recipients);
  const received: Received = { conversation, told: recipients, makeLead: false };
  if (conversation.leadId || !conversation.contactPhone) return received;
  const settings = (await tx.query<{ unknownNumbers: string }>(`select "unknownNumbers" from public."WhatsAppSettings" where "tenantId" = $1`, [tenantId])).rows[0];
  if (settings?.unknownNumbers !== "CREATE_LEAD") return received;
  // A number two leads already share stayed unlinked on purpose; a third lead would only be a duplicate.
  return { ...received, makeLead: makesLead(settings.unknownNumbers, conversation, (await leadsWithPhone(tx, tenantId, conversation.contactPhone)).length) };
}

// "STOP": no more templates, until the customer writes "START" or an admin lifts the block on the
// suppressions page. A lead's Do not WhatsApp flag is not set: that would also stop answers.
async function recordStop(tx: Queryable, { tenantId, id, contactPhone }: Conversation) {
  await tx.query(`update public."WhatsAppConversation" set "optedOutAt" = case when "contactPhone" is null then now() end where "tenantId" = $1 and id = $2`, [tenantId, id]);
  if (contactPhone) {
    await tx.query(
      `insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt") values ($1, $2, 'WHATSAPP', $3, 'STOP reply', now())
       on conflict ("tenantId", channel, address) do nothing`, [randomUUID(), tenantId, contactPhone]);
  }
}

// Lifts what the customer's own STOP set, and what a privacy deletion kept: the lead with the switch is gone,
// and the customer now asks for messages again. A block an admin added stays.
async function recordStart(tx: Queryable, { tenantId, id, contactPhone }: Conversation) {
  await tx.query(`update public."WhatsAppConversation" set "optedOutAt" = null where "tenantId" = $1 and id = $2`, [tenantId, id]);
  if (contactPhone) await tx.query(`delete from "CommunicationSuppression" where "tenantId" = $1 and channel = 'WHATSAPP' and address = $2 and reason = any($3::text[])`, [tenantId, contactPhone, ["STOP reply", PRIVACY_DO_NOT_CONTACT_REASON]]);
}

async function applyStatus(tx: Queryable, tenantId: string, event: Extract<WhatsAppEvent, { type: "STATUS" }>) {
  // Our own id comes back with each update, so it is matched even when Meta's answer to the send was lost.
  const message = (await tx.query<{ id: string; conversationId: string; status: MessageStatus; occurredAt: Date; source: string; templateId: string | null; files: Record<string, { shared?: boolean }> | null }>(
    `select id, "conversationId", status, "occurredAt", source, "templateId", "templateSnapshot" -> 'files' as files from public."WhatsAppMessage" where "tenantId" = $1 and direction = 'OUT' and (id = $2 or "providerMessageId" = $3)
      order by (id = $2) desc limit 1 for update`, [tenantId, event.reference, event.providerId])).rows[0];
  if (!message) return;
  // A message that is waiting to be sent has not been given to Meta in this try: a status for it is about
  // an earlier try Meta refused (a campaign message tried again after Resume). Taking it would mark a
  // message "sent" that never goes out.
  if (message.status === "QUEUED") return;
  const status = nextStatus(message.status, event.status);
  await tx.query(
    `update public."WhatsAppMessage" set status = $3, "providerMessageId" = coalesce("providerMessageId", $4), "claimId" = null, "leaseExpiresAt" = null, "nextAttemptAt" = null,
        "errorCode" = case when $3 = 'FAILED' then coalesce($5, "errorCode") else null end, pricing = coalesce($6, pricing),
        "sentAt" = case when $7 = 'FAILED' then "sentAt" else least("sentAt", $8) end, "deliveredAt" = case when $7 in ('DELIVERED', 'READ') then least("deliveredAt", $8) else "deliveredAt" end,
        "readAt" = case when $7 = 'READ' then least("readAt", $8) else "readAt" end, "updatedAt" = now(),
        -- Meta has it (or has refused it): a login code that was sealed for the moment of sending goes now, also
        -- when the process that sent it died before it could take the code out itself.
        "templateSnapshot" = ${WITHOUT_SEALED_SQL}
      where "tenantId" = $1 and id = $2`,
    [tenantId, message.id, status, event.providerId, event.status === "FAILED" ? metaErrorCode(event.errorCode) : null, event.pricing ? JSON.stringify(event.pricing) : null, event.status, event.at]);
  let conversation = await loadConversation(tx, tenantId, message.conversationId, true);
  if (!conversation) return;
  // Meta took the message and then couldn't use its file: the kept upload is no good, so the next message uploads the file again.
  const shared = Object.entries(message.files ?? {}).filter(([, file]) => file?.shared).map(([key]) => key);
  if (event.status === "FAILED" && message.templateId && shared.length && metaErrorCode(event.errorCode) === "FILE_REFUSED") await forgetUploads(tx, tenantId, message.templateId, shared, conversation.numberId);
  if (event.contact.userId && !conversation.contactUserId) conversation = await updateContact(tx, conversation, { ...event.contact, name: null });
  // A person's reply that Meta reports as failed is no answer any more (and one reported delivered after all is one again).
  if (message.source === "USER" && (status === "FAILED") !== (message.status === "FAILED")) await syncWaiting(tx, tenantId, conversation.id);
  // The message's entry on the lead's timeline says how far it got.
  if (status !== message.status) await syncTimeline(tx, tenantId, conversation.id, message.id);
  await signalChat(tx, conversation);
}

/** W4, when the workspace chose it: a message from an unknown number becomes a lead, once per chat. */
async function createLead(conversation: Conversation) {
  const { tenantId } = conversation;
  const [{ loadActor }, { hashIdempotentRequestBody, LEAD_CREATE_IDEMPOTENCY_SOURCE }, { runCapture }] = await Promise.all([import("@/lib/server/voice-bot-calls"), import("@/lib/repositories/leads-postgres"), import("@/lib/server/capture/capture")]);
  const actor = await loadActor(tenantId, []);
  if (!actor) return;
  try {
    const { answer: lead } = await asWorkspace(tenantId, () => runCapture({
      actor: { ...actor, tenantId, changeSource: { kind: "MESSAGE_PROVIDER", channel: "WHATSAPP", label: "WhatsApp message" } } as never, origin: { way: "WHATSAPP", lenient: true },
      lead: { values: { name: conversation.contactName, phone: conversation.contactPhone, source: "WhatsApp" }, standInName: conversation.contactPhone ?? undefined },
      once: { source: LEAD_CREATE_IDEMPOTENCY_SOURCE, key: `whatsapp-inbound:${conversation.id}`, hash: hashIdempotentRequestBody({ conversation: conversation.id }) },
      answer: (outcome) => ({ id: outcome.lead!.leadId }),
    }));
    await inWorkspace(tenantId, async (tx) => {
      const current = await loadConversation(tx, tenantId, conversation.id, true);
      if (current && !current.leadId) await signalChat(tx, await linkLead(tx, current, lead.id), await chatRecipients(tx, tenantId, lead.id));
    });
  } catch (error) {
    // A duplicate rule or a required field can refuse the lead: the chat stays on the unknown numbers list.
    logEvent("warn", "whatsapp_lead_not_created", { tenantId, conversationId: conversation.id, code: String((error as Error)?.message ?? "").split(":")[0].slice(0, 60) });
  }
}
