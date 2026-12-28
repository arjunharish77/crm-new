import { commTablesReadable } from "@/lib/server/comm-readable";
import { randomBytes, randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { z } from "zod";
import { getPool } from "@/lib/db/pool";
import type { Queryable } from "@/lib/db/query";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { DEFAULT_SERVER_TIME_ZONE, zonedWallClockParts } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { createUserNotification, type NotificationCategory } from "@/lib/server/notifications";
import { enqueuePlatformAlert } from "@/lib/server/platform-alert-outbox";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import {
  DEFAULT_REPUTATION_SETTINGS,
  advanceWarmup,
  applyHistoryEvent,
  autoTransition,
  decideSendingAllowance,
  effectiveDailyCap,
  evaluateScope,
  manualTransition,
  maxState,
  normalizeSendingState,
  notificationPlan,
  ratePercent,
  reasonCode,
  reputationModeFromSetting,
  validateReputationSettings,
  warmupAfterTransition,
  type AllowanceDecision,
  type DayFacts,
  type ManualAction,
  type ReputationMode,
  type ReputationScope,
  type ReputationSettings,
  type ReputationWindowRule,
  type ScopeEvaluation,
  type ScopeState,
  type SendingState,
  type Transition,
  type WindowCounts,
} from "@/lib/communication-reputation/rules";

// Communications P3 WP-3K (P3_PLAN §6.11; spec §11, §14, §16; D09, D14, T26; owner decisions P3-Q12,
// P3-Q13): reputation and sending safety, server side. Pure rules: src/lib/communication-reputation/
// rules.ts. Enforcement point: the WP-A gate (comm-gates.ts / communication-gates/registry.ts) reads the
// ENFORCED state at intent and at claim for every entry point; checkSendingAllowance below is the extra
// call WP-3F (campaign chunks) and WP-J (intent) make for the Q13 daily marketing cap.
//
// Shared-account warning: every tenant sends from ONE SES account. Nothing here isolates the account;
// it attributes, contains and pauses one tenant's traffic before it harms everybody.
//
// 1. evaluateCommunicationReputation (the job; registration entries in the WP-3K report §5):
//    a. ingest, incrementally and idempotently, the accepted tenant messages ("CommunicationOutbox"
//       COMM_SERVICE rows with acceptedAt) and their verified projected events (P1/P2 projection rows
//       matched to a tenant message: PROJECTED, or QUARANTINED STATUS_CONFLICT, whose recipient was
//       verified; simulator events never count) into "CommunicationReputationMessage". Cursor + a
//       10-minute overlap; every write is keyed by (tenant, message), so replays change nothing;
//    b. compute the 7-day and 24-hour cohort rates per workspace, sending domain and sender;
//    c. apply the thresholds: ENFORCE escalates the real state; OBSERVE (default) records what it would
//       do in observedState and the history, and alerts, without enforcing;
//    d. once per platform day, advance the Q13 warm-up from the completed days.
// 2. checkSendingAllowance (pure decision on the caller's transaction; never writes).
// 3. Super Admin: overview, detail, RESTORE / PAUSE / RESTRICT / WARMUP and the settings, each in
//    withPlatformAdminTransaction with a PlatformAuditLog row in the same transaction (Q12: only a
//    Super Admin restores, with a reason).
// Notifications (existing system): tenant admins through createUserNotification, Super Admins through
// the platform alert outbox (kind COMMUNICATION_REPUTATION).

export const REPUTATION_INGEST_OVERLAP_MS = 10 * 60 * 1000;
export const REPUTATION_BATCH_DEFAULT = 500;
export const REPUTATION_MESSAGE_RETENTION_DAYS = 30;
const MAX_BATCHES = 20;
const TENANT_CATEGORIES_SQL = `('TRANSACTIONAL', 'BUSINESS_COMMUNICATION', 'MARKETING')`;
// Advisory lock class for checkSendingAllowance({ lock: true }): "REPU".
export const ALLOWANCE_LOCK_CLASS = 0x52455055;
const SIMULATOR_RECIPIENT = String.raw`@simulator\.amazonses\.com\s*>?\s*$`;

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------
export const REPUTATION_ERROR_STATUS = {
  INVALID_INPUT: 400,
  CONFIRMATION_MISMATCH: 400,
  SETTINGS_INVALID: 400,
  FORBIDDEN: 403,
  TENANT_NOT_FOUND: 404,
  DOMAIN_NOT_FOUND: 404,
  STATE_CHANGED: 409,
  STATE_UNCHANGED: 409,
  INVALID_TRANSITION: 409,
  SETTINGS_CHANGED: 409,
} as const;
export type ReputationErrorCode = keyof typeof REPUTATION_ERROR_STATUS;

export class ReputationError extends Error {
  readonly status: number;
  constructor(readonly code: ReputationErrorCode, readonly detail?: string) {
    super(code);
    this.name = "ReputationError";
    this.status = REPUTATION_ERROR_STATUS[code];
  }
}

// ---------------------------------------------------------------------------------------------
// Settings and mode
// ---------------------------------------------------------------------------------------------
/** `COMM_REPUTATION_ENFORCE` (CRM env): `observe` (default) or `enforce`. */
export function reputationMode(): ReputationMode {
  return reputationModeFromSetting(process.env.COMM_REPUTATION_ENFORCE);
}

type SettingsRow = {
  bounceWarnPpm: number; bounceRestrictPpm: number; bouncePausePpm: number;
  complaintWarnPpm: number; complaintRestrictPpm: number; complaintPausePpm: number;
  window7dMinAccepted: number; window24hMinAccepted: number;
  warmupBaseCap: number; warmupHealthyDays: number; warmupAccountSharePpm: number; warmupMinAcceptedPerDay: number; warmupMaxStage: number;
  accountDailyQuota: number; version: number; updatedBy?: string | null; updatedAt?: Date | string | null;
};
const SETTINGS_COLUMNS = `"bounceWarnPpm", "bounceRestrictPpm", "bouncePausePpm", "complaintWarnPpm", "complaintRestrictPpm", "complaintPausePpm",
  "window7dMinAccepted", "window24hMinAccepted", "warmupBaseCap", "warmupHealthyDays", "warmupAccountSharePpm", "warmupMinAcceptedPerDay",
  "warmupMaxStage", "accountDailyQuota", version`;

export type LoadedSettings = ReputationSettings & { version: number };

export function settingsFromRow(row: SettingsRow | undefined | null): LoadedSettings {
  if (!row) return { ...DEFAULT_REPUTATION_SETTINGS, version: 0 };
  return {
    thresholds: {
      bounce: { warnPpm: Number(row.bounceWarnPpm), restrictPpm: Number(row.bounceRestrictPpm), pausePpm: Number(row.bouncePausePpm) },
      complaint: { warnPpm: Number(row.complaintWarnPpm), restrictPpm: Number(row.complaintRestrictPpm), pausePpm: Number(row.complaintPausePpm) },
    },
    windows: [
      { key: "7D", hours: 168, minAccepted: Number(row.window7dMinAccepted) },
      { key: "24H", hours: 24, minAccepted: Number(row.window24hMinAccepted) },
    ],
    warmup: {
      baseCap: Number(row.warmupBaseCap),
      healthyDaysToDouble: Number(row.warmupHealthyDays),
      accountSharePpm: Number(row.warmupAccountSharePpm),
      minAcceptedForHealthyDay: Number(row.warmupMinAcceptedPerDay),
      maxStage: Number(row.warmupMaxStage),
    },
    accountDailyQuota: Number(row.accountDailyQuota),
    version: Number(row.version),
  };
}

export async function loadReputationSettings(client: Queryable): Promise<LoadedSettings> {
  return settingsFromRow((await client.query<SettingsRow>(`select ${SETTINGS_COLUMNS} from "CommunicationReputationSettings" where id = 'singleton'`)).rows[0]);
}

// ---------------------------------------------------------------------------------------------
// Owner transactions (cross-workspace job; the app login keeps BYPASSRLS until phase F)
// ---------------------------------------------------------------------------------------------
async function ownerTransaction<T>(tenantId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true), set_config('lock_timeout', '5s', true)", [tenantId]);
      const result = await work(client);
      assertCommitted(await client.query("commit"));
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

async function readCursor(client: Queryable, name: string): Promise<Date | null> {
  const row = (await client.query<{ position: Date | null }>(`select position from "CommunicationReputationCursor" where name = $1`, [name])).rows[0];
  return row?.position ? new Date(row.position) : null;
}

async function writeCursor(client: Queryable, name: string, position: Date) {
  await client.query(
    `insert into "CommunicationReputationCursor" (name, position, "updatedAt") values ($1, $2, now())
     on conflict (name) do update set position = greatest("CommunicationReputationCursor".position, excluded.position), "updatedAt" = now()`,
    [name, position]);
}

function errorClass(error: unknown) {
  return error instanceof Error ? error.name.slice(0, 64) : typeof error;
}

function sqlState(error: unknown) {
  return typeof (error as { code?: unknown })?.code === "string" ? String((error as { code: string }).code).slice(0, 16) : null;
}

// ---------------------------------------------------------------------------------------------
// 1a. Ingest (incremental, idempotent)
// ---------------------------------------------------------------------------------------------
type AcceptedRow = { tenantId: string; id: string; domainId: string | null; senderId: string | null; category: string; acceptedAt: Date; updatedAt: Date; exactAt: string };

/** Accepted tenant messages since the cursor (minus the overlap). Returns the number of rows read. */
export async function ingestAcceptedMessages(options: { batchSize?: number } = {}): Promise<number> {
  const pool = getPool();
  const limit = Math.min(Math.max(options.batchSize ?? REPUTATION_BATCH_DEFAULT, 1), 5_000);
  const cursor = await readCursor(pool, "outbox_accepted");
  // From row to row as text: a Date drops the microseconds, and many rows changed at one moment would be read for ever.
  let keyAt: Date | string = cursor ? new Date(cursor.getTime() - REPUTATION_INGEST_OVERLAP_MS) : new Date(0);
  let keyId = "";
  let read = 0;
  let maxSeen: Date | null = null;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const rows: AcceptedRow[] = (await pool.query<AcceptedRow>(
      `select o."tenantId", o.id, o."sendingDomainId" as "domainId", o."senderIdentityId" as "senderId", o.category, o."acceptedAt", o."updatedAt", o."updatedAt"::text as "exactAt"
         from "CommunicationOutbox" o
        where o.dispatcher = 'COMM_SERVICE' and o."acceptedAt" is not null
          and (o."updatedAt", o.id) > ($1::timestamptz, $2::text)
          and o.category in ${TENANT_CATEGORIES_SQL}
          and o.recipient !~* $4
        order by o."updatedAt", o.id limit $3`,
      [keyAt, keyId, limit, SIMULATOR_RECIPIENT])).rows;
    if (!rows.length) break;
    await pool.query(
      `insert into "CommunicationReputationMessage" ("tenantId", "outboxId", "domainId", "senderId", category, "acceptedAt")
       select u.t, u.o, case when u.d ~ '^[A-Za-z0-9_-]{1,64}$' then u.d end, left(u.s, 64), u.c, u.a
         from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[]) as u(t, o, d, s, c, a)
       on conflict ("tenantId", "outboxId") do nothing`,
      [rows.map(r => r.tenantId), rows.map(r => r.id), rows.map(r => r.domainId), rows.map(r => r.senderId), rows.map(r => r.category), rows.map(r => r.acceptedAt)]);
    read += rows.length;
    const last = rows[rows.length - 1];
    keyAt = last.exactAt;
    keyId = last.id;
    maxSeen = new Date(last.updatedAt);
    if (rows.length < limit) break;
  }
  if (maxSeen) await writeCursor(pool, "outbox_accepted", maxSeen);
  return read;
}

type EventRow = {
  inboxId: string; updatedAt: Date; tenantId: string; outboxId: string; domainId: string | null; senderId: string | null; category: string;
  acceptedAt: Date; eventType: string; bounceType: string | null; occurredAt: Date;
};

/** Whether this login can read the service's provider event inbox (P1 grants the CRM reader role SELECT). */
async function inboxReadable(client: Queryable): Promise<boolean> {
  // Review I-4: the CASE-guarded probe (schema, USAGE, then to_regclass, then SELECT) never raises, so a
  // missing comm grant degrades reputation (rates on accepted volume only) instead of stopping it.
  return commTablesReadable(client, ["provider_event_inbox"]);
}

/**
 * Verified tenant events since the cursor: hard bounces (PERMANENT), complaints and rejects of the
 * message they were matched to. Returns null when the inbox is not readable by this login.
 */
export async function ingestProjectedEvents(options: { batchSize?: number } = {}): Promise<number | null> {
  const pool = getPool();
  if (!(await inboxReadable(pool))) return null;
  const limit = Math.min(Math.max(options.batchSize ?? REPUTATION_BATCH_DEFAULT, 1), 5_000);
  const cursor = await readCursor(pool, "projection_tenant");
  // From row to row as text: a Date drops the microseconds, and many rows changed at one moment would be read for ever.
  let keyAt: Date | string = cursor ? new Date(cursor.getTime() - REPUTATION_INGEST_OVERLAP_MS) : new Date(0);
  let keyId = "";
  let read = 0;
  let maxSeen: Date | null = null;
  for (let batch = 0; batch < MAX_BATCHES; batch += 1) {
    const page: Array<{ inboxId: string; updatedAt: Date; exactAt: string }> = (await pool.query<{ inboxId: string; updatedAt: Date; exactAt: string }>(
      `select p."inboxId", p."updatedAt", p."updatedAt"::text as "exactAt" from "CommunicationEventProjection" p
        where p."matchedScope" = 'TENANT' and (p."updatedAt", p."inboxId") > ($1::timestamptz, $2::text)
        order by p."updatedAt", p."inboxId" limit $3`,
      [keyAt, keyId, limit])).rows;
    if (!page.length) break;
    const rows = (await pool.query<EventRow>(
      `select p."inboxId", p."updatedAt", o."tenantId", o.id as "outboxId", o."sendingDomainId" as "domainId", o."senderIdentityId" as "senderId",
              o.category, coalesce(o."acceptedAt", i."occurredAt") as "acceptedAt", i."eventType", i."bounceType", i."occurredAt"
         from "CommunicationEventProjection" p
         join comm.provider_event_inbox i on i.id = p."inboxId"
         join "CommunicationOutbox" o on o.id = p."matchedId" and o.dispatcher = 'COMM_SERVICE'
        where p."inboxId" = any($1::text[]) and p."matchedScope" = 'TENANT'
          and (p.status = 'PROJECTED' or (p.status = 'QUARANTINED' and p."lastErrorCode" = 'STATUS_CONFLICT'))
          and not i."isSimulator" and o.category in ${TENANT_CATEGORIES_SQL}`,
      [page.map(r => r.inboxId)])).rows;
    if (rows.length) {
      // One row per message (two events for one message in a page must not hit ON CONFLICT twice).
      await pool.query(
        `insert into "CommunicationReputationMessage" ("tenantId", "outboxId", "domainId", "senderId", category, "acceptedAt", "hardBounceAt", "complaintAt", "rejectAt")
         select u.t, u.o, min(case when u.d ~ '^[A-Za-z0-9_-]{1,64}$' then u.d end), min(left(u.s, 64)), min(u.c), min(u.a),
                min(case when u.et = 'BOUNCE' and u.bt = 'PERMANENT' then u.oc end),
                min(case when u.et = 'COMPLAINT' then u.oc end),
                min(case when u.et = 'REJECT' then u.oc end)
           from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::timestamptz[], $7::text[], $8::text[], $9::timestamptz[])
                as u(t, o, d, s, c, a, et, bt, oc)
          group by u.t, u.o
         on conflict ("tenantId", "outboxId") do update set
           "hardBounceAt" = least("CommunicationReputationMessage"."hardBounceAt", excluded."hardBounceAt"),
           "complaintAt" = least("CommunicationReputationMessage"."complaintAt", excluded."complaintAt"),
           "rejectAt" = least("CommunicationReputationMessage"."rejectAt", excluded."rejectAt"),
           "updatedAt" = now()
         where (excluded."hardBounceAt" is not null and ("CommunicationReputationMessage"."hardBounceAt" is null or excluded."hardBounceAt" < "CommunicationReputationMessage"."hardBounceAt"))
            or (excluded."complaintAt" is not null and ("CommunicationReputationMessage"."complaintAt" is null or excluded."complaintAt" < "CommunicationReputationMessage"."complaintAt"))
            or (excluded."rejectAt" is not null and ("CommunicationReputationMessage"."rejectAt" is null or excluded."rejectAt" < "CommunicationReputationMessage"."rejectAt"))`,
        [rows.map(r => r.tenantId), rows.map(r => r.outboxId), rows.map(r => r.domainId), rows.map(r => r.senderId), rows.map(r => r.category),
          rows.map(r => r.acceptedAt), rows.map(r => r.eventType), rows.map(r => r.bounceType), rows.map(r => r.occurredAt)]);
    }
    read += rows.length;
    const last = page[page.length - 1];
    keyAt = last.exactAt;
    keyId = last.inboxId;
    maxSeen = new Date(last.updatedAt);
    if (page.length < limit) break;
  }
  if (maxSeen) await writeCursor(pool, "projection_tenant", maxSeen);
  return read;
}

// ---------------------------------------------------------------------------------------------
// 1b. Windows
// ---------------------------------------------------------------------------------------------
type CountsRow = { tenantId: string; scopeKey: string; evaluateFrom: Date | null; a7: number; b7: number; c7: number; r7: number; a24: number; b24: number; c24: number; r24: number };
type ScopeCounts = { evaluateFrom: Date | null; w7: WindowCounts; w24: WindowCounts };

function countsSql(scope: "TENANT" | "DOMAIN" | "SENDER") {
  const key = scope === "TENANT" ? `'TENANT'::text` : scope === "DOMAIN" ? `m."domainId"` : `m."senderId"`;
  const join = scope === "SENDER" ? "" : `left join "CommunicationSendingState" st on st."tenantId" = m."tenantId" and st.scope = '${scope}' and st."scopeKey" = ${key}`;
  const from = scope === "SENDER" ? "null::timestamptz" : `max(st."evaluateFrom")`;
  const evaluateFilter = scope === "SENDER" ? "" : `and (st."evaluateFrom" is null or m."acceptedAt" >= st."evaluateFrom")`;
  const notNull = scope === "TENANT" ? "" : `and ${key} is not null`;
  const groupBy = scope === "TENANT" ? `m."tenantId"` : `m."tenantId", ${key}`;
  return `select m."tenantId", ${key} as "scopeKey", ${from} as "evaluateFrom",
      count(*)::int as a7,
      count(*) filter (where m."hardBounceAt" is not null)::int as b7,
      count(*) filter (where m."complaintAt" is not null)::int as c7,
      count(*) filter (where m."rejectAt" is not null)::int as r7,
      count(*) filter (where m."acceptedAt" >= $2)::int as a24,
      count(*) filter (where m."acceptedAt" >= $2 and m."hardBounceAt" is not null)::int as b24,
      count(*) filter (where m."acceptedAt" >= $2 and m."complaintAt" is not null)::int as c24,
      count(*) filter (where m."acceptedAt" >= $2 and m."rejectAt" is not null)::int as r24
    from "CommunicationReputationMessage" m ${join}
   where m."acceptedAt" >= $1 ${evaluateFilter} ${notNull} and ($3::text is null or m."tenantId" = $3)
   group by ${groupBy}`;
}

function toScopeCounts(row: CountsRow): ScopeCounts {
  return {
    evaluateFrom: row.evaluateFrom ? new Date(row.evaluateFrom) : null,
    w7: { accepted: Number(row.a7), hardBounces: Number(row.b7), complaints: Number(row.c7), rejects: Number(row.r7) },
    w24: { accepted: Number(row.a24), hardBounces: Number(row.b24), complaints: Number(row.c24), rejects: Number(row.r24) },
  };
}

type TenantCounts = { tenant: ScopeCounts | null; domains: Map<string, ScopeCounts>; senders: Map<string, ScopeCounts> };

async function loadCounts(client: Queryable, now: Date, tenantId: string | null): Promise<Map<string, TenantCounts>> {
  const since7 = new Date(now.getTime() - 168 * 3_600_000);
  const since24 = new Date(now.getTime() - 24 * 3_600_000);
  const byTenant = new Map<string, TenantCounts>();
  const entry = (id: string) => {
    let value = byTenant.get(id);
    if (!value) byTenant.set(id, value = { tenant: null, domains: new Map(), senders: new Map() });
    return value;
  };
  for (const scope of ["TENANT", "DOMAIN", "SENDER"] as const) {
    const rows = (await client.query<CountsRow>(countsSql(scope), [since7, since24, tenantId])).rows;
    for (const row of rows) {
      const counts = toScopeCounts(row);
      if (scope === "TENANT") entry(row.tenantId).tenant = counts;
      else if (scope === "DOMAIN") entry(row.tenantId).domains.set(row.scopeKey, counts);
      else entry(row.tenantId).senders.set(row.scopeKey, counts);
    }
  }
  return byTenant;
}

const EMPTY_COUNTS: WindowCounts = { accepted: 0, hardBounces: 0, complaints: 0, rejects: 0 };

function evaluate(counts: ScopeCounts | null | undefined, settings: ReputationSettings): ScopeEvaluation {
  const rule = (key: "7D" | "24H") => settings.windows.find(w => w.key === key) as ReputationWindowRule;
  return evaluateScope([
    { rule: rule("7D"), counts: counts?.w7 ?? EMPTY_COUNTS },
    { rule: rule("24H"), counts: counts?.w24 ?? EMPTY_COUNTS },
  ], settings.thresholds);
}

async function upsertWindows(tx: Queryable, tenantId: string, scope: "TENANT" | "DOMAIN" | "SENDER", scopeKey: string, evaluation: ScopeEvaluation, evaluateFrom: Date | null, now: Date) {
  for (const window of evaluation.windows) {
    const hours = window.window === "7D" ? 168 : 24;
    const start = new Date(now.getTime() - hours * 3_600_000);
    const since = evaluateFrom && evaluateFrom > start ? evaluateFrom : start;
    await tx.query(
      `insert into "CommunicationReputationWindow" ("tenantId", scope, "scopeKey", "window", since, accepted, "hardBounces", complaints, rejects, sufficient, level, "computedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       on conflict ("tenantId", scope, "scopeKey", "window") do update set since = excluded.since, accepted = excluded.accepted,
         "hardBounces" = excluded."hardBounces", complaints = excluded.complaints, rejects = excluded.rejects,
         sufficient = excluded.sufficient, level = excluded.level, "computedAt" = excluded."computedAt"`,
      [tenantId, scope, scopeKey.slice(0, 64), window.window, since, window.counts.accepted, window.counts.hardBounces, window.counts.complaints,
        window.counts.rejects, window.sufficient, window.level, now]);
  }
}

// ---------------------------------------------------------------------------------------------
// State rows and history
// ---------------------------------------------------------------------------------------------
type StateRow = {
  tenantId: string; scope: ReputationScope; scopeKey: string; state: string; observedState: string; reasonCodes: string[];
  stateChangedAt: Date | null; stateChangedBy: string | null; evaluateFrom: Date | null; warmupStage: number; warmupStreak: number;
  warmupLastDay: string | null; capOverride: number | null; lastEvaluatedAt: Date | null; version: number; createdAt: Date; updatedAt: Date;
};
const STATE_COLUMNS = `"tenantId", scope, "scopeKey", state, "observedState", "reasonCodes", "stateChangedAt", "stateChangedBy", "evaluateFrom",
  "warmupStage", "warmupStreak", to_char("warmupLastDay", 'YYYY-MM-DD') as "warmupLastDay", "capOverride", "lastEvaluatedAt", version, "createdAt", "updatedAt"`;

async function lockStateRow(tx: Queryable, tenantId: string, scope: ReputationScope, scopeKey: string): Promise<StateRow> {
  await tx.query(`insert into "CommunicationSendingState" ("tenantId", scope, "scopeKey") values ($1, $2, $3) on conflict do nothing`, [tenantId, scope, scopeKey]);
  return (await tx.query<StateRow>(`select ${STATE_COLUMNS} from "CommunicationSendingState" where "tenantId" = $1 and scope = $2 and "scopeKey" = $3 for update`, [tenantId, scope, scopeKey])).rows[0];
}

function eventId() {
  return randomBytes(16).toString("hex");
}

type EventInput = {
  tenantId: string; scope: ReputationScope; scopeKey: string; kind: string; fromState: SendingState | null; toState: SendingState | null;
  enforced: boolean; mode: "OBSERVE" | "ENFORCE" | "MANUAL"; reasonCodes?: string[]; metrics?: Record<string, unknown>;
  actorUserId?: string | null; note?: string | null; warmupStage?: number | null; capOverride?: number | null;
};

async function insertEvent(tx: Queryable, input: EventInput) {
  await tx.query(
    `insert into "CommunicationSendingStateEvent" (id, "tenantId", scope, "scopeKey", kind, "fromState", "toState", enforced, mode, "reasonCodes", metrics,
       "actorType", "actorUserId", note, "warmupStage", "capOverride")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14, $15, $16)`,
    [eventId(), input.tenantId, input.scope, input.scopeKey, input.kind, input.fromState, input.toState, input.enforced, input.mode,
      (input.reasonCodes ?? []).slice(0, 8), JSON.stringify(input.metrics ?? {}), input.mode === "MANUAL" ? "PLATFORM_ADMIN" : "SYSTEM",
      input.actorUserId ?? null, input.note ?? null, input.warmupStage ?? null, input.capOverride ?? null]);
}

function metricsOf(evaluation: ScopeEvaluation) {
  return Object.fromEntries(evaluation.windows.map(w => [w.window, { ...w.counts, sufficient: w.sufficient, level: w.level }]));
}

// ---------------------------------------------------------------------------------------------
// Notifications
// ---------------------------------------------------------------------------------------------
type NotificationText = { title: string; message: string; category: NotificationCategory };

/** Tenant-facing text (plain, no internal reason or Super Admin note). Pure. */
export function tenantNotificationText(scope: ReputationScope, transition: Transition): NotificationText {
  const where = scope === "DOMAIN" ? "one of your sending domains" : "your workspace";
  if (transition.to === "NORMAL") {
    return { title: "Email sending restored", message: `Email sending from ${where} is back to normal.`, category: "MARKETING" };
  }
  if (!transition.enforced || transition.to === "WARNED") {
    return {
      title: "Email bounce or complaint rate is high",
      message: `The bounce or complaint rate for email from ${where} is above the warning level. Check that your recipient lists are current and that people agreed to hear from you. If it keeps rising, marketing email will be paused.`,
      category: "MARKETING",
    };
  }
  if (transition.to === "RESTRICTED") {
    return {
      title: "Marketing email is paused",
      message: `Marketing email from ${where} is paused because of a high bounce or complaint rate. Transactional email still goes out. A platform administrator must review and restore sending.`,
      category: "SECURITY",
    };
  }
  return {
    title: "All email is paused",
    message: `All email from ${where} is paused because of a very high bounce or complaint rate. A platform administrator must review and restore sending.`,
    category: "SECURITY",
  };
}

/** Super Admin text. Pure. */
export function platformNotificationText(scope: ReputationScope, transition: Transition): { title: string; message: string } {
  const subject = scope === "DOMAIN" ? "A sending domain" : "A workspace";
  const observed = transition.enforced ? "" : " (observe-only: not enforced)";
  const verb: Record<Transition["kind"], string> = {
    AUTO_ESCALATED: `moved to ${transition.to}`,
    AUTO_CLEARED: "returned to NORMAL",
    OBSERVED_WOULD_ESCALATE: `would move to ${transition.to}`,
    OBSERVED_WOULD_CLEAR: "would return to NORMAL",
    MANUAL_PAUSED: "was paused by a platform admin",
    MANUAL_RESTRICTED: "was restricted by a platform admin",
    RESTORED: "was restored by a platform admin",
  };
  return {
    title: `Email reputation: ${subject.toLowerCase()} ${verb[transition.kind]}${observed}`.slice(0, 160),
    message: `${subject} ${verb[transition.kind]} (from ${transition.from})${observed}. Open Platform admin > Email reputation for rates and actions.`,
  };
}

async function notifyTransition(tx: Queryable, tenantId: string, scope: ReputationScope, scopeKey: string, transition: Transition, reasonCodes: string[]) {
  const plan = notificationPlan(transition);
  const domainId = scope === "DOMAIN" ? scopeKey : null;
  if (plan.tenantAdmins) {
    const text = tenantNotificationText(scope, transition);
    const admins = (await tx.query<{ id: string }>(
      `select u.id from "User" u join "Role" r on r.id = u."roleId"
        where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}
        order by u.id limit 50`, [tenantId])).rows;
    for (const admin of admins) {
      await createUserNotification({ tenantId, userId: admin.id, title: text.title, message: text.message, category: text.category,
        data: { event: "COMMUNICATION_REPUTATION", scope, domainId, toState: transition.to, enforced: transition.enforced } }, tx);
    }
  }
  if (plan.superAdmins) {
    const text = platformNotificationText(scope, transition);
    await enqueuePlatformAlert(tenantId, {
      kind: "COMMUNICATION_REPUTATION", title: text.title, message: text.message, category: "MARKETING",
      source: { scope, event: transition.kind, occurrenceId: randomUUID() },
      data: { event: transition.kind, scope, domainId, fromState: transition.from, toState: transition.to, enforced: transition.enforced, reasonCodes: reasonCodes.slice(0, 8) },
    }, tx);
  }
}

// ---------------------------------------------------------------------------------------------
// 1c. Evaluate one workspace
// ---------------------------------------------------------------------------------------------
export type TenantEvaluationResult = { tenantId: string; transitions: Array<{ scope: ReputationScope; scopeKey: string } & Transition> };

async function evaluateTenant(tenantId: string, counts: TenantCounts | undefined, settings: ReputationSettings, mode: ReputationMode, now: Date): Promise<TenantEvaluationResult> {
  return ownerTransaction(tenantId, async tx => {
    const exists = (await tx.query(`select 1 from "Tenant" where id = $1`, [tenantId])).rowCount === 1;
    if (!exists) return { tenantId, transitions: [] };
    const existingDomains = (await tx.query<{ scopeKey: string }>(
      `select "scopeKey" from "CommunicationSendingState" where "tenantId" = $1 and scope = 'DOMAIN'`, [tenantId])).rows.map(r => r.scopeKey);
    const scopes: Array<{ scope: ReputationScope; scopeKey: string; counts: ScopeCounts | null }> = [
      { scope: "TENANT", scopeKey: "TENANT", counts: counts?.tenant ?? null },
      ...[...new Set([...(counts?.domains.keys() ?? []), ...existingDomains])].sort().map(key => ({ scope: "DOMAIN" as const, scopeKey: key, counts: counts?.domains.get(key) ?? null })),
    ];
    const transitions: TenantEvaluationResult["transitions"] = [];
    for (const item of scopes) {
      const row = await lockStateRow(tx, tenantId, item.scope, item.scopeKey);
      const evaluation = evaluate(item.counts, settings);
      const current: ScopeState = { state: normalizeSendingState(row.state), observedState: normalizeSendingState(row.observedState) };
      const { next, transition } = autoTransition(current, evaluation.level, mode);
      const warm = transition ? warmupAfterTransition({ stage: Number(row.warmupStage), streak: Number(row.warmupStreak) }, transition) : { stage: Number(row.warmupStage), streak: Number(row.warmupStreak) };
      const codes = evaluation.reasons.map(reasonCode).slice(0, 8);
      const changed = next.state !== current.state || next.observedState !== normalizeSendingState(row.observedState) || warm.stage !== Number(row.warmupStage);
      await tx.query(
        `update "CommunicationSendingState" set state = $4, "observedState" = $5, "reasonCodes" = $6, "lastEvaluatedAt" = $7,
           "warmupStage" = $8, "warmupStreak" = $9,
           "stateChangedAt" = case when $10::boolean then $7 else "stateChangedAt" end,
           "stateChangedBy" = case when $10::boolean then 'SYSTEM' else "stateChangedBy" end,
           version = version + case when $11::boolean then 1 else 0 end, "updatedAt" = now()
         where "tenantId" = $1 and scope = $2 and "scopeKey" = $3`,
        [tenantId, item.scope, item.scopeKey, next.state, next.observedState, codes, now, warm.stage, warm.streak, transition !== null, changed]);
      await upsertWindows(tx, tenantId, item.scope, item.scopeKey, evaluation, item.counts?.evaluateFrom ?? row.evaluateFrom ?? null, now);
      if (transition) {
        await insertEvent(tx, { tenantId, scope: item.scope, scopeKey: item.scopeKey, kind: transition.kind, fromState: transition.from, toState: transition.to,
          enforced: transition.enforced, mode, reasonCodes: codes, metrics: metricsOf(evaluation), warmupStage: warm.stage });
        await notifyTransition(tx, tenantId, item.scope, item.scopeKey, transition, codes);
        transitions.push({ scope: item.scope, scopeKey: item.scopeKey, ...transition });
        logEvent(transition.enforced ? "warn" : "info", "comm_reputation_transition", { tenantId, scope: item.scope, kind: transition.kind, from: transition.from, to: transition.to, reasons: codes });
      }
    }
    for (const [senderId, senderCounts] of counts?.senders ?? []) {
      await upsertWindows(tx, tenantId, "SENDER", senderId, evaluate(senderCounts, settings), null, now);
    }
    await tx.query(`delete from "CommunicationReputationWindow" where "tenantId" = $1 and "computedAt" < $2`, [tenantId, now]);
    return { tenantId, transitions };
  });
}

// ---------------------------------------------------------------------------------------------
// 1d. Warm-up (once per platform day per scope; idempotent through "warmupLastDay")
// ---------------------------------------------------------------------------------------------
export function platformDayKey(date: Date): string {
  const { year, month, day } = zonedWallClockParts(date, DEFAULT_SERVER_TIME_ZONE);
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function addDays(day: string, delta: number): string {
  const value = new Date(`${day}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + delta);
  return value.toISOString().slice(0, 10);
}

/** Worst state (real or observed) per day from the scope's history. Pure. */
export function worstStatePerDay(days: readonly string[], history: ReadonlyArray<{ kind: string; toState: SendingState | null; enforced: boolean; day: string }>): Map<string, SendingState> {
  let current: ScopeState = { state: "NORMAL", observedState: "NORMAL" };
  const result = new Map<string, SendingState>();
  const sorted = [...history].sort((a, b) => a.day.localeCompare(b.day));
  let index = 0;
  for (const day of [...days].sort()) {
    while (index < sorted.length && sorted[index].day < day) current = applyHistoryEvent(current, sorted[index++]);
    let worst = maxState(current.state, current.observedState);
    while (index < sorted.length && sorted[index].day === day) {
      current = applyHistoryEvent(current, sorted[index++]);
      worst = maxState(worst, current.state, current.observedState, sorted[index - 1].toState ?? "NORMAL");
    }
    result.set(day, worst);
  }
  return result;
}

async function advanceWarmupForRow(row: { tenantId: string; scope: ReputationScope; scopeKey: string }, settings: ReputationSettings, mode: ReputationMode, now: Date): Promise<number> {
  const today = platformDayKey(now);
  const yesterday = addDays(today, -1);
  return ownerTransaction(row.tenantId, async tx => {
    const state = (await tx.query<StateRow>(`select ${STATE_COLUMNS} from "CommunicationSendingState" where "tenantId" = $1 and scope = $2 and "scopeKey" = $3 for update`, [row.tenantId, row.scope, row.scopeKey])).rows[0];
    if (!state) return 0;
    const created = platformDayKey(new Date(state.createdAt));
    let first = state.warmupLastDay ? addDays(state.warmupLastDay, 1) : created;
    if (first < addDays(today, -7)) first = addDays(today, -7);
    if (first > yesterday) return 0;
    const days: string[] = [];
    for (let day = first; day <= yesterday; day = addDays(day, 1)) days.push(day);
    const zone = DEFAULT_SERVER_TIME_ZONE;
    const volume = (await tx.query<{ day: string; n: number }>(
      `select to_char((m."acceptedAt" at time zone $4::text)::date, 'YYYY-MM-DD') as day, count(*)::int as n
         from "CommunicationReputationMessage" m
        where m."tenantId" = $1 and m.category = 'MARKETING' and ($5::text is null or m."domainId" = $5)
          and m."acceptedAt" >= ($2::date)::timestamp at time zone $4::text and m."acceptedAt" < ($3::date)::timestamp at time zone $4::text
        group by 1`,
      [row.tenantId, first, today, zone, row.scope === "DOMAIN" ? row.scopeKey : null])).rows;
    const history = (await tx.query<{ kind: string; toState: string | null; enforced: boolean; day: string }>(
      `select kind, "toState", enforced, to_char(("createdAt" at time zone $4::text)::date, 'YYYY-MM-DD') as day
         from "CommunicationSendingStateEvent" where "tenantId" = $1 and scope = $2 and "scopeKey" = $3 and "toState" is not null
        order by "createdAt" limit 2000`,
      [row.tenantId, row.scope, row.scopeKey, zone])).rows.map(h => ({ ...h, toState: h.toState ? normalizeSendingState(h.toState) : null }));
    const worst = worstStatePerDay(days, history);
    const accepted = new Map(volume.map(v => [v.day, Number(v.n)]));
    const facts: DayFacts[] = days.map(day => ({ day, acceptedMarketing: accepted.get(day) ?? 0, worstState: worst.get(day) ?? "NORMAL" }));
    const result = advanceWarmup({ stage: Number(state.warmupStage), streak: Number(state.warmupStreak), lastDay: state.warmupLastDay }, facts, settings);
    await tx.query(
      `update "CommunicationSendingState" set "warmupStage" = $4, "warmupStreak" = $5, "warmupLastDay" = $6::date,
         version = version + case when $7::boolean then 1 else 0 end, "updatedAt" = now()
       where "tenantId" = $1 and scope = $2 and "scopeKey" = $3`,
      [row.tenantId, row.scope, row.scopeKey, result.stage, result.streak, result.lastDay, result.doubled > 0]);
    if (result.doubled > 0) {
      const cap = effectiveDailyCap({ stage: result.stage, capOverride: state.capOverride === null ? null : Number(state.capOverride) }, settings);
      await insertEvent(tx, { tenantId: row.tenantId, scope: row.scope, scopeKey: row.scopeKey, kind: "WARMUP_ADVANCED", fromState: null, toState: null,
        enforced: true, mode, warmupStage: result.stage, metrics: { previousStage: Number(state.warmupStage), dailyCap: cap.cap, capSource: cap.source, days: facts.length } });
    }
    return result.doubled;
  });
}

// ---------------------------------------------------------------------------------------------
// The job
// ---------------------------------------------------------------------------------------------
export type ReputationRunSummary = {
  mode: ReputationMode;
  acceptedRead: number;
  eventsRead: number | null;
  tenantsEvaluated: number;
  transitions: number;
  warmupDoublings: number;
  failures: number;
  purged: number;
};

/**
 * Registered as `communications.evaluateReputation` (entries in the WP-3K report §5; not registered by
 * WP-3K itself). Safe to run concurrently with itself: the cohort writes are idempotent and every state
 * change happens under the row lock; a second runner repeats work, never effects.
 */
export async function evaluateCommunicationReputation(options: { now?: Date; mode?: ReputationMode; batchSize?: number; tenantId?: string } = {}): Promise<ReputationRunSummary> {
  const now = options.now ?? new Date();
  const mode = options.mode ?? reputationMode();
  const pool = getPool();
  const acceptedRead = await ingestAcceptedMessages({ batchSize: options.batchSize });
  const eventsRead = await ingestProjectedEvents({ batchSize: options.batchSize });
  if (eventsRead === null) logEvent("warn", "comm_reputation_inbox_unreadable", { note: "provider events not readable by this login; rates use accepted volume only" });
  const settings = await loadReputationSettings(pool);
  const counts = await loadCounts(pool, now, options.tenantId ?? null);
  const stateTenants = (await pool.query<{ tenantId: string }>(
    `select distinct "tenantId" from "CommunicationSendingState" where ($1::text is null or "tenantId" = $1)
     union select distinct "tenantId" from "CommunicationReputationWindow" where ($1::text is null or "tenantId" = $1)`, [options.tenantId ?? null])).rows.map(r => r.tenantId);
  const tenants = [...new Set([...counts.keys(), ...stateTenants])].sort();
  let transitions = 0;
  let failures = 0;
  for (const tenantId of tenants) {
    try {
      transitions += (await evaluateTenant(tenantId, counts.get(tenantId), settings, mode, now)).transitions.length;
    } catch (error) {
      failures += 1;
      logEvent("error", "comm_reputation_tenant_failed", { tenantId, errorClass: errorClass(error), ...(sqlState(error) ? { sqlState: sqlState(error) } : {}) });
    }
  }
  let warmupDoublings = 0;
  const today = platformDayKey(now);
  const due = (await pool.query<{ tenantId: string; scope: ReputationScope; scopeKey: string }>(
    `select "tenantId", scope, "scopeKey" from "CommunicationSendingState"
      where ("warmupLastDay" is null or "warmupLastDay" < ($1::date - 1)) and ($2::text is null or "tenantId" = $2)
      order by "tenantId", scope, "scopeKey" limit 2000`, [today, options.tenantId ?? null])).rows;
  for (const row of due) {
    try {
      warmupDoublings += await advanceWarmupForRow(row, settings, mode, now);
    } catch (error) {
      failures += 1;
      logEvent("error", "comm_reputation_warmup_failed", { tenantId: row.tenantId, scope: row.scope, errorClass: errorClass(error), ...(sqlState(error) ? { sqlState: sqlState(error) } : {}) });
    }
  }
  const purged = (await pool.query(
    `delete from "CommunicationReputationMessage" where "acceptedAt" < $1`, [new Date(now.getTime() - REPUTATION_MESSAGE_RETENTION_DAYS * 86_400_000)])).rowCount ?? 0;
  return { mode, acceptedRead, eventsRead, tenantsEvaluated: tenants.length, transitions, warmupDoublings, failures, purged };
}

// ---------------------------------------------------------------------------------------------
// 2. checkSendingAllowance (the WP-3F / WP-J call)
// ---------------------------------------------------------------------------------------------
export type SendingAllowanceInput = {
  tenantId: string;
  /** TRANSACTIONAL | BUSINESS_COMMUNICATION | MARKETING. */
  category: string;
  /** Recipients the caller is about to write as intents (1 per outbox row). */
  count: number;
  /** "CommunicationDomain".id of the sender's verified domain, when known. */
  domainId?: string | null;
  /**
   * true: take the workspace's allowance lock (transaction-scoped) first, so concurrent chunks of one
   * workspace check and write their intents one after another. Only inside the caller's transaction.
   */
  lock?: boolean;
};

type AllowanceRow = SettingsRow & {
  tenantRow: { state: string; warmupStage: number; capOverride: number | null } | null;
  domainRow: { state: string; warmupStage: number; capOverride: number | null } | null;
  domainStates: string[] | null;
  tenantUsed: number;
  domainUsed: number;
};

// Intents that count against the rolling 24-hour marketing cap: queued, in flight, sent or accepted.
const COUNTED = `(o.status in ('QUEUED', 'SENDING', 'SENT', 'UNKNOWN_ACCEPTANCE') or o."acceptedAt" is not null)`;

/**
 * Pure decision on the caller's connection (restricted runtime or owner; never writes): enforced
 * workspace and domain state, then the Q13 daily marketing cap (rolling 24 hours, database clock).
 * Refusals are returned with a stable code, never thrown; invalid input returns INVALID_REQUEST.
 */
export async function checkSendingAllowance(client: Queryable, input: SendingAllowanceInput): Promise<AllowanceDecision> {
  if (!input?.tenantId || typeof input.tenantId !== "string" || input.tenantId.length > 200) {
    return { ok: false, code: "INVALID_REQUEST", state: "NORMAL", remaining: null, dailyCap: null, until: null };
  }
  const domainId = typeof input.domainId === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(input.domainId) ? input.domainId : null;
  if (input.domainId && !domainId) return { ok: false, code: "INVALID_REQUEST", state: "NORMAL", remaining: null, dailyCap: null, until: null };
  if (input.lock) await client.query("select pg_advisory_xact_lock($1::int, hashtext($2::text))", [ALLOWANCE_LOCK_CLASS, input.tenantId]);
  const row = (await client.query<AllowanceRow>(
    `select ${SETTINGS_COLUMNS.split(",").map(c => `s.${c.trim()}`).join(", ")},
       (select jsonb_build_object('state', r.state, 'warmupStage', r."warmupStage", 'capOverride', r."capOverride") from "CommunicationSendingState" r
         where r."tenantId" = $1 and r.scope = 'TENANT' and r."scopeKey" = 'TENANT') as "tenantRow",
       (select jsonb_build_object('state', r.state, 'warmupStage', r."warmupStage", 'capOverride', r."capOverride") from "CommunicationSendingState" r
         where $2::text is not null and r."tenantId" = $1 and r.scope = 'DOMAIN' and r."scopeKey" = $2) as "domainRow",
       (select array_agg(r.state) from "CommunicationSendingState" r where r."tenantId" = $1 and r.scope = 'DOMAIN' and r.state <> 'NORMAL') as "domainStates",
       (select count(*)::int from "CommunicationOutbox" o where o."tenantId" = $1 and o.dispatcher = 'COMM_SERVICE' and o.category = 'MARKETING'
          and o."createdAt" > now() - interval '24 hours' and ${COUNTED}) as "tenantUsed",
       (select count(*)::int from "CommunicationOutbox" o where $2::text is not null and o."tenantId" = $1 and o.dispatcher = 'COMM_SERVICE' and o.category = 'MARKETING'
          and o."sendingDomainId" = $2 and o."createdAt" > now() - interval '24 hours' and ${COUNTED}) as "domainUsed"
     from (select 1) one left join "CommunicationReputationSettings" s on s.id = 'singleton'`,
    [input.tenantId, domainId])).rows[0];
  const settings = row && row.version != null ? settingsFromRow(row) : { ...DEFAULT_REPUTATION_SETTINGS, version: 0 };
  const capFor = (scopeRow: AllowanceRow["tenantRow"]) => effectiveDailyCap({
    stage: Number(scopeRow?.warmupStage ?? 0),
    capOverride: scopeRow?.capOverride === null || scopeRow?.capOverride === undefined ? null : Number(scopeRow.capOverride),
  }, settings).cap;
  return decideSendingAllowance({
    tenant: { state: normalizeSendingState(row?.tenantRow?.state ?? null), dailyCap: capFor(row?.tenantRow ?? null), usedLast24h: Number(row?.tenantUsed ?? 0) },
    domain: domainId ? { state: normalizeSendingState(row?.domainRow?.state ?? null), dailyCap: capFor(row?.domainRow ?? null), usedLast24h: Number(row?.domainUsed ?? 0) } : null,
    strictestDomainState: maxState(...(row?.domainStates ?? []).map(normalizeSendingState)),
  }, { category: input.category, count: input.count, domainNamed: domainId !== null });
}

// ---------------------------------------------------------------------------------------------
// 3. Super Admin
// ---------------------------------------------------------------------------------------------
const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);

export type AccountStatus = {
  readable: boolean;
  accepted24h: number | null;
  tenantAccepted24h: number | null;
  platformAccepted24h: number | null;
  accountPausedErrors1h: number | null;
  lastAccountPausedAt: string | null;
  /** Amazon refused a send because the account is paused, and has accepted none since (last 24 hours). */
  accountPaused: boolean;
  configuredDailyQuota: number;
  usagePercent: number | null;
  serviceHeartbeats: Array<{ worker: string; seenAt: string | null }>;
};

/** Read-only, from what P1 already exposes to the CRM (attempt results, heartbeats). Never calls AWS. */
export async function getAccountSendingStatus(client: Queryable, settings: ReputationSettings): Promise<AccountStatus> {
  // CASE guards each step: SQL does not promise short-circuit AND, and has_table_privilege on a
  // table in a schema the login can't use raises instead of returning false (WP-M finding; shared
  // helper since review I-4).
  const readable = await commTablesReadable(client, ["attempt_result", "attempt", "service_heartbeat"]);
  if (!readable) {
    return { readable, accepted24h: null, tenantAccepted24h: null, platformAccepted24h: null, accountPausedErrors1h: null, lastAccountPausedAt: null, accountPaused: false,
      configuredDailyQuota: settings.accountDailyQuota, usagePercent: null, serviceHeartbeats: [] };
  }
  const row = (await client.query<{ accepted: number; tenantAccepted: number; platformAccepted: number; paused: number; lastPaused: Date | null; lastAccepted?: Date | null }>(
    `select count(*) filter (where ar.outcome = 'ACCEPTED')::int as accepted,
            count(*) filter (where ar.outcome = 'ACCEPTED' and a.scope = 'TENANT')::int as "tenantAccepted",
            count(*) filter (where ar.outcome = 'ACCEPTED' and a.scope = 'PLATFORM')::int as "platformAccepted",
            count(*) filter (where ar."errorCode" in ('SES_ACCOUNT_SUSPENDED', 'SES_SENDING_PAUSED') and ar."finishedAt" >= now() - interval '1 hour')::int as paused,
            max(ar."finishedAt") filter (where ar.outcome = 'ACCEPTED') as "lastAccepted",
            max(ar."finishedAt") filter (where ar."errorCode" in ('SES_ACCOUNT_SUSPENDED', 'SES_SENDING_PAUSED')) as "lastPaused"
       from comm.attempt_result ar join comm.attempt a on a.id = ar."attemptId"
      where ar."finishedAt" >= now() - interval '24 hours'`)).rows[0];
  const beats = (await client.query<{ worker: string; seenAt: Date | null }>(`select worker, "seenAt" from comm.service_heartbeat order by worker limit 20`)).rows;
  const accepted = Number(row?.accepted ?? 0);
  return {
    readable,
    accepted24h: accepted,
    tenantAccepted24h: Number(row?.tenantAccepted ?? 0),
    platformAccepted24h: Number(row?.platformAccepted ?? 0),
    accountPausedErrors1h: Number(row?.paused ?? 0),
    lastAccountPausedAt: iso(row?.lastPaused ?? null),
    accountPaused: !!row?.lastPaused && (!row.lastAccepted || new Date(row.lastPaused) > new Date(row.lastAccepted)),
    configuredDailyQuota: settings.accountDailyQuota,
    usagePercent: ratePercent(accepted, settings.accountDailyQuota),
    serviceHeartbeats: beats.map(b => ({ worker: b.worker, seenAt: iso(b.seenAt) })),
  };
}

type WindowRow = { tenantId: string; scope: string; scopeKey: string; window: string; since: Date; accepted: number; hardBounces: number; complaints: number; rejects: number; sufficient: boolean; level: string; computedAt: Date };

function windowView(row: WindowRow) {
  return {
    scope: row.scope, scopeKey: row.scopeKey, window: row.window, since: iso(row.since), accepted: Number(row.accepted),
    hardBounces: Number(row.hardBounces), complaints: Number(row.complaints), rejects: Number(row.rejects),
    bounceRatePercent: ratePercent(Number(row.hardBounces), Number(row.accepted)),
    complaintRatePercent: ratePercent(Number(row.complaints), Number(row.accepted)),
    rejectRatePercent: ratePercent(Number(row.rejects), Number(row.accepted)),
    sufficient: row.sufficient, level: row.level, computedAt: iso(row.computedAt),
  };
}

function stateView(row: StateRow, settings: ReputationSettings, usedLast24h: number) {
  const cap = effectiveDailyCap({ stage: Number(row.warmupStage), capOverride: row.capOverride === null ? null : Number(row.capOverride) }, settings);
  return {
    scope: row.scope, scopeKey: row.scopeKey, state: normalizeSendingState(row.state), observedState: normalizeSendingState(row.observedState),
    reasonCodes: row.reasonCodes ?? [], stateChangedAt: iso(row.stateChangedAt), evaluateFrom: iso(row.evaluateFrom), lastEvaluatedAt: iso(row.lastEvaluatedAt),
    warmup: { stage: Number(row.warmupStage), streak: Number(row.warmupStreak), lastDay: row.warmupLastDay, capOverride: row.capOverride === null ? null : Number(row.capOverride),
      dailyCap: cap.cap, warmupCap: cap.warmupCap, shareCap: cap.shareCap, capSource: cap.source, usedLast24h },
    version: Number(row.version),
  };
}

type EventRowView = { id: string; tenantId: string; tenantName?: string | null; scope: string; scopeKey: string; kind: string; fromState: string | null; toState: string | null;
  enforced: boolean; mode: string; reasonCodes: string[]; metrics: Record<string, unknown>; actorType: string; actorEmail: string | null; note: string | null; warmupStage: number | null; capOverride: number | null; createdAt: Date };

function eventView(row: EventRowView) {
  return {
    id: row.id, tenantId: row.tenantId, tenantName: row.tenantName ?? null, scope: row.scope, scopeKey: row.scopeKey, kind: row.kind, fromState: row.fromState, toState: row.toState,
    enforced: row.enforced, mode: row.mode, reasonCodes: row.reasonCodes ?? [], metrics: row.metrics ?? {}, actorType: row.actorType, actorEmail: row.actorEmail,
    note: row.note, warmupStage: row.warmupStage, capOverride: row.capOverride, createdAt: iso(row.createdAt),
  };
}

const EVENT_SELECT = `select e.id, e."tenantId", t.name as "tenantName", e.scope, e."scopeKey", e.kind, e."fromState", e."toState", e.enforced, e.mode, e."reasonCodes",
    e.metrics, e."actorType", u.email as "actorEmail", e.note, e."warmupStage", e."capOverride", e."createdAt"
  from "CommunicationSendingStateEvent" e left join "Tenant" t on t.id = e."tenantId" left join "User" u on u.id = e."actorUserId"`;

async function marketingUsage(client: Queryable, tenantId: string | null) {
  const rows = (await client.query<{ tenantId: string; domainId: string | null; n: number }>(
    `select o."tenantId", o."sendingDomainId" as "domainId", count(*)::int as n from "CommunicationOutbox" o
      where o.dispatcher = 'COMM_SERVICE' and o.category = 'MARKETING' and o."createdAt" > now() - interval '24 hours' and ${COUNTED}
        and ($1::text is null or o."tenantId" = $1)
      group by o."tenantId", o."sendingDomainId"`, [tenantId])).rows;
  const tenants = new Map<string, number>();
  const domains = new Map<string, number>();
  for (const row of rows) {
    tenants.set(row.tenantId, (tenants.get(row.tenantId) ?? 0) + Number(row.n));
    if (row.domainId) domains.set(`${row.tenantId}:${row.domainId}`, Number(row.n));
  }
  return { tenants, domains };
}

/** Super Admin overview: mode, settings, account status, every workspace with a reputation row (max 500), recent history. */
export async function getReputationOverviewForPlatform() {
  const pool = getPool();
  const settings = await loadReputationSettings(pool);
  const states = (await pool.query<StateRow & { tenantName: string }>(
    `select x.*, t.name as "tenantName"
       from (select ${STATE_COLUMNS} from "CommunicationSendingState" where scope = 'TENANT') x join "Tenant" t on t.id = x."tenantId"
      order by array_position(array['PAUSED', 'RESTRICTED', 'WARNED', 'NORMAL']::text[], x.state),
               array_position(array['PAUSED', 'RESTRICTED', 'WARNED', 'NORMAL']::text[], x."observedState"), t.name, x."tenantId" limit 500`)).rows;
  const windows = (await pool.query<WindowRow>(`select * from "CommunicationReputationWindow" where scope = 'TENANT'`)).rows;
  const attention = (await pool.query<{ tenantId: string; n: number }>(
    `select "tenantId", count(*)::int as n from "CommunicationSendingState" where scope = 'DOMAIN' and (state <> 'NORMAL' or "observedState" <> 'NORMAL') group by "tenantId"`)).rows;
  const usage = await marketingUsage(pool, null);
  const recent = (await pool.query<EventRowView>(`${EVENT_SELECT} where e.kind <> 'WARMUP_ADVANCED' order by e."createdAt" desc limit 50`)).rows;
  return {
    mode: reputationMode(),
    settings,
    account: await getAccountSendingStatus(pool, settings),
    sharedAccountWarning: true,
    tenants: states.map(row => ({
      tenantId: row.tenantId,
      tenantName: row.tenantName,
      ...stateView(row, settings, usage.tenants.get(row.tenantId) ?? 0),
      domainsNeedingAttention: attention.find(a => a.tenantId === row.tenantId)?.n ?? 0,
      windows: windows.filter(w => w.tenantId === row.tenantId).map(windowView),
    })),
    recentEvents: recent.map(eventView),
  };
}

/** One workspace: workspace and domain states, windows for every scope, warm-up, history (100). */
export async function getReputationDetailForPlatform(tenantId: string) {
  if (!tenantId || typeof tenantId !== "string" || tenantId.length > 200) throw new ReputationError("INVALID_INPUT");
  const pool = getPool();
  const tenant = (await pool.query<{ id: string; name: string; status: string }>(`select id, name, status from "Tenant" where id = $1`, [tenantId])).rows[0];
  if (!tenant) throw new ReputationError("TENANT_NOT_FOUND");
  const settings = await loadReputationSettings(pool);
  const states = (await pool.query<StateRow>(`select ${STATE_COLUMNS} from "CommunicationSendingState" where "tenantId" = $1 order by scope desc, "scopeKey"`, [tenantId])).rows;
  const windows = (await pool.query<WindowRow>(`select * from "CommunicationReputationWindow" where "tenantId" = $1 order by scope, "scopeKey", "window"`, [tenantId])).rows;
  const domains = (await pool.query<{ id: string; domain: string; state: string }>(`select id, "displayDomain" as domain, state from "CommunicationDomain" where "tenantId" = $1 order by "displayDomain" limit 200`, [tenantId])).rows;
  const senderIds = [...new Set(windows.filter(w => w.scope === "SENDER").map(w => w.scopeKey))];
  const senders = senderIds.length ? (await pool.query<{ id: string; label: string | null }>(
    `select id, coalesce(nullif(name, ''), address) as label from "SenderIdentity" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, senderIds])).rows : [];
  const usage = await marketingUsage(pool, tenantId);
  const history = (await pool.query<EventRowView>(`${EVENT_SELECT} where e."tenantId" = $1 order by e."createdAt" desc limit 100`, [tenantId])).rows;
  const tenantRow = states.find(s => s.scope === "TENANT");
  return {
    mode: reputationMode(),
    tenant: { id: tenant.id, name: tenant.name, status: tenant.status },
    state: tenantRow ? stateView(tenantRow, settings, usage.tenants.get(tenantId) ?? 0) : null,
    domains: domains.map(d => {
      const row = states.find(s => s.scope === "DOMAIN" && s.scopeKey === d.id);
      return { domainId: d.id, domain: d.domain, domainState: d.state, reputation: row ? stateView(row, settings, usage.domains.get(`${tenantId}:${d.id}`) ?? 0) : null };
    }),
    windows: windows.map(row => ({ ...windowView(row), label: row.scope === "SENDER" ? senders.find(s => s.id === row.scopeKey)?.label ?? null : row.scope === "DOMAIN" ? domains.find(d => d.id === row.scopeKey)?.domain ?? null : null })),
    history: history.map(eventView),
    settings,
  };
}

export const reputationActionSchema = z.object({
  action: z.enum(["RESTORE", "PAUSE", "RESTRICT", "WARMUP"]),
  scope: z.enum(["TENANT", "DOMAIN"]).default("TENANT"),
  domainId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).nullable().optional(),
  reason: z.string().trim().min(5).max(1000),
  confirmation: z.string().max(20).optional(),
  /** The row's version as last read (0 when the scope has no row yet). */
  expectedVersion: z.number().int().min(0),
  warmupStage: z.number().int().min(0).max(30).optional(),
  capOverride: z.number().int().min(1).max(1_000_000_000).nullable().optional(),
}).strict();
export type ReputationActionInput = z.infer<typeof reputationActionSchema>;

/** What a Super Admin must type for the state actions (WARMUP needs none). */
export const REPUTATION_CONFIRMATION: Record<Exclude<ReputationActionInput["action"], "WARMUP">, string> = { RESTORE: "RESTORE", PAUSE: "PAUSE", RESTRICT: "RESTRICT" };

export type ReputationRequestContext = { requestId?: string | null; sourceIp?: string | null };

const AUDIT_ACTION: Record<ReputationActionInput["action"], string> = {
  RESTORE: "COMMUNICATION_REPUTATION_RESTORED",
  PAUSE: "COMMUNICATION_REPUTATION_PAUSED",
  RESTRICT: "COMMUNICATION_REPUTATION_RESTRICTED",
  WARMUP: "COMMUNICATION_REPUTATION_WARMUP_CHANGED",
};

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new ReputationError("INVALID_INPUT");
  return parsed.data;
}

/**
 * RESTORE / PAUSE / RESTRICT / WARMUP for one workspace or sending domain. Q12: only a Super Admin
 * (saved active membership rechecked on the same owner connection), with a reason; the history row,
 * the PlatformAuditLog row and the notifications commit in the same transaction as the change.
 * RESTORE returns to NORMAL, clears the observe-only state and restarts the rate cohort from now.
 */
export async function applyReputationActionForPlatform(admin: { id: string; isPlatformAdmin?: boolean | null }, tenantId: string, raw: unknown, context: ReputationRequestContext = {}) {
  if (!admin?.isPlatformAdmin || !admin.id) throw new ReputationError("FORBIDDEN");
  const input = parse(reputationActionSchema, raw);
  if (!tenantId || typeof tenantId !== "string" || tenantId.length > 200) throw new ReputationError("INVALID_INPUT");
  if ((input.scope === "DOMAIN") !== Boolean(input.domainId)) throw new ReputationError("INVALID_INPUT");
  if (input.action !== "WARMUP" && input.confirmation !== REPUTATION_CONFIRMATION[input.action]) throw new ReputationError("CONFIRMATION_MISMATCH");
  if (input.action === "WARMUP" && input.warmupStage === undefined && input.capOverride === undefined) throw new ReputationError("INVALID_INPUT");
  const scopeKey = input.scope === "DOMAIN" ? (input.domainId as string) : "TENANT";
  return withPlatformAdminTransaction(admin, { tenantId }, async tx => {
    if ((await tx.query(`select 1 from "Tenant" where id = $1`, [tenantId])).rowCount !== 1) throw new ReputationError("TENANT_NOT_FOUND");
    if (input.scope === "DOMAIN") {
      const known = await tx.query(`select 1 from "CommunicationDomain" where "tenantId" = $1 and id = $2
        union all select 1 from "CommunicationSendingState" where "tenantId" = $1 and scope = 'DOMAIN' and "scopeKey" = $2 limit 1`, [tenantId, scopeKey]);
      if (!known.rowCount) throw new ReputationError("DOMAIN_NOT_FOUND");
    }
    const existed = (await tx.query(`select 1 from "CommunicationSendingState" where "tenantId" = $1 and scope = $2 and "scopeKey" = $3`, [tenantId, input.scope, scopeKey])).rowCount === 1;
    const row = await lockStateRow(tx, tenantId, input.scope, scopeKey);
    const currentVersion = existed ? Number(row.version) : 0;
    if (currentVersion !== input.expectedVersion) throw new ReputationError("STATE_CHANGED");
    const current: ScopeState = { state: normalizeSendingState(row.state), observedState: normalizeSendingState(row.observedState) };
    const before = { scope: input.scope, scopeKey, state: current.state, observedState: current.observedState, warmupStage: Number(row.warmupStage), capOverride: row.capOverride === null ? null : Number(row.capOverride), version: Number(row.version) };
    let after: typeof before;
    let transition: Transition | null = null;
    if (input.action === "WARMUP") {
      const stage = input.warmupStage ?? Number(row.warmupStage);
      const capOverride = input.capOverride === undefined ? before.capOverride : input.capOverride;
      if (stage === before.warmupStage && capOverride === before.capOverride) throw new ReputationError("STATE_UNCHANGED");
      const updated = (await tx.query<{ version: number }>(
        `update "CommunicationSendingState" set "warmupStage" = $4, "warmupStreak" = 0, "capOverride" = $5, version = version + 1, "updatedAt" = now()
         where "tenantId" = $1 and scope = $2 and "scopeKey" = $3 returning version`, [tenantId, input.scope, scopeKey, stage, capOverride])).rows[0];
      after = { ...before, warmupStage: stage, capOverride, version: Number(updated.version) };
      await insertEvent(tx, { tenantId, scope: input.scope, scopeKey, kind: "WARMUP_CHANGED", fromState: null, toState: null, enforced: true, mode: "MANUAL",
        actorUserId: admin.id, note: input.reason, warmupStage: stage, capOverride, metrics: { previousStage: before.warmupStage, previousCapOverride: before.capOverride } });
    } else {
      const decision = manualTransition(current, input.action as ManualAction, { kind: "PLATFORM_ADMIN", userId: admin.id });
      if (!decision.ok) throw new ReputationError(decision.code);
      transition = decision.transition;
      const warm = warmupAfterTransition({ stage: Number(row.warmupStage), streak: Number(row.warmupStreak) }, transition);
      const updated = (await tx.query<{ version: number }>(
        `update "CommunicationSendingState" set state = $4, "observedState" = $5, "stateChangedAt" = now(), "stateChangedBy" = $6,
           "evaluateFrom" = case when $7::boolean then now() else "evaluateFrom" end,
           "reasonCodes" = case when $7::boolean then '{}'::text[] else "reasonCodes" end,
           "warmupStage" = $8, "warmupStreak" = $9, version = version + 1, "updatedAt" = now()
         where "tenantId" = $1 and scope = $2 and "scopeKey" = $3 returning version`,
        [tenantId, input.scope, scopeKey, decision.next.state, decision.next.observedState, admin.id, input.action === "RESTORE", warm.stage, warm.streak])).rows[0];
      after = { ...before, state: decision.next.state, observedState: decision.next.observedState, warmupStage: warm.stage, version: Number(updated.version) };
      await insertEvent(tx, { tenantId, scope: input.scope, scopeKey, kind: transition.kind, fromState: transition.from, toState: transition.to, enforced: true, mode: "MANUAL",
        actorUserId: admin.id, note: input.reason, warmupStage: warm.stage });
    }
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id },
      action: AUDIT_ACTION[input.action],
      target: { type: input.scope === "DOMAIN" ? "COMMUNICATION_SENDING_DOMAIN" : "COMMUNICATION_SENDING_STATE", id: scopeKey, tenantId },
      before,
      after,
      reason: input.reason,
      channel: "HTTP",
      requestId: context.requestId ?? null,
      sourceIp: context.sourceIp ?? null,
    }, { authorityClient: tx });
    if (transition) await notifyTransition(tx, tenantId, input.scope, scopeKey, transition, []);
    return { tenantId, scope: input.scope, scopeKey, before, after };
  });
}

export const reputationSettingsSchema = z.object({
  bounceWarnPpm: z.number().int(), bounceRestrictPpm: z.number().int(), bouncePausePpm: z.number().int(),
  complaintWarnPpm: z.number().int(), complaintRestrictPpm: z.number().int(), complaintPausePpm: z.number().int(),
  window7dMinAccepted: z.number().int(), window24hMinAccepted: z.number().int(),
  warmupBaseCap: z.number().int(), warmupHealthyDays: z.number().int(), warmupAccountSharePpm: z.number().int(),
  warmupMinAcceptedPerDay: z.number().int(), warmupMaxStage: z.number().int(), accountDailyQuota: z.number().int(),
  reason: z.string().trim().min(5).max(1000),
  expectedVersion: z.number().int().min(0),
}).strict();

/** Super Admin: thresholds, window minimums, warm-up and the account quota. Validated, versioned, audited. */
export async function updateReputationSettingsForPlatform(admin: { id: string; isPlatformAdmin?: boolean | null }, raw: unknown, context: ReputationRequestContext = {}) {
  if (!admin?.isPlatformAdmin || !admin.id) throw new ReputationError("FORBIDDEN");
  const input = parse(reputationSettingsSchema, raw);
  const candidate = settingsFromRow({ ...input, version: input.expectedVersion });
  const invalid = validateReputationSettings(candidate);
  if (invalid) throw new ReputationError("SETTINGS_INVALID", invalid);
  return withPlatformAdminTransaction(admin, { tenantId: null }, async tx => {
    const current = (await tx.query<SettingsRow>(`select ${SETTINGS_COLUMNS} from "CommunicationReputationSettings" where id = 'singleton' for update`)).rows[0];
    if (!current) throw new Error("COMM_REPUTATION_SETTINGS_ROW_MISSING");
    if (Number(current.version) !== input.expectedVersion) throw new ReputationError("SETTINGS_CHANGED");
    const fields = ["bounceWarnPpm", "bounceRestrictPpm", "bouncePausePpm", "complaintWarnPpm", "complaintRestrictPpm", "complaintPausePpm", "window7dMinAccepted",
      "window24hMinAccepted", "warmupBaseCap", "warmupHealthyDays", "warmupAccountSharePpm", "warmupMinAcceptedPerDay", "warmupMaxStage", "accountDailyQuota"] as const;
    if (fields.every(field => Number(current[field]) === input[field])) throw new ReputationError("STATE_UNCHANGED");
    const updated = (await tx.query<SettingsRow>(
      `update "CommunicationReputationSettings" set ${fields.map((field, index) => `"${field}" = $${index + 1}`).join(", ")},
         version = version + 1, "updatedBy" = $${fields.length + 1}, "updatedAt" = now()
       where id = 'singleton' returning ${SETTINGS_COLUMNS}`, [...fields.map(field => input[field]), admin.id])).rows[0];
    const snapshot = (row: SettingsRow) => Object.fromEntries([...fields, "version"].map(field => [field, Number(row[field as keyof SettingsRow])]));
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id },
      action: "COMMUNICATION_REPUTATION_SETTINGS_CHANGED",
      target: { type: "COMMUNICATION_REPUTATION_SETTINGS", id: "singleton" },
      before: snapshot(current),
      after: snapshot(updated),
      reason: input.reason,
      channel: "HTTP",
      requestId: context.requestId ?? null,
      sourceIp: context.sourceIp ?? null,
    }, { authorityClient: tx });
    return settingsFromRow(updated);
  });
}
