import { createHmac } from "node:crypto";
import { execute, type Queryable } from "@/lib/db/query";

// Communications P2 WP-L (spec §10 "tenant/record-scoped subscription; send invalidation, not
// sensitive full payload"; engineering choice E13; A02): record-scoped invalidations over the
// existing notification SSE stream, with no new infrastructure.
//
//   Writer (any CRM process, inside its own transaction): pg_notify on RECORD_INVALIDATION_CHANNEL
//   with {t, e, i} (workspace, LEAD | OPPORTUNITY | WHATSAPP | TICKET, record id). NOTIFY is delivered at commit, so a
//   rolled-back change never wakes a browser.
//   Web (realtime-notifications.ts, the one shared LISTEN connection per process): turns each into an
//   OPAQUE ref, HMAC(server secret, t|e|i), and sends {type: "record_invalidated", refs} only to the
//   open streams of THAT workspace. The record id never reaches a browser.
//   Browser: the Activity tab learns its own record's ref from the feed response, which is returned
//   only after the record-visibility check; it refetches when a ref matches. A person who can't open
//   a record never learns its ref, so a ref tells them nothing.
//
// The NOTIFY payload is not trusted for anything but "refetch": a forged one can only make a tab of
// that workspace re-read data it is already allowed to see, through the normal permission checks.

export const RECORD_INVALIDATION_CHANNEL = "crm_record_invalidations";
// WHATSAPP ids: a conversation, "user:<id>" (that person's unread count) or "inbox" (any chat changed).
// TICKET ids: an internal ticket, "writing:<id>" (who is writing on it), "user:<id>" (that person's count) or "list".
export type RealtimeRecordType = "LEAD" | "OPPORTUNITY" | "WHATSAPP" | "TICKET";
const RECORD_TYPES: ReadonlySet<unknown> = new Set<RealtimeRecordType>(["LEAD", "OPPORTUNITY", "WHATSAPP", "TICKET"]);
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const DERIVE_LABEL = "crm-realtime-record-ref.v1";

function refKey() {
  const secret = process.env.JWT_SECRET;
  if (!secret) throw new Error("Missing env var: JWT_SECRET");
  return createHmac("sha256", secret).update(DERIVE_LABEL).digest();
}

/** The opaque, workspace-bound ref of one record (32 hex characters). */
export function recordRealtimeRef(tenantId: string, entityType: RealtimeRecordType, entityId: string): string {
  return createHmac("sha256", refKey()).update(`${tenantId}|${entityType}|${entityId}`).digest("hex").slice(0, 32);
}

export type RecordInvalidation = { tenantId: string; entityType: RealtimeRecordType; entityId: string };

/** Parses a NOTIFY payload; null for anything malformed. */
export function parseRecordInvalidation(payload: string | undefined): RecordInvalidation | null {
  if (!payload || payload.length > 600) return null;
  let value: unknown;
  try { value = JSON.parse(payload); } catch { return null; }
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { t, e, i } = value as Record<string, unknown>;
  if (typeof t !== "string" || !ID.test(t) || typeof i !== "string" || !ID.test(i) || !RECORD_TYPES.has(e)) return null;
  return { tenantId: t, entityType: e as RealtimeRecordType, entityId: i };
}

/** Queues an invalidation in the caller's transaction (delivered at commit). */
export async function signalRecordChanged(client: Queryable, input: RecordInvalidation) {
  if (!ID.test(input.tenantId) || !ID.test(input.entityId) || !RECORD_TYPES.has(input.entityType)) return;
  await execute("select pg_notify($1, $2)", [RECORD_INVALIDATION_CHANNEL, JSON.stringify({ t: input.tenantId, e: input.entityType, i: input.entityId })], client);
}
