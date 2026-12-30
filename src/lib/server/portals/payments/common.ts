import { randomInt, randomUUID } from "node:crypto";
import { execute, jsonbParam, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { dayIn, type ChargeFacts, type ChargeStatus, type Gateway, type PaymentSettings, type PaymentStatus, type RefundStatus } from "@/lib/portals/payments";
import { writeAuditRow } from "@/lib/server/audit-write";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { isPortalAdmin, type PortalUser } from "../access";
import { PortalError } from "../errors";

// What every part of portal payments shares: the rows as the code sees them, the books, and the list of changes the
// rest of the module is told about. Rows are always locked in this order: charge, payment, refund, discount, number.

export type Actor = { id: string | null; name: string | null };
export const SYSTEM: Actor = { id: null, name: null };
export const actorOf = (user: PortalUser): Actor => ({ id: user.id, name: user.name?.trim() || user.email || "Someone" });

export type ChargeRow = ChargeFacts & {
  id: string; tenantId: string; portalId: string; submissionId: string; accountId: string; isTest: boolean; feeId: string; part: number; kind: string; name: string; description: string | null; currency: string;
  amountMinor: number; discountMinor: number; gstOn: boolean; gstRateBp: number; sac: string | null; priceIncludesTax: boolean; taxMinor: number; neededToSubmit: boolean; /** The form opens once it is settled. */ opensForm: boolean; holdStageId: string | null; note: string | null; paidAt: Date | null; createdAt: Date;
};
export type PaymentRow = {
  id: string; tenantId: string; portalId: string; submissionId: string; chargeId: string; accountId: string; isTest: boolean; connectionId: string | null; provider: Gateway | "OFFLINE"; reference: string; amountMinor: number; currency: string;
  status: PaymentStatus; problem: string | null; receivedMinor: number | null; receivedCurrency: string | null; refundedMinor: number; method: string | null; gatewayOrderId: string | null; gatewayPaymentId: string | null; payUrl: string | null; returnOrigin: string | null;
  payer: Record<string, any>; failure: string | null; offlineReference: string | null; note: string | null; recordedBy: string | null; recordedByName: string | null; expiresAt: Date | null; checkedAt: Date | null; paidAt: Date | null; createdAt: Date;
};
export type RefundRow = {
  id: string; tenantId: string; portalId: string; chargeId: string; paymentId: string; isTest: boolean; reference: string; amountMinor: number; currency: string; reason: string; method: "GATEWAY" | "OFFLINE"; offlineReference: string | null; status: RefundStatus; needsSecond: boolean;
  askedBy: string; askedByName: string | null; askedAt: Date; decidedBy: string | null; decidedByName: string | null; decidedAt: Date | null; decisionNote: string | null; gatewayRefundId: string | null; sentAt: Date | null; attempts: number; doneAt: Date | null; failure: string | null;
};
// Postgres hands a bigint and a day over as something else than JavaScript's own; here they become a number and a "2026-12-30".
const minor = (alias: string, names: string[]) => names.map((name) => `${alias}."${name}"::float8 as "${name}"`).join(", ");
const plain = (alias: string, names: string[]) => names.map((name) => `${alias}."${name}"`).join(", ");
export const chargeCols = (a = "c") => `${plain(a, ["id", "tenantId", "portalId", "submissionId", "accountId", "isTest", "feeId", "part", "kind", "name", "description", "currency", "gstOn", "gstRateBp", "sac", "priceIncludesTax", "status", "neededToSubmit", "opensForm", "holdStageId", "note", "paidAt", "createdAt"])}, ${minor(a, ["amountMinor", "discountMinor", "taxMinor", "payableMinor", "paidMinor", "refundedMinor", "waivedMinor"])}, ${a}."dueOn"::text as "dueOn"`;
export const paymentCols = (a = "p") => `${plain(a, ["id", "tenantId", "portalId", "submissionId", "chargeId", "accountId", "isTest", "connectionId", "provider", "reference", "currency", "status", "problem", "receivedCurrency", "method", "gatewayOrderId", "gatewayPaymentId", "payUrl", "returnOrigin", "payer", "failure", "offlineReference", "note", "recordedBy", "recordedByName", "expiresAt", "checkedAt", "paidAt", "createdAt"])}, ${minor(a, ["amountMinor", "receivedMinor", "refundedMinor"])}`;
export const refundCols = (a = "r") => `${plain(a, ["id", "tenantId", "portalId", "chargeId", "paymentId", "isTest", "reference", "currency", "reason", "method", "offlineReference", "status", "needsSecond", "askedBy", "askedByName", "askedAt", "decidedBy", "decidedByName", "decidedAt", "decisionNote", "gatewayRefundId", "sentAt", "attempts", "doneAt", "failure"])}, ${minor(a, ["amountMinor"])}`;

export const newId = () => randomUUID();
const LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
/** Our own number at a gateway: 20 letters and digits nobody can guess (the strictest of the five takes 20). */
export const newReference = (first: "P" | "R") => first + Array.from({ length: 19 }, () => LETTERS[randomInt(LETTERS.length)]).join("");

/** One transaction as the workspace. */
export const inTransaction = <T>(tenantId: string, fn: (tx: TransactionClient) => Promise<T>) => runInWorkspace(tenantId, () => withTransaction({ id: "", tenantId, roleId: null } as never, fn));
/** Reads in the caller's transaction, or as the workspace. */
export const reading = <T>(tenantId: string, client: Queryable | null | undefined, fn: (client: Queryable | undefined) => Promise<T>) => (client ? fn(client) : runInWorkspace(tenantId, () => fn(undefined)));
export const today = async (tenantId: string, client?: Queryable) => dayIn(await getTenantTimeZone(tenantId, client));

export const chargeNotFound = () => new PortalError("This fee doesn't exist, or you don't have access to it.", 404);
export async function lockCharge(tx: Queryable, tenantId: string, id: string): Promise<ChargeRow> {
  const row = await queryOne<ChargeRow>(`select ${chargeCols()} from "PortalCharge" c where c."tenantId" = $1 and c.id = $2 for update`, [tenantId, id], tx);
  if (!row) throw chargeNotFound();
  return row;
}
export async function lockPayment(tx: Queryable, tenantId: string, id: string): Promise<PaymentRow> {
  const row = await queryOne<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p.id = $2 for update`, [tenantId, id], tx);
  if (!row) throw new PortalError("This payment doesn't exist, or you don't have access to it.", 404);
  return row;
}

const DEFAULT_SETTINGS: PaymentSettings = { refundRule: "SECOND", refundLimitMinor: 0, legalName: null, gstin: null, stateCode: null, address: { line1: null, line2: null, city: null, pincode: null }, receiptPrefix: "RCT", invoicePrefix: "INV", creditPrefix: "CRN", refundPrefix: "RFN", receiptNote: null };
export async function readSettings(tenantId: string, client?: Queryable): Promise<PaymentSettings> {
  const row = await queryOne<any>(`select "refundRule", "refundLimitMinor"::float8 as "refundLimitMinor", "legalName", gstin, "stateCode", address, "receiptPrefix", "invoicePrefix", "creditPrefix", "refundPrefix", "receiptNote" from "PortalPaymentSettings" where "tenantId" = $1`, [tenantId], client);
  return row ? { ...DEFAULT_SETTINGS, ...row, address: { ...DEFAULT_SETTINGS.address, ...row.address } } : DEFAULT_SETTINGS;
}

export const audit = (user: PortalUser, tenantId: string, action: string, entityType: string, entityId: string, after: Record<string, unknown>, tx?: Queryable) =>
  writeAuditRow({ ...user, tenantId } as never, { action: `PORTAL_${action}`, entityType, entityId, after }, tx);
/** Keys, refunds and money typed in by hand: a person of the workspace decides, never an AI app and never support looking over a shoulder. */
export function assertPersonDecides(user: PortalUser) {
  if (user.isImpersonating) throw new PortalError("You are looking at this workspace as support. Only its own people can do this.", 403);
  if (user.changeSource && ["AI_APP", "AI_AGENT"].includes(user.changeSource.kind)) throw new PortalError("An AI app can't do this. A person does it in the CRM.", 403);
}
export function assertAdmin(user: PortalUser, message = "Only a workspace admin can do this.") {
  if (!isPortalAdmin(user)) throw new PortalError(message, 403);
}

// ---- The books ------------------------------------------------------------------------------------------------
export type LedgerKind = "CHARGE" | "DISCOUNT" | "WAIVED" | "CANCELLED" | "RESTORED" | "PAYMENT" | "COUNTED" | "REFUND" | "REFUND_BACK";
export async function writeLedger(tx: Queryable, charge: Pick<ChargeRow, "id" | "tenantId" | "portalId" | "submissionId" | "isTest" | "currency">, entry: { kind: LedgerKind; amountMinor: number; currency?: string; payment?: PaymentRow | null; refundId?: string | null; day: string; actor?: Actor; details?: Record<string, unknown> }) {
  await execute(
    `insert into "PortalPaymentLedger" (id, "tenantId", "portalId", "submissionId", "chargeId", "paymentId", "refundId", "isTest", kind, "amountMinor", currency, provider, method, "connectionId", "actorId", "actorName", details, day, "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17::jsonb, $18::date, clock_timestamp())`,
    [newId(), charge.tenantId, charge.portalId, charge.submissionId, charge.id, entry.payment?.id ?? null, entry.refundId ?? null, charge.isTest, entry.kind, entry.amountMinor, entry.currency ?? charge.currency,
      entry.payment?.provider ?? null, entry.payment?.method ?? null, entry.payment?.connectionId ?? null, entry.actor?.id ?? null, entry.actor?.name ?? null, jsonbParam(entry.details ?? {}), entry.day], tx);
}

// ---- What the rest of the module is told ----------------------------------------------------------------------
export type PaymentEvent = "CHARGED" | "PAID" | "PARTLY_PAID" | "PAYMENT_FAILED" | "LATE" | "WAIVED" | "REFUND_ASKED" | "REFUNDED" | "REVIEW" | "NOT_CONFIGURED";
export type PaymentChange = {
  /** The same change always has the same key. A change can be told more than once when a hook failed: use the key to do your part once. */
  key: string; event: PaymentEvent; tenantId: string; portalId: string; isTest: boolean;
  submissionId: string | null; accountId: string | null; chargeId: string | null; feeId: string | null; paymentId: string | null; refundId: string | null;
  /** The fee's name, and the amount it is about. */
  name: string; amountMinor: number | null; currency: string | null; dueOn: string | null;
  /** For REVIEW and PAYMENT_FAILED: what is the matter, in words for staff. */
  text: string | null;
};
/** Filled by the coordinator: messages, timeline, automations. A hook that throws is tried again later. */
export const onPaymentChanged: Array<(change: PaymentChange) => Promise<void> | void> = [];

export async function noteChange(tx: Queryable | undefined, change: Omit<PaymentChange, "key"> & { key: string }) {
  await execute(`insert into "PortalPaymentChange" (id, "tenantId", key, change) values ($1, $2, $3, $4::jsonb) on conflict ("tenantId", key) do nothing`, [newId(), change.tenantId, change.key, jsonbParam(change)], tx);
}
export const changeOf = (event: PaymentEvent, key: string, charge: Pick<ChargeRow, "id" | "tenantId" | "portalId" | "submissionId" | "accountId" | "isTest" | "feeId" | "name" | "currency" | "dueOn">, more: Partial<PaymentChange> = {}): PaymentChange => ({
  key: `${event}:${key}`, event, tenantId: charge.tenantId, portalId: charge.portalId, isTest: charge.isTest, submissionId: charge.submissionId, accountId: charge.accountId, chargeId: charge.id, feeId: charge.feeId, paymentId: null, refundId: null,
  name: charge.name, amountMinor: null, currency: charge.currency, dueOn: charge.dueOn, text: null, ...more,
});
/** Tells the hooks what is waiting. Call it after a commit; the worker's round does it again for whatever was missed. */
export async function deliverPaymentChanges(tenantId: string, limit = 100): Promise<number> {
  if (!onPaymentChanged.length) return 0;
  return runInWorkspace(tenantId, async () => {
    const rows = await query<{ id: string; change: PaymentChange }>(
      `update "PortalPaymentChange" set attempts = attempts + 1, "nextTryAt" = now() + make_interval(mins => least(720, (2 ^ least(attempts, 9))::int))
        where "tenantId" = $1 and id in (select id from "PortalPaymentChange" where "tenantId" = $1 and "deliveredAt" is null and "nextTryAt" <= now() and attempts < 20 order by "createdAt" limit $2 for update skip locked) returning id, change, "createdAt"`, [tenantId, limit]);
    let told = 0;
    for (const row of rows) {
      try {
        for (const hook of onPaymentChanged) await hook(row.change);
        await execute(`update "PortalPaymentChange" set "deliveredAt" = now() where "tenantId" = $1 and id = $2`, [tenantId, row.id]);
        told += 1;
      } catch (error) {
        logEvent("warn", "portal_payment_change_deferred", { tenantId, key: row.change.key, error: error instanceof Error ? error.message : "" });
      }
    }
    return told;
  });
}
export const deliverSoon = (tenantId: string) => {
  void deliverPaymentChanges(tenantId).catch(() => logEvent("warn", "portal_payment_changes_deferred", { tenantId }))
    // Whatever was settled just now may be what a complete one was waiting for. The worker's round looks again.
    .then(async () => { await (await import("../submissions")).sendWaiting(tenantId); }).catch(() => logEvent("warn", "portal_waiting_deferred", { tenantId }));
};
