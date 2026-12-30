import { execute, query, queryAsSystem } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { getTenantTimeZone } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { dayIn, outstanding } from "@/lib/portals/payments";
import { changeOf, chargeCols, deliverPaymentChanges, noteChange, paymentCols, type ChargeRow, type PaymentRow } from "./common";
import { connectionById, gatewayOf, type ConnectionRow } from "./connections";
import { askGateway, checkPayment, closePagesAtGateway, paymentRef } from "./orders";
import { GatewayError } from "./gateways";
import { checkRefund, sendRefund } from "./refunds";

// The worker's round over portal payments. It asks about what is still open, sends and follows refunds, says once that a
// fee is late, compares yesterday with the gateways, and tells the rest of the module what it wasn't told yet. Nothing
// here depends on a gateway's message having arrived. Safe to run twice at the same time: every step claims its row.

// A gateway that is down costs a quarter of a minute per question. After three without an answer the rest of its
// payments wait for the next round, and the others get their turn; a round starts nothing new after its time.
const UNANSWERED = 3, ROUND_MS = 45_000;
export type SweepResult = { asked: number; expired: number; refunds: number; late: number; compared: number; told: number; failed: number };
const LIMIT = 200;

export async function sweepPortalPayments(): Promise<SweepResult> {
  const result: SweepResult = { asked: 0, expired: 0, refunds: 0, late: 0, compared: 0, told: 0, failed: 0 };
  const started = Date.now(), silent = new Map<string, number>(), inTime = () => Date.now() - started < ROUND_MS, asks = (connectionId: string) => inTime() && (silent.get(connectionId) ?? 0) < UNANSWERED;
  const answered = (connectionId: string, error?: unknown) => { silent.set(connectionId, error instanceof GatewayError && error.kind === "UNREACHABLE" ? (silent.get(connectionId) ?? 0) + 1 : 0); };
  const safely = async (what: string, tenantId: string, step: () => Promise<void>) => {
    try { await runInWorkspace(tenantId, step); } catch (error) {
      result.failed += 1;
      logEvent("warn", "portal_payment_sweep_step", { what, tenantId, error: error instanceof Error ? error.message.slice(0, 200) : "" });
    }
  };
  // Often while it is fresh, seldom later. A page nobody paid on is over a little after its time.
  const open = await queryAsSystem<{ id: string; tenantId: string; connectionId: string; over: boolean }>(
    `select id, "tenantId", "connectionId", (status <> 'CHECKING' and "expiresAt" < now() - interval '10 minutes') or "createdAt" < now() - interval '15 days' as over from "PortalPayment"
      where status in ('CREATED', 'OPEN', 'CHECKING') and "createdAt" < now() - interval '1 minute'
        and ("checkedAt" is null or "checkedAt" < now() - case when "createdAt" > now() - interval '1 hour' then interval '2 minutes' when "createdAt" > now() - interval '1 day' then interval '20 minutes' else interval '6 hours' end)
      order by "checkedAt" nulls first limit ${LIMIT}`);
  for (const payment of open) await safely("open", payment.tenantId, async () => {
    if (!asks(payment.connectionId)) { await execute(`update "PortalPayment" set "checkedAt" = now() where "tenantId" = $1 and id = $2`, [payment.tenantId, payment.id]); return; }
    result.asked += 1;
    let answer: string | null = null, wrong: unknown = null;
    try { answer = await checkPayment(payment.tenantId, payment.id, true); answered(payment.connectionId); } catch (error) { wrong = error; answered(payment.connectionId, error); }
    // Its time is over whether the gateway answers or not; money that comes all the same is found by the daily comparison.
    const ends = payment.over && (wrong || ["NOTHING_NEW", "NOT_ASKED"].includes(answer!));
    if (!ends && wrong) throw wrong;
    if (!ends) return;
    const ended = await execute(`update "PortalPayment" set status = 'EXPIRED', "updatedAt" = now() where "tenantId" = $1 and id = $2 and status in ('CREATED', 'OPEN', 'CHECKING')`, [payment.tenantId, payment.id]);
    if (ended) { result.expired += 1; if (!wrong) await closePagesAtGateway(payment.tenantId, [payment.id]); }
  });

  const refunds = await queryAsSystem<{ id: string; tenantId: string; status: string; connectionId: string }>(
    `select r.id, r."tenantId", r.status, p."connectionId" from "PortalRefund" r join "PortalPayment" p on p."tenantId" = r."tenantId" and p.id = r."paymentId" where r.method = 'GATEWAY' and r.status in ('SENDING', 'PROCESSING')
        and (r."checkedAt" is null or r."checkedAt" < now() - case when r."askedAt" > now() - interval '1 day' then interval '10 minutes' else interval '3 hours' end) order by r."checkedAt" nulls first limit ${LIMIT}`);
  for (const refund of refunds) await safely("refund", refund.tenantId, async () => {
    if (!asks(refund.connectionId)) { await execute(`update "PortalRefund" set "checkedAt" = now() where "tenantId" = $1 and id = $2`, [refund.tenantId, refund.id]); return; }
    result.refunds += 1;
    try { await (refund.status === "SENDING" ? sendRefund(refund.tenantId, refund.id) : checkRefund(refund.tenantId, refund.id)); } catch (error) { answered(refund.connectionId, error); throw error; }
  });

  // Said once for every due day; moving the day makes it news again.
  const late = await queryAsSystem<{ tenantId: string }>(`select distinct c."tenantId" from "PortalCharge" c where c.status in ('DUE', 'PARTLY_PAID') and c."dueOn" < (now() at time zone 'Pacific/Kiritimati')::date and not exists (select 1 from "PortalPaymentChange" n where n."tenantId" = c."tenantId" and n.key = 'LATE:' || c.id || ':' || c."dueOn"::text) limit 500`);
  for (const { tenantId } of late) await safely("late", tenantId, async () => {
    const rows = await query<ChargeRow>(`select ${chargeCols()} from "PortalCharge" c join "PortalSubmission" s on s."tenantId" = $1 and s.id = c."submissionId" where c."tenantId" = $1 and c.status in ('DUE', 'PARTLY_PAID') and c."dueOn" < $2::date and s.status not in ('WITHDRAWN', 'CLOSED')
        and not exists (select 1 from "PortalPaymentChange" n where n."tenantId" = $1 and n.key = 'LATE:' || c.id || ':' || c."dueOn"::text) order by c."dueOn" limit ${LIMIT}`, [tenantId, dayIn(await getTenantTimeZone(tenantId))]);
    for (const charge of rows) { await noteChange(undefined, changeOf("LATE", `${charge.id}:${charge.dueOn}`, charge, { amountMinor: outstanding(charge) })); result.late += 1; }
  });

  const due = await queryAsSystem<{ id: string; tenantId: string }>(`select id, "tenantId" from "PortalPaymentConnection" where status = 'ACTIVE' and ("comparedAt" is null or "comparedAt" < now() - interval '1 day') order by "comparedAt" nulls first limit 20`);
  for (const connection of due) await safely("compare", connection.tenantId, async () => { if (asks(connection.id) && await compareConnection(connection.tenantId, connection.id)) result.compared += 1; });

  const waiting = await queryAsSystem<{ tenantId: string }>(`select distinct "tenantId" from "PortalPaymentChange" where "deliveredAt" is null and "nextTryAt" <= now() and attempts < 20 limit 500`);
  for (const { tenantId } of waiting) await safely("tell", tenantId, async () => { result.told += await deliverPaymentChanges(tenantId); });
  return result;
}

export type Comparison = { checked: number; found: number; odd: Array<{ paymentId: string; reference: string; why: "NOT_PAID_THERE" | "OTHER_AMOUNT" }>; unanswered: number };
/**
 * The daily comparison of one connection: every try of the last week that ended without money is looked up again (money
 * that was missed is counted now), and what was counted in the last three days has to be paid there too, with the same amount.
 */
export async function compareConnection(tenantId: string, id: string): Promise<Comparison | null> {
  return runInWorkspace(tenantId, async () => {
    const claimed = await execute(`update "PortalPaymentConnection" set "comparedAt" = now() where "tenantId" = $1 and id = $2 and ("comparedAt" is null or "comparedAt" < now() - interval '1 hour')`, [tenantId, id]);
    const connection: ConnectionRow | null = claimed ? await connectionById(tenantId, id) : null;
    if (!connection) return null;
    const { adapter, context } = gatewayOf(connection), result: Comparison = { checked: 0, found: 0, odd: [], unanswered: 0 };
    const rows = await query<PaymentRow>(`select ${paymentCols()} from "PortalPayment" p where p."tenantId" = $1 and p."connectionId" = $2 and p."gatewayOrderId" is not null
      and ((p."receivedMinor" is null and p."createdAt" > now() - interval '7 days') or p."paidAt" > now() - interval '3 days') order by p."createdAt" desc limit 500`, [tenantId, id]);
    for (const payment of rows) {
      // A gateway that doesn't answer isn't asked five hundred times.
      if (result.unanswered >= 5) break;
      try {
        result.checked += 1;
        if (payment.receivedMinor === null) { if (["COUNTED", "REVIEW"].includes(await askGateway(payment, connection, true))) result.found += 1; continue; }
        const there = await adapter.fetchStatus(context, paymentRef(payment));
        if (there.state !== "PAID") result.odd.push({ paymentId: payment.id, reference: payment.reference, why: "NOT_PAID_THERE" });
        else if (there.amountMinor !== null && there.amountMinor !== payment.receivedMinor) result.odd.push({ paymentId: payment.id, reference: payment.reference, why: "OTHER_AMOUNT" });
      } catch { result.unanswered += 1; }
    }
    await execute(`update "PortalPaymentConnection" set comparison = $3::jsonb where "tenantId" = $1 and id = $2`, [tenantId, id, JSON.stringify({ ...result, odd: result.odd.slice(0, 50) })]);
    for (const odd of result.odd) {
      const charge = await query<ChargeRow>(`select ${chargeCols()} from "PortalCharge" c join "PortalPayment" p on p."tenantId" = $1 and p."chargeId" = c.id where c."tenantId" = $1 and p.id = $2`, [tenantId, odd.paymentId]);
      if (charge[0]) await noteChange(undefined, changeOf("REVIEW", `compare:${odd.paymentId}`, charge[0], { paymentId: odd.paymentId, text: odd.why === "NOT_PAID_THERE" ? "The daily comparison: this payment is counted here, but the gateway doesn't show it as paid." : "The daily comparison: the gateway shows another amount for this payment." }));
    }
    return result;
  });
}
