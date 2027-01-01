import { createHmac, timingSafeEqual } from "node:crypto";
import { asNumber, parseJson, safeCode, temporaryStatus, text, unclearProblem, unclearStatus, type SmsAdapter, type SmsProblem, type SmsReport, type SmsRequest } from "./types";

// Twilio. Not tried with a real account yet.
//  - Send, and the statuses: https://www.twilio.com/docs/messaging/api/message-resource
//  - Error answers: https://www.twilio.com/docs/usage/twilios-response, codes https://www.twilio.com/docs/api/errors
//  - Signature: https://www.twilio.com/docs/usage/webhooks/webhooks-security (the address, then each form field's
//    name and value in alphabetical order, HMAC-SHA1 with the auth token, base64). That is why the auth token is
//    asked for and not an API key.
//  - India: https://www.twilio.com/en-us/guidelines/in/sms (the DLT sender is registered with Twilio; the
//    message request has no field for DLT ids).

const REFUSED: Record<string, string> = {
  "20003": "the account SID or the auth token isn't right", "20404": "the account SID isn't right", "21211": "the number isn't valid", "21212": "the sender isn't valid", "21408": "SMS to this country is switched off in Twilio",
  "21602": "the text is missing", "21603": "the sender is missing", "21606": "the sender can't send SMS", "21608": "a trial account can only send to numbers verified in Twilio", "21610": "the person replied STOP",
  "21612": "this sender can't reach this number", "21614": "the number isn't a mobile number", "21617": "the SMS is too long", "21659": "the sender isn't a Twilio number of yours",
};
const TEMPORARY = new Set(["20429", "20500", "20503", "21611"]);
const REPORT_REASONS: Record<string, string> = {
  "30001": "Too many SMS were waiting", "30002": "Your Twilio account is switched off", "30003": "The phone is off or out of reach", "30004": "The number blocks this SMS", "30005": "The number isn't in use",
  "30006": "The number is a landline, or can't be reached", "30007": "It was held back as spam", "30008": "The phone company gave no reason",
};

/** `form` with every field as it came; a field that comes more than once counts each different value. */
export function twilioSignature(url: string, form: URLSearchParams, authToken: string): string {
  const signed = [...new Set(form.keys())].sort().map((key) => [...new Set(form.getAll(key))].sort().map((value) => key + value).join("")).join("");
  return createHmac("sha1", authToken).update(url + signed, "utf8").digest("base64");
}

export const twilio: SmsAdapter = {
  type: "TWILIO",
  request({ recipient, body, sender, config, secrets, statusCallback }): SmsRequest {
    const form = new URLSearchParams({ To: recipient, Body: body, [/^MG[0-9a-fA-F]{32}$/.test(sender) ? "MessagingServiceSid" : "From"]: sender });
    if (statusCallback) form.set("StatusCallback", statusCallback);
    return {
      url: `https://api.twilio.com/2010-04-01/Accounts/${encodeURIComponent(String(config.accountSid ?? ""))}/Messages.json`, method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Authorization: `Basic ${Buffer.from(`${config.accountSid}:${secrets.authToken}`).toString("base64")}` },
      body: form.toString(),
    };
  },
  answer({ status, ok, text: raw }) {
    const parsed = parseJson(raw);
    const failedAtOnce = ok && ["failed", "undelivered", "canceled"].includes(text(parsed?.status));
    if (ok && text(parsed?.sid) && !failedAtOnce) return { providerMessageId: text(parsed?.sid), error: null };
    const code = safeCode(ok ? parsed?.error_code : parsed?.code);
    const problem = (temporary: boolean, words: string): { providerMessageId: null; error: SmsProblem } => ({ providerMessageId: null, error: { temporary, code, text: words } });
    if (code && REFUSED[code]) return problem(false, REFUSED[code]);
    if (temporaryStatus(status) || (code && TEMPORARY.has(code))) return problem(true, "it can't take SMS now");
    if (status === 401 || status === 403) return problem(false, "the account SID or the auth token isn't right");
    if (failedAtOnce) return problem(false, (code && REPORT_REASONS[code]) || "it couldn't be sent");
    if (unclearStatus(status)) return { providerMessageId: null, error: unclearProblem(status >= 500 ? code ?? String(status) : null) };
    return problem(false, parsed ? "it gave no reason we know" : "its answer couldn't be read");
  },
  report(payload): SmsReport | null {
    const providerMessageId = text(payload.MessageSid) || text(payload.SmsSid) || null;
    const status = text(payload.MessageStatus || payload.SmsStatus).toLowerCase();
    if (status === "received" || status === "receiving") return { providerMessageId, eventType: "INBOUND", from: asNumber(payload.From), detail: { text: text(payload.OptOutType).toUpperCase() === "STOP" ? "STOP" : text(payload.Body) } };
    const eventType = ({ delivered: "DELIVERED", failed: "FAILED", undelivered: "UNDELIVERED" } as const)[status];
    if (!eventType) return null;
    const errorCode = eventType === "DELIVERED" ? null : safeCode(payload.ErrorCode);
    return { providerMessageId, eventType, from: null, detail: { status, ...(errorCode ? { errorCode, reason: REPORT_REASONS[errorCode] ?? "It couldn't be delivered" } : {}) } };
  },
  verify({ url, form, headers, secrets }) {
    const authToken = String(secrets.authToken ?? ""), given = headers.get("x-twilio-signature");
    if (!authToken || !given) return false;
    const a = Buffer.from(twilioSignature(url, form, authToken)), b = Buffer.from(given);
    return a.length === b.length && timingSafeEqual(a, b);
  },
};
