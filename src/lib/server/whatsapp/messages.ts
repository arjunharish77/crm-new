import { randomUUID } from "node:crypto";
import { z } from "zod";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { MAX_TEXT_LENGTH, replyWindow, SEND_HEALTH_CODES, tokenKnownDead, type SendErrorCode } from "@/lib/whatsapp/rules";
import { MAX_CAPTION_LENGTH, type FileKind } from "@/lib/whatsapp/files";
import type { MessageCampaign } from "@/lib/whatsapp/campaigns";
import { templateBlockedReason, templateFields, type TemplateValue } from "@/lib/whatsapp/templates";
import { isSuppressed } from "@/lib/server/communications";
import { phoneChannelBlockedByFlag } from "@/lib/server/contact-flags";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { inTenant, inWorkspace, opensOpportunity, requireWhatsApp, WhatsAppError, whatsAppState, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { openConnectionSecrets, parseInput, setHealth, type ConnectionRow } from "@/lib/server/whatsapp/connections";
import { readPrivateFile } from "@/lib/storage/file-storage";
import { requireChat } from "@/lib/server/whatsapp/conversations";
import { storeOutgoingFile, type StoredFile } from "@/lib/server/whatsapp/files";
import { metaSendMessage, metaUpload, type SendOutcome } from "@/lib/server/whatsapp/meta-client";
import { loadConversation, lockNumber, showOnOpportunity, signalChat, syncTimeline, updateContact, type Conversation } from "@/lib/server/whatsapp/store";
import { loadTemplate, TEMPLATE_ON_NUMBER_SQL, type TemplateRow } from "@/lib/server/whatsapp/templates";
import { offerEnd, personTemplateValues } from "@/lib/server/whatsapp/blanks";
import { blankSettings, templateOnNumber } from "@/lib/whatsapp/blanks";
import { syncWaiting } from "@/lib/server/whatsapp/waiting";
import { checkHeaderFileSize, storeHeaderFile, type KeptFile } from "@/lib/server/whatsapp/template-files";
import { deliverTemplate, templateMessageParts, templateToSend, withCurrentDefaults, WITHOUT_SEALED_SQL, type TemplateSnapshot, type TemplateToSend } from "@/lib/server/whatsapp/template-send";

// Sending. A message is stored first and then sent once: a claim with a lease makes one process
// responsible for it. When Meta's answer is lost the message becomes UNKNOWN and is never sent again by
// itself; only a refusal that happened before Meta took the message is tried again.

const LEASE_SECONDS = 60;
/** Uploading a file to Meta comes first and may take a while. */
const FILE_LEASE_SECONDS = 180;
/**
 * Long enough for the whole send: each file can take 90 seconds to upload and the message 20, and a kept id
 * that Meta refuses means the message twice with the upload between. Too short a lease calls a message "not
 * confirmed" while it is still going out, and someone sends it again.
 */
const leaseSeconds = (files: number) => (files ? Math.max(FILE_LEASE_SECONDS, LEASE_SECONDS + files * 100) : LEASE_SECONDS);
const MAX_ATTEMPTS = 6;
const MAX_WAIT_MS = 24 * 60 * 60 * 1000;
/** The request that stores a message sends it at once; the worker takes over after this. */
const WORKER_DELAY_SECONDS = 20;
/**
 * One person's messages and files in a minute. Nobody types two a second for a whole minute, so normal
 * chatting never reaches it; a runaway script or a stuck key does, before it runs up the Meta bill.
 */
export const SENDS_PER_MINUTE = 120;

export async function withinSendLimit(user: WhatsAppUser) {
  const limit = await checkRateLimit({ key: `whatsapp-send:${user.id}`, limit: SENDS_PER_MINUTE, windowSeconds: 60 });
  if (!limit.allowed) throw new WhatsAppError("SENDING_TOO_FAST");
}

const key = z.string().regex(/^[A-Za-z0-9._:-]{8,120}$/);
/** The opportunity whose page the chat was opened from: the message shows in its Activity tab too (owner, 27 Dec 2026). */
const sentFrom = z.string().min(1).max(100).nullish();
const textInput = z.object({ kind: z.literal("TEXT"), body: z.string().max(20_000), replyTo: z.string().max(300).nullish(), sentFrom, idempotencyKey: key }).strict();
/** `opportunityId`: the opportunity the message is about, when the template has an opportunity blank (W13). */
const templateInput = z.object({ kind: z.literal("TEMPLATE"), templateId: z.string().min(1).max(100), values: z.record(z.string().max(120), z.string().max(2000)), opportunityId: z.string().min(1).max(100).nullish(), sentFrom, idempotencyKey: key }).strict();
const messageInput = z.discriminatedUnion("kind", [textInput, templateInput]);

/** `sentFrom`: the opportunity it was sent from, for a message that isn't a template about one. */
export type NewMessage = { source: "USER" | "AUTOMATION"; sentBy: string | null; idempotencyKey: string; sentFrom?: string | null } & (
  | { kind: "TEXT"; body: string; replyTo?: string | null }
  /**
   * `campaign`: the campaign this message belongs to; `delaySeconds`: when the worker may send it (campaigns space their messages out).
   * `campaignTest`: a person's test send of that campaign's message; not one of the campaign's messages.
   */
  /** `values`: words, a heading's stored file or place, an offer's end (W15). `sources`: where each blank's value came from, kept with the message. */
  | { kind: "TEMPLATE"; template: TemplateRow; values: Record<string, TemplateValue>; sources?: Record<string, string>; campaign?: MessageCampaign; campaignTest?: MessageCampaign; delaySeconds?: number; opportunityId?: string | null }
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
  let body: string | null, media: Record<string, unknown> | null = null, snapshot: Record<string, unknown> | null = null, templateId: string | null = null, delaySeconds = input.source === "USER" ? WORKER_DELAY_SECONDS : 0;
  const id = randomUUID();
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
    // A login-code template goes only from an automation, a catalogue template from nowhere (W15).
    if (!owned || template.isHidden || templateBlockedReason(template, input.campaign || input.campaignTest ? "campaign" : input.source === "AUTOMATION" ? "automation" : "chat")) throw new WhatsAppError("TEMPLATE_UNAVAILABLE");
    // An admin limited this template to other numbers of its account (W14).
    if (!templateOnNumber(template, { id: conversation.numberId, connectionId: template.connectionId })) throw new WhatsAppError("TEMPLATE_NOT_ON_NUMBER");
    // Refuses an empty blank and a code that is too long; what the snapshot holds is listed in template-send.ts.
    const parts = templateMessageParts(tenantId, id, template, values, input.sources);
    body = parts.body;
    templateId = template.id;
    snapshot = {
      ...parts.snapshot,
      // Kept with the message, so the chat and the lead's Activity tab can say "Campaign: <name>".
      ...(input.campaign ? { campaign: { id: input.campaign.id, name: input.campaign.name } } : {}),
      // A test send says so in the chat and on the Activity tab. Under its own key: only `campaign` makes a
      // message follow its campaign's status when it is sent (claim, below).
      ...(input.campaignTest ? { campaignTest: { id: input.campaignTest.id, name: input.campaignTest.name } } : {}),
      // The opportunity its opportunity blanks were read from (W13).
      ...(input.opportunityId ? { opportunityId: input.opportunityId } : {}),
    };
    if (input.source !== "USER" && input.delaySeconds) delaySeconds = Math.max(0, Math.min(3600, Math.trunc(input.delaySeconds)));
  }
  const stored = (await tx.query<{ id: string }>(
    `insert into public."WhatsAppMessage" (id, "tenantId", "conversationId", direction, kind, body, media, "templateId", "templateSnapshot", "replyToProviderId", status, source, "sentBy", "idempotencyKey", "nextAttemptAt", "occurredAt")
     values ($1, $2, $3, 'OUT', $4, $5, $13, $6, $7, $8, 'QUEUED', $9, $10, $11, now() + make_interval(secs => $12), clock_timestamp())
     on conflict ("tenantId", "idempotencyKey") where "idempotencyKey" is not null do nothing returning id`,
    [id, tenantId, conversation.id, input.kind, body, templateId, snapshot ? JSON.stringify(snapshot) : null, input.kind === "TEMPLATE" ? null : input.replyTo ?? null, input.source, input.sentBy, input.idempotencyKey, delaySeconds, media ? JSON.stringify(media) : null])).rows[0];
  if (!stored) {
    const earlier = (await tx.query<{ id: string }>(`select id from public."WhatsAppMessage" where "tenantId" = $1 and "idempotencyKey" = $2 and "conversationId" = $3`, [tenantId, input.idempotencyKey, conversation.id])).rows[0];
    if (!earlier) throw new WhatsAppError("REQUEST_INVALID");
    return earlier.id;
  }
  await tx.query(`update public."WhatsAppConversation" set "lastMessageAt" = greatest("lastMessageAt", now()), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, conversation.id]);
  // Only a person's reply answers the customer: an automation's or a campaign's message leaves the chat waiting.
  if (input.source === "USER") await syncWaiting(tx, tenantId, conversation.id);
  await syncTimeline(tx, tenantId, conversation.id);
  await showOnOpportunity(tx, conversation, id, (input.kind === "TEMPLATE" ? input.opportunityId : null) ?? input.sentFrom);
  await signalChat(tx, conversation);
  return id;
}

/** The opportunity the sender opened the chat from, when it is one of this chat's lead that they can open. Anything else is left out: the message still goes. */
async function openedFrom(tx: Queryable, user: WhatsAppUser, conversation: Conversation, opportunityId: string | null | undefined): Promise<string | null> {
  return opportunityId && conversation.leadId && (await opensOpportunity(tx, user, conversation.leadId, opportunityId)) ? opportunityId : null;
}

/** A person's message in a chat they can open: stored, then sent before the answer goes back. */
/** `uploads`: for a template, the file the person chose for a heading in place of the default, by blank (W15). */
export async function sendChatMessage(user: WhatsAppUser, conversationId: string, input: unknown, uploads: Record<string, File> = {}): Promise<{ messageId: string }> {
  const data = parseInput(messageInput, input);
  await withinSendLimit(user);
  // Checked and stored before the message; removed again when the message isn't stored with them.
  const chosen: Record<string, KeptFile> = {};
  const discard = () => Promise.all(Object.values(chosen).map((file) => file.discard()));
  if (Object.keys(uploads).length) {
    if (data.kind !== "TEMPLATE" || Object.keys(uploads).length > 10) throw new WhatsAppError("REQUEST_INVALID");
    // Who may write in this chat comes first: nobody else's file is stored.
    const template = await inTenant(user, async (tx) => {
      const tenantId = await requireWhatsApp(tx, user, "write");
      await requireChat(tx, user, conversationId, false, "write");
      return loadTemplate(tx, tenantId, data.templateId);
    });
    const fields = templateFields(template.components, template.category);
    try {
      for (const [blank, file] of Object.entries(uploads)) {
        const field = fields.find((item) => item.key === blank && item.kind === "file");
        if (!field?.media) throw new WhatsAppError("REQUEST_INVALID");
        checkHeaderFileSize(field.media, file.name, file.size);
        chosen[blank] = await storeHeaderFile(user, field.media, file.name, Buffer.from(await file.arrayBuffer()), "sent");
      }
    } catch (error) {
      await discard();
      throw error;
    }
  }
  const { tenantId, messageId } = await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    if ((await whatsAppState(tx, tenantId)) !== "ON") throw new WhatsAppError("WHATSAPP_PAUSED");
    const conversation = await requireChat(tx, user, conversationId, true, "write");
    // The key is the browser's; tying it to the person keeps one user's key from meeting another's.
    const common = { source: "USER" as const, sentBy: user.id, idempotencyKey: `user:${user.id}:${data.idempotencyKey}`, sentFrom: await openedFrom(tx, user, conversation, data.sentFrom) };
    let message: NewMessage;
    if (data.kind === "TEXT") message = { ...common, kind: "TEXT", body: data.body, replyTo: data.replyTo };
    else {
      const template = await loadTemplate(tx, tenantId, data.templateId);
      // Not a person's to send (a login code, a catalogue template, a part the CRM doesn't know): said before its blanks are looked at.
      if (templateBlockedReason(template, "chat")) throw new WhatsAppError("TEMPLATE_UNAVAILABLE");
      // A locked blank gets its default and an open one what the person typed (W12); a request that
      // carries another value for a locked blank is refused here.
      const filled = await personTemplateValues(tx, user, tenantId, template, {
        leadId: conversation.leadId, given: data.values, opportunityId: data.opportunityId ?? null, files: Object.fromEntries(Object.entries(chosen).map(([blank, file]) => [blank, file.file])),
      });
      message = { ...common, kind: "TEMPLATE", template, values: filled.values, sources: filled.sources, opportunityId: filled.opportunityId };
    }
    const messageId = await storeMessage(tx, conversation, message);
    // The same request sent twice: the first one's files are the ones in the message.
    const held = Object.keys(chosen).length ? (await tx.query<{ files: Record<string, { storageKey?: string }> | null }>(`select "templateSnapshot" -> 'files' as files from public."WhatsAppMessage" where "tenantId" = $1 and id = $2`, [tenantId, messageId])).rows[0]?.files ?? {} : {};
    return { tenantId, messageId, used: Object.entries(chosen).filter(([blank, file]) => held[blank]?.storageKey === file.file.storageKey).map(([blank]) => blank) };
  }).then(async (result) => {
    for (const [blank, file] of Object.entries(chosen)) await (result.used.includes(blank) ? file.record("WHATSAPP_MESSAGE", result.messageId) : file.discard());
    return result;
  }, async (error) => {
    await discard();
    throw error;
  });
  await dispatchMessage(tenantId, messageId).catch((error) => logEvent("warn", "whatsapp_dispatch_failed", { tenantId, messageId, code: (error as { code?: string })?.code ?? "DISPATCH_ERROR" }));
  return { messageId };
}

const fileInput = z.object({ caption: z.string().max(20_000), replyTo: z.string().max(300).nullable(), voice: z.boolean(), sentFrom, idempotencyKey: key }).strict();

/** A file sent from the chat: checked, stored privately, then given to Meta and sent. */
export async function sendChatFile(user: WhatsAppUser, conversationId: string, form: FormData | null): Promise<{ messageId: string }> {
  const file = form?.get("file");
  if (!form || !(file instanceof File)) throw new WhatsAppError("REQUEST_INVALID");
  const data = parseInput(fileInput, { caption: form.get("caption") ?? "", replyTo: form.get("replyTo") || null, voice: form.get("voice") === "true", sentFrom: form.get("sentFrom") || null, idempotencyKey: form.get("idempotencyKey") });
  await withinSendLimit(user);
  const ready = async (tx: Queryable) => {
    const tenantId = await requireWhatsApp(tx, user, "write");
    if ((await whatsAppState(tx, tenantId)) !== "ON") throw new WhatsAppError("WHATSAPP_PAUSED");
    return { tenantId, conversation: await requireChat(tx, user, conversationId, true, "write") };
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
      const messageId = await storeMessage(tx, conversation, { source: "USER", sentBy: user.id, idempotencyKey: `user:${user.id}:${data.idempotencyKey}`, sentFrom: await openedFrom(tx, user, conversation, data.sentFrom), kind: stored.kind, file: stored.file, caption: data.caption, replyTo: data.replyTo });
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
  id: string; conversationId: string; kind: string; body: string | null; media: StoredFile | null; templateId: string | null; templateSnapshot: TemplateSnapshot | null;
  replyToProviderId: string | null; attempts: number; occurredAt: Date;
};
/** `template`: for a template message, its components as they are sent and the files Meta has to get first (W15). */
type Ready = { message: Claimed; claimId: string; payload: Record<string, unknown>; phoneNumberId: string; connection: ConnectionRow; template?: TemplateToSend };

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

async function deliver(credentials: ReturnType<typeof openConnectionSecrets>, { message, phoneNumberId, payload, template, connection }: Ready): Promise<SendOutcome> {
  // A template: its heading's files go to Meta first (or an earlier upload is used again), then the message.
  if (template) return deliverTemplate(credentials, connection.tenantId, phoneNumberId, payload, template);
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
  // A campaign's message follows its campaign at the moment it is sent: a pause holds it (no send time, as
  // a pause holds the rest of the queue) and a stop closes it. Without this, messages the worker had
  // already read, and messages put back for another try, went out after Pause or Stop.
  const campaignId = message.templateSnapshot?.campaign?.id;
  if (campaignId) {
    const campaign = (await tx.query<{ status: string }>(`select status from "MarketingCampaign" where "tenantId" = $1 and id = $2`, [tenantId, campaignId])).rows[0];
    if (campaign?.status === "PAUSED") {
      await tx.query(`update public."WhatsAppMessage" set "nextAttemptAt" = null, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, messageId]);
      return null;
    }
    // Completed: a last message that was put back for another try still belongs to a campaign that ran.
    if (!campaign || !["RUNNING", "COMPLETED"].includes(campaign.status)) {
      await fail(tx, tenantId, message, "CAMPAIGN_STOPPED");
      return null;
    }
  }
  const conversation = await loadConversation(tx, tenantId, message.conversationId);
  // The lead was deleted or merged away while its campaign message waited: nobody asked to write to this chat any more.
  if (campaignId && conversation?.leadId && !(await tx.query(`select 1 from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, conversation.leadId])).rows[0]) {
    await fail(tx, tenantId, message, "LEAD_GONE");
    return null;
  }
  const state = await whatsAppState(tx, tenantId);
  // Nobody expects yesterday's message: after a day of waiting it is closed instead of sent.
  const late = Date.now() - message.occurredAt.getTime() > MAX_WAIT_MS;
  if (state === "PAUSED" && !late) {
    await tx.query(`update public."WhatsAppMessage" set "nextAttemptAt" = now() + interval '5 minutes', "updatedAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, messageId]);
    return null;
  }
  // `onNumber`: the chat's number may still send this template (an admin can limit a template to some numbers, W14).
  const template = message.templateId ? (await tx.query<TemplateRow & { onNumber: boolean }>(
    `select t.status, t.category, t.components, t.variables, exists (select 1 from public."WhatsAppNumber" n where n."tenantId" = t."tenantId" and n.id = $3 and ${TEMPLATE_ON_NUMBER_SQL}) as "onNumber"
       from public."WhatsAppTemplate" t where t."tenantId" = $1 and t.id = $2`, [tenantId, message.templateId, conversation?.numberId ?? null])).rows[0] : null;
  const refusal = state === "OFF" || !conversation ? "CONNECTION_OFF" : late ? "TOO_LATE"
    // Whoever stored it was allowed to (a login code only by an automation): here it only has to be sendable still.
    : message.kind === "TEMPLATE" && (!template || templateBlockedReason(template, "automation") || !template.onNumber) ? "TEMPLATE_UNAVAILABLE" : await chatRefusal(tx, conversation, message.kind);
  if (refusal || !conversation) {
    await fail(tx, tenantId, message, refusal ?? "CONNECTION_OFF");
    return null;
  }
  // A campaign's message that waited follows the template's file and offer end as they are now; what it goes
  // out with is written back, so the chat shows what the customer got.
  let current: Awaited<ReturnType<typeof withCurrentDefaults>> = null;
  if (campaignId && message.templateSnapshot && template) {
    const rule = blankSettings(template.variables)["offer.expiry"];
    const end = rule && (rule.source === "at" || rule.source === "after") ? offerEnd(`${rule.source}:${rule.value ?? ""}`, await getTenantTimeZone(tenantId, tx)) : null;
    if (end === "") {
      await fail(tx, tenantId, message, "OFFER_ENDED");
      return null;
    }
    current = withCurrentDefaults(message.templateSnapshot, template.variables, end);
    if (current) message.templateSnapshot = current;
  }
  // A login code opened again, the files Meta still has to get, an offer whose end has passed meanwhile.
  const toSend = message.kind === "TEMPLATE" ? templateToSend(tenantId, message, template?.variables, conversation.numberId) : null;
  if (typeof toSend === "string") {
    await fail(tx, tenantId, message, toSend);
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
    `update public."WhatsAppMessage" set status = 'SENDING', "claimId" = $3, "leaseExpiresAt" = now() + make_interval(secs => $4), attempts = attempts + 1, "nextAttemptAt" = null, "updatedAt" = now()${current ? `, "templateSnapshot" = $5::jsonb` : ""} where "tenantId" = $1 and id = $2`,
    [tenantId, messageId, claimId, leaseSeconds(message.media ? 1 : toSend?.files.length ?? 0), ...(current ? [JSON.stringify(current)] : [])]);
  const connection: ConnectionRow = { id: route.id, tenantId: route.tenantId, provider: route.provider, name: route.name, status: route.status, accountId: route.accountId, secrets: route.secrets };
  return {
    message: { ...message, attempts: message.attempts + 1 }, claimId, connection, phoneNumberId: route.externalId, ...(toSend ? { template: toSend } : {}),
    payload: {
      ...(conversation.contactPhone ? { to: conversation.contactPhone } : { recipient: conversation.contactUserId }),
      ...(message.replyToProviderId ? { context: { message_id: message.replyToProviderId } } : {}),
      biz_opaque_callback_data: message.id,
      ...(message.kind === "TEMPLATE" && message.templateSnapshot
        ? { type: "template", template: { name: message.templateSnapshot.name, language: { code: message.templateSnapshot.language }, components: toSend?.components ?? [] } }
        : message.media ? {} : { type: "text", text: { body: message.body, preview_url: true } }),
    },
  };
}

async function record(tx: Queryable, tenantId: string, { message, claimId, connection }: Ready, outcome: SendOutcome) {
  if (outcome.kind === "ACCEPTED") {
    // Meta's "sent" can arrive before its own answer to us: only a message still waiting moves to ACCEPTED.
    await tx.query(
      `update public."WhatsAppMessage" set status = case when status in ('SENDING', 'UNKNOWN') then 'ACCEPTED' else status end, "providerMessageId" = coalesce("providerMessageId", $3),
          "sentAt" = coalesce("sentAt", now()), "claimId" = null, "leaseExpiresAt" = null, "errorCode" = case when status in ('SENDING', 'UNKNOWN') then null else "errorCode" end, "updatedAt" = now(),
          "templateSnapshot" = ${WITHOUT_SEALED_SQL}
        where "tenantId" = $1 and id = $2`, [tenantId, message.id, outcome.providerId]);
    // Meta took a message, so whatever an earlier send found wrong with the connection is over.
    await tx.query(
      `update public."WhatsAppConnection" set health = 'OK', "healthCode" = null, "checkedAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2 and health = 'ERROR' and "healthCode" = any($3::text[])`,
      [tenantId, connection.id, SEND_HEALTH_CODES]);
    // Its entry on the lead's timeline says "Sent" now.
    await syncTimeline(tx, tenantId, message.conversationId, message.id);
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
    await tx.query(`update public."WhatsAppMessage" set status = 'UNKNOWN', "errorCode" = 'NO_ANSWER', "claimId" = null, "leaseExpiresAt" = null, "updatedAt" = now(), "templateSnapshot" = ${WITHOUT_SEALED_SQL} where "tenantId" = $1 and id = $2`, [tenantId, message.id]);
  } else {
    await fail(tx, tenantId, message, outcome.code);
    if (["TOKEN_INVALID", "PERMISSION_MISSING", "PAYMENT_REQUIRED", "ACCOUNT_BLOCKED"].includes(outcome.code)) await setHealth(tx, tenantId, connection.id, outcome.code);
    return;
  }
  await syncTimeline(tx, tenantId, message.conversationId, message.id);
  const conversation = await loadConversation(tx, tenantId, message.conversationId);
  if (conversation) await signalChat(tx, conversation);
}

async function fail(tx: Queryable, tenantId: string, message: Pick<Claimed, "id" | "conversationId" | "occurredAt">, code: SendErrorCode) {
  const failed = (await tx.query<{ source: string }>(`update public."WhatsAppMessage" set status = 'FAILED', "errorCode" = $3, "claimId" = null, "leaseExpiresAt" = null, "nextAttemptAt" = null, "updatedAt" = now(), "templateSnapshot" = ${WITHOUT_SEALED_SQL} where "tenantId" = $1 and id = $2 returning source`, [tenantId, message.id, code])).rows[0];
  // A person's reply that failed is no answer: the customer waits again, from the same first unanswered message.
  if (failed?.source === "USER") await syncWaiting(tx, tenantId, message.conversationId);
  await syncTimeline(tx, tenantId, message.conversationId, message.id);
  const conversation = await loadConversation(tx, tenantId, message.conversationId);
  if (conversation) await signalChat(tx, conversation);
}

/** The worker: closes sends whose process died (Meta may have taken them), then sends what is due. */
export async function sendDueMessages(options: { limit?: number } = {}) {
  const lost = await queryAsSystem<{ tenantId: string; conversationId: string }>(
    `update public."WhatsAppMessage" set status = 'UNKNOWN', "errorCode" = 'NO_ANSWER', "claimId" = null, "leaseExpiresAt" = null, "updatedAt" = now(), "templateSnapshot" = ${WITHOUT_SEALED_SQL}
      where status = 'SENDING' and "leaseExpiresAt" < now() returning "tenantId", "conversationId"`);
  // An open chat shows "sending" until it is told otherwise.
  for (const chat of new Map(lost.map((row) => [row.conversationId, row])).values()) {
    await inWorkspace(chat.tenantId, async (tx) => {
      await syncTimeline(tx, chat.tenantId, chat.conversationId);
      const conversation = await loadConversation(tx, chat.tenantId, chat.conversationId);
      if (conversation) await signalChat(tx, conversation);
    }).catch(() => undefined);
  }
  // People's own messages and automations go first; a campaign's messages take the places that are left,
  // so a campaign never holds up a chat (a campaign marks its messages in the template snapshot).
  const due = await queryAsSystem<{ id: string; tenantId: string }>(
    `select id, "tenantId" from public."WhatsAppMessage" where status = 'QUEUED' and "nextAttemptAt" <= now()
      order by ("templateSnapshot" -> 'campaign' is not null), "nextAttemptAt" limit $1`, [options.limit ?? 50]);
  for (const message of due) {
    await dispatchMessage(message.tenantId, message.id).catch((error) => logEvent("error", "whatsapp_dispatch_failed", { tenantId: message.tenantId, messageId: message.id, code: (error as { code?: string })?.code ?? "DISPATCH_ERROR" }));
  }
  return { sent: due.length, unconfirmed: lost.length };
}
