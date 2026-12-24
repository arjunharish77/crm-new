import { randomUUID } from "node:crypto";
import { z } from "zod";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { MAX_TEXT_LENGTH, replyWindow, SEND_HEALTH_CODES, tokenKnownDead, type SendErrorCode } from "@/lib/whatsapp/rules";
import { MAX_CAPTION_LENGTH, type FileKind } from "@/lib/whatsapp/files";
import { cleanTemplateValue, metaTemplateParameters, missingTemplateValues, renderTemplate, templateBlockedReason, templateFields } from "@/lib/whatsapp/templates";
import { isSuppressed } from "@/lib/server/communications";
import { phoneChannelBlockedByFlag } from "@/lib/server/contact-flags";
import { logEvent } from "@/lib/server/logger";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { inTenant, inWorkspace, requireWhatsApp, WhatsAppError, whatsAppState, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { openConnectionSecrets, parseInput, setHealth, type ConnectionRow } from "@/lib/server/whatsapp/connections";
import { readPrivateFile } from "@/lib/storage/file-storage";
import { requireChat } from "@/lib/server/whatsapp/conversations";
import { storeOutgoingFile, type StoredFile } from "@/lib/server/whatsapp/files";
import { metaSendMessage, metaUpload, type SendOutcome } from "@/lib/server/whatsapp/meta-client";
import { loadConversation, lockNumber, signalChat, syncTimeline, updateContact, type Conversation } from "@/lib/server/whatsapp/store";
import { loadTemplate, type TemplateRow } from "@/lib/server/whatsapp/templates";

// Sending. A message is stored first and then sent once: a claim with a lease makes one process
// responsible for it. When Meta's answer is lost the message becomes UNKNOWN and is never sent again by
// itself; only a refusal that happened before Meta took the message is tried again.

const LEASE_SECONDS = 60;
/** Uploading a file to Meta comes first and may take a while. */
const FILE_LEASE_SECONDS = 180;
const MAX_ATTEMPTS = 6;
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
/** The request that stores a message sends it at once; the worker takes over after this. */
const WORKER_DELAY_SECONDS = 20;
/**
 * One person's messages and files in a minute. Nobody types two a second for a whole minute, so normal
 * chatting never reaches it; a runaway script or a stuck key does, before it runs up the Meta bill.
 */
export const SENDS_PER_MINUTE = 120;

async function withinSendLimit(user: WhatsAppUser) {
  const limit = await checkRateLimit({ key: `whatsapp-send:${user.id}`, limit: SENDS_PER_MINUTE, windowSeconds: 60 });
  if (!limit.allowed) throw new WhatsAppError("SENDING_TOO_FAST");
}

const key = z.string().regex(/^[A-Za-z0-9._:-]{8,120}$/);
const textInput = z.object({ kind: z.literal("TEXT"), body: z.string().max(20_000), replyTo: z.string().max(300).nullish(), idempotencyKey: key }).strict();
const templateInput = z.object({ kind: z.literal("TEMPLATE"), templateId: z.string().min(1).max(100), values: z.record(z.string().max(120), z.string().max(2000)), idempotencyKey: key }).strict();
const messageInput = z.discriminatedUnion("kind", [textInput, templateInput]);

export type NewMessage = { source: "USER" | "AUTOMATION"; sentBy: string | null; idempotencyKey: string } & (
  | { kind: "TEXT"; body: string; replyTo?: string | null }
  | { kind: "TEMPLATE"; template: TemplateRow; values: Record<string, string> }
  | { kind: FileKind; file: StoredFile; caption: string; replyTo?: string | null });

/** Why this chat can't get this kind of message now, or null. Checked when it is stored and again when it is sent. */
export async function chatRefusal(client: Queryable, conversation: Conversation, kind: string): Promise<SendErrorCode | null> {
  const { tenantId, leadId, contactPhone } = conversation;
  const live = (await client.query(
    `select 1 from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c."tenantId" = n."tenantId"
      where n."tenantId" = $1 and n.id = $2 and n."isActive" and c.status = 'ACTIVE'`, [tenantId, conversation.numberId])).rows[0];
  if (!live) return "CONNECTION_OFF";
  if (await phoneChannelBlockedByFlag(client as never, tenantId, "doNotWhatsapp", { entity: leadId ? { entityType: "LEAD", entityId: leadId } : null, phone: contactPhone })) return "DO_NOT_WHATSAPP";
  if (kind !== "TEMPLATE") return replyWindow(conversation.lastInboundAt).open ? null : "WINDOW_CLOSED";
  if (conversation.optedOutAt || (contactPhone && (await isSuppressed(tenantId, "WHATSAPP", contactPhone, client)))) return "OPTED_OUT";
  return null;
}

/** Stores a message to be sent. The same key returns the message it made the first time. */
export async function storeMessage(tx: Queryable, conversation: Conversation, input: NewMessage): Promise<string> {
  const { tenantId } = conversation;
  const refusal = await chatRefusal(tx, conversation, input.kind);
  if (refusal) throw new WhatsAppError(refusal);
  let body: string | null, media: Record<string, unknown> | null = null, snapshot: Record<string, unknown> | null = null, templateId: string | null = null;
  if (input.kind === "TEXT") {
    body = input.body.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").trim();
    if (!body) throw new WhatsAppError("TEXT_REQUIRED");
    if (body.length > MAX_TEXT_LENGTH) throw new WhatsAppError("TEXT_TOO_LONG");
  } else if (input.kind !== "TEMPLATE") {
    // WhatsApp shows no text with an audio file.
    body = input.kind === "AUDIO" ? null : input.caption.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").trim() || null;
    if (body && body.length > MAX_CAPTION_LENGTH) throw new WhatsAppError("CAPTION_TOO_LONG");
    media = { ...input.file, state: "READY" };
  } else {
    const { template, values } = input;
    const owned = (await tx.query(`select 1 from public."WhatsAppNumber" where "tenantId" = $1 and id = $2 and "connectionId" = $3`, [tenantId, conversation.numberId, template.connectionId])).rows[0];
    if (!owned || template.isHidden || templateBlockedReason(template)) throw new WhatsAppError("TEMPLATE_UNAVAILABLE");
    if (missingTemplateValues(template.components, values).length) throw new WhatsAppError("FIELDS_REQUIRED");
    const text = renderTemplate(template.components, values);
    body = [text.header, text.body, text.footer].filter(Boolean).join("\n\n").slice(0, 8192);
    templateId = template.id;
    snapshot = {
      name: template.name, language: template.language, category: template.category, buttons: text.buttons, components: metaTemplateParameters(template.components, values),
      values: Object.fromEntries(templateFields(template.components).map((field) => [field.key, cleanTemplateValue(values[field.key])])),
    };
  }
  const id = randomUUID();
  const stored = (await tx.query<{ id: string }>(
    `insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, media, "templateId", "templateSnapshot", "replyToProviderId", status, source, "sentBy", "idempotencyKey", "nextAttemptAt", "occurredAt")
     values ($1, $2, $3, 'OUT', $4, $5, $13, $6, $7, $8, 'QUEUED', $9, $10, $11, now() + make_interval(secs => $12), clock_timestamp())
     on conflict ("tenantId", "idempotencyKey") where "idempotencyKey" is not null do nothing returning id`,
    [id, tenantId, conversation.id, input.kind, body, templateId, snapshot ? JSON.stringify(snapshot) : null, input.kind === "TEMPLATE" ? null : input.replyTo ?? null, input.source, input.sentBy, input.idempotencyKey, input.source === "USER" ? WORKER_DELAY_SECONDS : 0, media ? JSON.stringify(media) : null])).rows[0];
  if (!stored) {
    const earlier = (await tx.query<{ id: string }>(`select id from public."WhatsAppMessage" where "tenantId" = $1 and "idempotencyKey" = $2 and "conversationId" = $3`, [tenantId, input.idempotencyKey, conversation.id])).rows[0];
    if (!earlier) throw new WhatsAppError("REQUEST_INVALID");
    return earlier.id;
  }
  await tx.query(`update public."WhatsAppConversation" set "lastMessageAt" = greatest("lastMessageAt", now()), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, conversation.id]);
  await syncTimeline(tx, tenantId, conversation.id);
  await signalChat(tx, conversation);
  return id;
}

/** A person's message in a chat they can open: stored, then sent before the answer goes back. */
export async function sendChatMessage(user: WhatsAppUser, conversationId: string, input: unknown): Promise<{ messageId: string }> {
  const data = parseInput(messageInput, input);
  await withinSendLimit(user);
  const { tenantId, messageId } = await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    if ((await whatsAppState(tx, tenantId)) !== "ON") throw new WhatsAppError("WHATSAPP_PAUSED");
    const conversation = await requireChat(tx, user, conversationId, true);
    // The key is the browser's; tying it to the person keeps one user's key from meeting another's.
    const common = { source: "USER" as const, sentBy: user.id, idempotencyKey: `user:${user.id}:${data.idempotencyKey}` };
    const messageId = await storeMessage(tx, conversation, data.kind === "TEXT"
      ? { ...common, kind: "TEXT", body: data.body, replyTo: data.replyTo }
      : { ...common, kind: "TEMPLATE", template: await loadTemplate(tx, tenantId, data.templateId), values: data.values });
    return { tenantId, messageId };
  });
  await dispatchMessage(tenantId, messageId).catch((error) => logEvent("warn", "whatsapp_dispatch_failed", { tenantId, messageId, code: (error as { code?: string })?.code ?? "DISPATCH_ERROR" }));
  return { messageId };
}

const fileInput = z.object({ caption: z.string().max(20_000), replyTo: z.string().max(300).nullable(), voice: z.boolean(), idempotencyKey: key }).strict();

/** A file sent from the chat: checked, stored privately, then given to Meta and sent. */
export async function sendChatFile(user: WhatsAppUser, conversationId: string, form: FormData | null): Promise<{ messageId: string }> {
  const file = form?.get("file");
  if (!form || !(file instanceof File)) throw new WhatsAppError("REQUEST_INVALID");
  const data = parseInput(fileInput, { caption: form.get("caption") ?? "", replyTo: form.get("replyTo") || null, voice: form.get("voice") === "true", idempotencyKey: form.get("idempotencyKey") });
  await withinSendLimit(user);
  const ready = async (tx: Queryable) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    if ((await whatsAppState(tx, tenantId)) !== "ON") throw new WhatsAppError("WHATSAPP_PAUSED");
    return { tenantId, conversation: await requireChat(tx, user, conversationId, true) };
  };
  // Refused before anything is written, then checked again when the message is stored.
  await inTenant(user, async (tx) => {
    const refusal = await chatRefusal(tx, (await ready(tx)).conversation, "DOCUMENT");
    if (refusal) throw new WhatsAppError(refusal);
  });
  const stored = await storeOutgoingFile(user, file.name, Buffer.from(await file.arrayBuffer()), data.voice);
  let result: { tenantId: string; messageId: string; used: boolean };
  try {
    result = await inTenant(user, async (tx) => {
      const { tenantId, conversation } = await ready(tx);
      const messageId = await storeMessage(tx, conversation, { source: "USER", sentBy: user.id, idempotencyKey: `user:${user.id}:${data.idempotencyKey}`, kind: stored.kind, file: stored.file, caption: data.caption, replyTo: data.replyTo });
      const used = (await tx.query(`select 1 from public."WhatsAppMessage" where "tenantId" = $1 and id = $2 and media ->> 'storageKey' = $3`, [tenantId, messageId, stored.file.storageKey])).rows.length > 0;
      return { tenantId, messageId, used };
    });
  } catch (error) {
    await stored.discard();
    throw error;
  }
  // The same request sent twice: the first one's file is the one in the chat.
  if (result.used) await stored.keep(result.messageId); else await stored.discard();
  await dispatchMessage(result.tenantId, result.messageId).catch((error) => logEvent("warn", "whatsapp_dispatch_failed", { tenantId: result.tenantId, messageId: result.messageId, code: (error as { code?: string })?.code ?? "DISPATCH_ERROR" }));
  return { messageId: result.messageId };
}

type Claimed = {
  id: string; conversationId: string; kind: string; body: string | null; media: StoredFile | null; templateId: string | null; templateSnapshot: { name: string; language: string; components: unknown[] } | null;
  replyToProviderId: string | null; attempts: number; occurredAt: Date;
};
type Ready = { message: Claimed; claimId: string; payload: Record<string, unknown>; phoneNumberId: string; connection: ConnectionRow };

/** Sends one queued message, if nobody else is sending it. */
export async function dispatchMessage(tenantId: string, messageId: string): Promise<void> {
  const ready = await inWorkspace(tenantId, (tx) => claim(tx, tenantId, messageId));
  if (!ready) return;
  // Outside any transaction: a slow answer must not hold a database connection.
  let outcome: SendOutcome;
  try {
    outcome = await deliver(openConnectionSecrets(ready.connection), ready);
  } catch (error) {
    // Only opening the stored token can fail here; nothing was sent.
    logEvent("error", "whatsapp_connection_unreadable", { tenantId, connectionId: ready.connection.id, code: (error as { code?: string })?.code ?? "SECRET_ERROR" });
    outcome = { kind: "REFUSED", code: "TOKEN_INVALID" };
  }
  await inWorkspace(tenantId, (tx) => record(tx, tenantId, ready, outcome));
}

async function deliver(credentials: ReturnType<typeof openConnectionSecrets>, { message, phoneNumberId, payload }: Ready): Promise<SendOutcome> {
  if (!message.media) return metaSendMessage(credentials, phoneNumberId, payload);
  const { storageKey, mimeType, fileName } = message.media;
  const bytes = await readPrivateFile(storageKey).catch(() => null);
  if (!bytes || !mimeType) return { kind: "REFUSED", code: "FILE_REFUSED" };
  const uploaded = await metaUpload(credentials, phoneNumberId, { bytes, mimeType, fileName });
  if ("kind" in uploaded) return uploaded;
  const type = message.kind.toLowerCase();
  return metaSendMessage(credentials, phoneNumberId, { ...payload, type, [type]: { id: uploaded.mediaId, ...(message.body ? { caption: message.body } : {}), ...(message.kind === "DOCUMENT" ? { filename: fileName } : {}), ...(message.media.voice ? { voice: true } : {}) } });
}

async function claim(tx: Queryable, tenantId: string, messageId: string): Promise<Ready | null> {
  const message = (await tx.query<Claimed>(
    `select id, "conversationId", kind, body, media, "templateId", "templateSnapshot", "replyToProviderId", attempts, "occurredAt" from public."WhatsAppMessage"
      where "tenantId" = $1 and id = $2 and status = 'QUEUED' for update skip locked`, [tenantId, messageId])).rows[0];
  if (!message) return null;
  const conversation = await loadConversation(tx, tenantId, message.conversationId);
  const state = await whatsAppState(tx, tenantId);
  // Nobody expects yesterday's message: after a day of waiting it is closed instead of sent.
  const late = Date.now() - message.occurredAt.getTime() > MAX_WAIT_MS;
  if (state === "PAUSED" && !late) {
    await tx.query(`update public."WhatsAppMessage" set "nextAttemptAt" = now() + interval '5 minutes', "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, messageId]);
    return null;
  }
  const template = message.templateId ? (await tx.query<TemplateRow>(`select status, category, components from public."WhatsAppTemplate" where "tenantId" = $1 and id = $2`, [tenantId, message.templateId])).rows[0] : null;
  const refusal = state === "OFF" || !conversation ? "CONNECTION_OFF" : late ? "TOO_LATE"
    : message.kind === "TEMPLATE" && (!template || templateBlockedReason(template)) ? "TEMPLATE_UNAVAILABLE" : await chatRefusal(tx, conversation, message.kind);
  if (refusal || !conversation) {
    await fail(tx, tenantId, message, refusal ?? "CONNECTION_OFF");
    return null;
  }
  const route = (await tx.query<ConnectionRow & { externalId: string; health: string; healthCode: string | null; checkedAt: Date | null }>(
    `select c.id, c."tenantId", c.provider, c.name, c.status, c."accountId", c.secrets, c.health, c."healthCode", c."checkedAt", n."externalId" from public."WhatsAppNumber" n join public."WhatsAppConnection" c on c.id = n."connectionId" and c."tenantId" = n."tenantId"
      where n."tenantId" = $1 and n.id = $2`, [tenantId, conversation.numberId])).rows[0];
  // Meta refused the token moments ago: closed here instead of asking Meta again for every waiting message.
  if (tokenKnownDead(route)) {
    await fail(tx, tenantId, message, "TOKEN_INVALID");
    return null;
  }
  const claimId = randomUUID();
  await tx.query(
    `update public."WhatsAppMessage" set status = 'SENDING', "claimId" = $3, "leaseExpiresAt" = now() + make_interval(secs => $4), attempts = attempts + 1, "nextAttemptAt" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`,
    [tenantId, messageId, claimId, message.media ? FILE_LEASE_SECONDS : LEASE_SECONDS]);
  const connection: ConnectionRow = { id: route.id, tenantId: route.tenantId, provider: route.provider, name: route.name, status: route.status, accountId: route.accountId, secrets: route.secrets };
  return {
    message: { ...message, attempts: message.attempts + 1 }, claimId, connection, phoneNumberId: route.externalId,
    payload: {
      ...(conversation.contactPhone ? { to: conversation.contactPhone } : { recipient: conversation.contactUserId }),
      ...(message.replyToProviderId ? { context: { message_id: message.replyToProviderId } } : {}),
      biz_opaque_callback_data: message.id,
      ...(message.kind === "TEMPLATE" && message.templateSnapshot
        ? { type: "template", template: { name: message.templateSnapshot.name, language: { code: message.templateSnapshot.language }, components: message.templateSnapshot.components } }
        : message.media ? {} : { type: "text", text: { body: message.body, preview_url: true } }),
    },
  };
}

async function record(tx: Queryable, tenantId: string, { message, claimId, connection }: Ready, outcome: SendOutcome) {
  if (outcome.kind === "ACCEPTED") {
    // Meta's "sent" can arrive before its own answer to us: only a message still waiting moves to ACCEPTED.
    await tx.query(
      `update public."WhatsAppMessage" set status = case when status in ('SENDING', 'UNKNOWN') then 'ACCEPTED' else status end, "providerMessageId" = coalesce("providerMessageId", $3),
          "sentAt" = coalesce("sentAt", now()), "claimId" = null, "leaseExpiresAt" = null, "errorCode" = case when status in ('SENDING', 'UNKNOWN') then null else "errorCode" end, "updatedAt" = now()
        where "tenantId" = $1 and id = $2`, [tenantId, message.id, outcome.providerId]);
    // Meta took a message, so whatever an earlier send found wrong with the connection is over.
    await tx.query(
      `update public."WhatsAppConnection" set health = 'OK', "healthCode" = null, "checkedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2 and health = 'ERROR' and "healthCode" = any($3::text[])`,
      [tenantId, connection.id, SEND_HEALTH_CODES]);
    const conversation = await loadConversation(tx, tenantId, message.conversationId);
    if (!conversation) return;
    if (outcome.userId && !conversation.contactUserId) {
      await lockNumber(tx, conversation.numberId);
      await updateContact(tx, conversation, { userId: outcome.userId, phone: null, name: null, username: null });
    }
    return signalChat(tx, conversation);
  }
  const mine = (await tx.query(`select 1 from public."WhatsAppMessage" where "tenantId" = $1 and id = $2 and status = 'SENDING' and "claimId" = $3 for update`, [tenantId, message.id, claimId])).rows[0];
  if (!mine) return;
  if (outcome.kind === "RETRY" && message.attempts < MAX_ATTEMPTS) {
    await tx.query(
      `update public."WhatsAppMessage" set status = 'QUEUED', "errorCode" = $3, "claimId" = null, "leaseExpiresAt" = null, "nextAttemptAt" = now() + make_interval(secs => $4), "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [tenantId, message.id, outcome.code, Math.min(1800, 15 * 2 ** message.attempts)]);
  } else if (outcome.kind === "UNKNOWN") {
    await tx.query(`update public."WhatsAppMessage" set status = 'UNKNOWN', "errorCode" = 'NO_ANSWER', "claimId" = null, "leaseExpiresAt" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, message.id]);
  } else {
    await fail(tx, tenantId, message, outcome.code);
    if (["TOKEN_INVALID", "PERMISSION_MISSING", "PAYMENT_REQUIRED", "ACCOUNT_BLOCKED"].includes(outcome.code)) await setHealth(tx, tenantId, connection.id, outcome.code);
    return;
  }
  const conversation = await loadConversation(tx, tenantId, message.conversationId);
  if (conversation) await signalChat(tx, conversation);
}

async function fail(tx: Queryable, tenantId: string, message: Pick<Claimed, "id" | "conversationId" | "occurredAt">, code: SendErrorCode) {
  await tx.query(`update public."WhatsAppMessage" set status = 'FAILED', "errorCode" = $3, "claimId" = null, "leaseExpiresAt" = null, "nextAttemptAt" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, message.id, code]);
  await syncTimeline(tx, tenantId, message.conversationId, message.occurredAt);
  const conversation = await loadConversation(tx, tenantId, message.conversationId);
  if (conversation) await signalChat(tx, conversation);
}

/** The worker: closes sends whose process died (Meta may have taken them), then sends what is due. */
export async function sendDueMessages(options: { limit?: number } = {}) {
  const lost = await queryAsSystem<{ tenantId: string; conversationId: string }>(
    `update public."WhatsAppMessage" set status = 'UNKNOWN', "errorCode" = 'NO_ANSWER', "claimId" = null, "leaseExpiresAt" = null, "updatedAt" = now()
      where status = 'SENDING' and "leaseExpiresAt" < now() returning "tenantId", "conversationId"`);
  // An open chat shows "sending" until it is told otherwise.
  for (const chat of new Map(lost.map((row) => [row.conversationId, row])).values()) {
    await inWorkspace(chat.tenantId, async (tx) => {
      const conversation = await loadConversation(tx, chat.tenantId, chat.conversationId);
      if (conversation) await signalChat(tx, conversation);
    }).catch(() => undefined);
  }
  const due = await queryAsSystem<{ id: string; tenantId: string }>(
    `select id, "tenantId" from public."WhatsAppMessage" where status = 'QUEUED' and "nextAttemptAt" <= now() order by "nextAttemptAt" limit $1`, [options.limit ?? 50]);
  for (const message of due) {
    await dispatchMessage(message.tenantId, message.id).catch((error) => logEvent("error", "whatsapp_dispatch_failed", { tenantId: message.tenantId, messageId: message.id, code: (error as { code?: string })?.code ?? "DISPATCH_ERROR" }));
  }
  return { sent: due.length, unconfirmed: lost.length };
}
