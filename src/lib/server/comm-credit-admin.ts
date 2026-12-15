import { randomUUID } from "node:crypto";
import type { PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import type { Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { withPlatformAdminTransaction, writePlatformAuditRow, writePlatformTenantCopy } from "@/lib/server/platform-audit";
import {
  CreditLedgerError, MAX_AMOUNT_MINOR, MAX_CREDITS, availableCredits, checkAdjustment, cleanCurrency, cleanReason, creditPeriodFor,
  creditStatement, resizedPeriodBucket, wholeNumber, type CreditErrorCode,
} from "@/lib/communication-credits/rules";
import { bucketFromRow, findPriceVersion, getIncludedQuotaStatus, insertEntry, loadCreditAccount, lockCreditLedger } from "@/lib/server/comm-credits";

// Communications P2 WP-I: Super Admin manual settlement (audit A01: a communications credit ledger
// with manual settlement, separate from partner invoices, no payment gateway) and the read views.
// Every Super Admin write runs in withPlatformAdminTransaction (owner pool, saved membership
// rechecked, app.tenant_id = the workspace), takes the workspace's ledger lock, appends journal
// entries, and writes its PlatformAuditLog row plus the workspace's own AuditLog copy in the same
// transaction. Nothing here touches partner invoices or payouts.

export type CreditAdmin = { id: string; isPlatformAdmin?: boolean };
export type CreditRequestContext = { requestId?: string | null; sourceIp?: string | null };
export type CreditTenantActor = { id: string; tenantId: string | null; roleId?: string | null; isPlatformAdmin?: boolean; isTenantAdmin?: boolean };

export const CREDIT_AUDIT = {
  ACCOUNT_CHANGED: "COMMUNICATION_CREDIT_ACCOUNT_CHANGED",
  GRANTED: "COMMUNICATION_CREDIT_GRANTED",
  ADJUSTED: "COMMUNICATION_CREDIT_ADJUSTED",
  SETTLEMENT_RECORDED: "COMMUNICATION_CREDIT_SETTLEMENT_RECORDED",
  PRICE_VERSION_CREATED: "COMMUNICATION_PRICE_VERSION_CREATED",
} as const;

export const CREDIT_ERROR_STATUS: Record<CreditErrorCode, number> = {
  INVALID_ARGUMENT: 400, NOT_BILLABLE_CATEGORY: 400, TRANSACTION_REQUIRED: 500, RESERVATION_NOT_FOUND: 404, RESERVATION_CONFLICT: 409,
  CAPTURE_CONFLICT: 409, RESERVATION_FINAL: 409, RESERVATION_HELD: 409, RESERVATION_NOT_HELD: 409, HOLD_CONFLICT: 409, CONCURRENT_MODIFICATION: 409,
  FORBIDDEN: 403, TENANT_NOT_FOUND: 404, BUCKET_NOT_FOUND: 404, ADJUSTMENT_EXCEEDS_AVAILABLE: 409, CURRENCY_MISMATCH: 400,
  ACCOUNT_CURRENCY_LOCKED: 409, REASON_REQUIRED: 400, ACCOUNT_NOT_FOUND: 404,
};

export const CREDIT_ERROR_MESSAGES: Partial<Record<CreditErrorCode, string>> = {
  INVALID_ARGUMENT: "Check the values: credits and amounts are whole numbers, and dates must be valid.",
  FORBIDDEN: "Only platform administrators can change communication credits.",
  TENANT_NOT_FOUND: "Workspace not found.",
  BUCKET_NOT_FOUND: "That prepaid grant wasn't found for this workspace.",
  ADJUSTMENT_EXCEEDS_AVAILABLE: "A deduction can't be larger than the credits still available in that grant.",
  CURRENCY_MISMATCH: "Use the workspace's ledger currency.",
  ACCOUNT_CURRENCY_LOCKED: "The currency can't change once the workspace has credit history.",
  REASON_REQUIRED: "Give a reason (3 to 1000 characters). It is kept in the audit log.",
  ACCOUNT_NOT_FOUND: "Set up this workspace's credit account first.",
};

const ADMIN_SCOPE = "PLATFORM_ADMIN" as const;

function requireAdmin(admin: CreditAdmin) {
  if (!admin?.id || !admin.isPlatformAdmin) throw new CreditLedgerError("FORBIDDEN");
}
function requireReason(value: unknown) {
  const reason = cleanReason(value);
  if (!reason) throw new CreditLedgerError("REASON_REQUIRED");
  return reason;
}
function cleanTenantId(value: unknown) {
  const id = typeof value === "string" ? value.trim() : "";
  if (!id || id.length > 64) throw new CreditLedgerError("TENANT_NOT_FOUND");
  return id;
}
function cleanText(value: unknown, max: number) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.trim().length > max) throw new CreditLedgerError("INVALID_ARGUMENT", "text");
  return value.trim() || null;
}
function cleanRequestKey(value: unknown) {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(value)) throw new CreditLedgerError("INVALID_ARGUMENT", "requestKey");
  return value;
}
const iso = (value: unknown) => (value ? (value instanceof Date ? value : new Date(String(value))).toISOString() : null);
const n = (value: unknown) => Number(value ?? 0);

async function assertTenant(tx: Queryable, tenantId: string) {
  if (!(await tx.query(`select 1 from "Tenant" where id = $1`, [tenantId])).rowCount) throw new CreditLedgerError("TENANT_NOT_FOUND");
}
async function ensureAccount(tx: Queryable, tenantId: string, actorId: string) {
  await tx.query(`insert into "CommunicationCreditAccount" ("tenantId", "updatedBy") values ($1, $2) on conflict ("tenantId") do nothing`, [tenantId, actorId]);
  const account = await loadCreditAccount(tx, tenantId);
  if (!account) throw new CreditLedgerError("ACCOUNT_NOT_FOUND");
  return account;
}
async function audit(tx: PoolClient, admin: CreditAdmin, tenantId: string, action: string, values: { before?: Record<string, unknown> | null; after: Record<string, unknown>; reason: string; entityType: string; entityId: string }, context: CreditRequestContext) {
  await writePlatformAuditRow(tx, {
    actor: { kind: ADMIN_SCOPE, userId: admin.id }, action, target: { type: "TENANT", id: tenantId, tenantId },
    before: values.before ?? null, after: values.after, reason: values.reason, channel: "HTTP", requestId: context.requestId ?? null, sourceIp: context.sourceIp ?? null,
  }, { authorityClient: tx });
  await writePlatformTenantCopy(tx, admin.id, tenantId, { action, entityType: values.entityType, entityId: values.entityId, before: values.before ?? null, after: values.after, extraMetadata: { reason: values.reason } });
}

// ------------------------------------------------------------------------------- account settings

/** Included quota per month, postpaid switch and cap, currency (only before any history). Mid-period changes resize this month's buckets, never below what is used. */
export async function setCreditAccount(admin: CreditAdmin, input: { tenantId?: unknown; currency?: unknown; includedQuotaPerPeriod?: unknown; postpaidEnabled?: unknown; postpaidCapCredits?: unknown; reason?: unknown }, context: CreditRequestContext = {}) {
  requireAdmin(admin);
  const tenantId = cleanTenantId(input.tenantId);
  const reason = requireReason(input.reason);
  const included = wholeNumber(input.includedQuotaPerPeriod, 0, MAX_CREDITS);
  const cap = wholeNumber(input.postpaidCapCredits, 0, MAX_CREDITS);
  if (included === null || cap === null || typeof input.postpaidEnabled !== "boolean") throw new CreditLedgerError("INVALID_ARGUMENT");
  const currency = input.currency === undefined || input.currency === null || input.currency === "" ? null : cleanCurrency(input.currency);
  if (input.currency && !currency) throw new CreditLedgerError("INVALID_ARGUMENT", "currency");
  return withPlatformAdminTransaction(admin, { tenantId }, async tx => {
    await assertTenant(tx, tenantId);
    await lockCreditLedger(tx, tenantId);
    const before = await ensureAccount(tx, tenantId, admin.id);
    if (currency && currency !== before.currency) {
      const history = (await tx.query(`select exists (select 1 from "CommunicationCreditBucket" where "tenantId" = $1) or exists (select 1 from "CommunicationCreditEntry" where "tenantId" = $1) as any`, [tenantId])).rows[0];
      if (history?.any) throw new CreditLedgerError("ACCOUNT_CURRENCY_LOCKED");
    }
    const after = { currency: currency ?? before.currency, includedQuotaPerPeriod: included, postpaidEnabled: input.postpaidEnabled as boolean, postpaidCapCredits: cap };
    await tx.query(
      `update "CommunicationCreditAccount" set currency = $2, "includedQuotaPerPeriod" = $3, "postpaidEnabled" = $4, "postpaidCapCredits" = $5, "updatedBy" = $6, "updatedAt" = now()
        where "tenantId" = $1`,
      [tenantId, after.currency, after.includedQuotaPerPeriod, after.postpaidEnabled, after.postpaidCapCredits, admin.id]);
    // This month's buckets follow the new values at once (spec §15: changes effective immediately; T30).
    const period = creditPeriodFor((await tx.query<{ now: Date }>("select now() as now")).rows[0].now, await getTenantTimeZone(tenantId, tx));
    const rows = (await tx.query(`select id, kind, "periodKey", "validFrom", "expiresAt", "createdAt", "grantedCredits", "reservedCredits", "capturedCredits", "expiredCredits"
      from "CommunicationCreditBucket" where "tenantId" = $1 and kind in ('INCLUDED', 'POSTPAID') and "periodKey" = $2`, [tenantId, period.key])).rows;
    const resized: Array<{ kind: string; from: number; to: number }> = [];
    for (const row of rows) {
      const bucket = bucketFromRow(row);
      const target = bucket.kind === "INCLUDED" ? after.includedQuotaPerPeriod : after.postpaidEnabled ? after.postpaidCapCredits : 0;
      const size = resizedPeriodBucket(bucket, target);
      if (size === bucket.granted) continue;
      await tx.query(`update "CommunicationCreditBucket" set "grantedCredits" = $3 where "tenantId" = $1 and id = $2`, [tenantId, bucket.id, size]);
      await insertEntry(tx, {
        tenantId, entryType: "ADJUST", bucketId: bucket.id, credits: size - bucket.granted, reason: `Account settings changed: ${reason}`.slice(0, 1000),
        actorType: "PLATFORM_ADMIN", actorUserId: admin.id, idempotencyKey: `account:${randomUUID()}`,
      });
      resized.push({ kind: bucket.kind, from: bucket.granted, to: size });
    }
    await audit(tx, admin, tenantId, CREDIT_AUDIT.ACCOUNT_CHANGED, { before: { ...before }, after: { ...after }, reason, entityType: "CommunicationCreditAccount", entityId: tenantId }, context);
    return { tenantId, ...after, resizedPeriodBuckets: resized };
  });
}

// ------------------------------------------------------------------------------- prepaid grants

export async function grantPrepaidCredits(admin: CreditAdmin, input: { tenantId?: unknown; credits?: unknown; amountMinor?: unknown; currency?: unknown; expiresAt?: unknown; reference?: unknown; reason?: unknown; requestKey?: unknown }, context: CreditRequestContext = {}) {
  requireAdmin(admin);
  const tenantId = cleanTenantId(input.tenantId);
  const reason = requireReason(input.reason);
  const credits = wholeNumber(input.credits, 1, MAX_CREDITS);
  const amountMinor = wholeNumber(input.amountMinor ?? 0, 0, MAX_AMOUNT_MINOR);
  if (credits === null || amountMinor === null) throw new CreditLedgerError("INVALID_ARGUMENT");
  const reference = cleanText(input.reference, 200);
  const requestKey = cleanRequestKey(input.requestKey);
  let expiresAt: Date | null = null;
  if (input.expiresAt !== undefined && input.expiresAt !== null && input.expiresAt !== "") {
    expiresAt = new Date(String(input.expiresAt));
    if (Number.isNaN(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) throw new CreditLedgerError("INVALID_ARGUMENT", "expiresAt");
  }
  return withPlatformAdminTransaction(admin, { tenantId }, async tx => {
    await assertTenant(tx, tenantId);
    await lockCreditLedger(tx, tenantId);
    const account = await ensureAccount(tx, tenantId, admin.id);
    const currency = input.currency ? cleanCurrency(input.currency) : account.currency;
    if (currency !== account.currency) throw new CreditLedgerError("CURRENCY_MISMATCH");
    const key = requestKey ? `grant:req:${requestKey}` : null;
    if (key) {
      const prior = (await tx.query(`select "bucketId" from "CommunicationCreditEntry" where "tenantId" = $1 and "idempotencyKey" = $2`, [tenantId, key])).rows[0];
      if (prior) return { tenantId, bucketId: prior.bucketId as string, credits, replay: true };
    }
    const bucketId = randomUUID();
    await tx.query(
      `insert into "CommunicationCreditBucket" (id, "tenantId", kind, "validFrom", "expiresAt", "grantedCredits", "amountMinor", currency, reference, "createdBy")
       values ($1, $2, 'PREPAID', now(), $3, $4, $5, $6, $7, $8)`,
      [bucketId, tenantId, expiresAt, credits, amountMinor, currency, reference, admin.id]);
    await insertEntry(tx, {
      tenantId, entryType: "GRANT", bucketId, credits, amountMinor, currency, reference, reason, actorType: "PLATFORM_ADMIN", actorUserId: admin.id,
      idempotencyKey: key ?? `grant:${bucketId}`,
    });
    const after = { bucketId, credits, amountMinor: String(amountMinor), currency, expiresAt: expiresAt?.toISOString() ?? null, reference };
    await audit(tx, admin, tenantId, CREDIT_AUDIT.GRANTED, { after, reason, entityType: "CommunicationCreditBucket", entityId: bucketId }, context);
    return { tenantId, ...after, replay: false };
  });
}

// ------------------------------------------------------------------------------- adjustments

/** Manual add (+) or deduct (-) on one prepaid grant, with a reason. Corrections are new entries, never edits. */
export async function adjustCredits(admin: CreditAdmin, input: { tenantId?: unknown; bucketId?: unknown; deltaCredits?: unknown; reason?: unknown; requestKey?: unknown }, context: CreditRequestContext = {}) {
  requireAdmin(admin);
  const tenantId = cleanTenantId(input.tenantId);
  const reason = requireReason(input.reason);
  const delta = wholeNumber(input.deltaCredits, -MAX_CREDITS, MAX_CREDITS);
  const bucketId = typeof input.bucketId === "string" ? input.bucketId : "";
  if (delta === null || delta === 0 || !bucketId) throw new CreditLedgerError("INVALID_ARGUMENT");
  const requestKey = cleanRequestKey(input.requestKey);
  return withPlatformAdminTransaction(admin, { tenantId }, async tx => {
    await assertTenant(tx, tenantId);
    await lockCreditLedger(tx, tenantId);
    const key = requestKey ? `adjust:req:${requestKey}` : `adjust:${randomUUID()}`;
    if (requestKey && (await tx.query(`select 1 from "CommunicationCreditEntry" where "tenantId" = $1 and "idempotencyKey" = $2`, [tenantId, key])).rowCount) {
      return { tenantId, bucketId, deltaCredits: delta, replay: true };
    }
    const row = (await tx.query(`select id, kind, "periodKey", "validFrom", "expiresAt", "createdAt", "grantedCredits", "reservedCredits", "capturedCredits", "expiredCredits"
      from "CommunicationCreditBucket" where "tenantId" = $1 and id = $2 and kind = 'PREPAID'`, [tenantId, bucketId])).rows[0];
    if (!row) throw new CreditLedgerError("BUCKET_NOT_FOUND");
    const bucket = bucketFromRow(row);
    const problem = checkAdjustment(bucket, delta);
    if (problem) throw new CreditLedgerError(problem);
    await tx.query(`update "CommunicationCreditBucket" set "grantedCredits" = "grantedCredits" + $3 where "tenantId" = $1 and id = $2`, [tenantId, bucketId, delta]);
    await insertEntry(tx, { tenantId, entryType: "ADJUST", bucketId, credits: delta, reason, actorType: "PLATFORM_ADMIN", actorUserId: admin.id, idempotencyKey: key });
    const before = { bucketId, grantedCredits: bucket.granted };
    const after = { bucketId, deltaCredits: delta, grantedCredits: bucket.granted + delta };
    await audit(tx, admin, tenantId, CREDIT_AUDIT.ADJUSTED, { before, after, reason, entityType: "CommunicationCreditBucket", entityId: bucketId }, context);
    return { tenantId, ...after, replay: false };
  });
}

// ------------------------------------------------------------------------------- settlements

/** Records money received outside the app (manual settlement; no payment gateway). */
export async function recordSettlement(admin: CreditAdmin, input: { tenantId?: unknown; amountMinor?: unknown; currency?: unknown; settlementKind?: unknown; reference?: unknown; reason?: unknown; requestKey?: unknown }, context: CreditRequestContext = {}) {
  requireAdmin(admin);
  const tenantId = cleanTenantId(input.tenantId);
  const reason = requireReason(input.reason);
  const amountMinor = wholeNumber(input.amountMinor, 1, MAX_AMOUNT_MINOR);
  const kind = input.settlementKind;
  if (amountMinor === null || (kind !== "PREPAID" && kind !== "POSTPAID" && kind !== "OTHER")) throw new CreditLedgerError("INVALID_ARGUMENT");
  const reference = cleanText(input.reference, 200);
  const requestKey = cleanRequestKey(input.requestKey);
  return withPlatformAdminTransaction(admin, { tenantId }, async tx => {
    await assertTenant(tx, tenantId);
    await lockCreditLedger(tx, tenantId);
    const account = await loadCreditAccount(tx, tenantId);
    if (!account) throw new CreditLedgerError("ACCOUNT_NOT_FOUND");
    const currency = input.currency ? cleanCurrency(input.currency) : account.currency;
    if (currency !== account.currency) throw new CreditLedgerError("CURRENCY_MISMATCH");
    const key = requestKey ? `settle:req:${requestKey}` : `settle:${randomUUID()}`;
    if (requestKey && (await tx.query(`select 1 from "CommunicationCreditEntry" where "tenantId" = $1 and "idempotencyKey" = $2`, [tenantId, key])).rowCount) {
      return { tenantId, amountMinor: String(amountMinor), currency, settlementKind: kind, replay: true };
    }
    const entryId = await insertEntry(tx, { tenantId, entryType: "SETTLE", credits: 0, amountMinor, currency, settlementKind: kind, reference, reason, actorType: "PLATFORM_ADMIN", actorUserId: admin.id, idempotencyKey: key });
    const after = { amountMinor: String(amountMinor), currency, settlementKind: kind, reference };
    await audit(tx, admin, tenantId, CREDIT_AUDIT.SETTLEMENT_RECORDED, { after, reason, entityType: "CommunicationCreditEntry", entityId: entryId }, context);
    return { tenantId, ...after, replay: false };
  });
}

// ------------------------------------------------------------------------------- price versions

/** Creates an immutable, effective-dated price (platform default, or one workspace). Owner input I3 decides the values. */
export async function createPriceVersion(admin: CreditAdmin, input: { tenantId?: unknown; currency?: unknown; unitPriceMinor?: unknown; unitCredits?: unknown; effectiveFrom?: unknown; label?: unknown; reason?: unknown }, context: CreditRequestContext = {}) {
  requireAdmin(admin);
  const tenantId = input.tenantId === undefined || input.tenantId === null || input.tenantId === "" ? null : cleanTenantId(input.tenantId);
  const reason = requireReason(input.reason);
  const currency = cleanCurrency(input.currency ?? "INR");
  const unitPriceMinor = wholeNumber(input.unitPriceMinor, 0, MAX_AMOUNT_MINOR);
  const unitCredits = wholeNumber(input.unitCredits, 1, 1_000_000);
  if (!currency || unitPriceMinor === null || unitCredits === null) throw new CreditLedgerError("INVALID_ARGUMENT");
  const effectiveFrom = input.effectiveFrom ? new Date(String(input.effectiveFrom)) : new Date();
  // Never backdated: history keeps the price each reservation used, and a new price applies forward.
  if (Number.isNaN(effectiveFrom.getTime()) || effectiveFrom.getTime() < Date.now() - 5 * 60_000) throw new CreditLedgerError("INVALID_ARGUMENT", "effectiveFrom");
  const label = cleanText(input.label, 120);
  return withPlatformAdminTransaction(admin, { tenantId }, async tx => {
    if (tenantId) await assertTenant(tx, tenantId);
    const id = randomUUID();
    await tx.query(
      `insert into "CommunicationPriceVersion" (id, "tenantId", currency, "unitPriceMinor", "unitCredits", "effectiveFrom", label, reason, "createdBy")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [id, tenantId, currency, unitPriceMinor, unitCredits, effectiveFrom, label, reason, admin.id]);
    const after = { priceVersionId: id, currency, unitPriceMinor: String(unitPriceMinor), unitCredits, effectiveFrom: effectiveFrom.toISOString(), label };
    await writePlatformAuditRow(tx, {
      actor: { kind: ADMIN_SCOPE, userId: admin.id }, action: CREDIT_AUDIT.PRICE_VERSION_CREATED,
      target: { type: "COMMUNICATION_PRICE", id, tenantId }, after, reason, channel: "HTTP", requestId: context.requestId ?? null, sourceIp: context.sourceIp ?? null,
    }, { authorityClient: tx });
    if (tenantId) await writePlatformTenantCopy(tx, admin.id, tenantId, { action: CREDIT_AUDIT.PRICE_VERSION_CREATED, entityType: "CommunicationPriceVersion", entityId: id, after, extraMetadata: { reason } });
    return { ...after, tenantId };
  });
}

// ------------------------------------------------------------------------------- read views

/** A read-only owner-pool transaction for cross-workspace platform reads (a deliberate, commented system path). */
async function ownerRead<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin read only");
    try {
      return await work(client);
    } finally {
      await client.query("rollback").catch(() => undefined);
    }
  } finally {
    client.release();
  }
}

async function bucketSummaries(client: Queryable, tenantId: string, now: Date) {
  const rows = (await client.query(`select id, kind, "periodKey", "periodStart", "periodEnd", "validFrom", "expiresAt", "createdAt", "grantedCredits", "reservedCredits", "capturedCredits",
      "expiredCredits", "amountMinor", currency, reference from "CommunicationCreditBucket" where "tenantId" = $1 order by "createdAt" desc limit 200`, [tenantId])).rows;
  return rows.map(row => {
    const bucket = bucketFromRow(row);
    const expired = bucket.kind === "PREPAID" && bucket.expiresAt !== null && bucket.expiresAt.getTime() <= now.getTime();
    return {
      id: bucket.id, kind: bucket.kind, periodKey: bucket.periodKey, periodStart: iso(row.periodStart), periodEnd: iso(row.periodEnd), expiresAt: iso(bucket.expiresAt),
      createdAt: iso(bucket.createdAt), granted: bucket.granted, reserved: bucket.reserved, captured: bucket.captured, expired: bucket.expired,
      available: expired ? 0 : availableCredits(bucket), isExpired: expired, amountMinor: row.amountMinor === null ? null : String(row.amountMinor), currency: row.currency, reference: row.reference,
    };
  });
}

async function accountSnapshot(client: Queryable, tenantId: string) {
  const now = (await client.query<{ now: Date }>("select now() as now")).rows[0].now;
  const account = await loadCreditAccount(client, tenantId);
  const included = await getIncludedQuotaStatus(client, tenantId, now);
  const buckets = await bucketSummaries(client, tenantId, now);
  const price = account ? await findPriceVersion(client, tenantId, account.currency, now) : null;
  const usable = buckets.filter(bucket => (bucket.kind === "PREPAID" && !bucket.isExpired) || (bucket.kind === "INCLUDED" && bucket.periodKey === included.period)
    || (bucket.kind === "POSTPAID" && bucket.periodKey === included.period && account?.postpaidEnabled));
  const prepaidAvailable = buckets.filter(bucket => bucket.kind === "PREPAID").reduce((sum, bucket) => sum + bucket.available, 0);
  const postpaid = buckets.find(bucket => bucket.kind === "POSTPAID" && bucket.periodKey === included.period);
  const counts = (await client.query<{ state: string; count: number }>(`select state, count(*)::int as count from "CommunicationCreditReservation" where "tenantId" = $1 group by state`, [tenantId])).rows;
  return {
    configured: account !== null,
    account,
    priceConfigured: price !== null,
    price: price ? { id: price.id, unitPriceMinor: String(price.unitPriceMinor), unitCredits: price.unitCredits, scope: price.scope } : null,
    included,
    prepaidAvailable,
    postpaid: { enabled: account?.postpaidEnabled ?? false, cap: account?.postpaidCapCredits ?? 0, usedThisPeriod: postpaid ? postpaid.reserved + postpaid.captured : 0 },
    // Unopened month buckets count at their configured size (they open on the first send).
    availableNow: usable.reduce((sum, bucket) => sum + bucket.available, 0)
      + (account && !buckets.some(bucket => bucket.kind === "INCLUDED" && bucket.periodKey === included.period) ? account.includedQuotaPerPeriod : 0)
      + (account?.postpaidEnabled && !postpaid ? account.postpaidCapCredits : 0),
    reservations: Object.fromEntries(counts.map(row => [row.state, row.count])),
    buckets,
  };
}

/**
 * P2 WP-L (low-credit alerts): what this workspace can send right now ("availableNow" of the tenant
 * view), or null when it has no credit account. Read-only; the caller's transaction must be scoped to
 * the workspace.
 */
export async function getAvailableCreditsNow(client: Queryable, tenantId: string): Promise<number | null> {
  const snapshot = await accountSnapshot(client, tenantId);
  return snapshot.configured ? snapshot.availableNow : null;
}

async function recentEntries(client: Queryable, tenantId: string, limit: number, includeActor: boolean) {
  const rows = (await client.query(`select e.id, e."entryType", e.credits, e."amountMinor", e.currency, e."settlementKind", e."intentRef", e.reason, e.reference, e."actorType",
      e."actorUserId", e."createdAt", b.kind as "bucketKind"
     from "CommunicationCreditEntry" e left join "CommunicationCreditBucket" b on b."tenantId" = e."tenantId" and b.id = e."bucketId"
    where e."tenantId" = $1 order by e."createdAt" desc, e.id desc limit $2`, [tenantId, limit])).rows;
  return rows.map(row => ({
    id: row.id, entryType: row.entryType, credits: n(row.credits), amountMinor: row.amountMinor === null ? null : String(row.amountMinor), currency: row.currency,
    settlementKind: row.settlementKind, intentRef: row.intentRef, bucketKind: row.bucketKind, reason: row.reason, reference: row.reference, createdAt: iso(row.createdAt),
    ...(includeActor ? { actorType: row.actorType, actorUserId: row.actorUserId } : {}),
  }));
}

async function statementFor(client: Queryable, tenantId: string) {
  const prepaidGrants = (await client.query(`select e."amountMinor" from "CommunicationCreditEntry" e join "CommunicationCreditBucket" b on b."tenantId" = e."tenantId" and b.id = e."bucketId"
     where e."tenantId" = $1 and e."entryType" = 'GRANT' and b.kind = 'PREPAID'`, [tenantId])).rows.map(row => ({ amountMinor: row.amountMinor === null ? null : BigInt(row.amountMinor) }));
  const postpaidCaptures = (await client.query(`select sum(e.credits)::text as credits, p."unitPriceMinor"::text as "unitPriceMinor", p."unitCredits"
     from "CommunicationCreditEntry" e join "CommunicationCreditBucket" b on b."tenantId" = e."tenantId" and b.id = e."bucketId"
     join "CommunicationPriceVersion" p on p.id = e."priceVersionId"
     where e."tenantId" = $1 and e."entryType" = 'CAPTURE' and b.kind = 'POSTPAID' group by p.id, p."unitPriceMinor", p."unitCredits"`, [tenantId])).rows
    .map(row => ({ credits: BigInt(row.credits), unitPriceMinor: BigInt(row.unitPriceMinor), unitCredits: BigInt(row.unitCredits) }));
  const settlements = (await client.query(`select "amountMinor" from "CommunicationCreditEntry" where "tenantId" = $1 and "entryType" = 'SETTLE'`, [tenantId])).rows.map(row => ({ amountMinor: BigInt(row.amountMinor) }));
  return creditStatement({ prepaidGrants, postpaidCaptures, settlements });
}

/** Super Admin overview: every workspace's credit setup, the price versions, and the latest reconciliation. */
export async function getCreditOverviewForPlatform() {
  return ownerRead(async client => {
    const tenants = (await client.query(`select t.id as "tenantId", t.name as "tenantName", a.currency, a."includedQuotaPerPeriod", a."postpaidEnabled", a."postpaidCapCredits",
        (select coalesce(sum(b."grantedCredits" - b."reservedCredits" - b."capturedCredits" - b."expiredCredits"), 0)::text from "CommunicationCreditBucket" b
          where b."tenantId" = t.id and b.kind = 'PREPAID' and (b."expiresAt" is null or b."expiresAt" > now())) as "prepaidAvailable",
        (select coalesce(sum(e.credits), 0)::text from "CommunicationCreditEntry" e where e."tenantId" = t.id and e."entryType" = 'CAPTURE' and e."createdAt" > now() - interval '30 days') as "captured30d",
        (select count(*)::int from "CommunicationCreditReservation" r where r."tenantId" = t.id and r.state = 'HELD') as "held"
       from "Tenant" t left join "CommunicationCreditAccount" a on a."tenantId" = t.id
      order by (a."tenantId" is null), t.name asc limit 500`)).rows.map(row => ({
      tenantId: row.tenantId, tenantName: row.tenantName, configured: row.currency !== null, currency: row.currency,
      includedQuotaPerPeriod: row.includedQuotaPerPeriod === null ? null : n(row.includedQuotaPerPeriod), postpaidEnabled: row.postpaidEnabled === true,
      postpaidCapCredits: row.postpaidCapCredits === null ? null : n(row.postpaidCapCredits), prepaidAvailable: n(row.prepaidAvailable), captured30d: n(row.captured30d), held: row.held,
    }));
    const prices = (await client.query(`select p.id, p."tenantId", t.name as "tenantName", p.currency, p."unitPriceMinor"::text as "unitPriceMinor", p."unitCredits", p."effectiveFrom", p.label, p.reason,
        p."createdAt", (exists (select 1 from "CommunicationCreditReservation" r where r."priceVersionId" = p.id)) as used
       from "CommunicationPriceVersion" p left join "Tenant" t on t.id = p."tenantId" order by p."effectiveFrom" desc, p."createdAt" desc limit 200`)).rows
      .map(row => ({ ...row, effectiveFrom: iso(row.effectiveFrom), createdAt: iso(row.createdAt) }));
    const run = (await client.query(`select id, "runDay", trigger, status, "startedAt", "finishedAt", "checkedBuckets", "checkedReservations", "checkedAttempts", "attemptChecks",
        "expiredBuckets", "mismatchCount", "errorCode" from "CommunicationCreditReconciliationRun" order by "startedAt" desc limit 1`)).rows[0] ?? null;
    const mismatches = run ? (await client.query(`select m.id, m."tenantId", t.name as "tenantName", m.kind, m."bucketId", m."reservationId", m."intentRef", m.expected, m.actual, m."detectedAt"
       from "CommunicationCreditMismatch" m left join "Tenant" t on t.id = m."tenantId" where m."runId" = $1 order by m."detectedAt" desc limit 200`, [run.id])).rows
      .map(row => ({ ...row, detectedAt: iso(row.detectedAt) })) : [];
    const platformUsage = (await client.query(`select category, sum("acceptedRecipients")::int as recipients from "CommunicationPlatformUsageDaily"
       where day > current_date - 30 group by category order by category`)).rows;
    return {
      tenants, prices,
      reconciliation: run ? { ...run, runDay: String(run.runDay instanceof Date ? run.runDay.toISOString().slice(0, 10) : run.runDay), startedAt: iso(run.startedAt), finishedAt: iso(run.finishedAt), mismatches } : null,
      platformUsage30d: platformUsage,
    };
  });
}

/** Super Admin detail for one workspace: setup, buckets, statement, journal and mismatches. */
export async function getCreditAccountForPlatform(tenantIdInput: unknown) {
  const tenantId = cleanTenantId(tenantIdInput);
  return ownerRead(async client => {
    const tenant = (await client.query(`select id, name from "Tenant" where id = $1`, [tenantId])).rows[0];
    if (!tenant) throw new CreditLedgerError("TENANT_NOT_FOUND");
    const snapshot = await accountSnapshot(client, tenantId);
    const mismatches = (await client.query(`select id, kind, "bucketId", "reservationId", "intentRef", expected, actual, "detectedAt" from "CommunicationCreditMismatch"
       where "tenantId" = $1 order by "detectedAt" desc limit 50`, [tenantId])).rows.map(row => ({ ...row, detectedAt: iso(row.detectedAt) }));
    return {
      tenantId, tenantName: tenant.name, ...snapshot,
      statement: snapshot.account ? { currency: snapshot.account.currency, ...(await statementFor(client, tenantId)) } : null,
      entries: await recentEntries(client, tenantId, 100, true),
      mismatches,
    };
  });
}

/** Tenant Admin, read only: this workspace's balance and usage (the workspace always comes from the session). */
export async function getCreditViewForTenant(actor: CreditTenantActor) {
  if (!actor?.tenantId) throw new CreditLedgerError("TENANT_NOT_FOUND");
  if (!actor.isTenantAdmin && !actor.isPlatformAdmin) throw new CreditLedgerError("FORBIDDEN");
  const tenantId = actor.tenantId;
  // Scoped like every tenant read: owner pool with app.tenant_id, or the restricted login under ENFORCE_TENANT_RLS.
  return withTransaction({ id: actor.id, tenantId, roleId: actor.roleId ?? null }, async tx => {
    const snapshot = await accountSnapshot(tx, tenantId);
    return {
      configured: snapshot.configured,
      currency: snapshot.account?.currency ?? null,
      priceConfigured: snapshot.priceConfigured,
      price: snapshot.price ? { unitPriceMinor: snapshot.price.unitPriceMinor, unitCredits: snapshot.price.unitCredits } : null,
      included: snapshot.included,
      prepaidAvailable: snapshot.prepaidAvailable,
      postpaid: snapshot.postpaid,
      availableNow: snapshot.availableNow,
      held: snapshot.reservations.HELD ?? 0,
      buckets: snapshot.buckets.map(bucket => ({ id: bucket.id, kind: bucket.kind, periodKey: bucket.periodKey, expiresAt: bucket.expiresAt, createdAt: bucket.createdAt,
        granted: bucket.granted, used: bucket.captured, reserved: bucket.reserved, expired: bucket.expired, available: bucket.available, isExpired: bucket.isExpired })),
      entries: await recentEntries(tx, tenantId, 50, false),
    };
  });
}
