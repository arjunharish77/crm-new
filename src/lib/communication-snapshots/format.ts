import { createHash } from "crypto";

// Communications P2 WP-K (P2_PLAN §5 WP-K, §7.7; spec §9, §10 modal, §17; D07 part, D11, T10):
// the sent-content snapshot. At claim the CRM renders the final message once; this module turns
// that rendering into ONE canonical JSON document whose SHA-256 is recorded in PostgreSQL
// ("CommunicationSentSnapshot", migration 0185) and whose bytes are stored privately through the
// CRM storage abstraction (owner decision Q13). The history modal reads it back and never
// re-renders the template.
//
// Owner decision (13 Dec): the document is sealed in the CRM before upload (G5 keyring, v2 envelope,
// purpose comm_snapshot.content, AAD bound to the workspace and the message id; see
// src/lib/server/comm-sent-snapshots.ts). The SHA-256 on the row is over these PLAINTEXT canonical
// bytes, so idempotency and conflict detection don't depend on the (random) ciphertext.
//
// Pure: no database, storage or network. Server-only by convention (nothing here is secret, but the
// document holds recipient addresses and message content).
//
// What the document deliberately leaves out, so a retry of the same message produces the same bytes
// and the same hash: the snapshot row id, the render/claim time and anything else that changes per
// attempt. Rendering time lives on the metadata row ("createdAt").

export const SNAPSHOT_FORMAT = "unnatify.comm.sent-snapshot" as const;
export const SNAPSHOT_FORMAT_VERSION = 1 as const;
/** Content type of the stored (sealed) object. The plaintext inside is JSON. */
export const SNAPSHOT_CONTENT_TYPE = "application/octet-stream" as const;

/** Owner input I7 / review M-7 (LEDGER 2026-12-13): stored sent-email copies are kept 2 years. */
export const SNAPSHOT_RETENTION_INTERVAL = "2 years" as const;
/** A PENDING row (object upload never confirmed) older than this is treated as abandoned. */
export const SNAPSHOT_PENDING_ABANDON_INTERVAL = "1 hour" as const;
/** A DELETING claim older than this is picked up again (the worker stopped mid-delete). */
export const SNAPSHOT_DELETE_RECLAIM_INTERVAL = "15 minutes" as const;

/** Whole JSON document. SES allows far more, but an HTML email is normally well under 200 KB. */
export const MAX_SNAPSHOT_BYTES = 2 * 1024 * 1024;
export const MAX_RECIPIENTS_PER_FIELD = 50;

// Categories (spec §9). AUTHENTICATION is never snapshotted: OTP, reset and invite content must not
// be archived (spec §9 bullet 2, §17 "Do not store raw OTP, reset tokens"), and auth content is
// never previewed in the modal.
export const SNAPSHOT_CATEGORIES = ["SYSTEM", "TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"] as const;
export type SnapshotCategory = (typeof SNAPSHOT_CATEGORIES)[number];

export const SNAPSHOT_RECORD_TYPES = ["LEAD", "OPPORTUNITY"] as const;
export type SnapshotRecordType = (typeof SNAPSHOT_RECORD_TYPES)[number];

export const UNSUBSCRIBE_METHODS = ["ONE_CLICK", "LINK", "NONE"] as const;
export type UnsubscribeMethod = (typeof UNSUBSCRIBE_METHODS)[number];

/** Stable error codes. Callers map them; messages never include content or addresses. */
export const SNAPSHOT_ERROR_CODES = [
  "SNAPSHOT_INVALID",
  "SNAPSHOT_TOO_LARGE",
  "SNAPSHOT_CATEGORY_NOT_ALLOWED",
  "ATTACHMENTS_DISABLED",
  "UNSUBSCRIBE_REQUIRED",
  "SNAPSHOT_CONFLICT",
  "SNAPSHOT_EXPIRED",
  "SNAPSHOT_STORAGE_FAILED",
  "SNAPSHOT_NOT_FOUND",
  "SNAPSHOT_INTEGRITY_FAILED",
  "TENANT_CONTEXT_REQUIRED",
] as const;
export type SnapshotErrorCode = (typeof SNAPSHOT_ERROR_CODES)[number];

export class SnapshotError extends Error {
  constructor(public readonly code: SnapshotErrorCode, public readonly detail?: string) {
    super(code);
    this.name = "SnapshotError";
  }
}

export type SentSnapshotHeaders = {
  /** Display form as sent, e.g. `Acme Admissions <admissions@acme.com>`. */
  from: string;
  to: readonly string[];
  cc?: readonly string[] | null;
  bcc?: readonly string[] | null;
  replyTo?: readonly string[] | null;
  /** Exact List-Unsubscribe header value (RFC 2369), e.g. `<https://…>, <mailto:…>`. */
  listUnsubscribe?: string | null;
  /** Exact List-Unsubscribe-Post header value (RFC 8058): `List-Unsubscribe=One-Click`. */
  listUnsubscribePost?: string | null;
};

/** Footer and compliance facts as rendered (D09, spec §11): what the recipient was shown and why. */
export type SentSnapshotCompliance = {
  footerHtml?: string | null;
  footerText?: string | null;
  unsubscribe: UnsubscribeMethod;
  postalAddress?: string | null;
  senderIdentityId?: string | null;
  sendingDomain?: string | null;
  /** e.g. CONSENT, OPT_OUT_BASIS, TRANSACTIONAL (WP-H vocabulary); free text, bounded. */
  consentBasis?: string | null;
  policyVersion?: string | null;
};

export type SentSnapshotInput = {
  tenantId: string;
  /** The message this snapshot belongs to: the tenant "CommunicationOutbox".id (WP-J). */
  messageRef: string;
  category: SnapshotCategory;
  /** The lead or opportunity the message is about; required for non-admin viewers to open it. */
  record?: { entityType: SnapshotRecordType; entityId: string } | null;
  subject: string;
  html?: string | null;
  text?: string | null;
  headers: SentSnapshotHeaders;
  compliance: SentSnapshotCompliance;
  template?: { templateId: string; versionId?: string | null } | null;
  /** Must be empty: attachments stay off until the group 5 scanner and quarantine exist (spec §17). */
  attachments?: readonly unknown[] | null;
  /** Who caused the render: a user id, or null for a system/workflow send. Not part of the document. */
  createdBy?: string | null;
};

/** The stored document. Key order is fixed by `buildSnapshotDocument`. */
export type SentSnapshotDocument = {
  format: typeof SNAPSHOT_FORMAT;
  version: typeof SNAPSHOT_FORMAT_VERSION;
  tenantId: string;
  messageRef: string;
  channel: "EMAIL";
  category: SnapshotCategory;
  subject: string;
  html: string | null;
  text: string | null;
  headers: {
    from: string;
    to: string[];
    cc: string[];
    bcc: string[];
    replyTo: string[];
    listUnsubscribe: string | null;
    listUnsubscribePost: string | null;
  };
  compliance: {
    footerHtml: string | null;
    footerText: string | null;
    unsubscribe: UnsubscribeMethod;
    postalAddress: string | null;
    senderIdentityId: string | null;
    sendingDomain: string | null;
    consentBasis: string | null;
    policyVersion: string | null;
  };
  template: { templateId: string; versionId: string | null } | null;
  attachments: [];
};

const ID = /^[A-Za-z0-9._:-]{1,200}$/;
const CRLF = /[\r\n\0]/;
const ONE_CLICK_POST = "List-Unsubscribe=One-Click";

function invalid(detail: string): never {
  throw new SnapshotError("SNAPSHOT_INVALID", detail);
}

function id(value: unknown, field: string) {
  if (typeof value !== "string" || !ID.test(value)) invalid(field);
  return value;
}

function headerText(value: unknown, field: string, max: number, required = false): string | null {
  if (value === undefined || value === null || value === "") {
    if (required) invalid(field);
    return null;
  }
  if (typeof value !== "string" || value.length > max || CRLF.test(value)) invalid(field);
  return value;
}

function bodyText(value: unknown, field: string, max: number): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length > max || value.includes("\0")) invalid(field);
  return value;
}

function addressList(value: unknown, field: string, required = false): string[] {
  if (value === undefined || value === null) {
    if (required) invalid(field);
    return [];
  }
  if (!Array.isArray(value) || value.length > MAX_RECIPIENTS_PER_FIELD) invalid(field);
  if (required && value.length === 0) invalid(field);
  return value.map((entry) => headerText(entry, field, 320, true) as string);
}

/**
 * The attachment gate (group 5: no file scanner yet). WP-J calls this at intent time too, so a send
 * with attachments is refused with a 4xx before anything is queued.
 */
export function assertNoAttachments(attachments: readonly unknown[] | null | undefined) {
  if (attachments !== undefined && attachments !== null && !Array.isArray(attachments)) invalid("attachments");
  if (attachments && attachments.length > 0) throw new SnapshotError("ATTACHMENTS_DISABLED");
}

/** Validate and normalise into the canonical document (fixed key order, explicit nulls). */
export function buildSnapshotDocument(input: SentSnapshotInput): SentSnapshotDocument {
  if (!input || typeof input !== "object") invalid("input");
  if (typeof input.tenantId !== "string" || !input.tenantId) throw new SnapshotError("TENANT_CONTEXT_REQUIRED");
  id(input.tenantId, "tenantId");
  id(input.messageRef, "messageRef");
  if ((input.category as string) === "AUTHENTICATION") throw new SnapshotError("SNAPSHOT_CATEGORY_NOT_ALLOWED");
  if (!SNAPSHOT_CATEGORIES.includes(input.category)) invalid("category");
  assertNoAttachments(input.attachments);
  if (input.record) {
    if (!SNAPSHOT_RECORD_TYPES.includes(input.record.entityType)) invalid("record.entityType");
    id(input.record.entityId, "record.entityId");
  }

  const subject = headerText(input.subject, "subject", 998, true) as string;
  const html = bodyText(input.html, "html", MAX_SNAPSHOT_BYTES);
  const text = bodyText(input.text, "text", MAX_SNAPSHOT_BYTES);
  if (!html && !text) invalid("body");

  const h = input.headers;
  if (!h || typeof h !== "object") invalid("headers");
  const headers = {
    from: headerText(h.from, "headers.from", 320, true) as string,
    to: addressList(h.to, "headers.to", true),
    cc: addressList(h.cc, "headers.cc"),
    bcc: addressList(h.bcc, "headers.bcc"),
    replyTo: addressList(h.replyTo, "headers.replyTo"),
    listUnsubscribe: headerText(h.listUnsubscribe, "headers.listUnsubscribe", 2000),
    listUnsubscribePost: headerText(h.listUnsubscribePost, "headers.listUnsubscribePost", 100),
  };

  const c = input.compliance;
  if (!c || typeof c !== "object") invalid("compliance");
  if (!UNSUBSCRIBE_METHODS.includes(c.unsubscribe)) invalid("compliance.unsubscribe");
  const compliance = {
    footerHtml: bodyText(c.footerHtml, "compliance.footerHtml", 64 * 1024),
    footerText: bodyText(c.footerText, "compliance.footerText", 16 * 1024),
    unsubscribe: c.unsubscribe,
    postalAddress: bodyText(c.postalAddress, "compliance.postalAddress", 500),
    senderIdentityId: c.senderIdentityId ? id(c.senderIdentityId, "compliance.senderIdentityId") : null,
    sendingDomain: headerText(c.sendingDomain, "compliance.sendingDomain", 253),
    consentBasis: headerText(c.consentBasis, "compliance.consentBasis", 64),
    policyVersion: headerText(c.policyVersion, "compliance.policyVersion", 64),
  };

  // The manifest must agree with the headers that were actually sent.
  if (compliance.unsubscribe === "ONE_CLICK" && (!headers.listUnsubscribe || headers.listUnsubscribePost !== ONE_CLICK_POST)) {
    throw new SnapshotError("UNSUBSCRIBE_REQUIRED", "one-click needs List-Unsubscribe and List-Unsubscribe-Post");
  }
  if (compliance.unsubscribe === "NONE" && (headers.listUnsubscribe || headers.listUnsubscribePost)) invalid("compliance.unsubscribe");
  // Marketing always carries an unsubscribe route (spec §11; WP-H decides consent, not this module).
  if (input.category === "MARKETING" && compliance.unsubscribe === "NONE") throw new SnapshotError("UNSUBSCRIBE_REQUIRED");

  const template = input.template
    ? { templateId: id(input.template.templateId, "template.templateId"), versionId: input.template.versionId ? id(input.template.versionId, "template.versionId") : null }
    : null;

  return {
    format: SNAPSHOT_FORMAT,
    version: SNAPSHOT_FORMAT_VERSION,
    tenantId: input.tenantId,
    messageRef: input.messageRef,
    channel: "EMAIL",
    category: input.category,
    subject,
    html,
    text,
    headers,
    compliance,
    template,
    attachments: [],
  };
}

export function sha256Hex(bytes: Buffer) {
  return createHash("sha256").update(bytes).digest("hex");
}

/** The exact bytes stored and hashed. */
export function serializeSnapshot(document: SentSnapshotDocument) {
  const bytes = Buffer.from(JSON.stringify(document), "utf8");
  if (bytes.length > MAX_SNAPSHOT_BYTES) throw new SnapshotError("SNAPSHOT_TOO_LARGE");
  return { bytes, sha256: sha256Hex(bytes), byteSize: bytes.length };
}

/**
 * `tenants/<tenantId>/comm-snapshots/<yyyy>/<mm>/<snapshotId>.enc` (UTC month of creation). The id
 * is random, but the key is never the authorization: every read goes through the metadata row,
 * scoped to the viewer's tenant (spec §17).
 */
export function snapshotStorageKey(tenantId: string, snapshotId: string, createdAt: Date) {
  id(tenantId, "tenantId");
  if (!/^[A-Za-z0-9_-]{16,64}$/.test(snapshotId)) invalid("snapshotId");
  if (tenantId.includes("/") || tenantId === "." || tenantId === "..") invalid("tenantId");
  const yyyy = String(createdAt.getUTCFullYear()).padStart(4, "0");
  const mm = String(createdAt.getUTCMonth() + 1).padStart(2, "0");
  return `tenants/${tenantId}/comm-snapshots/${yyyy}/${mm}/${snapshotId}.enc`;
}

/**
 * The extra AAD binding for a snapshot's seal: the message id, base64url-encoded (so it never
 * contains the "." or ":" the AAD uses as separators). Together with the G5 scope (the workspace),
 * an object moved to another message or workspace no longer opens.
 */
export function snapshotAadBinding(messageRef: string) {
  id(messageRef, "messageRef");
  return Buffer.from(messageRef, "utf8").toString("base64url");
}

/**
 * Parse stored bytes back, checking they are a snapshot of THIS tenant and message (a swapped or
 * replaced object with a matching hash is impossible, but a row pointing at the wrong key is not).
 */
export function parseSnapshot(bytes: Buffer, expected: { tenantId: string; messageRef: string }): SentSnapshotDocument {
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    throw new SnapshotError("SNAPSHOT_INTEGRITY_FAILED", "json");
  }
  const doc = parsed as Partial<SentSnapshotDocument> | null;
  if (!doc || doc.format !== SNAPSHOT_FORMAT || doc.version !== SNAPSHOT_FORMAT_VERSION) throw new SnapshotError("SNAPSHOT_INTEGRITY_FAILED", "format");
  if (doc.tenantId !== expected.tenantId || doc.messageRef !== expected.messageRef) throw new SnapshotError("SNAPSHOT_INTEGRITY_FAILED", "owner");
  return doc as SentSnapshotDocument;
}

/** URLs inside a List-Unsubscribe value (`<https://…>, <mailto:…>`). */
export function listUnsubscribeTargets(value: string | null | undefined) {
  if (!value) return [];
  return [...value.matchAll(/<([^<>\s]{1,2000})>/g)].map((match) => match[1]);
}

export const REDACTED_UNSUBSCRIBE_LINK = "#unsubscribe-link-removed";

/**
 * Viewer copy: the one-click/unsubscribe URLs carry the recipient's signed preference token, so the
 * modal must never make them clickable for a CRM user. Every exact occurrence of a List-Unsubscribe
 * target (header, HTML, text, footer) is replaced with a fixed marker. BCC is shown only to Tenant
 * Admins (spec §10 modal: "CC if authorized"; BCC is narrower still). Nothing here sanitises HTML:
 * WP-L renders it in a sandboxed frame with remote content blocked (E14).
 */
export function viewerCopy(document: SentSnapshotDocument, options: { showBcc: boolean }): SentSnapshotDocument {
  const targets = listUnsubscribeTargets(document.headers.listUnsubscribe);
  const scrub = (value: string | null) => {
    if (value === null) return null;
    let out = value;
    for (const target of targets) {
      out = out.split(target).join(REDACTED_UNSUBSCRIBE_LINK);
      // HTML attributes usually carry "&" as "&amp;".
      const htmlEncoded = target.replace(/&/g, "&amp;");
      if (htmlEncoded !== target) out = out.split(htmlEncoded).join(REDACTED_UNSUBSCRIBE_LINK);
    }
    return out;
  };
  return {
    ...document,
    html: scrub(document.html),
    text: scrub(document.text),
    headers: {
      ...document.headers,
      bcc: options.showBcc ? document.headers.bcc : [],
      listUnsubscribe: document.headers.listUnsubscribe ? listUnsubscribeTargets(document.headers.listUnsubscribe).map(() => `<${REDACTED_UNSUBSCRIBE_LINK}>`).join(", ") || REDACTED_UNSUBSCRIBE_LINK : null,
    },
    compliance: {
      ...document.compliance,
      footerHtml: scrub(document.compliance.footerHtml),
      footerText: scrub(document.compliance.footerText),
    },
  };
}
