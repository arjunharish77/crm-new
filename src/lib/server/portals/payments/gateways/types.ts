import { createHash, timingSafeEqual } from "node:crypto";
import type { Gateway } from "@/lib/portals/payments";
import { safeOutboundFetch } from "@/lib/server/safe-fetch";

// One shape for every payment gateway. An adapter only translates: it never decides whether a fee is paid and never
// touches the database. Card details never pass through here: the person pays on the gateway's own page.
//
// NOT TRIED WITH A REAL ACCOUNT: all five adapters are written from the gateways' public documentation (30 Dec 2026)
// and tested against made-up replies only. Try each with a test account before a client uses it.

export type GatewayCall = (url: string, init: { method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ status: number; ok: boolean; text: string }>;
export type GatewayContext = { mode: "TEST" | "LIVE"; keys: Record<string, string>; call: GatewayCall };
export type OrderInput = {
  reference: string; amountMinor: number; currency: string; description: string;
  payer: { id: string; name: string; email: string | null; phone: string | null };
  /** Where the person comes back to, and where the gateway sends its message. */
  returnUrl: string; notifyUrl: string; expiresAt: Date;
};
/** The gateway's own page. With `fields` the browser has to send them there as a form (PayU). */
export type HostedPage = { gatewayOrderId: string; url: string; fields?: Record<string, string> };
export type PaymentRef = { reference: string; gatewayOrderId: string | null; gatewayPaymentId: string | null; amountMinor: number; currency: string; customerId: string };
export type RefundRef = { reference: string; gatewayRefundId: string | null; amountMinor: number; currency: string; payment: PaymentRef };
/** OPEN: nothing paid yet, it still can be. PENDING: the bank hasn't decided. */
export type PaymentFacts = { state: "PAID" | "PENDING" | "OPEN" | "FAILED" | "EXPIRED"; amountMinor: number | null; currency: string | null; gatewayPaymentId: string | null; method: string | null; failure: string | null };
/** NONE: the gateway knows no refund with our number. */
export type RefundFacts = { state: "PROCESSING" | "DONE" | "FAILED" | "NONE"; gatewayRefundId: string | null; failure: string | null };
export type GatewayMessage = {
  /** The same message twice has the same key. Always from what the signature covers, never from an unsigned header. */
  dedupeKey: string; type: string; reference: string | null; gatewayOrderId: string | null;
  payment: PaymentFacts | null;
  refund: (RefundFacts & { reference: string | null; gatewayPaymentId: string | null; amountMinor: number | null }) | null;
  /** True when the message alone isn't enough (old, not fully signed): the CRM asks the gateway itself before it counts. */
  needsCheck: boolean;
};
export type KeyField = { key: string; label: string; help?: string; secret: boolean };
export interface GatewayAdapter {
  provider: Gateway;
  keyFields: KeyField[];
  currencies: readonly string[] | "ALL";
  /** What its payment page can't do without. */
  needs: ReadonlyArray<"email" | "phone">;
  /** How long its page stays open. */
  expiryMinutes: number;
  /** The same page can be opened again. Otherwise every visit is a new try. */
  reusable: boolean;
  /** Its page is reached with a signed form; making it again asks the gateway nothing. */
  sendsForm?: boolean;
  /** What to switch on at the gateway for our address. */
  messageSetup: string;
  createOrder(context: GatewayContext, input: OrderInput): Promise<HostedPage>;
  fetchStatus(context: GatewayContext, payment: PaymentRef): Promise<PaymentFacts>;
  /** Closes a page that shouldn't be paid any more. Best effort. */
  cancelOrder?(context: GatewayContext, payment: PaymentRef): Promise<void>;
  /** Sending the same refund twice (same reference) never gives money back twice. */
  startRefund(context: GatewayContext, refund: RefundRef): Promise<RefundFacts>;
  fetchRefund(context: GatewayContext, refund: RefundRef): Promise<RefundFacts>;
  /** For a gateway whose key says itself whether it is for practice or real money: what is wrong when it is the other one. Such a key is never saved. */
  wrongMode?(mode: "TEST" | "LIVE", keys: Record<string, string>): string | null;
  /** Null when the keys are right, else what is wrong with them. */
  checkKeys(context: GatewayContext): Promise<string | null>;
  /** Null: it isn't from the gateway (wrong or missing signature). `raw` is the body exactly as received. */
  readMessage(keys: Record<string, string>, message: { raw: Buffer; headers: Headers; now: Date }): GatewayMessage | null;
}

/** REFUSED: the gateway said no, nothing happened. UNREACHABLE: no answer, it may have happened. */
export class GatewayError extends Error {
  constructor(readonly kind: "REFUSED" | "UNREACHABLE", message: string, readonly status = 0) { super(message); this.name = "GatewayError"; }
}
export const gatewayCall: GatewayCall = async (url, init) => {
  const { status, ok, text } = await safeOutboundFetch(url, init, { timeoutMs: 15_000, maxResponseBytes: 1024 * 1024 });
  return { status, ok, text };
};

// Reasons are shown to staff, so anything long enough to be a key or a token is left out.
export const shortReason = (value: unknown): string | null => {
  const text = typeof value === "string" ? value.replace(/[A-Za-z0-9_+/=-]{24,}/g, "…").replace(/\s+/g, " ").trim().slice(0, 200) : "";
  return text || null;
};
export async function askJson(context: GatewayContext, url: string, init: Parameters<GatewayCall>[1], reasonOf: (body: any) => unknown, allow: number[] = []): Promise<{ status: number; body: any }> {
  let answer: Awaited<ReturnType<GatewayCall>>;
  try { answer = await context.call(url, init); } catch { throw new GatewayError("UNREACHABLE", "The gateway didn't answer."); }
  let body: any = null;
  try { body = JSON.parse(answer.text); } catch { /* handled below */ }
  if (answer.ok || allow.includes(answer.status)) {
    // An answer that can't be read may still have done something.
    if (body === null) throw new GatewayError("UNREACHABLE", "The gateway's answer couldn't be read.", answer.status);
    return { status: answer.status, body };
  }
  const unsure = answer.status >= 500 || answer.status === 408 || answer.status === 409 || answer.status === 429;
  const reason = answer.status === 401 || answer.status === 403 ? "The gateway refused the keys." : shortReason(reasonOf(body)) ?? `The gateway refused it (${answer.status}).`;
  throw new GatewayError(unsure ? "UNREACHABLE" : "REFUSED", reason, answer.status);
}

export const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
/** Compares in the same time whatever is different. */
export function sameText(a: string | null | undefined, b: string): boolean {
  const given = createHash("sha256").update(a ?? "").digest(), wanted = createHash("sha256").update(b).digest();
  return timingSafeEqual(given, wanted) && typeof a === "string" && a.length > 0;
}
export const basic = (user: string, password = "") => `Basic ${Buffer.from(`${user}:${password}`).toString("base64")}`;
export function parseJson(raw: Buffer): any {
  try { const value = JSON.parse(raw.toString("utf8")); return value && typeof value === "object" && !Array.isArray(value) ? value : null; } catch { return null; }
}
export const str = (value: unknown): string | null => (typeof value === "string" && value ? value.slice(0, 200) : typeof value === "number" ? String(value) : null);
export const upper = (value: unknown): string | null => str(value)?.toUpperCase() ?? null;
export const whole = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);
/** The gateways' words for how somebody paid → ours. */
export function methodOf(value: unknown): string | null {
  const word = upper(value)?.replace(/[^A-Z]/g, "");
  if (!word) return null;
  if (["CARD", "CC", "DC", "CREDITCARD", "DEBITCARD"].includes(word)) return "CARD";
  if (word.startsWith("UPI")) return "UPI";
  if (["NB", "NETBANKING"].includes(word)) return "NETBANKING";
  if (["WALLET", "CASHCARD", "APP"].includes(word)) return "WALLET";
  if (word.includes("EMI")) return "EMI";
  if (["PAYLATER", "BNPL", "CONSUMERFINANCE"].includes(word)) return "PAY_LATER";
  if (["BANKTRANSFER", "NEFTRTGS", "NEFT", "RTGS"].includes(word)) return "BANK_TRANSFER";
  return "OTHER";
}
export const facts = (state: PaymentFacts["state"], more: Partial<PaymentFacts> = {}): PaymentFacts => ({ state, amountMinor: null, currency: null, gatewayPaymentId: null, method: null, failure: null, ...more });
export const refundFacts = (state: RefundFacts["state"], more: Partial<RefundFacts> = {}): RefundFacts => ({ state, gatewayRefundId: null, failure: null, ...more });
