import { randomUUID } from "node:crypto";
import { domainToASCII } from "node:url";
import { normalizeEmailAddress, recipientHash } from "@comm/contracts/recipient-hash";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { writePlatformAuditRow } from "@/lib/server/platform-audit";

// Communications P1 WP-9 (p1-3 Task P1-3.5; spec §10; D09): platform email suppression.
//
// Rules (owner): a permanent (hard) bounce or a complaint on a real (non-simulator) platform message
// suppresses the address, idempotently, with a platform audit row in the same transaction; soft
// bounces, undetermined bounces and DELIVERY_DELAY never suppress; simulator events never touch this
// table. The decision itself comes from comm-message-state.ts (suppressionForEvent); this module only
// records it and reads it for platform admins. Revocation is a recorded update (P1-4 admin action),
// never a delete.

/** The P1 projection job's name in the platform audit trail (PLATFORM_AUDIT_SYSTEM_JOBS). */
export const COMM_PROJECTION_AUDIT_JOB = "communications-projection";
export const PLATFORM_EMAIL_SUPPRESSION_ADDED = "PLATFORM_EMAIL_SUPPRESSION_ADDED";

export type PlatformSuppressionReason = "HARD_BOUNCE" | "COMPLAINT";

/** Domain filter shape for the admin read (the address hash itself comes from the contracts package). */
const DOMAIN = /^[a-z0-9.-]{1,253}$/;

export type NormalizedRecipient = Readonly<{ normalized: string; domain: string; hash: string }>;

/**
 * Normalizes and hashes an address with the shared contracts function
 * (packages/communication-contracts/src/recipient-hash.ts), the very one the service's event
 * intake uses for comm.provider_event_inbox."recipientHash": an optional `Name <addr>` wrapper
 * removed, trimmed, lower-cased, domain converted to ASCII (punycode) without a trailing dot, then
 * SHA-256 hex. tests/comm-projection.test.ts keeps the parity check with the service's import path.
 */
export function normalizeRecipientForHash(raw: unknown): NormalizedRecipient | null {
  const parsed = normalizeEmailAddress(raw);
  if (!parsed) return null;
  return Object.freeze({ normalized: parsed.normalized, domain: parsed.domain, hash: recipientHash(parsed.normalized) });
}

export type RecordSuppressionInput = {
  recipient: NormalizedRecipient;
  reason: PlatformSuppressionReason;
  sourceInboxId: string;
  platformIntentId: string;
  eventType: string;
  bounceType: string | null;
};

/**
 * Inserts the active suppression for (address hash, reason) unless one already exists, and audits
 * a new one on the same client (the caller's transaction: a failed audit rolls the suppression and
 * the projection back). Returns the new row id, or null when an active row already existed.
 * The audit row carries the domain and ids only, never the address.
 */
export async function recordPlatformSuppression(client: Queryable, input: RecordSuppressionInput): Promise<string | null> {
  const id = randomUUID();
  const inserted = await client.query(
    `insert into public."PlatformEmailSuppression" (id, "addressHash", address, reason, "sourceInboxId")
     values ($1, $2, $3, $4, $5)
     on conflict ("addressHash", reason) where "revokedAt" is null do nothing`,
    [id, input.recipient.hash, input.recipient.normalized, input.reason, input.sourceInboxId],
  );
  if (inserted.rowCount !== 1) return null;
  await writePlatformAuditRow(client, {
    actor: { kind: "SYSTEM", job: COMM_PROJECTION_AUDIT_JOB },
    action: PLATFORM_EMAIL_SUPPRESSION_ADDED,
    target: { type: "PLATFORM_EMAIL_SUPPRESSION", id },
    channel: "JOB",
    metadata: {
      reason: input.reason,
      recipientDomain: input.recipient.domain,
      sourceInboxId: input.sourceInboxId,
      platformIntentId: input.platformIntentId,
      eventType: input.eventType,
      bounceType: input.bounceType,
    },
  });
  return id;
}

// ---------------------------------------------------------------------------------------------
// Admin read (platform admins only; the route checks, like the B21 platform audit reader).
// Keyset pagination on (createdAt, id), newest first, no total count.
// ---------------------------------------------------------------------------------------------
export const PLATFORM_SUPPRESSION_PAGE_DEFAULT = 50;
export const PLATFORM_SUPPRESSION_PAGE_MAX = 100;

export class PlatformSuppressionQueryError extends Error {
  constructor(readonly field: string) {
    super(`PLATFORM_SUPPRESSION_QUERY_INVALID:${field}`);
    this.name = "PlatformSuppressionQueryError";
  }
}

export type PlatformSuppressionFilters = {
  state: "ACTIVE" | "REVOKED" | "ALL";
  reason?: "HARD_BOUNCE" | "COMPLAINT" | "MANUAL";
  /** Exact address (normalized and matched by hash) or an exact domain. */
  address?: string;
  domain?: string;
  limit: number;
  cursor?: { createdAt: string; id: string };
};

export type PlatformSuppressionRow = {
  id: string;
  address: string;
  reason: "HARD_BOUNCE" | "COMPLAINT" | "MANUAL";
  createdAt: string;
  createdBy: string | null;
  revokedAt: string | null;
  revokedBy: string | null;
  revokeReason: string | null;
  /** The provider event that caused it (null for MANUAL). */
  source: { inboxId: string; eventType: string; bounceType: string | null; occurredAt: string; configurationSet: string | null; diagnostic: string | null } | null;
  /** Opaque keyset cursor for the next page (base64url of [createdAt, id]). */
  cursor: string;
};

export function encodeSuppressionCursor(createdAt: string, id: string) {
  return Buffer.from(JSON.stringify([createdAt, id]), "utf8").toString("base64url");
}

export function decodeSuppressionCursor(value: string) {
  if (value.length > 400) throw new PlatformSuppressionQueryError("cursor");
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (!Array.isArray(parsed) || parsed.length !== 2 || typeof parsed[0] !== "string" || typeof parsed[1] !== "string") throw new Error("shape");
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?Z$/.test(parsed[0]) || !/^[A-Za-z0-9_-]{1,64}$/.test(parsed[1])) throw new Error("value");
    return { createdAt: parsed[0], id: parsed[1] };
  } catch {
    throw new PlatformSuppressionQueryError("cursor");
  }
}

/** Validates a query string (unknown parameters ignored, bad values refused with a field name). */
export function parsePlatformSuppressionQuery(params: URLSearchParams): PlatformSuppressionFilters {
  const get = (name: string) => params.get(name)?.trim() || undefined;
  const filters: PlatformSuppressionFilters = { state: "ACTIVE", limit: PLATFORM_SUPPRESSION_PAGE_DEFAULT };
  const state = get("state")?.toUpperCase();
  if (state) {
    if (state !== "ACTIVE" && state !== "REVOKED" && state !== "ALL") throw new PlatformSuppressionQueryError("state");
    filters.state = state;
  }
  const reason = get("reason")?.toUpperCase();
  if (reason) {
    if (reason !== "HARD_BOUNCE" && reason !== "COMPLAINT" && reason !== "MANUAL") throw new PlatformSuppressionQueryError("reason");
    filters.reason = reason;
  }
  const address = get("address");
  if (address) {
    if (!normalizeRecipientForHash(address)) throw new PlatformSuppressionQueryError("address");
    filters.address = address;
  }
  const domain = get("domain")?.toLowerCase();
  if (domain) {
    const ascii = domainToASCII(domain.replace(/\.$/, ""));
    if (!ascii || !DOMAIN.test(ascii)) throw new PlatformSuppressionQueryError("domain");
    filters.domain = ascii;
  }
  const limit = get("limit");
  if (limit !== undefined) {
    const value = Number(limit);
    if (!Number.isInteger(value) || value < 1 || value > PLATFORM_SUPPRESSION_PAGE_MAX) throw new PlatformSuppressionQueryError("limit");
    filters.limit = value;
  }
  const cursor = get("cursor");
  if (cursor) filters.cursor = decodeSuppressionCursor(cursor);
  return filters;
}

type RawSuppressionRow = {
  id: string; address: string; reason: PlatformSuppressionRow["reason"]; createdAtCursor: string; createdBy: string | null;
  revokedAt: Date | null; revokedBy: string | null; revokeReason: string | null;
  sourceInboxId: string | null; eventType: string | null; bounceType: string | null; occurredAt: Date | null;
  configurationSet: string | null; diagnostic: string | null;
};

/**
 * One page of platform suppressions, newest first. A fixed system query on a platform table (no
 * tenant reader exists). The caller (a platform-admin route) must have checked the actor.
 */
export async function listPlatformEmailSuppressions(filters: PlatformSuppressionFilters, client?: Queryable): Promise<{ rows: PlatformSuppressionRow[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(Math.trunc(filters.limit) || PLATFORM_SUPPRESSION_PAGE_DEFAULT, 1), PLATFORM_SUPPRESSION_PAGE_MAX);
  const values: unknown[] = [];
  const clauses: string[] = [];
  const add = (sql: (placeholder: string) => string, value: unknown) => {
    values.push(value);
    clauses.push(sql(`$${values.length}`));
  };
  if (filters.state === "ACTIVE") clauses.push(`s."revokedAt" is null`);
  if (filters.state === "REVOKED") clauses.push(`s."revokedAt" is not null`);
  if (filters.reason) add(p => `s.reason = ${p}`, filters.reason);
  if (filters.address) {
    const recipient = normalizeRecipientForHash(filters.address);
    if (!recipient) throw new PlatformSuppressionQueryError("address");
    add(p => `s."addressHash" = ${p}`, recipient.hash);
  }
  if (filters.domain) add(p => `split_part(s.address, '@', 2) = ${p}`, filters.domain);
  if (filters.cursor) {
    values.push(filters.cursor.createdAt, filters.cursor.id);
    clauses.push(`(s."createdAt", s.id) < ($${values.length - 1}::timestamptz, $${values.length})`);
  }
  values.push(limit + 1);
  const rows = await queryAsSystem<RawSuppressionRow>(
    `select s.id, s.address, s.reason,
            to_char(s."createdAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as "createdAtCursor",
            s."createdBy", s."revokedAt", s."revokedBy", s."revokeReason",
            i.id as "sourceInboxId", i."eventType", i."bounceType", i."occurredAt", i."configurationSet",
            left(coalesce(i."redactedPayload"->'perRecipient'->>'diagnosticCode', ''), 256) as diagnostic
       from public."PlatformEmailSuppression" s
       left join comm.provider_event_inbox i on i.id = s."sourceInboxId"
      ${clauses.length ? `where ${clauses.join(" and ")}` : ""}
      order by s."createdAt" desc, s.id desc
      limit $${values.length}`,
    values,
    client,
  );
  const page = rows.slice(0, limit).map((row): PlatformSuppressionRow => ({
    id: row.id,
    address: row.address,
    reason: row.reason,
    createdAt: row.createdAtCursor,
    createdBy: row.createdBy,
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    revokedBy: row.revokedBy,
    revokeReason: row.revokeReason,
    source: row.sourceInboxId && row.eventType && row.occurredAt
      ? { inboxId: row.sourceInboxId, eventType: row.eventType, bounceType: row.bounceType, occurredAt: row.occurredAt.toISOString(), configurationSet: row.configurationSet, diagnostic: row.diagnostic || null }
      : null,
    cursor: encodeSuppressionCursor(row.createdAtCursor, row.id),
  }));
  return { rows: page, nextCursor: rows.length > limit && page.length ? page[page.length - 1].cursor : null };
}
