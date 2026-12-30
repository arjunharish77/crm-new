import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToString } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DialogsContext } from "@/components/common/dialogs-context";
import { TooltipProvider } from "@/components/ui/tooltip";
import { ChargesTab } from "@/components/portals/payments/charges-tab";
import { ChargeWindow, DiscountWindow, DueWindow, OfflineWindow } from "@/components/portals/payments/charge-window";
import { DiscountForm, DiscountsTab } from "@/components/portals/payments/discounts-tab";
import { FeesTab, FeeWindow } from "@/components/portals/payments/fees-tab";
import { ConnectWindow, PaymentGateways } from "@/components/portals/payments/payment-gateways";
import { PaymentSettings } from "@/components/portals/payments/payment-settings";
import { PaymentWindow, RefundWindow } from "@/components/portals/payments/payment-window";
import { PortalPayments } from "@/components/portals/payments/portal-payments";
import { RefundsTab } from "@/components/portals/payments/refunds-tab";
import { ReportTab } from "@/components/portals/payments/report-tab";
import { FeeTableBlock } from "@/components/portal-site/crm/fee-table";
import { PayLinkBlock, PaymentsBlock, PayReturnBlock } from "@/components/portal-site/crm/payments";
import { PortalSiteProvider } from "@/components/portal-site/context";
import { starterDocument } from "@/lib/portals/starters";

// Draws every payment screen once, without a browser or a server: a part that breaks while drawing is found here.

const answers: Record<string, unknown> = {};
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: () => undefined }), usePathname: () => "/", useSearchParams: () => new URLSearchParams() }));
vi.mock("@/hooks/use-record-access", () => ({ useRecordAccess: () => ({ can: () => true }) }));
vi.mock("@/components/common/standard-dialog", () => ({ StandardDialog: ({ title, children, actions }: { title: string; children: ReactNode; actions: ReactNode }) => createElement("section", null, title, children, actions) }));
vi.mock("@/components/portals/payments/shared", async (original) => ({
  ...(await original<object>()),
  useAnswer: (path: string) => ({ data: answers[path.split("?")[0].replace("/portals/payments/", "")] ?? null, error: null, closed: false, loading: false, load: () => undefined }),
}));
const dialogs = { confirm: async () => false, askText: async () => null } as never;
const draw = (part: ReactElement) => renderToString(createElement(DialogsContext.Provider, { value: dialogs }, createElement(TooltipProvider, null, part))).replaceAll("<!-- -->", "");

const at = "2026-12-29T10:00:00.000Z", about = { person: "Person One", submissionNumber: 7, submissionTitle: "Example", portalName: "Example portal" }, can = { change: true, decide: true };
const charge = { id: "c", submissionId: "s", portalId: "p", feeId: "f", name: "Token amount", currency: "INR", amountMinor: 1_000_000, discountMinor: 50_000, taxMinor: 0, payableMinor: 950_000, paidMinor: 0, refundedMinor: 0, waivedMinor: 0, dueOn: "2026-12-30", note: null, createdAt: at, paidAt: null, state: "LATE", openMinor: 950_000 };
const payment = { id: "pay", submissionId: "s", chargeId: "c", portalId: "p", provider: "RAZORPAY", reference: "PREF", amountMinor: 950_000, currency: "INR", status: "REVIEW", problem: "AMOUNT", receivedMinor: 100, receivedCurrency: "INR", refundedMinor: 0, method: "UPI", gatewayPaymentId: "g", failure: null, offlineReference: null, note: null, recordedByName: null, isTest: true, paidAt: at, createdAt: at };
const refund = { id: "r", portalId: "p", chargeId: "c", paymentId: "pay", reference: "RREF", amountMinor: 100, currency: "INR", reason: "Paid twice", method: "GATEWAY", offlineReference: null, status: "WAITING", needsSecond: true, askedByName: "Staff One", askedAt: at, decidedByName: null, decidedAt: null, decisionNote: null, doneAt: null, failure: null, mayDecide: true };
const receipts = [{ id: "x", number: "RCT/26-27/00001", kind: "RECEIPT", amountMinor: 100, currency: "INR", issuedOn: "2026-12-29" }];
const fee = { id: "f", portalId: null, portalName: null, kind: "TOKEN", name: "Token amount", description: null, amountMinor: 1_000_000, currency: "INR", dueWhen: "AT_STAGE", dueStageId: "st", dueDays: 7, neededToSubmit: false, holdStageId: null, instalments: [], subjects: { programId: ["pr"] }, gstOn: true, gstRateBp: 1800, sac: "999293", priceIncludesTax: false, position: 0, isActive: true, usedBy: 1 };
const paging = { total: 60, page: 1, pageSize: 50 };
beforeEach(() => {
  for (const key of Object.keys(answers)) delete answers[key];
  Object.assign(answers, {
    charges: { charges: [{ ...charge, ...about, problem: true }], sums: [{ currency: "INR", count: 1, payable: 950_000, paid: 0, open: 950_000, refunded: 0 }], ...paging, can }, "charges/c": { charge, payments: [payment], ledger: [{ kind: "CHARGE", amountMinor: 1_000_000, currency: "INR", actorName: null, details: {}, createdAt: at }], discounts: [{ discountId: "d", name: "Merit", kind: "SCHOLARSHIP", code: null, amountMinor: 50_000, givenByName: null, createdAt: at }], receipts, can },
    received: { payments: [{ ...payment, ...about, chargeName: "Token amount", connectionName: "Main" }], ...paging, can },
    "received/pay": { payment: { ...payment, payer: { name: "Company One", state: "29", gstin: null, address: null } }, charge: { id: "c", name: "Token amount", status: "DUE", currency: "INR", openMinor: 950_000 }, connection: { name: "Main", status: "ACTIVE" }, refunds: [refund], receipts, messages: [{ type: "paid", result: "COUNTED", createdAt: at }], refundableMinor: 50, can },
    fees: { fees: [fee], canChange: true, gstReady: true }, refunds: { refunds: [{ ...refund, ...about, chargeName: "Token amount", provider: "RAZORPAY", own: false }], ...paging },
    discounts: { discounts: [{ id: "d", portalId: null, portalName: null, kind: "VOUCHER", name: "Early", code: "EARLY50", isAutomatic: false, percentBp: 5000, amountMinor: null, currency: "INR", maxAmountMinor: null, validFrom: null, validTo: "2026-12-31", maxUses: 10, maxUsesPerPerson: 1, feeIds: [], subjects: {}, isActive: true, uses: 3, givenMinor: 100 }], canChange: true },
    report: { by: "fee", rows: [{ key: "f", label: "Token amount", currency: "INR", payments: 2, collectedMinor: 200, refundedMinor: 0, openMinor: 950_000, lateMinor: 950_000 }], totals: [{ currency: "INR", payments: 2, collectedMinor: 200, refundedMinor: 0, openMinor: 950_000, lateMinor: 950_000 }] },
    choices: { portals: [{ id: "p", name: "Example portal", packKey: "education" }], programmes: [{ id: "pr", name: "Programme one", stages: [{ id: "st", name: "Offer" }] }], opportunityTypes: [] },
    connections: { canChange: true, gateways: [{ provider: "RAZORPAY", name: "Razorpay", keyFields: [], currencies: "ALL", needs: [], messageSetup: "Switch on payments." }], connections: [{ id: "g", portalId: null, provider: "RAZORPAY", providerName: "Razorpay", name: "Main", mode: "TEST", status: "ACTIVE", isMain: true, checkedAt: at, checkOk: false, checkNote: "Not right", lastMessageAt: null, comparedAt: null, messageAddress: "https://crm.example.test/x", messageSetup: "Switch on payments.", keysSaved: ["keyId"] }] },
    settings: { settings: { refundRule: "SECOND", refundLimitMinor: 0, legalName: null, gstin: null, stateCode: null, address: { line1: null, line2: null, city: null, pincode: null }, receiptPrefix: "RCT", invoicePrefix: "INV", creditPrefix: "CRN", refundPrefix: "RFN", receiptNote: null }, canChange: true, adminCount: 1, gstReady: false },
  });
});

describe("the payment screens for staff", () => {
  it("draws every tab", () => {
    expect(draw(createElement(PortalPayments, { portalId: "p" }))).toContain("Discounts and vouchers");
    const charges = draw(createElement(ChargesTab, { portalId: null, test: false }));
    for (const words of ["Person One", "Example portal", "Late", "₹9,500", "A payment needs a look", "1–50 of 60"]) expect(charges).toContain(words);
    expect(draw(createElement(FeesTab, { portalId: null }))).toContain("All portals, Programme one");
    expect(draw(createElement(DiscountsTab, { portalId: null }))).toContain("EARLY50");
    expect(draw(createElement(RefundsTab, { portalId: null, test: false }))).toContain("Approve");
    expect(draw(createElement(ReportTab, { portalId: null, test: false }))).toContain("Late today");
  });
  it("draws one fee and one payment with what can be done", () => {
    const one = draw(createElement(ChargeWindow, { id: "c", onClose: () => undefined, onChanged: () => undefined }));
    for (const words of ["Record a payment", "Payment link", "Waive", "Merit", "Fee added", "RCT/26-27/00001"]) expect(one).toContain(words);
    const paid = draw(createElement(PaymentWindow, { id: "pay", onClose: () => undefined, onChanged: () => undefined }));
    for (const words of ["Refund", "Count it for the fee", "another amount", "Company One, Karnataka", "The payment arrived", "Decline"]) expect(paid).toContain(words);
  });
  it("offers nothing to somebody who may only look", () => {
    answers["charges/c"] = { ...(answers["charges/c"] as object), can: { change: false, decide: false } };
    answers.fees = { fees: [fee], canChange: false, gstReady: true };
    const one = draw(createElement(ChargeWindow, { id: "c", onClose: () => undefined, onChanged: () => undefined }));
    for (const words of ["Record a payment", "Waive<", "Give a discount"]) expect(one).not.toContain(words);
    expect(draw(createElement(FeesTab, { portalId: null }))).not.toContain("Add fee");
  });
  it("draws every window with a form, for a new one and for one that is there", () => {
    const nothing = () => undefined, small = { id: "c", onClose: nothing, onSaved: nothing }, data = answers as Record<string, any>, more = { choices: data.choices, portalId: null, onClose: nothing, onSaved: nothing };
    for (const entry of [null, fee, { ...fee, instalments: [{ name: "First", amountMinor: 500_000, dueDays: 0 }, { name: "Second", amountMinor: 500_000, dueDays: 30 }] }]) expect(draw(createElement(FeeWindow, { ...more, fee: entry as never, gstReady: true, next: 0 }))).toContain("Pay in instalments");
    for (const entry of [null, data.discounts.discounts[0]]) expect(draw(createElement(DiscountForm, { ...more, entry }))).toContain("Times per person");
    for (const row of [null, data.connections.connections[0]]) expect(draw(createElement(ConnectWindow, { row, gateways: data.connections.gateways, choices: data.choices, onClose: nothing, onSaved: nothing }))).toContain("Razorpay");
    expect(draw(createElement(RefundWindow, { ...small, offline: false, most: 100_050, currency: "INR" }))).toContain("1000.50");
    expect(draw(createElement(OfflineWindow, { ...small, openMinor: 950_000, currency: "INR" }))).toContain("9500");
    expect(draw(createElement(DueWindow, { ...small, dueOn: "2026-12-30" }))).toContain("2026-12-30");
    expect(draw(createElement(DiscountWindow, { ...small, portalId: "p", feeId: "f" }))).toContain("Give discount");
  });
  it("draws the settings page's two parts", () => {
    const gateways = draw(createElement(PaymentGateways));
    for (const words of ["Connect a gateway", "Not working", "Set it up"]) expect(gateways).toContain(words);
    const settings = draw(createElement(PaymentSettings));
    for (const words of ["only one admin", "GSTIN", "Credit notes"]) expect(settings).toContain(words);
  });
});

describe("the blocks of a portal page", () => {
  const block = (Part: (props: { node: never }) => ReactNode, props: object, mode: "builder" | "live") => {
    const document = starterDocument({ packKey: "education", name: "Example portal" });
    return renderToString(createElement(PortalSiteProvider as never, { page: { mode, document, language: "en", account: null, pageId: document.pages[0].id, param: null }, base: "" }, createElement(Part as never, { node: { id: "n", type: "x", props } })));
  };
  it("shows sample content in the builder and sends nothing", () => {
    expect(block(PaymentsBlock, { title: "Your fees" }, "builder")).toMatch(/Your fees[^]*Application fee[^]*₹1,500[^]*disabled/);
    expect(block(FeeTableBlock, { title: "Fees" }, "builder")).toContain("Registration fee");
    expect(block(PayReturnBlock, { ref: "r" }, "builder")).toContain("Paid. Thank you.");
    expect(block(PayLinkBlock, { token: "t" }, "builder")).toMatch(/Application fee[^]*disabled/);
  });
  it("starts with a placeholder on the real page, and never says paid before the server did", () => {
    for (const [Part, props] of [[PaymentsBlock, {}], [FeeTableBlock, {}], [PayLinkBlock, { token: "t" }]] as const) expect(block(Part as never, props, "live")).toContain("p-skeleton");
    const back = block(PayReturnBlock, { ref: "r" }, "live");
    expect(back).toContain("We are checking your payment");
    expect(back).not.toContain("Paid");
  });
});
