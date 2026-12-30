import { CHARGE_STATE_LABELS, GATEWAY_LABELS, METHOD_LABELS, PAYMENT_STATUS_LABELS, PROBLEM_LABELS } from "@/lib/portals/payments";
import type { PortalUser } from "../access";
import { collectionReport, listCharges, listPayments } from "./lists";

// The rows of the three files (src/lib/server/table-exports.ts). They come from the functions the screens use, so the
// same people see the same money. Amounts are numbers in the currency beside them.
const ids = (chosen: Set<string> | null) => (chosen ? [...chosen] : undefined);
const amount = (minor: number | null) => (minor === null ? null : minor / 100);
const methodName = (method: string | null) => (method ? METHOD_LABELS[method] ?? method : null);
const gatewayName = (provider: string) => GATEWAY_LABELS[provider as keyof typeof GATEWAY_LABELS] ?? provider;

export async function chargeRows(user: PortalUser, params: URLSearchParams, most: number, chosen: Set<string> | null) {
  return (await listCharges(user, params, most, ids(chosen))).charges.map((row) => ({
    Portal: row.portalName, Number: row.submissionNumber, For: row.submissionTitle, Name: row.person, Fee: row.name, Currency: row.currency, Price: amount(row.amountMinor), Discount: amount(row.discountMinor), "Tax in it": amount(row.taxMinor), "To pay": amount(row.payableMinor - row.waivedMinor),
    Paid: amount(row.paidMinor), "Given back": amount(row.refundedMinor), Open: amount(row.openMinor), State: CHARGE_STATE_LABELS[row.state].label, "Due on": row.dueOn, "Paid on": row.paidAt, Note: row.note,
  }));
}
export async function paymentRows(user: PortalUser, params: URLSearchParams, most: number, chosen: Set<string> | null) {
  return (await listPayments(user, params, most, ids(chosen))).payments.map((row) => ({
    Portal: row.portalName, Number: row.submissionNumber, Name: row.person, Fee: row.chargeName, Currency: row.receivedCurrency ?? row.currency, Received: amount(row.receivedMinor), "Given back": amount(row.refundedMinor), Status: PAYMENT_STATUS_LABELS[row.status].label, Problem: row.problem ? PROBLEM_LABELS[row.problem] : null,
    Gateway: gatewayName(row.provider), Method: methodName(row.method), "Our reference": row.reference, "Gateway's number": row.gatewayPaymentId, "Cheque or transfer number": row.offlineReference, "Recorded by": row.recordedByName, "Paid on": row.paidAt, Started: row.createdAt,
  }));
}
export async function collectionRows(user: PortalUser, params: URLSearchParams) {
  const report = await collectionReport(user, params), head = { day: "Day", fee: "Fee", portal: "Portal", gateway: "Gateway", method: "Method" }[report.by], shows = report.by === "fee" || report.by === "portal";
  return report.rows.map((row) => ({
    [head]: report.by === "gateway" ? gatewayName(row.label) : report.by === "method" ? methodName(row.label) ?? "Not known" : row.label, Currency: row.currency, Payments: row.payments, Collected: amount(row.collectedMinor), "Given back": amount(row.refundedMinor), "Left of it": amount(row.collectedMinor - row.refundedMinor),
    ...(shows ? { "Open today": amount(row.openMinor), "Late today": amount(row.lateMinor) } : {}),
  }));
}
