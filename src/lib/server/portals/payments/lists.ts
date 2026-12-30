import { query, queryOne } from "@/lib/db/query";
import { chargeState, isDay, outstanding, type ChargeStatus, type PaymentStatus, type RefundStatus } from "@/lib/portals/payments";
import type { SiteCharge } from "@/lib/portals/site-types";
import { hideContactsInText, hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";
import { assertPortals, isPortalAdmin, mayUsePortals, submissionScopeSql, type PortalUser } from "../access";
import { isLeadNameHidden, shownPerson } from "../person-access";
import { CHECKING_SQL } from "./charges";
import { chargeCols, paymentCols, refundCols, today, type ChargeRow, type PaymentRow, type RefundRow } from "./common";
import { seeCharge } from "./desk";
import { visiblePayment } from "./refunds";
import { shownPayer } from "./staff";

// What staff see: what is open and collected, one payment's whole history, refunds, and the collection report. Everybody
// sees only the submissions they may open. Real money and practice money are never in one list or one sum.

const PAGE = 50;
type Filters = { values: unknown[]; where: string[] };
const add = ({ values, where }: Filters, sql: (place: string) => string, value: unknown) => { values.push(value); where.push(sql(`$${values.length}`)); };
/** The workspace, the side (live unless `test=1`), the portal and what this person may open. `alias`: the table with portalId and isTest. */
function base(user: PortalUser, tenantId: string, params: URLSearchParams, alias: string): Filters {
  const filters: Filters = { values: [tenantId], where: [`${alias}."tenantId" = $1`] };
  add(filters, (at) => `${alias}."isTest" = ${at}`, params.get("test") === "1");
  if (params.get("portalId")) add(filters, (at) => `${alias}."portalId" = ${at}`, params.get("portalId"));
  if (params.get("submissionId")) add(filters, (at) => `${alias}."submissionId" = ${at}`, params.get("submissionId"));
  filters.where.push(submissionScopeSql(user, filters.values));
  return filters;
}
function days(filters: Filters, params: URLSearchParams, column: string) {
  const from = params.get("from"), to = params.get("to");
  if (isDay(from)) add(filters, (at) => `${column} >= ${at}::date`, from);
  if (isDay(to)) add(filters, (at) => `${column} <= ${at}::date`, to);
}
const like = (text: string) => `%${text.replace(/[\\%_]/g, (sign) => `\\${sign}`)}%`;
const paging = (params: URLSearchParams, all: number | undefined) => { const page = Math.max(1, Math.min(10_000, Number(params.get("page")) || 1)); return { page, limit: all ?? PAGE, offset: all ? 0 : (page - 1) * PAGE }; };
const PERSON = `join "PortalSubmission" s on s."tenantId" = $1 and s.id = x."submissionId" join "PortalAccount" a on a."tenantId" = $1 and a.id = x."accountId" join "Portal" po on po."tenantId" = $1 and po.id = x."portalId"`;
type About = { person: string; submissionNumber: number; submissionTitle: string; portalName: string };
type Named = Omit<About, "person"> & { personName: string | null; personEmail: string | null; personPhone: string | null };
const ABOUT = `a.name as "personName", a.email as "personEmail", a.phone as "personPhone", s.number as "submissionNumber", s.title as "submissionTitle", po.name as "portalName"`;

/** The person as this staff member may see them: what is hidden from them on the lead is hidden here, in the files too. */
function named<T extends Named>(user: PortalUser, { personName, personEmail, personPhone, ...row }: T): Omit<T, "personName" | "personEmail" | "personPhone"> & { person: string } {
  return { ...row, person: shownPerson(user, { name: personName, email: personEmail, phone: personPhone }).name };
}
/** What somebody typed or a gateway said may hold a number or an address. */
const plain = <T extends string | null>(user: PortalUser, text: T): T => hideContactsInText(user as never, text);
/** What is hidden from somebody can't be found out by searching for it either. */
const searchable = (user: PortalUser, more: string[]) => [...(isLeadNameHidden(user) ? [] : ["a.name"]), ...(isFieldHidden(user as never, "leads", "email") ? [] : ["a.email"]), ...(isFieldHidden(user as never, "leads", "phone") ? [] : ["a.phone"]), "s.number::text", ...more];
const matches = (columns: string[]) => (at: string) => `(${columns.map((column) => `${column} ilike ${at}`).join(" or ")})`;

export type ChargeView = Pick<ChargeRow, "id" | "submissionId" | "portalId" | "feeId" | "name" | "currency" | "amountMinor" | "discountMinor" | "taxMinor" | "payableMinor" | "paidMinor" | "refundedMinor" | "waivedMinor" | "dueOn" | "note" | "createdAt" | "paidAt"> & About & { state: SiteCharge["state"]; openMinor: number; problem: boolean };
const STATES: Record<string, string> = {
  OPEN: `x.status in ('DUE', 'PARTLY_PAID')`, LATE: `x.status in ('DUE', 'PARTLY_PAID') and x."dueOn" < TODAY::date`, PAID: `x.status = 'PAID'`, WAIVED: `x.status = 'WAIVED'`, REFUNDED: `x.status = 'REFUNDED'`, CANCELLED: `x.status = 'CANCELLED'`,
  REVIEW: `exists (select 1 from "PortalPayment" q where q."tenantId" = $1 and q."chargeId" = x.id and q.problem is not null)`,
};
export async function listCharges(user: PortalUser, params: URLSearchParams, all?: number, ids?: string[]) {
  const tenantId = await assertPortals(user, "read"), day = await today(tenantId), filters = base(user, tenantId, params, "x");
  const state = STATES[params.get("state") ?? ""];
  if (state) { if (state.includes("TODAY")) add(filters, (at) => state.replace("TODAY", at), day); else filters.where.push(state); } else filters.where.push(`x.status <> 'CANCELLED'`);
  if (params.get("feeId")) add(filters, (at) => `x."feeId" = ${at}`, params.get("feeId"));
  days(filters, params, `x."dueOn"`);
  const search = params.get("q")?.trim().slice(0, 100);
  if (search) add(filters, matches(searchable(user, ["x.name"])), like(search));
  if (ids) add(filters, (at) => `x.id = any(${at}::text[])`, ids);
  const { page, limit, offset } = paging(params, all), from = `from "PortalCharge" x ${PERSON} where ${filters.where.join(" and ")}`;
  const rows = await query<ChargeRow & Named & { checking: boolean; problem: boolean }>(
    `select ${chargeCols("x")}, ${ABOUT}, ${CHECKING_SQL.replace(/\bc\./g, "x.")} as checking, exists (select 1 from "PortalPayment" q where q."tenantId" = $1 and q."chargeId" = x.id and q.problem is not null) as problem ${from}
      order by (x.status in ('DUE', 'PARTLY_PAID')) desc, x."dueOn" nulls last, x."createdAt" desc, x.id limit ${limit} offset ${offset}`, filters.values);
  const sums = all ? [] : await query<{ currency: string; count: number; payable: number; paid: number; open: number; refunded: number }>(
    `select x.currency, count(*)::int as count, sum(x."payableMinor" - x."waivedMinor")::float8 as payable, sum(x."paidMinor")::float8 as paid, sum(x."refundedMinor")::float8 as refunded, coalesce(sum(x."payableMinor" - x."paidMinor" - x."waivedMinor") filter (where x.status in ('DUE', 'PARTLY_PAID')), 0)::float8 as open ${from} group by 1 order by 1`, filters.values);
  return {
    charges: rows.map(({ checking, status, ...row }): ChargeView => ({ ...named(user, row), note: plain(user, row.note), state: chargeState({ ...row, status }, day, checking), openMinor: outstanding({ ...row, status }) })), sums, total: sums.reduce((sum, row) => sum + row.count, 0), page, pageSize: PAGE,
    can: { change: mayUsePortals(user, "full"), decide: isPortalAdmin(user) },
  };
}

export type PaymentView = Omit<PaymentRow, "tenantId" | "payUrl" | "returnOrigin" | "payer" | "gatewayOrderId"> & About & { chargeName: string; connectionName: string | null };
const PAID_DAY = `(select l.day from "PortalPaymentLedger" l where l."tenantId" = $1 and l."paymentId" = x.id and l.kind = 'PAYMENT')`;
export async function listPayments(user: PortalUser, params: URLSearchParams, all?: number, ids?: string[]) {
  const tenantId = await assertPortals(user, "read"), filters = base(user, tenantId, params, "x"), status = params.get("status") as PaymentStatus | "PROBLEM" | "ALL" | null;
  if (status === "PROBLEM") filters.where.push("x.problem is not null");
  else if (status && status !== "ALL") add(filters, (at) => `x.status = ${at}`, status);
  else if (!status) filters.where.push(`x."receivedMinor" is not null`);
  if (params.get("feeId")) add(filters, (at) => `c."feeId" = ${at}`, params.get("feeId"));
  if (params.get("gateway")) add(filters, (at) => `x.provider = ${at}`, params.get("gateway"));
  if (params.get("method")) add(filters, (at) => `x.method = ${at}`, params.get("method"));
  days(filters, params, PAID_DAY);
  const search = params.get("q")?.trim().slice(0, 100);
  if (search) add(filters, matches(searchable(user, ["x.reference", 'x."gatewayPaymentId"', 'x."offlineReference"'])), like(search));
  if (ids) add(filters, (at) => `x.id = any(${at}::text[])`, ids);
  const { page, limit, offset } = paging(params, all), from = `from "PortalPayment" x ${PERSON} join "PortalCharge" c on c."tenantId" = $1 and c.id = x."chargeId" left join "PortalPaymentConnection" g on g."tenantId" = $1 and g.id = x."connectionId" where ${filters.where.join(" and ")}`;
  const rows = await query<PaymentRow & Named & { chargeName: string; connectionName: string | null }>(`select ${paymentCols("x")}, ${ABOUT}, c.name as "chargeName", g.name as "connectionName" ${from} order by coalesce(x."paidAt", x."createdAt") desc, x.id limit ${limit} offset ${offset}`, filters.values);
  const total = all ? rows.length : (await queryOne<{ n: number }>(`select count(*)::int as n ${from}`, filters.values))!.n;
  return { payments: rows.map((row) => paymentView(user, named(user, row))), total, page, pageSize: PAGE, can: { change: mayUsePortals(user, "full"), decide: isPortalAdmin(user) } };
}
const paymentView = <T extends PaymentRow>(user: PortalUser, { tenantId: _t, payUrl: _u, returnOrigin: _o, payer: _p, gatewayOrderId: _g, ...row }: T) => ({ ...row, failure: plain(user, row.failure), note: plain(user, row.note) });
const refundView = <T extends RefundRow>(user: PortalUser, { tenantId: _t, ...row }: T) => ({ ...row, reason: plain(user, row.reason), decisionNote: plain(user, row.decisionNote), failure: plain(user, row.failure) });

export async function listRefunds(user: PortalUser, params: URLSearchParams) {
  const tenantId = await assertPortals(user, "read"), filters: Filters = { values: [tenantId], where: [`r."tenantId" = $1`] };
  add(filters, (at) => `r."isTest" = ${at}`, params.get("test") === "1");
  if (params.get("portalId")) add(filters, (at) => `r."portalId" = ${at}`, params.get("portalId"));
  const status = params.get("status") as RefundStatus | null;
  if (status) add(filters, (at) => `r.status = ${at}`, status);
  filters.where.push(submissionScopeSql(user, filters.values));
  const { page, limit, offset } = paging(params, undefined), from = `from "PortalRefund" r join "PortalPayment" x on x."tenantId" = $1 and x.id = r."paymentId" ${PERSON} join "PortalCharge" c on c."tenantId" = $1 and c.id = r."chargeId" where ${filters.where.join(" and ")}`;
  const rows = await query<RefundRow & Named & { chargeName: string; provider: string; submissionId: string }>(`select ${refundCols()}, ${ABOUT}, c.name as "chargeName", x.provider, x."submissionId" ${from} order by (r.status = 'WAITING') desc, r."askedAt" desc, r.id limit ${limit} offset ${offset}`, filters.values);
  const total = (await queryOne<{ n: number }>(`select count(*)::int as n ${from}`, filters.values))!.n, admin = isPortalAdmin(user);
  return { refunds: rows.map((row) => ({ ...refundView(user, named(user, row)), mayDecide: row.status === "WAITING" && admin && row.askedBy !== user.id, own: row.askedBy === user.id })), total, page, pageSize: PAGE };
}

/** One fee of one submission with everything that happened to it. */
export async function chargeHistory(user: PortalUser, id: string) {
  const tenantId = await assertPortals(user, "read"), charge = await seeCharge(user, tenantId, id), day = await today(tenantId);
  const [payments, ledger, discounts, receipts] = await Promise.all([
    query<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p."chargeId" = $2 order by p."createdAt" desc limit 200`, [tenantId, id]),
    query<{ kind: string; amountMinor: number; currency: string; actorName: string | null; details: Record<string, unknown>; createdAt: Date }>(`select kind, "amountMinor"::float8 as "amountMinor", currency, "actorName", details, "createdAt" from "PortalPaymentLedger" where "tenantId" = $1 and "chargeId" = $2 order by "createdAt", id limit 500`, [tenantId, id]),
    query<{ discountId: string; name: string; kind: string; code: string | null; amountMinor: number; givenByName: string | null; createdAt: Date }>(`select u."discountId", d.name, d.kind, d.code, u."amountMinor"::float8 as "amountMinor", u."givenByName", u."createdAt" from "PortalDiscountUse" u join "PortalDiscount" d on d."tenantId" = $1 and d.id = u."discountId" where u."tenantId" = $1 and u."chargeId" = $2 and u."removedAt" is null order by u."createdAt"`, [tenantId, id]),
    receiptsOf(tenantId, `r."chargeId" = $2`, id),
  ]);
  const checking = payments.some((payment) => payment.status === "CHECKING" && payment.createdAt.getTime() > Date.now() - 3_600_000);
  return { charge: { ...charge, note: plain(user, charge.note), state: chargeState(charge, day, checking), openMinor: outstanding(charge) }, payments: payments.map((payment) => paymentView(user, payment)), ledger: ledger.map((entry) => ({ ...entry, details: hideContactsInValue(user as never, entry.details) })), discounts, receipts, can: { change: mayUsePortals(user, "full"), decide: isPortalAdmin(user) } };
}
const receiptsOf = (tenantId: string, where: string, id: string) =>
  query<{ id: string; number: string; kind: string; amountMinor: number; currency: string; issuedOn: string }>(`select r.id, r.number, r.kind, r."amountMinor"::float8 as "amountMinor", r.currency, r."issuedOn"::text as "issuedOn" from "PortalReceipt" r where r."tenantId" = $1 and ${where} order by r."createdAt", r.number`, [tenantId, id]);
/** One payment: how it came, what the gateway said about it and when, its receipts and refunds. */
export async function paymentHistory(user: PortalUser, id: string) {
  const tenantId = await assertPortals(user, "read"), payment = await visiblePayment(undefined, user, tenantId, id);
  const [charge, refunds, receipts, messages, connection] = await Promise.all([
    seeCharge(user, tenantId, payment.chargeId),
    query<RefundRow>(`select ${refundCols()} from "PortalRefund" r where r."tenantId" = $1 and r."paymentId" = $2 order by r."askedAt" desc`, [tenantId, id]),
    receiptsOf(tenantId, `r."paymentId" = $2`, id),
    query<{ type: string; result: string; facts: Record<string, unknown>; createdAt: Date }>(`select type, result, facts, "createdAt" from "PortalGatewayMessage" where "tenantId" = $1 and "paymentId" = $2 order by "createdAt" desc limit 100`, [tenantId, id]),
    payment.connectionId ? queryOne<{ name: string; status: string }>(`select name, status from "PortalPaymentConnection" where "tenantId" = $1 and id = $2`, [tenantId, payment.connectionId]) : null,
  ]);
  const underWay = refunds.filter((refund) => ["WAITING", "SENDING", "PROCESSING"].includes(refund.status)).reduce((sum, refund) => sum + refund.amountMinor, 0), admin = isPortalAdmin(user);
  const { contact: _contact, ...payer } = payment.payer;
  return {
    payment: { ...paymentView(user, payment), payer: shownPayer(user, payer) }, charge: { id: charge.id, name: charge.name, status: charge.status as ChargeStatus, currency: charge.currency, openMinor: outstanding(charge) }, connection,
    refunds: refunds.map((refund) => ({ ...refundView(user, refund), mayDecide: refund.status === "WAITING" && admin && refund.askedBy !== user.id })), receipts, messages: messages.map((message) => ({ ...message, facts: hideContactsInValue(user as never, message.facts) })), refundableMinor: Math.max(0, (payment.receivedMinor ?? 0) - payment.refundedMinor - underWay),
    can: { change: mayUsePortals(user, "full"), decide: admin },
  };
}

// ---- The collection report --------------------------------------------------------------------------------------
export const REPORT_GROUPS = ["day", "fee", "portal", "gateway", "method"] as const;
export type ReportGroup = (typeof REPORT_GROUPS)[number];
export type ReportRow = { key: string; label: string; currency: string; payments: number; collectedMinor: number; refundedMinor: number; openMinor: number | null; lateMinor: number | null };
const KEYS: Record<ReportGroup, [key: string, label: string]> = {
  day: [`l.day::text`, `l.day::text`], fee: [`c."feeId"`, `max(f.name)`], portal: [`l."portalId"`, `max(po.name)`], gateway: [`coalesce(l.provider, '')`, `coalesce(l.provider, '')`], method: [`coalesce(l.method, '')`, `coalesce(l.method, '')`],
};
/**
 * Collected and refunded come from the books, by the day the money moved. Open and late are what is owed today, whatever
 * the dates chosen, so they are only there where they mean something: per fee, per portal and in the totals.
 */
export async function collectionReport(user: PortalUser, params: URLSearchParams) {
  const tenantId = await assertPortals(user, "read"), day = await today(tenantId);
  const group: ReportGroup = REPORT_GROUPS.find((entry) => entry === params.get("by")) ?? "day", [key, label] = KEYS[group];
  const money = base(user, tenantId, params, "l"), owed = base(user, tenantId, params, "c");
  money.where.push(`l.kind in ('PAYMENT', 'REFUND', 'REFUND_BACK')`);
  days(money, params, "l.day");
  owed.where.push(`c.status in ('DUE', 'PARTLY_PAID')`, `s.status not in ('WITHDRAWN', 'CLOSED')`);
  if (params.get("feeId")) { add(money, (at) => `c."feeId" = ${at}`, params.get("feeId")); add(owed, (at) => `c."feeId" = ${at}`, params.get("feeId")); }
  if (params.get("gateway")) add(money, (at) => `l.provider = ${at}`, params.get("gateway"));
  if (params.get("method")) add(money, (at) => `l.method = ${at}`, params.get("method"));
  const FROM = `from "PortalPaymentLedger" l join "PortalSubmission" s on s."tenantId" = $1 and s.id = l."submissionId" join "PortalCharge" c on c."tenantId" = $1 and c.id = l."chargeId" join "PortalFee" f on f."tenantId" = $1 and f.id = c."feeId" join "Portal" po on po."tenantId" = $1 and po.id = l."portalId" where ${money.where.join(" and ")}`;
  const SUMS = `count(*) filter (where l.kind = 'PAYMENT')::int as payments, coalesce(sum(l."amountMinor") filter (where l.kind = 'PAYMENT'), 0)::float8 as "collectedMinor", (-coalesce(sum(l."amountMinor") filter (where l.kind in ('REFUND', 'REFUND_BACK')), 0))::float8 as "refundedMinor"`;
  owed.values.push(day);
  const at = `$${owed.values.length}`, owedKey = group === "portal" ? `c."portalId"` : `c."feeId"`;
  const [rows, totals, open] = await Promise.all([
    query<ReportRow>(`select ${key} as key, ${label} as label, l.currency, ${SUMS} ${FROM} group by 1, l.currency order by ${group === "day" ? "1 desc" : `5 desc, 1`}, l.currency limit 2000`, money.values),
    query<{ currency: string; payments: number; collectedMinor: number; refundedMinor: number }>(`select l.currency, ${SUMS} ${FROM} group by 1 order by 1`, money.values),
    query<{ key: string; label: string; currency: string; openMinor: number; lateMinor: number }>(
      `select ${owedKey} as key, max(${group === "portal" ? "po.name" : "f.name"}) as label, c.currency, sum(c."payableMinor" - c."paidMinor" - c."waivedMinor")::float8 as "openMinor", coalesce(sum(c."payableMinor" - c."paidMinor" - c."waivedMinor") filter (where c."dueOn" < ${at}::date), 0)::float8 as "lateMinor"
         from "PortalCharge" c join "PortalSubmission" s on s."tenantId" = $1 and s.id = c."submissionId" join "PortalFee" f on f."tenantId" = $1 and f.id = c."feeId" join "Portal" po on po."tenantId" = $1 and po.id = c."portalId" where ${owed.where.join(" and ")} group by 1, 3`, owed.values),
  ]);
  const shows = group === "fee" || group === "portal", found = new Map(rows.map((row) => [`${row.key}|${row.currency}`, { ...row, openMinor: shows ? 0 : null, lateMinor: shows ? 0 : null } as ReportRow]));
  if (shows) for (const entry of open) {
    const id = `${entry.key}|${entry.currency}`, row = found.get(id) ?? { key: entry.key, label: entry.label, currency: entry.currency, payments: 0, collectedMinor: 0, refundedMinor: 0, openMinor: 0, lateMinor: 0 };
    found.set(id, { ...row, openMinor: entry.openMinor, lateMinor: entry.lateMinor });
  }
  const currencies = [...new Set([...totals.map((row) => row.currency), ...open.map((row) => row.currency)])].sort();
  return {
    by: group, rows: [...found.values()], totals: currencies.map((currency) => {
      const got = totals.find((row) => row.currency === currency), owe = open.filter((row) => row.currency === currency);
      return { currency, payments: got?.payments ?? 0, collectedMinor: got?.collectedMinor ?? 0, refundedMinor: got?.refundedMinor ?? 0, openMinor: owe.reduce((sum, row) => sum + row.openMinor, 0), lateMinor: owe.reduce((sum, row) => sum + row.lateMinor, 0) };
    }),
  };
}
