import { randomBytes } from "node:crypto";

// The seam between the SQS intake and comm.provider_event_inbox (migration 0172, M-A). The intake
// only needs `insert`; the coordinator implements it against the real table as comm_service.
//
// Contract for implementations:
// - all rows of ONE SNS message are inserted in ONE transaction;
// - `insert into comm.provider_event_inbox (...) values ... on conflict do nothing` (no conflict
//   target, so BOTH unique keys dedupe: (source, "transportKey") and (source, "eventFingerprint"));
// - the promise resolves only AFTER the commit; any other error (connection, check constraint,
//   RLS) rejects, and the intake then does not delete the SQS message;
// - `id` comes from `newInboxRowId()` (or the row's own id when given); "recordedAt" and "dbRole"
//   are set by the database trigger; "isSimulator" is re-checked by a table constraint.

export const INBOX_SOURCE = "SES_SQS" as const;
export const INBOX_SCHEMA_VERSION = 1 as const;

/** The seven event types the configuration sets publish (destination `crm-email-events`). */
export const INBOX_EVENT_TYPES = ["SEND", "DELIVERY", "BOUNCE", "COMPLAINT", "REJECT", "DELIVERY_DELAY", "RENDERING_FAILURE"] as const;
export type InboxEventType = (typeof INBOX_EVENT_TYPES)[number];
export const INBOX_BOUNCE_TYPES = ["PERMANENT", "TRANSIENT", "UNDETERMINED"] as const;
export type InboxBounceType = (typeof INBOX_BOUNCE_TYPES)[number];

/** One row of comm.provider_event_inbox, column for column (camelCase = the quoted column name). */
export type InboxRow = Readonly<{
  id: string;
  source: typeof INBOX_SOURCE;
  /** `<SNS MessageId>:<recipient index>`; unique per source. */
  transportKey: string;
  /** 64 hex chars; unique per source (canonical event identity, independent of the SNS copy). */
  eventFingerprint: string;
  providerAccount: string;
  providerRegion: string;
  configurationSet: string | null;
  /** SES `mail.messageId`. */
  providerMessageId: string;
  eventType: InboxEventType;
  /** Present exactly when eventType = BOUNCE. */
  bounceType: InboxBounceType | null;
  /** The provider's event time (never ingestion time). */
  occurredAt: Date;
  receivedAt: Date;
  /** SHA-256 hex of the normalized address. The plaintext address is never stored. */
  recipientHash: string;
  recipientDomain: string;
  /** recipientDomain = 'simulator.amazonses.com' (the table enforces the same rule). */
  isSimulator: boolean;
  /** CRM correlation tags only (crm_scope, crm_intent, crm_attempt, crm_env). */
  tags: Readonly<Record<string, string>>;
  redactedPayload: Readonly<Record<string, unknown>>;
  schemaVersion: typeof INBOX_SCHEMA_VERSION;
}>;

export type InboxInsertResult = Readonly<{
  /** Rows actually written. */
  inserted: number;
  /** Rows skipped by either unique key (a transport or event duplicate). */
  duplicates: number;
}>;

export interface InboxWriter {
  /** Inserts the rows of one SNS message atomically; resolves only after the commit. */
  insert(rows: readonly InboxRow[]): Promise<InboxInsertResult>;
}

/** 32 url-safe characters, matching the table's id check (^[A-Za-z0-9_-]{16,64}$). */
export function newInboxRowId(): string {
  return randomBytes(24).toString("base64url");
}
