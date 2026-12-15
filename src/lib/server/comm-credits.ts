import { randomUUID } from "node:crypto";
import type { Queryable } from "@/lib/db/query";
import { getTenantTimeZone } from "@/lib/server/date-format";
import {
  BILLABLE_CATEGORIES, CreditLedgerError, INTENT_REF_PATTERN, MAX_RECIPIENTS_PER_RESERVATION, METERED_CATEGORIES,
  availableCredits, creditPeriodFor, decideCapture, decideHold, decideRelease, decideReserveReplay, decideResolveHold,
  planCapture, planReservation,
  type AccountState, type AllocationState, type BillableCategory, type BucketKind, type BucketState, type CreditPeriod,
  type CreditRefusalCode, type ReservationSnapshot, type ReservationState,
} from "@/lib/communication-credits/rules";

// Communications P2 WP-I: the credit ledger's transactional operations (migration 0182, owner
// decisions Q9-Q12). WP-J calls these INSIDE ITS OWN TRANSACTION, on the client it writes the intent
// with, so a rolled-back intent never keeps a reservation and a committed one always has it:
//
//   reserveCredits(tx, { tenantId, intentRef, recipients, category, isTest })   at intent
//   captureCredits(tx, { tenantId, intentRef, acceptedCount })                  at SES acceptance
//   releaseCredits(tx, { tenantId, intentRef })                                 known pre-acceptance failure / cancel
//   holdCredits(tx, { tenantId, intentRef })                                    UNKNOWN_ACCEPTANCE
//   resolveHold(tx, { tenantId, intentRef, outcome, acceptedCount? })          when the hold is reconciled
//
// Contract (details in docs/communications-p2/reports/WP-I-REPORT.md):
// - `tx` is a client inside an open transaction (BEGIN already sent): the restricted runtime login
//   with app.tenant_id = tenantId (withRestrictedTenantTransaction / withTransaction under
//   ENFORCE_TENANT_RLS) or the owner pool. Outside a transaction every call throws
//   TRANSACTION_REQUIRED before writing anything.
// - Every call first takes the workspace's ledger lock (pg_advisory_xact_lock, held to commit), so
//   two parallel reserves for one workspace are serialized and can never overspend; the bucket CHECK
//   (reserved + captured + expired <= granted) is the database backstop. READ COMMITTED is expected;
//   a REPEATABLE READ/SERIALIZABLE caller must retry SQLSTATE 40001.
// - Idempotent per (tenantId, intentRef): a repeated call with the same arguments returns the same
//   result with `replay: true` and writes nothing; different arguments throw a *_CONFLICT code.
// - reserveCredits never throws for a business refusal: it returns { ok: false, code } with one of
//   INSUFFICIENT_CREDITS, POSTPAID_CAP_REACHED, QUOTA_EXCEEDED, PRICE_NOT_CONFIGURED, and reserves
//   nothing. Misuse throws CreditLedgerError (no SQL error is raised, so the caller's transaction
//   stays usable either way).
// - intentRef is the CommunicationOutbox id of the message, so the daily reconciliation can match
//   reservations with comm.attempt rows (scope TENANT, outboxId).
// - Q11: on the new path this ledger REPLACES maxMonthlyMessages (usage-limits.ts
//   reserveMonthlyMessage): call reserveCredits, never reserveMonthlyMessage. Legacy B10 sends keep
//   the old counter until their workspace moves (WP-N). getIncludedQuotaStatus() is the read side.

const LOCK_NAMESPACE = 727218200;

export type ReservationView = {
  reservationId: string;
  intentRef: string;
  state: ReservationState;
  requestedCredits: number;
  capturedCredits: number;
  releasedCredits: number;
  priceVersionId: string;
  allocations: Array<{ bucketId: string; kind: BucketKind; credits: number; capturedCredits: number; releasedCredits: number }>;
  replay: boolean;
};

export type ReserveInput = {
  tenantId: string;
  intentRef: string;
  /** Recipients the message goes to (each To, CC and BCC counts once: Q9). */
  recipients: number;
  category: BillableCategory;
  /** A business test send: billable like any other (Q9), recorded for reporting. */
  isTest?: boolean;
  /** Tests only. Defaults to the transaction's time (now()). */
  now?: Date;
};

export type ReserveResult =
  | ({ ok: true } & ReservationView)
  | { ok: false; code: CreditRefusalCode; available: number; requested: number };

type Ref = { tenantId: string; intentRef: string };

// ------------------------------------------------------------------------------- shared helpers

function assertRef(input: Ref) {
  if (!input || typeof input.tenantId !== "string" || !input.tenantId.trim() || input.tenantId.length > 64) throw new CreditLedgerError("INVALID_ARGUMENT", "tenantId");
  if (typeof input.intentRef !== "string" || !INTENT_REF_PATTERN.test(input.intentRef)) throw new CreditLedgerError("INVALID_ARGUMENT", "intentRef");
}

/**
 * Takes the workspace's ledger lock for the rest of the transaction and proves a transaction is
 * open: in autocommit the transaction-level lock is already gone by the next statement.
 * Every ledger mutation (send path, Super Admin, expiry job) takes this lock first.
 */
export async function lockCreditLedger(client: Queryable, tenantId: string) {
  await client.query("select pg_advisory_xact_lock($1::int, hashtext($2))", [LOCK_NAMESPACE, tenantId]);
  const held = await client.query<{ held: boolean }>(
    `select exists (
       select 1 from pg_catalog.pg_locks l
        where l.locktype = 'advisory' and l.pid = pg_catalog.pg_backend_pid() and l.granted and l.objsubid = 2
          and l.classid::bigint = $1::bigint and l.objid::bigint = (hashtext($2)::bigint & 4294967295)
     ) as held`,
    [LOCK_NAMESPACE, tenantId],
  );
  if (!held.rows[0]?.held) throw new CreditLedgerError("TRANSACTION_REQUIRED");
}

const num = (value: unknown) => {
  const parsed = typeof value === "number" ? value : Number(value ?? 0);
  if (!Number.isSafeInteger(parsed)) throw new CreditLedgerError("INVALID_ARGUMENT", "unsafe integer from the database");
  return parsed;
};
const toDate = (value: unknown) => (value instanceof Date ? value : new Date(String(value)));

type BucketRow = {
  id: string; kind: BucketKind; periodKey: string | null; validFrom: Date; expiresAt: Date | null; createdAt: Date;
  grantedCredits: string; reservedCredits: string; capturedCredits: string; expiredCredits: string;
};
export function bucketFromRow(row: BucketRow): BucketState {
  return {
    id: row.id, kind: row.kind, periodKey: row.periodKey, validFrom: toDate(row.validFrom), expiresAt: row.expiresAt ? toDate(row.expiresAt) : null,
    createdAt: toDate(row.createdAt), granted: num(row.grantedCredits), reserved: num(row.reservedCredits), captured: num(row.capturedCredits), expired: num(row.expiredCredits),
  };
}
const BUCKET_COLUMNS = `id, kind, "periodKey", "validFrom", "expiresAt", "createdAt", "grantedCredits", "reservedCredits", "capturedCredits", "expiredCredits"`;

export async function loadCreditAccount(client: Queryable, tenantId: string): Promise<AccountState | null> {
  const row = (await client.query<{ currency: string; includedQuotaPerPeriod: string; postpaidEnabled: boolean; postpaidCapCredits: string }>(
    `select currency, "includedQuotaPerPeriod", "postpaidEnabled", "postpaidCapCredits" from "CommunicationCreditAccount" where "tenantId" = $1`, [tenantId])).rows[0];
  if (!row) return null;
  return { currency: row.currency, includedQuotaPerPeriod: num(row.includedQuotaPerPeriod), postpaidEnabled: row.postpaidEnabled === true, postpaidCapCredits: num(row.postpaidCapCredits) };
}

/** The price in force for a workspace at `now`: its own version first, else the platform default. Fail closed: null. */
export async function findPriceVersion(client: Queryable, tenantId: string, currency: string, now: Date) {
  const row = (await client.query<{ id: string; unitPriceMinor: string; unitCredits: number; tenantId: string | null }>(
    `select id, "unitPriceMinor", "unitCredits", "tenantId" from "CommunicationPriceVersion"
      where ("tenantId" = $1 or "tenantId" is null) and currency = $2 and "effectiveFrom" <= $3
      order by ("tenantId" is null), "effectiveFrom" desc, "createdAt" desc, id desc limit 1`,
    [tenantId, currency, now])).rows[0];
  return row ? { id: row.id, unitPriceMinor: row.unitPriceMinor, unitCredits: row.unitCredits, scope: row.tenantId ? "TENANT" as const : "PLATFORM" as const } : null;
}

async function transactionNow(client: Queryable, override?: Date) {
  if (override) return override;
  const row = (await client.query<{ now: Date }>("select now() as now")).rows[0];
  return toDate(row.now);
}

/** Opens this period's INCLUDED (quota > 0) and POSTPAID (enabled, cap > 0) buckets if missing; sizes come from the account (trigger). */
export async function openPeriodBuckets(client: Queryable, tenantId: string, account: AccountState, period: CreditPeriod, actor: "SEND_PATH" | "PLATFORM_ADMIN" | "SYSTEM" = "SEND_PATH") {
  const wanted: BucketKind[] = [];
  if (account.includedQuotaPerPeriod > 0) wanted.push("INCLUDED");
  if (account.postpaidEnabled && account.postpaidCapCredits > 0) wanted.push("POSTPAID");
  for (const kind of wanted) {
    const id = randomUUID();
    const inserted = await client.query<{ id: string; grantedCredits: string }>(
      `insert into "CommunicationCreditBucket" (id, "tenantId", kind, "periodKey", "periodStart", "periodEnd", "validFrom", "grantedCredits", "createdBy")
       values ($1, $2, $3, $4, $5, $6, $5, 0, 'ledger')
       on conflict ("tenantId", kind, "periodKey") where kind in ('INCLUDED', 'POSTPAID') do nothing
       returning id, "grantedCredits"`,
      [id, tenantId, kind, period.key, period.start, period.end]);
    const row = inserted.rows[0];
    if (row && num(row.grantedCredits) > 0) {
      await insertEntry(client, {
        tenantId, entryType: "GRANT", bucketId: row.id, credits: num(row.grantedCredits), actorType: actor,
        reason: `${kind === "INCLUDED" ? "Included quota" : "Postpaid cap"} for ${period.key}`, idempotencyKey: `open:${kind}:${period.key}`,
      });
    }
  }
}

export type EntryInput = {
  tenantId: string;
  entryType: "GRANT" | "RESERVE" | "CAPTURE" | "RELEASE" | "HOLD" | "ADJUST" | "EXPIRE" | "SETTLE";
  bucketId?: string | null;
  reservationId?: string | null;
  intentRef?: string | null;
  credits: number;
  amountMinor?: string | number | null;
  currency?: string | null;
  priceVersionId?: string | null;
  settlementKind?: "PREPAID" | "POSTPAID" | "OTHER" | null;
  reference?: string | null;
  reason?: string | null;
  actorType: "PLATFORM_ADMIN" | "SYSTEM" | "SEND_PATH";
  actorUserId?: string | null;
  idempotencyKey: string;
};

/** Appends one journal entry (never updated). createdAt and dbRole are stamped by the database. */
export async function insertEntry(client: Queryable, entry: EntryInput) {
  const id = randomUUID();
  await client.query(
    `insert into "CommunicationCreditEntry" (id, "tenantId", "entryType", "bucketId", "reservationId", "intentRef", credits, "amountMinor", currency,
       "priceVersionId", "settlementKind", reference, reason, "actorType", "actorUserId", "idempotencyKey")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)`,
    [id, entry.tenantId, entry.entryType, entry.bucketId ?? null, entry.reservationId ?? null, entry.intentRef ?? null, entry.credits,
      entry.amountMinor ?? null, entry.currency ?? null, entry.priceVersionId ?? null, entry.settlementKind ?? null, entry.reference ?? null,
      entry.reason ?? null, entry.actorType, entry.actorUserId ?? null, entry.idempotencyKey]);
  return id;
}

type ReservationRow = {
  id: string; intentRef: string; state: ReservationState; category: string; isTest: boolean; priceVersionId: string;
  requestedCredits: string; capturedCredits: string; releasedCredits: string;
};

async function loadReservation(client: Queryable, ref: Ref) {
  const row = (await client.query<ReservationRow>(
    `select id, "intentRef", state, category, "isTest", "priceVersionId", "requestedCredits", "capturedCredits", "releasedCredits"
       from "CommunicationCreditReservation" where "tenantId" = $1 and "intentRef" = $2`, [ref.tenantId, ref.intentRef])).rows[0];
  if (!row) return null;
  const snapshot: ReservationSnapshot = {
    state: row.state, requested: num(row.requestedCredits), captured: num(row.capturedCredits), released: num(row.releasedCredits),
    category: row.category, isTest: row.isTest === true,
  };
  return { row, snapshot };
}

async function loadAllocations(client: Queryable, tenantId: string, reservationId: string) {
  return (await client.query<{ bucketId: string; kind: BucketKind; position: number; credits: string; capturedCredits: string; releasedCredits: string }>(
    `select a."bucketId", b.kind, a.position, a.credits, a."capturedCredits", a."releasedCredits"
       from "CommunicationCreditAllocation" a join "CommunicationCreditBucket" b on b."tenantId" = a."tenantId" and b.id = a."bucketId"
      where a."tenantId" = $1 and a."reservationId" = $2 order by a.position`, [tenantId, reservationId])).rows.map(row => ({
    bucketId: row.bucketId, kind: row.kind, position: row.position, credits: num(row.credits), captured: num(row.capturedCredits), released: num(row.releasedCredits),
  }));
}

async function view(client: Queryable, tenantId: string, ref: string, replay: boolean): Promise<ReservationView> {
  const loaded = await loadReservation(client, { tenantId, intentRef: ref });
  if (!loaded) throw new CreditLedgerError("RESERVATION_NOT_FOUND");
  const allocations = await loadAllocations(client, tenantId, loaded.row.id);
  return {
    reservationId: loaded.row.id, intentRef: loaded.row.intentRef, state: loaded.row.state, priceVersionId: loaded.row.priceVersionId,
    requestedCredits: loaded.snapshot.requested, capturedCredits: loaded.snapshot.captured, releasedCredits: loaded.snapshot.released,
    allocations: allocations.map(allocation => ({ bucketId: allocation.bucketId, kind: allocation.kind, credits: allocation.credits, capturedCredits: allocation.captured, releasedCredits: allocation.released })),
    replay,
  };
}

// ------------------------------------------------------------------------------- reserve

/** Reserve at intent, all or nothing, in the Q10 bucket order. See the module comment for the contract. */
export async function reserveCredits(client: Queryable, input: ReserveInput): Promise<ReserveResult> {
  assertRef(input);
  if ((METERED_CATEGORIES as readonly string[]).includes(input.category as string)) throw new CreditLedgerError("NOT_BILLABLE_CATEGORY", "platform authentication/system mail is metered, never reserved");
  if (!(BILLABLE_CATEGORIES as readonly string[]).includes(input.category)) throw new CreditLedgerError("INVALID_ARGUMENT", "category");
  if (!Number.isSafeInteger(input.recipients) || input.recipients < 1 || input.recipients > MAX_RECIPIENTS_PER_RESERVATION) throw new CreditLedgerError("INVALID_ARGUMENT", "recipients");
  const isTest = input.isTest === true;
  const { tenantId, intentRef } = input;

  await lockCreditLedger(client, tenantId);
  const existing = await loadReservation(client, input);
  if (existing) {
    const decision = decideReserveReplay(existing.snapshot, { credits: input.recipients, category: input.category, isTest });
    if (decision.kind === "error") throw new CreditLedgerError(decision.code);
    return { ok: true, ...(await view(client, tenantId, intentRef, true)) };
  }

  const account = await loadCreditAccount(client, tenantId);
  if (!account) return { ok: false, code: "INSUFFICIENT_CREDITS", available: 0, requested: input.recipients };
  const now = await transactionNow(client, input.now);
  // Fail closed (input I3 open): with no price in force nothing billable is sent.
  const price = await findPriceVersion(client, tenantId, account.currency, now);
  if (!price) return { ok: false, code: "PRICE_NOT_CONFIGURED", available: 0, requested: input.recipients };

  const period = creditPeriodFor(now, await getTenantTimeZone(tenantId, client));
  await openPeriodBuckets(client, tenantId, account, period);
  const buckets = (await client.query<BucketRow>(
    `select ${BUCKET_COLUMNS} from "CommunicationCreditBucket"
      where "tenantId" = $1 and ((kind in ('INCLUDED', 'POSTPAID') and "periodKey" = $2)
        or (kind = 'PREPAID' and "grantedCredits" - "reservedCredits" - "capturedCredits" - "expiredCredits" > 0))`,
    [tenantId, period.key])).rows.map(bucketFromRow);
  const hasPrepaidHistory = (await client.query<{ any: boolean }>(
    `select exists (select 1 from "CommunicationCreditBucket" where "tenantId" = $1 and kind = 'PREPAID') as any`, [tenantId])).rows[0]?.any === true;

  const plan = planReservation({ account, buckets, periodKey: period.key, now, credits: input.recipients, hasPrepaidHistory });
  if (!plan.ok) return { ok: false, code: plan.code, available: plan.available, requested: input.recipients };

  const reservationId = randomUUID();
  await client.query(
    `insert into "CommunicationCreditReservation" (id, "tenantId", "intentRef", category, "isTest", "priceVersionId", "requestedCredits")
     values ($1, $2, $3, $4, $5, $6, $7)`,
    [reservationId, tenantId, intentRef, input.category, isTest, price.id, input.recipients]);
  for (const allocation of plan.allocations) {
    const moved = await client.query(
      `update "CommunicationCreditBucket" set "reservedCredits" = "reservedCredits" + $3::bigint
        where "tenantId" = $1 and id = $2 and "grantedCredits" - "reservedCredits" - "capturedCredits" - "expiredCredits" >= $3::bigint`,
      [tenantId, allocation.bucketId, allocation.credits]);
    if (moved.rowCount !== 1) throw new CreditLedgerError("CONCURRENT_MODIFICATION");
    await client.query(
      `insert into "CommunicationCreditAllocation" ("tenantId", "reservationId", "bucketId", position, credits) values ($1, $2, $3, $4, $5)`,
      [tenantId, reservationId, allocation.bucketId, allocation.position, allocation.credits]);
    await insertEntry(client, {
      tenantId, entryType: "RESERVE", bucketId: allocation.bucketId, reservationId, intentRef, credits: allocation.credits,
      priceVersionId: price.id, actorType: "SEND_PATH", idempotencyKey: `reserve:${reservationId}:${allocation.bucketId}`,
    });
  }
  return { ok: true, ...(await view(client, tenantId, intentRef, false)) };
}

// ------------------------------------------------------------------------------- bulk reserve (P3 WP-3F)

/** At most this many intents in one bulk reservation (a campaign chunk is at most 100, SEND_INTENT_BULK_MAX). */
export const MAX_ITEMS_PER_BULK_RESERVATION = 1000;

export type BulkReserveInput = {
  tenantId: string;
  category: BillableCategory;
  /** One reservation per intent (the CommunicationOutbox id), each for its own recipient count. */
  items: Array<{ intentRef: string; recipients: number }>;
  isTest?: boolean;
  /** Tests only. Defaults to the transaction's time (now()). */
  now?: Date;
};

export type BulkReservation = { intentRef: string; reservationId: string; requestedCredits: number; allocations: Array<{ bucketId: string; kind: BucketKind; credits: number }> };
export type BulkReserveResult =
  | { ok: true; replay: boolean; priceVersionId: string; reservations: BulkReservation[] }
  | { ok: false; code: CreditRefusalCode; available: number; requested: number };

/**
 * P3 WP-3F: "reserve N credits for this chunk". The same contract as reserveCredits (caller's open
 * transaction, the workspace ledger lock first, Q10 bucket order, fail closed without a price, never
 * throws for a business refusal), for many intents at once and ALL OR NOTHING: either every item gets
 * its own reservation (one per intentRef, so capture/release per message work unchanged) or nothing is
 * written. Account, price, period and buckets are read once and every write is one bounded statement
 * per table (plus one guarded UPDATE per bucket touched), instead of ~10 statements per message.
 * Idempotent: a repeat with the same items replays (`replay: true`, nothing written); a repeat that
 * overlaps only partly, or differs, throws RESERVATION_CONFLICT.
 */
export async function reserveCreditsBulk(client: Queryable, input: BulkReserveInput): Promise<BulkReserveResult> {
  if (!input || !Array.isArray(input.items) || input.items.length < 1 || input.items.length > MAX_ITEMS_PER_BULK_RESERVATION) throw new CreditLedgerError("INVALID_ARGUMENT", "items");
  for (const item of input.items) {
    assertRef({ tenantId: input.tenantId, intentRef: item?.intentRef });
    if (!Number.isSafeInteger(item.recipients) || item.recipients < 1 || item.recipients > MAX_RECIPIENTS_PER_RESERVATION) throw new CreditLedgerError("INVALID_ARGUMENT", "recipients");
  }
  if (new Set(input.items.map(item => item.intentRef)).size !== input.items.length) throw new CreditLedgerError("INVALID_ARGUMENT", "duplicate intentRef");
  if ((METERED_CATEGORIES as readonly string[]).includes(input.category as string)) throw new CreditLedgerError("NOT_BILLABLE_CATEGORY", "platform authentication/system mail is metered, never reserved");
  if (!(BILLABLE_CATEGORIES as readonly string[]).includes(input.category)) throw new CreditLedgerError("INVALID_ARGUMENT", "category");
  const isTest = input.isTest === true;
  const { tenantId } = input;
  const total = input.items.reduce((sum, item) => sum + item.recipients, 0);
  if (!Number.isSafeInteger(total) || total > MAX_RECIPIENTS_PER_RESERVATION) throw new CreditLedgerError("INVALID_ARGUMENT", "recipients");

  await lockCreditLedger(client, tenantId);
  const refs = input.items.map(item => item.intentRef);
  const existing = (await client.query<ReservationRow>(
    `select id, "intentRef", state, category, "isTest", "priceVersionId", "requestedCredits", "capturedCredits", "releasedCredits"
       from "CommunicationCreditReservation" where "tenantId" = $1 and "intentRef" = any($2::text[])`, [tenantId, refs])).rows;
  if (existing.length) {
    const byRef = new Map(existing.map(row => [row.intentRef, row]));
    const replay = existing.length === input.items.length && input.items.every(item => {
      const row = byRef.get(item.intentRef)!;
      return decideReserveReplay({ state: row.state, requested: num(row.requestedCredits), captured: num(row.capturedCredits), released: num(row.releasedCredits), category: row.category, isTest: row.isTest === true },
        { credits: item.recipients, category: input.category, isTest }).kind === "replay";
    });
    if (!replay) throw new CreditLedgerError("RESERVATION_CONFLICT");
    const allocations = (await client.query<{ reservationId: string; bucketId: string; kind: BucketKind; credits: string }>(
      `select a."reservationId", a."bucketId", b.kind, a.credits from "CommunicationCreditAllocation" a
         join "CommunicationCreditBucket" b on b."tenantId" = a."tenantId" and b.id = a."bucketId"
        where a."tenantId" = $1 and a."reservationId" = any($2::text[]) order by a."reservationId", a.position`, [tenantId, existing.map(row => row.id)])).rows;
    return {
      ok: true, replay: true, priceVersionId: existing[0].priceVersionId,
      reservations: input.items.map(item => {
        const row = byRef.get(item.intentRef)!;
        return { intentRef: item.intentRef, reservationId: row.id, requestedCredits: num(row.requestedCredits),
          allocations: allocations.filter(a => a.reservationId === row.id).map(a => ({ bucketId: a.bucketId, kind: a.kind, credits: num(a.credits) })) };
      }),
    };
  }

  const account = await loadCreditAccount(client, tenantId);
  if (!account) return { ok: false, code: "INSUFFICIENT_CREDITS", available: 0, requested: total };
  const now = await transactionNow(client, input.now);
  const price = await findPriceVersion(client, tenantId, account.currency, now);
  if (!price) return { ok: false, code: "PRICE_NOT_CONFIGURED", available: 0, requested: total };
  const period = creditPeriodFor(now, await getTenantTimeZone(tenantId, client));
  await openPeriodBuckets(client, tenantId, account, period);
  const buckets = (await client.query<BucketRow>(
    `select ${BUCKET_COLUMNS} from "CommunicationCreditBucket"
      where "tenantId" = $1 and ((kind in ('INCLUDED', 'POSTPAID') and "periodKey" = $2)
        or (kind = 'PREPAID' and "grantedCredits" - "reservedCredits" - "capturedCredits" - "expiredCredits" > 0))`,
    [tenantId, period.key])).rows.map(bucketFromRow);
  const hasPrepaidHistory = (await client.query<{ any: boolean }>(
    `select exists (select 1 from "CommunicationCreditBucket" where "tenantId" = $1 and kind = 'PREPAID') as any`, [tenantId])).rows[0]?.any === true;
  const whole = planReservation({ account, buckets, periodKey: period.key, now, credits: total, hasPrepaidHistory });
  if (!whole.ok) return { ok: false, code: whole.code, available: whole.available, requested: total };

  // Per item, in order, on the running bucket state: the same Q10 order as one reserveCredits call each.
  const state = buckets.map(bucket => ({ ...bucket }));
  const reservations: BulkReservation[] = [];
  for (const item of input.items) {
    const plan = planReservation({ account, buckets: state, periodKey: period.key, now, credits: item.recipients, hasPrepaidHistory });
    if (!plan.ok) throw new CreditLedgerError("CONCURRENT_MODIFICATION");
    for (const allocation of plan.allocations) state.find(bucket => bucket.id === allocation.bucketId)!.reserved += allocation.credits;
    reservations.push({ intentRef: item.intentRef, reservationId: randomUUID(), requestedCredits: item.recipients, allocations: plan.allocations.map(a => ({ bucketId: a.bucketId, kind: a.kind, credits: a.credits })) });
  }

  await client.query(
    `insert into "CommunicationCreditReservation" (id, "tenantId", "intentRef", category, "isTest", "priceVersionId", "requestedCredits")
     select x.id, $1, x.ref, $2, $3, $4, x.credits from unnest($5::text[], $6::text[], $7::bigint[]) as x(id, ref, credits)`,
    [tenantId, input.category, isTest, price.id, reservations.map(r => r.reservationId), reservations.map(r => r.intentRef), reservations.map(r => r.requestedCredits)]);
  const perBucket = new Map<string, number>();
  for (const r of reservations) for (const a of r.allocations) perBucket.set(a.bucketId, (perBucket.get(a.bucketId) ?? 0) + a.credits);
  for (const [bucketId, credits] of perBucket) {
    const moved = await client.query(
      `update "CommunicationCreditBucket" set "reservedCredits" = "reservedCredits" + $3::bigint
        where "tenantId" = $1 and id = $2 and "grantedCredits" - "reservedCredits" - "capturedCredits" - "expiredCredits" >= $3::bigint`,
      [tenantId, bucketId, credits]);
    if (moved.rowCount !== 1) throw new CreditLedgerError("CONCURRENT_MODIFICATION");
  }
  const lines = reservations.flatMap(r => r.allocations.map((a, position) => ({ r, a, position })));
  await client.query(
    `insert into "CommunicationCreditAllocation" ("tenantId", "reservationId", "bucketId", position, credits)
     select $1, x.res, x.bucket, x.pos, x.credits from unnest($2::text[], $3::text[], $4::int[], $5::bigint[]) as x(res, bucket, pos, credits)`,
    [tenantId, lines.map(l => l.r.reservationId), lines.map(l => l.a.bucketId), lines.map(l => l.position), lines.map(l => l.a.credits)]);
  await client.query(
    `insert into "CommunicationCreditEntry" (id, "tenantId", "entryType", "bucketId", "reservationId", "intentRef", credits, "priceVersionId", "actorType", "idempotencyKey")
     select x.id, $1, 'RESERVE', x.bucket, x.res, x.ref, x.credits, $2, 'SEND_PATH', 'reserve:' || x.res || ':' || x.bucket
       from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::bigint[]) as x(id, bucket, res, ref, credits)`,
    [tenantId, price.id, lines.map(() => randomUUID()), lines.map(l => l.a.bucketId), lines.map(l => l.r.reservationId), lines.map(l => l.r.intentRef), lines.map(l => l.a.credits)]);
  return { ok: true, replay: false, priceVersionId: price.id, reservations };
}

// ------------------------------------------------------------------------------- settle (capture / release)

async function settle(client: Queryable, tenantId: string, loaded: { row: ReservationRow; snapshot: ReservationSnapshot }, acceptedCount: number, reason: string) {
  const allocations: AllocationState[] = await loadAllocations(client, tenantId, loaded.row.id);
  const plan = planCapture(allocations, acceptedCount);
  let captured = 0, released = 0;
  for (const line of plan) {
    if (line.capture + line.release === 0) continue;
    const moved = await client.query(
      `update "CommunicationCreditBucket" set "reservedCredits" = "reservedCredits" - $3::bigint - $4::bigint, "capturedCredits" = "capturedCredits" + $3::bigint
        where "tenantId" = $1 and id = $2 and "reservedCredits" >= $3::bigint + $4::bigint`,
      [tenantId, line.bucketId, line.capture, line.release]);
    if (moved.rowCount !== 1) throw new CreditLedgerError("CONCURRENT_MODIFICATION");
    await client.query(
      `update "CommunicationCreditAllocation" set "capturedCredits" = "capturedCredits" + $4::bigint, "releasedCredits" = "releasedCredits" + $5::bigint
        where "tenantId" = $1 and "reservationId" = $2 and "bucketId" = $3`,
      [tenantId, loaded.row.id, line.bucketId, line.capture, line.release]);
    if (line.capture > 0) {
      await insertEntry(client, {
        tenantId, entryType: "CAPTURE", bucketId: line.bucketId, reservationId: loaded.row.id, intentRef: loaded.row.intentRef, credits: line.capture,
        priceVersionId: loaded.row.priceVersionId, reason, actorType: "SEND_PATH", idempotencyKey: `capture:${loaded.row.id}:${line.bucketId}`,
      });
    }
    if (line.release > 0) {
      await insertEntry(client, {
        tenantId, entryType: "RELEASE", bucketId: line.bucketId, reservationId: loaded.row.id, intentRef: loaded.row.intentRef, credits: line.release,
        reason, actorType: "SEND_PATH", idempotencyKey: `release:${loaded.row.id}:${line.bucketId}`,
      });
    }
    captured += line.capture;
    released += line.release;
  }
  await client.query(
    `update "CommunicationCreditReservation" set state = $3, "capturedCredits" = $4, "releasedCredits" = $5, "finalizedAt" = now(), "updatedAt" = now()
      where "tenantId" = $1 and id = $2`,
    [tenantId, loaded.row.id, captured > 0 ? "CAPTURED" : "RELEASED", captured, released]);
}

async function loadOrThrow(client: Queryable, ref: Ref) {
  const loaded = await loadReservation(client, ref);
  if (!loaded) throw new CreditLedgerError("RESERVATION_NOT_FOUND");
  return loaded;
}

/**
 * Capture once when SES accepts the message: `acceptedCount` recipients are captured (in the Q10
 * order) and any others are released in the same step. Bounces after acceptance stay billable.
 */
export async function captureCredits(client: Queryable, input: Ref & { acceptedCount: number }): Promise<ReservationView> {
  assertRef(input);
  await lockCreditLedger(client, input.tenantId);
  const loaded = await loadOrThrow(client, input);
  const decision = decideCapture(loaded.snapshot, input.acceptedCount);
  if (decision.kind === "error") throw new CreditLedgerError(decision.code);
  if (decision.kind === "apply") await settle(client, input.tenantId, loaded, input.acceptedCount, "SES_ACCEPTED");
  return view(client, input.tenantId, input.intentRef, decision.kind === "replay");
}

/** Release on a known failure before acceptance, or a cancellation. Refused after capture (no refund) and while held. */
export async function releaseCredits(client: Queryable, input: Ref): Promise<ReservationView> {
  assertRef(input);
  await lockCreditLedger(client, input.tenantId);
  const loaded = await loadOrThrow(client, input);
  const decision = decideRelease(loaded.snapshot);
  if (decision.kind === "error") throw new CreditLedgerError(decision.code);
  if (decision.kind === "apply") await settle(client, input.tenantId, loaded, 0, "PRE_ACCEPTANCE_FAILURE");
  return view(client, input.tenantId, input.intentRef, decision.kind === "replay");
}

/** Hold on UNKNOWN_ACCEPTANCE: the credits stay reserved (never released or re-spent) until resolveHold. */
export async function holdCredits(client: Queryable, input: Ref): Promise<ReservationView> {
  assertRef(input);
  await lockCreditLedger(client, input.tenantId);
  const loaded = await loadOrThrow(client, input);
  const decision = decideHold(loaded.snapshot);
  if (decision.kind === "error") throw new CreditLedgerError(decision.code);
  if (decision.kind === "apply") {
    for (const allocation of await loadAllocations(client, input.tenantId, loaded.row.id)) {
      await insertEntry(client, {
        tenantId: input.tenantId, entryType: "HOLD", bucketId: allocation.bucketId, reservationId: loaded.row.id, intentRef: loaded.row.intentRef,
        credits: allocation.credits - allocation.captured - allocation.released, reason: "UNKNOWN_ACCEPTANCE", actorType: "SEND_PATH",
        idempotencyKey: `hold:${loaded.row.id}:${allocation.bucketId}`,
      });
    }
    await client.query(
      `update "CommunicationCreditReservation" set state = 'HELD', "heldAt" = now(), "updatedAt" = now() where "tenantId" = $1 and id = $2`,
      [input.tenantId, loaded.row.id]);
  }
  return view(client, input.tenantId, input.intentRef, decision.kind === "replay");
}

/**
 * Resolve a hold once reconciliation (tags, events, provider evidence) knows the outcome:
 * `accepted` captures `acceptedCount` recipients (default: all), `failed` releases everything.
 */
export async function resolveHold(client: Queryable, input: Ref & { outcome: "accepted" | "failed"; acceptedCount?: number }): Promise<ReservationView> {
  assertRef(input);
  if (input.outcome !== "accepted" && input.outcome !== "failed") throw new CreditLedgerError("INVALID_ARGUMENT", "outcome");
  await lockCreditLedger(client, input.tenantId);
  const loaded = await loadOrThrow(client, input);
  const accepted = input.outcome === "accepted" ? input.acceptedCount ?? loaded.snapshot.requested : 0;
  const decision = decideResolveHold(loaded.snapshot, input.outcome, accepted);
  if (decision.kind === "error") throw new CreditLedgerError(decision.code);
  if (decision.kind === "apply") await settle(client, input.tenantId, loaded, accepted, input.outcome === "accepted" ? "HOLD_RESOLVED_ACCEPTED" : "HOLD_RESOLVED_FAILED");
  return view(client, input.tenantId, input.intentRef, decision.kind === "replay");
}

// ------------------------------------------------------------------------------- Q11 read side

/**
 * Q11: the new path's replacement for maxMonthlyMessages. Read-only; works on any client (no lock).
 * `remaining` is what reserveCredits could still take from the included quota this period.
 */
export async function getIncludedQuotaStatus(client: Queryable, tenantId: string, now?: Date) {
  const account = await loadCreditAccount(client, tenantId);
  const at = await transactionNow(client, now);
  const period = creditPeriodFor(at, await getTenantTimeZone(tenantId, client));
  const includedPerPeriod = account?.includedQuotaPerPeriod ?? 0;
  const bucket = (await client.query<BucketRow>(
    `select ${BUCKET_COLUMNS} from "CommunicationCreditBucket" where "tenantId" = $1 and kind = 'INCLUDED' and "periodKey" = $2`, [tenantId, period.key])).rows[0];
  const state = bucket ? bucketFromRow(bucket) : null;
  return {
    period: period.key,
    periodStart: period.start.toISOString(),
    periodEnd: period.end.toISOString(),
    includedPerPeriod,
    granted: state?.granted ?? includedPerPeriod,
    reserved: state?.reserved ?? 0,
    captured: state?.captured ?? 0,
    remaining: state ? availableCredits(state) : includedPerPeriod,
  };
}
