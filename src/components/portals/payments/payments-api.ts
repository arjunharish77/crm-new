import { apiFetch } from "@/lib/api";
import type { ChargeStatus, DiscountInput, FeeInput, Gateway, PaymentSettings, PaymentStatus, RefundStatus } from "@/lib/portals/payments";
import type { SiteCharge } from "@/lib/portals/site-types";

// The calls behind the payment screens (src/app/api/portals/payments). Amounts are whole numbers in the smallest unit.

type About = { person: string; submissionNumber: number; submissionTitle: string; portalName: string };
export type Can = { change: boolean; decide: boolean };
export type Charge = About & {
    id: string; submissionId: string; portalId: string; feeId: string; name: string; currency: string; amountMinor: number; discountMinor: number; taxMinor: number; payableMinor: number; paidMinor: number;
    refundedMinor: number; waivedMinor: number; dueOn: string | null; note: string | null; createdAt: string; paidAt: string | null; state: SiteCharge["state"]; openMinor: number; problem: boolean;
};
export type ChargesAnswer = { charges: Charge[]; sums: Array<{ currency: string; count: number; payable: number; paid: number; open: number; refunded: number }>; total: number; page: number; pageSize: number; can: Can };
export type Payment = {
    id: string; submissionId: string; chargeId: string; portalId: string; provider: Gateway | "OFFLINE"; reference: string; amountMinor: number; currency: string; status: PaymentStatus; problem: string | null; receivedMinor: number | null; receivedCurrency: string | null;
    refundedMinor: number; method: string | null; gatewayPaymentId: string | null; failure: string | null; offlineReference: string | null; note: string | null; recordedByName: string | null; isTest: boolean; paidAt: string | null; createdAt: string;
};
export type PaymentsAnswer = { payments: Array<Payment & About & { chargeName: string; connectionName: string | null }>; total: number; page: number; pageSize: number; can: Can };
export type Receipt = { id: string; number: string; kind: string; amountMinor: number; currency: string; issuedOn: string };
export type ChargeHistory = {
    charge: Omit<Charge, keyof About | "problem">; payments: Payment[]; ledger: Array<{ kind: string; amountMinor: number; currency: string; actorName: string | null; details: Record<string, unknown>; createdAt: string }>;
    discounts: Array<{ discountId: string; name: string; kind: string; code: string | null; amountMinor: number; givenByName: string | null; createdAt: string }>; receipts: Receipt[]; can: Can;
};
export type Refund = {
    id: string; portalId: string; chargeId: string; paymentId: string; reference: string; amountMinor: number; currency: string; reason: string; method: "GATEWAY" | "OFFLINE"; offlineReference: string | null; status: RefundStatus; needsSecond: boolean; askedByName: string | null; askedAt: string;
    decidedByName: string | null; decidedAt: string | null; decisionNote: string | null; doneAt: string | null; failure: string | null; mayDecide: boolean;
};
export type RefundsAnswer = { refunds: Array<Refund & About & { chargeName: string; provider: string; own: boolean }>; total: number; page: number; pageSize: number };
export type PaymentHistory = {
    payment: Payment & { payer: { name?: string | null; state?: string | null; gstin?: string | null; address?: string | null } }; charge: { id: string; name: string; status: ChargeStatus; currency: string; openMinor: number };
    connection: { name: string; status: string } | null; refunds: Refund[]; receipts: Receipt[]; messages: Array<{ type: string; result: string; createdAt: string }>; refundableMinor: number; can: Can;
};
export type Fee = FeeInput & { id: string; usedBy: number; portalName: string | null };
export type FeesAnswer = { fees: Fee[]; canChange: boolean; gstReady: boolean };
export type Discount = DiscountInput & { id: string; uses: number; givenMinor: number; portalName: string | null };
export type DiscountsAnswer = { discounts: Discount[]; canChange: boolean };
export type ReportGroup = "day" | "fee" | "portal" | "gateway" | "method";
export type ReportAnswer = {
    by: ReportGroup; rows: Array<{ key: string; label: string; currency: string; payments: number; collectedMinor: number; refundedMinor: number; openMinor: number | null; lateMinor: number | null }>;
    totals: Array<{ currency: string; payments: number; collectedMinor: number; refundedMinor: number; openMinor: number; lateMinor: number }>;
};
type Choice = { id: string; name: string; group?: string; stages: Array<{ id: string; name: string }> };
export type PaymentChoices = { portals: Array<{ id: string; name: string; packKey: string }>; programmes: Choice[]; opportunityTypes: Choice[] };
export type KeyField = { key: string; label: string; help?: string; secret: boolean };
export type GatewayChoice = { provider: Gateway; name: string; keyFields: KeyField[]; currencies: string[] | "ALL"; needs: string[]; messageSetup: string };
export type Connection = {
    id: string; portalId: string | null; provider: Gateway; providerName: string; name: string; mode: "TEST" | "LIVE"; status: "ACTIVE" | "OFF"; isMain: boolean; checkedAt: string | null; checkOk: boolean | null; checkNote: string | null;
    lastMessageAt: string | null; comparedAt: string | null; messageAddress: string; messageSetup: string; keysSaved: string[];
};
export type ConnectionsAnswer = { connections: Connection[]; gateways: GatewayChoice[]; canChange: boolean };
export type SettingsAnswer = { settings: PaymentSettings; canChange: boolean; adminCount: number; gstReady: boolean };

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const ROOT = "/portals/payments";
const at = (kind: string, id: string, rest = "") => `${ROOT}/${kind}/${encodeURIComponent(id)}${rest}`;
export type Params = Record<string, string | null | undefined>;
export const listPath = (kind: string, params: Params = {}) => {
    const query = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1])).toString();
    return `${ROOT}/${kind}${query ? `?${query}` : ""}`;
};
export const receiptHref = (id: string) => `/api${at("receipts", id)}`;

export const paymentsApi = {
    offline: (id: string, input: { amountMinor: number; method: string; offlineReference: string | null; note: string | null; requestKey: string }) => apiFetch(at("charges", id, "/offline"), json("POST", input)),
    waive: (id: string, note: string) => apiFetch(at("charges", id, "/waive"), json("POST", { note })),
    askAgain: (id: string) => apiFetch(at("charges", id, "/waive"), json("DELETE")),
    dueDay: (id: string, dueOn: string | null) => apiFetch(at("charges", id), json("PATCH", { dueOn })),
    giveDiscount: (id: string, discountId: string) => apiFetch(at("charges", id, "/discount"), json("POST", { discountId })),
    takeDiscount: (id: string, discountId: string) => apiFetch(at("charges", id, `/discount?discountId=${encodeURIComponent(discountId)}`), json("DELETE")),
    link: (id: string) => apiFetch<{ url: string; expiresAt: string }>(at("charges", id, "/link"), json("POST", {})),
    check: (id: string) => apiFetch<{ status: PaymentStatus }>(at("received", id, "/check"), json("POST", {})),
    count: (id: string) => apiFetch(at("received", id, "/count"), json("POST", {})),
    refund: (id: string, input: { amountMinor: number; reason: string; method: "GATEWAY" | "OFFLINE"; offlineReference: string | null; requestKey: string }) => apiFetch<{ id: string; status: RefundStatus; waiting: boolean }>(at("received", id, "/refund"), json("POST", input)),
    decide: (id: string, approve: boolean, note: string | null) => apiFetch(at("refunds", id), json("POST", { approve, note })),
    checkRefund: (id: string) => apiFetch<{ status: RefundStatus }>(at("refunds", id, "/check"), json("POST", {})),
    saveFee: (id: string | null, input: FeeInput) => apiFetch(id ? at("fees", id) : `${ROOT}/fees`, json(id ? "PATCH" : "POST", input)),
    deleteFee: (id: string) => apiFetch<{ deleted: boolean }>(at("fees", id), json("DELETE")),
    saveDiscount: (id: string | null, input: DiscountInput) => apiFetch(id ? at("discounts", id) : `${ROOT}/discounts`, json(id ? "PATCH" : "POST", input)),
    deleteDiscount: (id: string) => apiFetch<{ deleted: boolean }>(at("discounts", id), json("DELETE")),
    connect: (input: { provider: Gateway; portalId: string | null; name: string; mode: "TEST" | "LIVE"; keys: Record<string, string> }) => apiFetch<{ id: string; ok: boolean; note: string | null }>(`${ROOT}/connections`, json("POST", input)),
    changeConnection: (id: string, input: { name?: string; status?: "ACTIVE" | "OFF"; isMain?: true; keys?: Record<string, string> }) => apiFetch<{ ok: boolean; note: string | null }>(at("connections", id), json("PATCH", input)),
    checkConnection: (id: string) => apiFetch<{ ok: boolean; note: string | null }>(at("connections", id, "/check"), json("POST", {})),
    deleteConnection: (id: string) => apiFetch(at("connections", id), json("DELETE")),
    saveSettings: (input: PaymentSettings) => apiFetch(`${ROOT}/settings`, json("PUT", input)),
};
