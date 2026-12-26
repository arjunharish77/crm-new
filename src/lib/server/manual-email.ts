import { z } from "zod";
import { queryOne } from "@/lib/db/query";
import {
  decideLegacyEmailRoute,
  intentClassification,
  legacyEntryRouteFor,
  type EmailRouting,
} from "@/lib/communication-routing/email-routing";
import { EMAIL_ROUTING_SQL, emailRoutingFromRow } from "@/lib/server/comm-email-routing-read";
import { createSendIntent, type SendIntentUser } from "@/lib/server/comm-send-intent";
import { expandSnippetsForTenant, isSuppressed, queueCommunicationForTenant } from "@/lib/server/communications";
import { legacyPreferenceBlock } from "@/lib/server/comm-preferences";
import { mergedFieldsPayload } from "@/lib/server/merged-fields";
import { getRecordContactAddresses } from "@/lib/server/record-contacts";
import { isExternalSendApprovalRequired } from "@/lib/server/manual-messages";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { rewriteDocText } from "@/lib/communication-templates/composer-doc";
import { ComposerContentError, composeEmail, composerPreviewDocument, parseComposerDoc, type ComposedEmail } from "@/lib/communication-html/composer-email";
import {
  composerTemplateFields,
  fillComposerTemplate,
  listComposerTemplates,
  loadComposerTemplate,
  previewDesignedTemplate,
  type ComposerRoute,
  type ComposerTemplateOption,
} from "@/lib/server/manual-email-templates";

// Record email composer (piece 2, owner-approved 2026-12-16): "Send email" on a lead or opportunity.
// One person's one-to-one email to the record's own address (an opportunity: its lead's), always
// category BUSINESS_COMMUNICATION and source MANUAL, so the workspace's email route (P2 WP-N) treats it
// like every other manual message: decideLegacyEmailRoute with canary source MANUAL picks
//   COMM_SERVICE -> the guarded send intent (INDIVIDUAL, the person as actor): sanitized HTML + text, or
//                   a designed template by id; sender choice, credits, eligibility, the
//                   COMMUNICATIONS_EMAIL gate, reputation and the emergency stop all apply there;
//   LEGACY       -> the legacy queue (queueCommunicationForTenant, source MANUAL). The legacy SMTP and
//                   HTTP connectors send text only, so the derived plain-text part is sent; no sender
//                   choice (the workspace's default sender identity) and no designed templates.
// Before either: the record must be one the person can open (scoped, field-masked reader), the email
// goes only to the record's own address, and Do not Email / suppressions are refused up front with a
// clear reason (both routes check them again when they write). When the workspace requires a second
// admin's approval for one-off sends, a non-admin's email waits for approval (AI_EXTERNAL_SEND, kind
// RICH_EMAIL) and is composed and checked again when it is approved.

export type ManualEmailRecord = { entityType: "LEAD" | "OPPORTUNITY"; entityId: string };
export type ComposerUser = SendIntentUser & { tenantId: string | null; email?: string | null } & Record<string, unknown>;

export const MANUAL_EMAIL_APPROVAL_KIND = "RICH_EMAIL";

export const MANUAL_EMAIL_ERROR_STATUS = {
  INVALID_REQUEST: 400,
  RECORD_NOT_FOUND: 404,
  NO_EMAIL: 409,
  DO_NOT_EMAIL: 422,
  SUPPRESSED: 422,
  SUBJECT_REQUIRED: 400,
  SUBJECT_INVALID: 400,
  BODY_REQUIRED: 400,
  BODY_INVALID: 400,
  PLACEHOLDER_NOT_ALLOWED: 422,
  TEMPLATE_NOT_FOUND: 404,
  TEMPLATE_NOT_ALLOWED: 409,
  TEMPLATE_IS_EDITABLE: 400,
  SENDER_NOT_SUPPORTED: 409,
  APPROVAL_REQUESTER_INVALID: 409,
} as const;
export type ManualEmailErrorCode = keyof typeof MANUAL_EMAIL_ERROR_STATUS;

export const MANUAL_EMAIL_ERROR_MESSAGES: Record<ManualEmailErrorCode, string> = {
  INVALID_REQUEST: "Some of the details aren't valid.",
  RECORD_NOT_FOUND: "Record not found.",
  NO_EMAIL: "This record has no email address you can see.",
  DO_NOT_EMAIL: "This person is marked Do not Email.",
  SUPPRESSED: "This address can't receive email from this workspace (it bounced, complained or was suppressed).",
  SUBJECT_REQUIRED: "Enter a subject.",
  SUBJECT_INVALID: "The subject must be one line of up to 300 characters.",
  BODY_REQUIRED: "Write a message.",
  BODY_INVALID: "The message has formatting that can't be sent. Remove it and try again.",
  PLACEHOLDER_NOT_ALLOWED: "Remove the {{…}} placeholders: fill in the text yourself.",
  TEMPLATE_NOT_FOUND: "Template not found.",
  TEMPLATE_NOT_ALLOWED: "This template can't be used for a one-to-one email.",
  TEMPLATE_IS_EDITABLE: "Load this template into the editor and send the text.",
  SENDER_NOT_SUPPORTED: "This workspace sends from its default sender; choosing a sender isn't available.",
  APPROVAL_REQUESTER_INVALID: "The person who wrote this email can no longer send it.",
};

export class ManualEmailError extends Error {
  readonly status: number;
  constructor(readonly code: ManualEmailErrorCode) {
    super(code);
    this.name = "ManualEmailError";
    this.status = MANUAL_EMAIL_ERROR_STATUS[code];
  }
}

const id = z.string().min(1).max(128).regex(/^[A-Za-z0-9._:-]+$/);
const recordSchema = z.strictObject({ entityType: z.enum(["LEAD", "OPPORTUNITY"]), entityId: id });
const sendSchema = z.strictObject({
  entityType: z.enum(["LEAD", "OPPORTUNITY"]),
  entityId: id,
  subject: z.string().max(2000).optional(),
  body: z.unknown().optional(),
  templateId: id.optional(),
  // The simple template whose filled-in text the person started from, so that the fields it was filled
  // from are known (merged-fields.ts). Left out for a message written by hand.
  filledFrom: id.optional(),
  senderId: id.optional(),
});

export function parseManualEmailRecord(raw: unknown): ManualEmailRecord {
  const parsed = recordSchema.safeParse(raw);
  if (!parsed.success) throw new ManualEmailError("INVALID_REQUEST");
  return parsed.data;
}

function contentError(error: unknown): never {
  if (error instanceof ComposerContentError) throw new ManualEmailError(error.code);
  throw error;
}

// ---------------------------------------------------------------------------------------------
// Recipient and route
// ---------------------------------------------------------------------------------------------
/** The record's own email, read through the person's scoped, field-masked reader (null = none visible). */
async function recordRecipient(user: ComposerUser, record: ManualEmailRecord): Promise<string | null> {
  try {
    const contacts = await getRecordContactAddresses(user, record.entityType, record.entityId);
    return contacts.emails[0] ?? null;
  } catch (error) {
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") throw new ManualEmailError("RECORD_NOT_FOUND");
    throw error;
  }
}

/** Do not Email / suppression, as both send paths decide them (legacy list, WP-H list, the flag). */
export async function manualEmailRecipientBlock(tenantId: string, recipient: string, record: ManualEmailRecord): Promise<"DO_NOT_EMAIL" | "SUPPRESSED" | null> {
  if (await isSuppressed(tenantId, "EMAIL", recipient)) return "SUPPRESSED";
  const refusal = await legacyPreferenceBlock(tenantId, "EMAIL", recipient, "MANUAL", record);
  if (!refusal) return null;
  return refusal === "DO_NOT_EMAIL" ? "DO_NOT_EMAIL" : "SUPPRESSED";
}

async function routeFor(tenantId: string, recipient: string, userId: string): Promise<{ route: ComposerRoute; routing: EmailRouting }> {
  const routing = emailRoutingFromRow(await queryOne(EMAIL_ROUTING_SQL, [tenantId]));
  const decision = decideLegacyEmailRoute(routing, { tenantId, recipient, userId, source: "MANUAL" });
  return { route: decision.route, routing };
}

// ---------------------------------------------------------------------------------------------
// Context for the composer
// ---------------------------------------------------------------------------------------------
export type ComposerFrom =
  | { mode: "PICK"; senders: Array<{ id: string; name: string; address: string }>; defaultSenderId: string | null }
  | { mode: "WORKSPACE_DEFAULT"; name: string | null; address: string | null }
  | { mode: "UNAVAILABLE"; message: string };

export type ManualEmailContext = {
  recipient: string | null;
  blocked: { code: "NO_EMAIL" | "DO_NOT_EMAIL" | "SUPPRESSED"; message: string } | null;
  route: ComposerRoute;
  /** The route sends formatted (HTML) email; false = the legacy connector sends the plain-text part. */
  html: boolean;
  from: ComposerFrom;
  templates: ComposerTemplateOption[];
  approvalRequired: boolean;
};

async function composerFrom(user: ComposerUser, tenantId: string, route: ComposerRoute): Promise<ComposerFrom> {
  if (route === "LEGACY") {
    const sender = await queryOne<{ name: string | null; address: string | null }>(
      `select name, address from "SenderIdentity" where "tenantId" = $1 and channel = 'EMAIL' and "isDefault" = true and "kind" is null order by "updatedAt" desc limit 1`,
      [tenantId],
    );
    return { mode: "WORKSPACE_DEFAULT", name: sender?.name ?? null, address: sender?.address ?? null };
  }
  try {
    const { listAvailableSenders } = await import("@/lib/server/comm-senders");
    const available = await listAvailableSenders(user as never, { category: "BUSINESS_COMMUNICATION" });
    const senders = available.senders.filter((sender) => sender.categories.includes("BUSINESS_COMMUNICATION")).map((sender) => ({ id: sender.id, name: sender.name, address: sender.address }));
    const defaultSenderId = available.defaults.BUSINESS_COMMUNICATION ?? null;
    return { mode: "PICK", senders, defaultSenderId: defaultSenderId && senders.some((sender) => sender.id === defaultSenderId) ? defaultSenderId : null };
  } catch (error) {
    const { SenderServiceError, SENDER_ERROR_MESSAGES } = await import("@/lib/server/comm-senders");
    if (error instanceof SenderServiceError) return { mode: "UNAVAILABLE", message: SENDER_ERROR_MESSAGES[error.code] ?? "Email senders aren't available." };
    throw error;
  }
}

export async function getManualEmailContext(user: ComposerUser, record: ManualEmailRecord): Promise<ManualEmailContext> {
  const tenantId = requireTenantId(user);
  const recipient = await recordRecipient(user, record);
  const block = recipient ? await manualEmailRecipientBlock(tenantId, recipient, record) : "NO_EMAIL";
  const { route } = await routeFor(tenantId, recipient ?? "", user.id);
  const [from, templates, approvalRequired] = await Promise.all([
    composerFrom(user, tenantId, route),
    listComposerTemplates(tenantId, route),
    user.isTenantAdmin ? Promise.resolve(false) : isExternalSendApprovalRequired(tenantId),
  ]);
  return {
    recipient,
    blocked: block ? { code: block, message: MANUAL_EMAIL_ERROR_MESSAGES[block] } : null,
    route,
    html: route === "COMM_SERVICE",
    from,
    templates,
    approvalRequired,
  };
}

// ---------------------------------------------------------------------------------------------
// A picked template, rendered for this record
// ---------------------------------------------------------------------------------------------
const templateQuerySchema = z.strictObject({ entityType: z.enum(["LEAD", "OPPORTUNITY"]), entityId: id, templateId: id });

export type ManualEmailTemplateRender =
  | { kind: "EDITABLE"; templateId: string; subject: string; body: ReturnType<typeof parseComposerDoc>; unfilled: string[] }
  | { kind: "DESIGNED"; templateId: string; subject: string; previewHtml: string | null; masked: string[]; missing: string[] };

/**
 * Simple template -> subject + editor document with the record's values filled in on the server;
 * designed template -> a read-only, sandboxed preview. Only templates the composer offers on this
 * record's route (another workspace's id, MARKETING, unapproved... read as not found / not allowed).
 */
export async function renderManualEmailTemplate(user: ComposerUser, raw: unknown): Promise<ManualEmailTemplateRender> {
  const tenantId = requireTenantId(user);
  const parsed = templateQuerySchema.safeParse(raw);
  if (!parsed.success) throw new ManualEmailError("INVALID_REQUEST");
  const record = { entityType: parsed.data.entityType, entityId: parsed.data.entityId };
  const recipient = await recordRecipient(user, record);
  const { route } = await routeFor(tenantId, recipient ?? "", user.id);
  const template = await loadComposerTemplate(tenantId, parsed.data.templateId, route);
  if (!template) throw new ManualEmailError("TEMPLATE_NOT_FOUND");
  if (!template.kind) throw new ManualEmailError("TEMPLATE_NOT_ALLOWED");
  const actor = { ...user, tenantId };
  if (template.kind === "EDITABLE") {
    const filled = await fillComposerTemplate(actor, record, template.row);
    return { kind: "EDITABLE", templateId: template.row.id, ...filled };
  }
  const preview = await previewDesignedTemplate(actor, record, template.row);
  return { kind: "DESIGNED", templateId: template.row.id, ...preview };
}

// ---------------------------------------------------------------------------------------------
// Preview (what the recipient sees on this route)
// ---------------------------------------------------------------------------------------------
export async function previewManualEmail(user: ComposerUser, raw: unknown) {
  const tenantId = requireTenantId(user);
  const parsed = sendSchema.safeParse(raw);
  if (!parsed.success || parsed.data.templateId) throw new ManualEmailError("INVALID_REQUEST");
  const record = { entityType: parsed.data.entityType, entityId: parsed.data.entityId };
  const recipient = await recordRecipient(user, record);
  const composed = await composeFromInput(tenantId, parsed.data.subject, parsed.data.body);
  const { route } = await routeFor(tenantId, recipient ?? "", user.id);
  return {
    subject: composed.composed.subject,
    text: composed.composed.text,
    route,
    previewHtml: route === "COMM_SERVICE" ? composerPreviewDocument(composed.composed.html, composed.composed.text) : null,
  };
}

/** Subject + editor document -> snippets expanded -> sanitized HTML and its text. */
async function composeFromInput(tenantId: string, subject: unknown, body: unknown): Promise<{ composed: ComposedEmail; doc: ReturnType<typeof parseComposerDoc> }> {
  try {
    const parsed = parseComposerDoc(body);
    // The person wrote this text, so {{snippet:key}} in it expands (as for the list view's message).
    const doc = await rewriteDocText(parsed, (text) => expandSnippetsForTenant(tenantId, text));
    const expandedSubject = typeof subject === "string" ? await expandSnippetsForTenant(tenantId, subject) : subject;
    return { composed: composeEmail({ subject: expandedSubject, doc }), doc };
  } catch (error) {
    return contentError(error);
  }
}

// ---------------------------------------------------------------------------------------------
// Send
// ---------------------------------------------------------------------------------------------
export type ManualEmailOutcome =
  | { status: "PENDING_APPROVAL"; requestId: string }
  | { status: "QUEUED" | "SUPPRESSED"; route: ComposerRoute; messageRef: string | null };

type Prepared = { record: ManualEmailRecord; recipient: string; senderId: string | null } & (
  | { kind: "COMPOSED"; composed: ComposedEmail; doc: ReturnType<typeof parseComposerDoc>; filledFrom: string | null; mergedFields: string[] | null }
  | { kind: "DESIGNED"; templateId: string }
);

async function prepare(user: ComposerUser, raw: unknown, options: { expandSnippets: boolean }): Promise<Prepared> {
  const tenantId = requireTenantId(user);
  const parsed = sendSchema.safeParse(raw);
  if (!parsed.success) throw new ManualEmailError("INVALID_REQUEST");
  const input = parsed.data;
  const record = { entityType: input.entityType, entityId: input.entityId };
  const recipient = await recordRecipient(user, record);
  if (!recipient) throw new ManualEmailError("NO_EMAIL");
  const block = await manualEmailRecipientBlock(tenantId, recipient, record);
  if (block) throw new ManualEmailError(block);
  const senderId = input.senderId ?? null;
  if (input.templateId) {
    if (input.subject !== undefined || input.body !== undefined || input.filledFrom !== undefined) throw new ManualEmailError("INVALID_REQUEST");
    // The template is checked on the Communications route (designed templates need it); on the legacy
    // route deliver() refuses it.
    const template = await loadComposerTemplate(tenantId, input.templateId, "COMM_SERVICE");
    if (!template) throw new ManualEmailError("TEMPLATE_NOT_FOUND");
    if (template.kind === "EDITABLE") throw new ManualEmailError("TEMPLATE_IS_EDITABLE");
    if (template.kind !== "DESIGNED") throw new ManualEmailError("TEMPLATE_NOT_ALLOWED");
    return { record, recipient, senderId, kind: "DESIGNED", templateId: input.templateId };
  }
  const filledFrom = input.filledFrom ?? null;
  const mergedFields = filledFrom ? await composerTemplateFields({ ...user, tenantId }, record, filledFrom) : null;
  if (options.expandSnippets) {
    const { composed, doc } = await composeFromInput(tenantId, input.subject, input.body);
    return { record, recipient, senderId, kind: "COMPOSED", composed, doc, filledFrom, mergedFields };
  }
  try {
    const doc = parseComposerDoc(input.body);
    return { record, recipient, senderId, kind: "COMPOSED", composed: composeEmail({ subject: input.subject, doc }), doc, filledFrom, mergedFields };
  } catch (error) {
    return contentError(error);
  }
}

/** The legacy connector sends text from the workspace's default sender: no sender choice, no designed template. */
function assertLegacySupports(prepared: Prepared): asserts prepared is Extract<Prepared, { kind: "COMPOSED" }> {
  if (prepared.kind === "DESIGNED") throw new ManualEmailError("TEMPLATE_NOT_ALLOWED");
  if (prepared.senderId) throw new ManualEmailError("SENDER_NOT_SUPPORTED");
}

async function deliver(user: ComposerUser, prepared: Prepared): Promise<ManualEmailOutcome> {
  const tenantId = requireTenantId(user);
  const { route, routing } = await routeFor(tenantId, prepared.recipient, user.id);
  if (route === "COMM_SERVICE") {
    // MANUAL -> INDIVIDUAL as the person, BUSINESS_COMMUNICATION, purpose business_updates.
    const { purposeKey } = intentClassification(legacyEntryRouteFor("MANUAL"), routing, null);
    const body: Record<string, unknown> = {
      category: "BUSINESS_COMMUNICATION",
      purposeKey,
      ...(prepared.senderId ? { senderId: prepared.senderId } : {}),
      recipients: [{ to: prepared.recipient, record: prepared.record }],
      ...(prepared.kind === "DESIGNED"
        ? { templateId: prepared.templateId }
        : { subject: prepared.composed.subject, text: prepared.composed.text, html: prepared.composed.html }),
    };
    const accepted = await createSendIntent("INDIVIDUAL", { kind: "USER", user }, body, {}, { composerHtml: prepared.kind === "COMPOSED", ...(prepared.kind === "COMPOSED" && prepared.mergedFields ? { mergedFields: prepared.mergedFields } : {}) });
    return { status: "QUEUED", route, messageRef: accepted.messages[0]?.messageRef ?? null };
  }
  // LEGACY: text only, the workspace's default sender, no designed templates.
  assertLegacySupports(prepared);
  const row = await queueCommunicationForTenant(user, {
    channel: "EMAIL",
    recipient: prepared.recipient,
    subject: prepared.composed.subject,
    body: prepared.composed.text,
    mergedFields: prepared.mergedFields,
    sourceType: "MANUAL",
    sourceId: prepared.record.entityId,
    entityType: prepared.record.entityType,
    entityId: prepared.record.entityId,
  });
  return { status: row?.status === "SUPPRESSED" ? "SUPPRESSED" : "QUEUED", route: row?.dispatcher === "COMM_SERVICE" ? "COMM_SERVICE" : "LEGACY", messageRef: row?.id ?? null };
}

export async function sendManualRecordEmail(user: ComposerUser, raw: unknown): Promise<ManualEmailOutcome> {
  const tenantId = requireTenantId(user);
  const prepared = await prepare(user, raw, { expandSnippets: true });
  if (!user.isTenantAdmin && (await isExternalSendApprovalRequired(tenantId))) {
    // Refuse now what the route can't send, rather than after an admin approved it.
    if ((await routeFor(tenantId, prepared.recipient, user.id)).route === "LEGACY") assertLegacySupports(prepared);
    const { createPrivilegedActionRequest } = await import("@/lib/server/privileged-actions");
    const { id: requestId } = await createPrivilegedActionRequest(user as never, {
      tenantId,
      actionType: "AI_EXTERNAL_SEND",
      targetType: prepared.record.entityType,
      targetId: prepared.record.entityId,
      payload: {
        kind: MANUAL_EMAIL_APPROVAL_KIND,
        source: "MANUAL",
        channel: "EMAIL",
        entityType: prepared.record.entityType,
        entityId: prepared.record.entityId,
        recipient: prepared.recipient,
        ...(prepared.senderId ? { senderId: prepared.senderId } : {}),
        // What the approver reads (subject + plain text); the document is what is composed again on approval.
        ...(prepared.kind === "DESIGNED"
          ? { templateId: prepared.templateId }
          : { subject: prepared.composed.subject, body: prepared.composed.text, doc: prepared.doc, ...(prepared.filledFrom ? { filledFrom: prepared.filledFrom } : {}), ...mergedFieldsPayload(prepared.mergedFields) }),
      },
      reason: "One-off email (workspace requires approval)",
    });
    return { status: "PENDING_APPROVAL", requestId };
  }
  return deliver(user, prepared);
}

/**
 * An approved RICH_EMAIL request (privileged-actions.ts AI_EXTERNAL_SEND): sent as the person who wrote
 * it, re-read from the database, with every check run again (record access, the record's own address,
 * Do not Email, template, route, sender) and the content composed and sanitized again.
 */
export async function executeApprovedManualEmail(requester: { id: string; tenantId: string | null }, payload: Record<string, unknown>) {
  const { getActingUserById } = await import("@/lib/server/acting-user");
  const loaded = (await getActingUserById(requester.id)) as (ComposerUser & { status?: string | null; deletedAt?: string | null }) | null;
  if (!loaded || !requester.tenantId || loaded.tenantId !== requester.tenantId || loaded.deletedAt || (loaded.status && loaded.status !== "ACTIVE")) {
    throw new ManualEmailError("APPROVAL_REQUESTER_INVALID");
  }
  const input = {
    entityType: payload.entityType,
    entityId: payload.entityId,
    ...(typeof payload.senderId === "string" ? { senderId: payload.senderId } : {}),
    ...(typeof payload.templateId === "string" ? { templateId: payload.templateId } : { subject: payload.subject, body: payload.doc, ...(typeof payload.filledFrom === "string" ? { filledFrom: payload.filledFrom } : {}) }),
  };
  const prepared = await prepare(loaded, input, { expandSnippets: false });
  if (typeof payload.recipient === "string" && payload.recipient.trim().toLowerCase() !== prepared.recipient) throw new ManualEmailError("NO_EMAIL");
  const outcome = await deliver(loaded, prepared);
  const { createAuditLog } = await import("@/lib/server/crm");
  await createAuditLog(loaded as never, "SEND", "MANUAL_COMMUNICATION", prepared.record.entityId, null, { channel: "EMAIL", recipient: prepared.recipient, approved: true }, null).catch(() => undefined);
  return outcome;
}
