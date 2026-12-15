import { classifyConfigurationSet, type ConfigurationSetScope } from "../../../../packages/communication-contracts/src/configuration-sets";
import { normalizeEmailAddress, recipientHash, sha256Hex, type ParsedRecipient } from "../../../../packages/communication-contracts/src/recipient-hash";
import {
  INBOX_SCHEMA_VERSION,
  INBOX_SOURCE,
  newInboxRowId,
  type InboxBounceType,
  type InboxEventType,
  type InboxRow,
} from "./inbox-writer";

// SES event normalization (p1-3 Task P1-3.4; spec §10; D11). Pure: SES event JSON (the parsed SNS
// `Message`) -> one inbox row per affected recipient, or a stable code. Rules:
// - the 7 published types map to the inbox's types; anything else is refused (reject_retry), never
//   mapped to a default (the table accepts only these 7);
// - occurredAt is the provider's event time (bounce/complaint/delivery/delay timestamp, else
//   mail.timestamp), receivedAt is ours;
// - the recipient is stored ONLY as SHA-256 of the normalized address plus its (ASCII) domain;
// - free text (diagnostic codes, SMTP responses, reject reasons) is stripped of addresses and URLs
//   and truncated; subject, headers, From and the destination list are never copied;
// - only the CRM correlation tags are kept, and only with safe values;
// - transport key = SNS MessageId + recipient index (a transport duplicate collapses);
//   event fingerprint = SHA-256 over the canonical event identity (a re-publish under a new SNS
//   MessageId collapses, while genuinely different events stay separate).
// - P2 WP-F: the configuration set decides the scope. A platform set (unnatify-prod-platform-*) is
//   PLATFORM; a tenant set (unnatify-prod-tenant-<opaque>-tx|-mkt) is TENANT with that SES tenant's
//   opaque id and profile; any other named set is refused (SES_EVENT_CONFIGURATION_SET_UNKNOWN: kept
//   in SQS, then the DLQ), so an event from a set this platform did not create is never recorded.
//   The scope goes into the redacted payload (`scope`, `sesTenantRef`, `configurationProfile`); the
//   CRM projection maps sesTenantRef to the workspace through "CommunicationSesTenant"."opaqueId".
//   An event with no configuration-set tag keeps the P1 behaviour (scope null; the projection can
//   never match it to an attempt, so it ends UNMATCHED).

export const SES_EVENT_TYPE_MAP: Readonly<Record<string, InboxEventType>> = Object.freeze({
  Send: "SEND",
  Delivery: "DELIVERY",
  Bounce: "BOUNCE",
  Complaint: "COMPLAINT",
  Reject: "REJECT",
  DeliveryDelay: "DELIVERY_DELAY",
  "Rendering Failure": "RENDERING_FAILURE",
});

const BOUNCE_TYPE_MAP: Readonly<Record<string, InboxBounceType>> = Object.freeze({
  Permanent: "PERMANENT",
  Transient: "TRANSIENT",
  Undetermined: "UNDETERMINED",
});

/** The tags WP-7 sets on every send (p1-3 Task P1-3.1). Nothing else is kept. */
export const CRM_CORRELATION_TAGS = ["crm_scope", "crm_intent", "crm_attempt", "crm_env"] as const;
export const SES_CONFIGURATION_SET_TAG = "ses:configuration-set";
export const SIMULATOR_DOMAIN = "simulator.amazonses.com";
export const DIAGNOSTIC_MAX_CHARS = 256;
const MAX_RECIPIENTS = 100;
const MAX_PAYLOAD_CHARS = 12_000;
const MAX_TAGS_CHARS = 3_000;

const PROVIDER_MESSAGE_ID = /^[A-Za-z0-9._@<>=+-]{1,200}$/;
const CONFIGURATION_SET = /^[A-Za-z0-9_-]{1,64}$/;
const TAG_VALUE = /^[A-Za-z0-9_.:=-]{1,128}$/;
const EMAIL_IN_TEXT = /[^\s<>()[\]"',;:]+@[^\s<>()[\]"',;:]+/g;
const URL_IN_TEXT = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"']*/gi;

export type NormalizeCode =
  | "SES_EVENT_TYPE_UNKNOWN"
  | "SES_EVENT_SCHEMA_INVALID"
  | "SES_EVENT_ACCOUNT_MISMATCH"
  | "SES_EVENT_REGION_MISMATCH"
  | "SES_EVENT_TIMESTAMP_INVALID"
  | "SES_EVENT_NO_RECIPIENTS"
  | "SES_EVENT_TOO_MANY_RECIPIENTS"
  | "SES_EVENT_RECIPIENT_INVALID"
  | "SES_EVENT_TOO_LARGE"
  | "SES_EVENT_CONFIGURATION_SET_UNKNOWN";

export type NormalizeContext = Readonly<{
  snsMessageId: string;
  /** The configured AWS account (12 digits) and region. */
  account: string;
  region: string;
  receivedAt: Date;
  newId?: () => string;
}>;

export type NormalizeResult = Readonly<{ ok: true; rows: readonly InboxRow[] }> | Readonly<{ ok: false; code: NormalizeCode }>;

// The recipient normalization and hash live in the contracts package so the CRM projection and
// suppression (src/lib/server/comm-suppression.ts) use the very same function (WP-8/WP-9 wiring).
// Re-exported here for the existing service imports.
export { normalizeEmailAddress, recipientHash, sha256Hex, type ParsedRecipient };

/** Free text from SES/remote MTAs: addresses and URLs removed, whitespace collapsed, truncated. */
export function sanitizeDiagnostic(value: unknown, max = DIAGNOSTIC_MAX_CHARS): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  const text = value
    .slice(0, 4_096)
    .replace(URL_IN_TEXT, "[url]")
    .replace(EMAIL_IN_TEXT, "[email]")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\s]+/g, " ")
    .trim();
  if (!text) return null;
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function obj(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function shortText(value: unknown, max = 64): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  return sanitizeDiagnostic(value, max);
}

function isoTime(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 64) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function finiteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

type RecipientEntry = Readonly<{ address: unknown; action?: unknown; status?: unknown; diagnosticCode?: unknown }>;

type TypeDetails = Readonly<{
  occurredAt: string | null;
  recipients: readonly RecipientEntry[] | null;
  bounceType: InboxBounceType | null;
  /** Event-wide payload fields (already redacted). */
  payload: Record<string, unknown>;
  /** Event-wide identity fields for the fingerprint. */
  identity: readonly string[];
}>;

function fromList(list: unknown, key: string | null): RecipientEntry[] | null {
  if (!Array.isArray(list)) return null;
  return list.map(item => {
    if (key === null) return { address: item };
    const entry = obj(item);
    return entry
      ? { address: entry[key], action: entry.action, status: entry.status, diagnosticCode: entry.diagnosticCode }
      : { address: undefined };
  });
}

function details(eventType: InboxEventType, event: Record<string, unknown>, mail: Record<string, unknown>): TypeDetails | null {
  const mailTime = isoTime(mail.timestamp);
  switch (eventType) {
    case "SEND": {
      if (event.send !== undefined && !obj(event.send)) return null;
      return { occurredAt: mailTime, recipients: fromList(mail.destination, null), bounceType: null, payload: {}, identity: [] };
    }
    case "DELIVERY": {
      const d = obj(event.delivery);
      if (!d) return null;
      const smtp = typeof d.smtpResponse === "string" ? d.smtpResponse : "";
      return {
        occurredAt: isoTime(d.timestamp),
        recipients: fromList(d.recipients, null),
        bounceType: null,
        payload: {
          delivery: {
            processingTimeMillis: finiteNumber(d.processingTimeMillis),
            smtpResponse: sanitizeDiagnostic(d.smtpResponse),
            remoteMtaIp: shortText(d.remoteMtaIp, 64),
          },
        },
        identity: [sha256Hex(smtp)],
      };
    }
    case "BOUNCE": {
      const b = obj(event.bounce);
      if (!b || typeof b.bounceType !== "string") return null;
      const bounceType = BOUNCE_TYPE_MAP[b.bounceType];
      if (!bounceType) return null;
      const feedbackId = shortText(b.feedbackId, 200);
      const subType = shortText(b.bounceSubType, 64);
      return {
        occurredAt: isoTime(b.timestamp),
        recipients: fromList(b.bouncedRecipients, "emailAddress"),
        bounceType,
        payload: { bounce: { type: bounceType, subType, feedbackId } },
        identity: [feedbackId ?? "", bounceType, subType ?? ""],
      };
    }
    case "COMPLAINT": {
      const c = obj(event.complaint);
      if (!c) return null;
      const feedbackId = shortText(c.feedbackId, 200);
      const feedbackType = shortText(c.complaintFeedbackType, 64);
      return {
        occurredAt: isoTime(c.timestamp),
        recipients: fromList(c.complainedRecipients, "emailAddress"),
        bounceType: null,
        payload: {
          complaint: {
            feedbackType,
            subType: shortText(c.complaintSubType, 64),
            feedbackId,
            arrivalDate: isoTime(c.arrivalDate),
          },
        },
        identity: [feedbackId ?? "", feedbackType ?? ""],
      };
    }
    case "REJECT": {
      const r = obj(event.reject);
      if (!r) return null;
      const reason = sanitizeDiagnostic(r.reason, 128);
      return { occurredAt: mailTime, recipients: fromList(mail.destination, null), bounceType: null, payload: { reject: { reason } }, identity: [reason ?? ""] };
    }
    case "DELIVERY_DELAY": {
      const d = obj(event.deliveryDelay);
      if (!d) return null;
      const delayType = shortText(d.delayType, 64);
      const expirationTime = isoTime(d.expirationTime);
      return {
        occurredAt: isoTime(d.timestamp),
        recipients: fromList(d.delayedRecipients, "emailAddress"),
        bounceType: null,
        payload: { deliveryDelay: { delayType, expirationTime } },
        identity: [delayType ?? "", expirationTime ?? ""],
      };
    }
    case "RENDERING_FAILURE": {
      const f = obj(event.failure);
      if (!f) return null;
      const templateName = shortText(f.templateName, 128);
      // The error message can quote template data; only its hash takes part in identity.
      const errorMessage = typeof f.errorMessage === "string" ? f.errorMessage : "";
      return {
        occurredAt: mailTime,
        recipients: fromList(mail.destination, null),
        bounceType: null,
        payload: { renderingFailure: { templateName } },
        identity: [templateName ?? "", sha256Hex(errorMessage)],
      };
    }
  }
}

function sesArn(value: unknown): { region: string; account: string } | null {
  if (typeof value !== "string") return null;
  const match = /^arn:aws:ses:([a-z0-9-]+):([0-9]{12}):/.exec(value);
  return match ? { region: match[1], account: match[2] } : null;
}

type TagsResult =
  | { ok: true; tags: Record<string, string>; configurationSet: string | null; setScope: ConfigurationSetScope | null }
  | { ok: false; code: "SES_EVENT_SCHEMA_INVALID" | "SES_EVENT_CONFIGURATION_SET_UNKNOWN" };

function readTags(mail: Record<string, unknown>): TagsResult {
  const raw = mail.tags === undefined ? {} : obj(mail.tags);
  if (!raw) return { ok: false, code: "SES_EVENT_SCHEMA_INVALID" };
  const first = (key: string): string | null => {
    const value = raw[key];
    if (Array.isArray(value) && typeof value[0] === "string") return value[0];
    return typeof value === "string" ? value : null;
  };
  const configurationSet = first(SES_CONFIGURATION_SET_TAG);
  if (configurationSet !== null && !CONFIGURATION_SET.test(configurationSet)) return { ok: false, code: "SES_EVENT_SCHEMA_INVALID" };
  // WP-F: only sets this platform creates (platform or tenant naming) are accepted.
  const setScope = configurationSet === null ? null : classifyConfigurationSet(configurationSet);
  if (configurationSet !== null && !setScope) return { ok: false, code: "SES_EVENT_CONFIGURATION_SET_UNKNOWN" };
  const tags: Record<string, string> = {};
  for (const key of CRM_CORRELATION_TAGS) {
    const value = first(key);
    // An unsafe value (e.g. anything with "@") is dropped, never stored.
    if (value !== null && TAG_VALUE.test(value)) tags[key] = value;
  }
  return { ok: true, tags, configurationSet, setScope };
}

/** Canonical identity -> SHA-256 hex. Independent of the SNS copy and of ingestion time. */
export function eventFingerprint(parts: {
  account: string;
  region: string;
  eventType: InboxEventType;
  providerMessageId: string;
  recipientHash: string;
  occurredAt: string;
  identity: readonly string[];
}): string {
  return sha256Hex(
    JSON.stringify(["ses-event-v1", parts.account, parts.region, parts.eventType, parts.providerMessageId, parts.recipientHash, parts.occurredAt, ...parts.identity]),
  );
}

export function transportKey(snsMessageId: string, index: number): string {
  return `${snsMessageId}:${index}`;
}

export function normalizeSesEvent(event: Record<string, unknown>, ctx: NormalizeContext): NormalizeResult {
  const fail = (code: NormalizeCode): NormalizeResult => Object.freeze({ ok: false, code });
  const sesType = event.eventType;
  if (typeof sesType !== "string") return fail("SES_EVENT_SCHEMA_INVALID");
  if (!Object.prototype.hasOwnProperty.call(SES_EVENT_TYPE_MAP, sesType)) return fail("SES_EVENT_TYPE_UNKNOWN");
  const eventType = SES_EVENT_TYPE_MAP[sesType];

  const mail = obj(event.mail);
  if (!mail) return fail("SES_EVENT_SCHEMA_INVALID");
  const providerMessageId = mail.messageId;
  if (typeof providerMessageId !== "string" || !PROVIDER_MESSAGE_ID.test(providerMessageId)) return fail("SES_EVENT_SCHEMA_INVALID");
  // Account/region of the nested event must match ours when SES states them.
  if (mail.sendingAccountId !== undefined && mail.sendingAccountId !== ctx.account) return fail("SES_EVENT_ACCOUNT_MISMATCH");
  if (mail.sourceArn !== undefined) {
    const arn = sesArn(mail.sourceArn);
    if (!arn) return fail("SES_EVENT_SCHEMA_INVALID");
    if (arn.account !== ctx.account) return fail("SES_EVENT_ACCOUNT_MISMATCH");
    if (arn.region !== ctx.region) return fail("SES_EVENT_REGION_MISMATCH");
  }
  const sentAt = isoTime(mail.timestamp);
  if (!sentAt) return fail("SES_EVENT_TIMESTAMP_INVALID");
  const tagResult = readTags(mail);
  if (!tagResult.ok) return fail(tagResult.code);
  const setScope = tagResult.setScope;

  const info = details(eventType, event, mail);
  if (!info || !info.recipients) return fail("SES_EVENT_SCHEMA_INVALID");
  if (!info.occurredAt) return fail("SES_EVENT_TIMESTAMP_INVALID");
  if (info.recipients.length === 0) return fail("SES_EVENT_NO_RECIPIENTS");
  if (info.recipients.length > MAX_RECIPIENTS) return fail("SES_EVENT_TOO_MANY_RECIPIENTS");
  if (JSON.stringify(tagResult.tags).length > MAX_TAGS_CHARS) return fail("SES_EVENT_TOO_LARGE");

  const newId = ctx.newId ?? newInboxRowId;
  const rows: InboxRow[] = [];
  const seen = new Set<string>();
  for (const entry of info.recipients) {
    const parsed = normalizeEmailAddress(entry.address);
    if (!parsed) return fail("SES_EVENT_RECIPIENT_INVALID");
    const hash = recipientHash(parsed.normalized);
    const fingerprint = eventFingerprint({
      account: ctx.account,
      region: ctx.region,
      eventType,
      providerMessageId,
      recipientHash: hash,
      occurredAt: info.occurredAt,
      identity: info.identity,
    });
    // The same address listed twice in one event is one event.
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);

    const perRecipient: Record<string, unknown> = {};
    if (entry.action !== undefined) perRecipient.action = shortText(entry.action, 32);
    if (entry.status !== undefined) perRecipient.status = shortText(entry.status, 32);
    if (entry.diagnosticCode !== undefined) perRecipient.diagnosticCode = sanitizeDiagnostic(entry.diagnosticCode);

    const redactedPayload = {
      schema: "ses-event/v1",
      sesEventType: sesType,
      eventType,
      sentAt,
      occurredAt: info.occurredAt,
      configurationSet: tagResult.configurationSet,
      scope: setScope?.scope ?? null,
      sesTenantRef: setScope?.scope === "TENANT" ? setScope.tenantOpaqueId : null,
      configurationProfile: setScope?.scope === "TENANT" ? setScope.profile : null,
      tags: tagResult.tags,
      recipientDomain: parsed.domain,
      recipientHash: hash,
      recipientCount: info.recipients.length,
      ...info.payload,
      ...(Object.keys(perRecipient).length ? { perRecipient } : {}),
    };
    if (JSON.stringify(redactedPayload).length > MAX_PAYLOAD_CHARS) return fail("SES_EVENT_TOO_LARGE");

    rows.push(
      Object.freeze({
        id: newId(),
        source: INBOX_SOURCE,
        transportKey: transportKey(ctx.snsMessageId, rows.length),
        eventFingerprint: fingerprint,
        providerAccount: ctx.account,
        providerRegion: ctx.region,
        configurationSet: tagResult.configurationSet,
        providerMessageId,
        eventType,
        bounceType: info.bounceType,
        occurredAt: new Date(info.occurredAt),
        receivedAt: ctx.receivedAt,
        recipientHash: hash,
        recipientDomain: parsed.domain,
        isSimulator: parsed.domain === SIMULATOR_DOMAIN,
        tags: Object.freeze({ ...tagResult.tags }),
        redactedPayload: Object.freeze(redactedPayload),
        schemaVersion: INBOX_SCHEMA_VERSION,
      }),
    );
  }
  return Object.freeze({ ok: true, rows: Object.freeze(rows) });
}
