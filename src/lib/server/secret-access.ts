import { redactForLog } from "@/lib/log-redaction";
import { randomUUID } from "crypto";
import type { Queryable } from "@/lib/db/query";
import { getTenantContext } from "@/lib/db/tenant-context";
import { credentialRef, isRegisteredSecretPurpose, type SecretPurpose } from "@/lib/server/secret-locations";

// G5 (G5_CREDENTIAL_CONTRACT.md §3.5, owner decision Q5 = A): the secret access log, the
// append-only "SecretAccess" table (migration 0170). Written by the crypto module itself, which
// already receives {purpose, tenantId, ref}:
//   - DECRYPT_USE: in-process use (sends, webhook checks, API-key auth) counted per hour, credential
//     ref, purpose, key id and principal kind; buffered here and flushed every 60 s and at shutdown.
//     A crash loses at most the counts since the last flush (up to 60 s). Each flush writes one row
//     per changed counter, tagged with its hour ("periodStart"); the hourly figure is their sum.
//   - DECRYPT_FAILED: one row each (wrong key, retired key, tampered or moved value), plus a
//     platform alert through the A03 outbox (tenant scope) or a platform audit row (platform scope).
//   - REVEAL: recordSecretReveal(), awaited by the caller, one row each, plus the tenant AuditLog.
// Rows never hold a secret, a ciphertext or a header value: ids, purposes, key ids and counts.
//
// This module has no static database import, so loading the crypto module never opens a pool.

export type SecretPrincipalKind = "user" | "web" | "worker" | "comm_service" | "job";
export type SecretAccessAction = "REVEAL" | "RESOLVE" | "DECRYPT_USE" | "DECRYPT_FAILED";

type Context = { purpose: SecretPurpose; tenantId: string | null; ref?: string | null };

type PendingRow = {
  id: string;
  tenantId: string | null;
  credentialRef: string | null;
  purpose: string;
  keyId: string | null;
  principalKind: SecretPrincipalKind;
  principalId: string | null;
  action: SecretAccessAction;
  errorCode: string | null;
  count: number;
  firstAt: string;
  lastAt: string;
  periodStart: string | null;
  requestId: string | null;
};

const HOUR_MS = 3_600_000;
const MAX_USE_COUNTERS = 5_000;
const MAX_PENDING_FAILURES = 500;
const ALERT_WINDOW_MS = HOUR_MS;

let principalKind: SecretPrincipalKind = process.env.NEXT_RUNTIME ? "web" : "job";
const uses = new Map<string, PendingRow>();
// Failures are folded per minute × workspace × credential ref × purpose × key id × code (review M3):
// the first one is written within about a second (and raises the alert), later ones in the same
// minute are counted and written once the minute ends, so a flood of unauthenticated requests
// against an unreadable secret writes at most two rows per credential per minute.
type FailureEntry = { row: PendingRow; minute: number; written: boolean };
const failures = new Map<string, FailureEntry>();
const MINUTE_MS = 60_000;
const alerted = new Map<string, number>();
let timer: ReturnType<typeof setInterval> | null = null;
let soon: ReturnType<typeof setTimeout> | null = null;
let flushing: Promise<unknown> | null = null;
let dropped = 0;

/** The worker calls this at start-up; the web server is "web" and scripts are "job". */
export function setSecretAccessPrincipal(kind: SecretPrincipalKind) {
  principalKind = kind;
}

function requestId() {
  const value = getTenantContext()?.requestId;
  return typeof value === "string" && value ? value.slice(0, 200) : null;
}

function cleanRef(ctx: Context) {
  return typeof ctx.ref === "string" && /^credref:[a-z_]+:[A-Za-z0-9._-]{1,160}$/.test(ctx.ref) ? ctx.ref : null;
}

function hourOf(now: number) {
  return new Date(Math.floor(now / HOUR_MS) * HOUR_MS).toISOString();
}

/** Counts one successful open (crypto module only). */
export function noteSecretUse(ctx: Context, keyId: string | null) {
  const now = Date.now();
  const ref = cleanRef(ctx);
  const period = hourOf(now);
  const key = [period, ctx.tenantId ?? "", ref ?? "", ctx.purpose, keyId ?? "", principalKind].join("|");
  const existing = uses.get(key);
  const at = new Date(now).toISOString();
  if (existing) {
    existing.count += 1;
    existing.lastAt = at;
    return;
  }
  if (uses.size >= MAX_USE_COUNTERS) {
    dropped += 1;
    return;
  }
  uses.set(key, {
    id: randomUUID(), tenantId: ctx.tenantId, credentialRef: ref, purpose: ctx.purpose, keyId, principalKind, principalId: null,
    action: "DECRYPT_USE", errorCode: null, count: 1, firstAt: at, lastAt: at, periodStart: period, requestId: null,
  });
}

/** Records one failed open (crypto module only), folded per minute and credential (see above). */
export function noteSecretFailure(ctx: Context, keyId: string | null, code: string) {
  const now = Date.now();
  const at = new Date(now).toISOString();
  const minute = Math.floor(now / MINUTE_MS);
  const ref = cleanRef(ctx);
  let key = [minute, ctx.tenantId ?? "", ref ?? "", ctx.purpose, keyId ?? "", code].join("|");
  let existing = failures.get(key);
  if (!existing && failures.size >= MAX_PENDING_FAILURES) {
    // Past the cap: fold into one row per minute × workspace × purpose × code, with no reference.
    key = [minute, ctx.tenantId ?? "", "*", ctx.purpose, code].join("|");
    existing = failures.get(key);
  }
  if (existing) {
    if (existing.row.count === 0) existing.row.firstAt = at;
    existing.row.count += 1;
    existing.row.lastAt = at;
    return;
  }
  failures.set(key, {
    minute, written: false,
    row: {
      id: randomUUID(), tenantId: ctx.tenantId, credentialRef: key.includes("|*|") ? null : ref, purpose: ctx.purpose, keyId, principalKind, principalId: null,
      action: "DECRYPT_FAILED", errorCode: code, count: 1, firstAt: at, lastAt: at, periodStart: null, requestId: requestId(),
    },
  });
  if (timer && !soon) {
    soon = setTimeout(() => {
      soon = null;
      void flushSecretAccess().catch(() => undefined);
    }, 1_000);
    soon.unref?.();
  }
}

/** What is waiting to be written (tests and the native harness). */
export function pendingSecretAccess() {
  return { uses: uses.size, failures: [...failures.values()].reduce((total, entry) => total + entry.row.count, 0), dropped };
}

/** Drops everything buffered without writing it (tests only). */
export function resetSecretAccessBuffer() {
  uses.clear();
  failures.clear();
  alerted.clear();
  dropped = 0;
}

const INSERT_SQL = `insert into "SecretAccess"
    (id, "tenantId", "credentialRef", purpose, "keyId", "principalKind", "principalId", action, "errorCode", count, "firstAt", "lastAt", "periodStart", "requestId")
  select r.id, r."tenantId", r."credentialRef", r.purpose, r."keyId", r."principalKind", r."principalId", r.action, r."errorCode",
         r.count, r."firstAt", r."lastAt", r."periodStart", r."requestId"
  from jsonb_to_recordset($1::jsonb) as r(id text, "tenantId" text, "credentialRef" text, purpose text, "keyId" text, "principalKind" text,
    "principalId" text, action text, "errorCode" text, count integer, "firstAt" timestamptz, "lastAt" timestamptz, "periodStart" timestamptz, "requestId" text)`;

async function insertRows(rows: PendingRow[], client?: Queryable) {
  if (!rows.length) return;
  if (client) {
    await client.query(INSERT_SQL, [JSON.stringify(rows)]);
    return;
  }
  const { executeAsSystem } = await import("@/lib/db/query");
  await executeAsSystem(INSERT_SQL, [JSON.stringify(rows)]);
}

async function raiseAlerts(rows: PendingRow[]) {
  const now = Date.now();
  for (const row of rows) {
    const key = [row.tenantId ?? "p", row.purpose, row.errorCode ?? ""].join("|");
    if ((alerted.get(key) ?? 0) > now - ALERT_WINDOW_MS) continue;
    alerted.set(key, now);
    try {
      if (row.tenantId) {
        const [{ withTransaction }, { enqueuePlatformAlert }] = await Promise.all([import("@/lib/db/transaction"), import("@/lib/server/platform-alert-outbox")]);
        const occurrenceId = randomUUID();
        await withTransaction({ id: "", tenantId: row.tenantId }, tx => enqueuePlatformAlert(row.tenantId!, {
          kind: "SECRET_DECRYPT_FAILED",
          title: "A stored credential could not be opened",
          message: `A stored ${row.purpose} credential in a workspace failed to decrypt (${row.errorCode}). Check the key ring, then ask the workspace to re-enter the credential if it stays unreadable.`,
          category: "SECURITY",
          source: { purpose: row.purpose, code: row.errorCode as "SECRET_DECRYPT_FAILED" | "SECRET_KEY_RETIRED", occurrenceId },
          data: { event: "SECRET_DECRYPT_FAILED", purpose: row.purpose, code: row.errorCode as "SECRET_DECRYPT_FAILED" | "SECRET_KEY_RETIRED", keyId: row.keyId },
        }, tx));
      } else {
        const { writePlatformAuditStandalone } = await import("@/lib/server/platform-audit");
        await writePlatformAuditStandalone({
          actor: { kind: "SYSTEM", job: "secret-access-monitor" }, action: "SECRET_DECRYPT_FAILED", outcome: "FAILED", channel: "JOB",
          target: { type: "SECRET_CREDENTIAL", id: row.credentialRef ?? null },
          metadata: { purpose: row.purpose, code: row.errorCode, keyId: row.keyId, count: row.count },
        });
      }
    } catch (error) {
      alerted.delete(key);
      console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "SECRET_ACCESS_ALERT_FAILED", purpose: row.purpose, error: error instanceof Error ? redactForLog(error.message).slice(0, 120) : "unknown" }));
    }
  }
}

/**
 * Writes everything buffered. Rows that fail to write are put back (bounded) for the next flush.
 * Returns the number of rows written.
 */
function takeFailureRows(final: boolean) {
  const minute = Math.floor(Date.now() / MINUTE_MS);
  const rows: PendingRow[] = [];
  for (const [key, entry] of failures) {
    const closed = final || entry.minute < minute;
    if (entry.row.count > 0 && (!entry.written || closed)) {
      rows.push({ ...entry.row, id: randomUUID() });
      entry.written = true;
      entry.row.count = 0;
    }
    if (closed) failures.delete(key);
  }
  return rows;
}

function putBackFailures(rows: PendingRow[]) {
  for (const row of rows) {
    const key = ["retry", row.tenantId ?? "", row.credentialRef ?? "", row.purpose, row.keyId ?? "", row.errorCode ?? ""].join("|");
    const existing = failures.get(key);
    if (existing) { existing.row.count += row.count; existing.row.lastAt = row.lastAt; }
    else if (failures.size < MAX_PENDING_FAILURES) failures.set(key, { row: { ...row }, minute: 0, written: false });
  }
}

/** `final` (shutdown) also writes the counts of minutes that haven't ended yet. */
export async function flushSecretAccess(options: { final?: boolean } = {}): Promise<number> {
  if (flushing) await flushing.catch(() => undefined);
  const useRows = [...uses.values()];
  uses.clear();
  const failureRows = takeFailureRows(options.final ?? false);
  if (dropped) {
    console.warn(JSON.stringify({ ts: new Date().toISOString(), level: "warn", msg: "SECRET_ACCESS_COUNTERS_DROPPED", dropped }));
    dropped = 0;
  }
  const rows = [...failureRows, ...useRows];
  if (!rows.length) return 0;
  const work = (async () => {
    try {
      await insertRows(rows);
    } catch (error) {
      // Put the rows back for the next flush, within the same bounds.
      for (const row of useRows) if (uses.size < MAX_USE_COUNTERS) uses.set(row.id, row);
      putBackFailures(failureRows);
      console.error(JSON.stringify({ ts: new Date().toISOString(), level: "error", msg: "SECRET_ACCESS_FLUSH_FAILED", rows: rows.length, error: error instanceof Error ? redactForLog(error.message).slice(0, 120) : "unknown" }));
      throw error;
    }
    await raiseAlerts(failureRows);
    return rows.length;
  })();
  flushing = work;
  try {
    return await work;
  } finally {
    if (flushing === work) flushing = null;
  }
}

/** Starts the 60-second flush (web and worker start-up). Idempotent. */
export function startSecretAccessFlusher(intervalMs = 60_000) {
  if (timer) return;
  timer = setInterval(() => { void flushSecretAccess().catch(() => undefined); }, intervalMs);
  timer.unref?.();
}

/** Stops the timer and writes what is left (shutdown). Never throws. */
export async function stopSecretAccessFlusher() {
  if (timer) clearInterval(timer);
  if (soon) clearTimeout(soon);
  timer = null;
  soon = null;
  await flushSecretAccess({ final: true }).catch(() => undefined);
}

// ---------------------------------------------------------------------------------------------
// Person-visible reveals and credential changes.
// ---------------------------------------------------------------------------------------------

export type SecretAuditActor = {
  id: string;
  tenantId: string | null;
  isPlatformAdmin?: boolean;
  apiKeyId?: string | null;
  isImpersonating?: boolean | null;
  impersonatedBy?: string | null;
};

export type SecretRevealReason = "create" | "rotate" | "reveal" | "hint";

export type SecretRevealInput = {
  /** The person shown the value. */
  actor: SecretAuditActor;
  purpose: SecretPurpose;
  /** The secret's workspace, or null for platform scope. */
  tenantId: string | null;
  /** The owning row (IntegrationSetting id, ApiKey id, ...): becomes credref:<location>:<rowId>. */
  rowId: string;
  /** The field shown, e.g. "webhookSecret". A name, never a value. */
  field?: string | null;
  reason: SecretRevealReason;
  /** Also write the tenant AuditLog REVEAL row (default true). Pass false when the caller writes its own. */
  auditLog?: boolean;
};

function assertPurpose(purpose: unknown) {
  if (!isRegisteredSecretPurpose(purpose)) throw new Error("SECRET_PURPOSE_UNREGISTERED");
}

/**
 * One REVEAL row in "SecretAccess" (and, by default, one tenant AuditLog REVEAL row) for a person
 * shown a stored secret in clear. Awaited and throwing: if the record can't be written the caller
 * must not show the value. Pass the caller's transaction `client` to make both rows part of it.
 */
export async function recordSecretReveal(input: SecretRevealInput, client?: Queryable): Promise<void> {
  assertPurpose(input.purpose);
  if (!input.actor?.id) throw new Error("SECRET_REVEAL_ACTOR_REQUIRED");
  const ref = credentialRef(input.purpose, input.rowId);
  if (!ref) throw new Error("SECRET_REVEAL_REF_INVALID");
  const at = new Date().toISOString();
  await insertRows([{
    id: randomUUID(), tenantId: input.tenantId, credentialRef: ref, purpose: input.purpose, keyId: null, principalKind: "user", principalId: input.actor.id,
    action: "REVEAL", errorCode: null, count: 1, firstAt: at, lastAt: at, periodStart: null, requestId: requestId(),
  }], client);
  if (input.auditLog === false || !input.tenantId) return;
  const { writeAuditRow } = await import("@/lib/server/audit-write");
  // writeAuditRow refuses an actor outside the workspace unless saved platform membership says so.
  await writeAuditRow({ ...input.actor, tenantId: input.tenantId }, {
    action: "REVEAL", entityType: "CREDENTIAL", entityId: ref,
    extraMetadata: { purpose: input.purpose, field: input.field ?? null, reason: input.reason },
  }, client);
}

export type CredentialChangeInput = {
  actor: SecretAuditActor;
  purpose: SecretPurpose;
  tenantId: string;
  rowId: string;
  /** Names of the fields that changed. Never values. */
  fields: string[];
  rotated?: boolean;
};

/**
 * One tenant AuditLog row (CREDENTIAL_CHANGED or CREDENTIAL_ROTATED) for a replaced secret: field
 * names only (§3.5). credentialVersion arrives with comm_connections (P2/P4); until then the row
 * is the change record. Pass the caller's transaction `client` when there is one.
 */
export async function recordCredentialChange(input: CredentialChangeInput, client?: Queryable): Promise<void> {
  assertPurpose(input.purpose);
  const ref = credentialRef(input.purpose, input.rowId);
  if (!ref || !input.fields.length) return;
  const { writeAuditRow } = await import("@/lib/server/audit-write");
  await writeAuditRow({ ...input.actor, tenantId: input.tenantId }, {
    action: input.rotated ? "CREDENTIAL_ROTATED" : "CREDENTIAL_CHANGED", entityType: "CREDENTIAL", entityId: ref,
    extraMetadata: { purpose: input.purpose, fields: input.fields.slice(0, 20).map(field => String(field).slice(0, 80)) },
  }, client);
}
