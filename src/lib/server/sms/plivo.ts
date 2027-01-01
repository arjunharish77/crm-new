import { createHmac, timingSafeEqual } from "node:crypto";
import { asNumber, parseJson, safeCode, temporaryStatus, text, unclearProblem, unclearStatus, type SmsAdapter, type SmsProblem, type SmsReport, type SmsRequest } from "./types";

// Plivo for SMS, with its own keys: apart from the phone system's Plivo account (src/lib/server/plivo.ts).
// Not tried with a real account yet.
//  - Send: https://www.plivo.com/docs/messaging/api/message/send-a-message
//  - No DLT ids: Plivo's dlt_* fields are retired and it sends to India over the international route only,
//    https://www.plivo.com/docs/messaging/concepts/dlt-registration-process
//  - Reports: https://www.plivo.com/docs/messaging/api/message/message-status-callbacks
//  - Error codes: https://www.plivo.com/docs/messaging/troubleshooting/error-codes
//  - Signatures: V3 (https://www.plivo.com/docs/voice/concepts/signature-validation). The page for messages
//    still describes V2 (https://docs.plivo.com/docs/messaging/concepts/signature-validation), so V2 is taken
//    when a report has no V3 one. V2 doesn't cover the fields; the secret address does its part there.

const REPORT_REASONS: Record<string, string> = {
  "10": "The phone company refused the text", "20": "A network problem", "30": "It was held back as spam", "40": "The sender isn't valid", "50": "The number isn't valid", "70": "The number isn't in use",
  "80": "The phone is off or out of reach", "90": "No route to this number", "100": "The phone company doesn't allow it", "110": "The SMS is too long", "150": "The number is on the do-not-disturb list",
  "160": "A DLT registration problem", "200": "The person replied STOP", "300": "it couldn't be sent", "420": "It waited too long", "450": "The country is switched off in Plivo",
  "451": "Plivo's hourly limit was reached", "452": "Plivo held it back as unusual", "900": "Your Plivo account has no balance left", "910": "Your Plivo account is switched off",
};

const same = (expected: string, given: string) => {
  const a = Buffer.from(expected), b = Buffer.from(given.trim());
  return a.length === b.length && timingSafeEqual(a, b);
};

export function verifyPlivoV2(url: string, nonce: string | null, signature: string | null, authToken: string): boolean {
  if (!nonce || !signature || nonce.length > 200 || signature.length > 2000) return false;
  const { protocol, host, pathname } = new URL(url);
  const expected = createHmac("sha256", authToken).update(`${protocol}//${host}${pathname}${nonce}`).digest("base64");
  return signature.split(",").some((candidate) => same(expected, candidate));
}

export const plivoSms: SmsAdapter = {
  type: "PLIVO",
  request({ recipient, body, sender, config, secrets, statusCallback }): SmsRequest {
    return {
      url: `https://api.plivo.com/v1/Account/${encodeURIComponent(String(config.authId ?? ""))}/Message/`, method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Basic ${Buffer.from(`${config.authId}:${secrets.authToken}`).toString("base64")}` },
      body: JSON.stringify({ src: sender, dst: recipient, text: body, type: "sms", ...(statusCallback ? { url: statusCallback, method: "POST" } : {}) }),
    };
  },
  answer({ status, ok, text: raw }) {
    const parsed = parseJson(raw);
    const id = Array.isArray(parsed?.message_uuid) ? parsed.message_uuid[0] : parsed?.message_uuid;
    if (ok && text(id)) return { providerMessageId: text(id), error: null };
    const problem = (temporary: boolean, words: string): { providerMessageId: null; error: SmsProblem } => ({ providerMessageId: null, error: { temporary, code: status >= 400 ? String(status) : null, text: words } });
    if (temporaryStatus(status)) return problem(true, "it can't take SMS now");
    if (unclearStatus(status)) return { providerMessageId: null, error: unclearProblem(status >= 500 ? String(status) : null) };
    if (status === 402) return problem(true, "your Plivo account has no balance left");
    if (status === 401 || status === 403) return problem(false, "the Auth ID or the auth token isn't right");
    if (status === 404) return problem(false, "the Auth ID isn't right");
    return problem(false, status >= 400 ? "the number, the sender or the text isn't right" : "its answer couldn't be read");
  },
  report(payload): SmsReport | null {
    // A long SMS is reported part by part; the first part's id is the one we were given.
    const providerMessageId = text(payload.ParentMessageUUID) || text(payload.MessageUUID) || null;
    const status = text(payload.Status).toLowerCase();
    if (!status && text(payload.From) && payload.Text !== undefined) return { providerMessageId, eventType: "INBOUND", from: asNumber(payload.From), detail: { text: text(payload.Text) } };
    const eventType = ({ delivered: "DELIVERED", failed: "FAILED", undelivered: "UNDELIVERED" } as const)[status];
    if (!eventType) return null;
    const errorCode = eventType === "DELIVERED" ? null : safeCode(payload.ErrorCode);
    return { providerMessageId, eventType, from: null, detail: { status, ...(errorCode ? { errorCode, reason: REPORT_REASONS[errorCode] ?? "It couldn't be delivered" } : {}) } };
  },
  async verify({ url, form, headers, secrets }) {
    const authToken = String(secrets.authToken ?? "");
    if (!authToken) return false;
    const v3 = headers.get("x-plivo-signature-v3");
    if (!v3) return verifyPlivoV2(url, headers.get("x-plivo-signature-v2-nonce"), headers.get("x-plivo-signature-v2"), authToken);
    // The one V3 check in the CRM. Loaded when needed: that file is the phone system's.
    const { verifyPlivoV3Signature } = await import("@/lib/server/plivo");
    return verifyPlivoV3Signature(url, form, headers.get("x-plivo-signature-v3-nonce"), v3, authToken);
  },
};
