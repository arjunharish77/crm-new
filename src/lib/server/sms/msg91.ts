import { parseJson, safeCode, temporaryStatus, text, unclearProblem, unclearStatus, type SmsAdapter, type SmsProblem, type SmsReport, type SmsRequest } from "./types";

// MSG91. Not tried with a real account yet.
//  - With an MSG91 template: https://docs.msg91.com/sms/send-sms (POST /api/v5/flow, the key in a header, one
//    entry per recipient with the value of each ##name##). MSG91 adds the DLT ids kept with its template.
//    `sender` is from the older page, https://api.msg91.com/apidoc/textsms/send-sms-flow.php: it counts only
//    for a template set to take the sender from the request.
//  - Without one: the older plain API, https://api.msg91.com/apidoc/textsms/send-sms-v1.php (/api/v2/sendsms),
//    with DLT_TE_ID, https://msg91.com/help/check-your-sms-api-and-dlt-parameters. Sent as a POST form, so the
//    key and the text are never in an address.
//  - Error codes: https://msg91.com/help/what-are-the-reason-for-error-codes-received-under-the-api-failed
//  - Delivery reports: https://msg91.com/help/webhook-new/how-to-receive-sms-delivery-reports-via-webhook-new
//    (JSON, one per number, not signed: the secret address is the check).

const FLOW_URL = "https://control.msg91.com/api/v5/flow";
const PLAIN_URL = "https://api.msg91.com/api/v2/sendsms";
const TRANSACTIONAL_ROUTE = "4";

const REFUSED: Record<string, string> = {
  "101": "the number is missing", "102": "the text is missing", "106": "the auth key is missing", "201": "the auth key isn't right", "202": "the number isn't valid",
  "203": "the sender ID isn't valid, or the DLT entity ID is missing in your MSG91 account", "204": "the auth key may not send SMS", "207": "the auth key isn't right",
  "208": "our server's address is blocked in your MSG91 account", "209": "your account has no default route", "210": "the route couldn't be found", "211": "the DLT template ID is missing",
  "302": "your MSG91 account has expired", "303": "your MSG91 account is banned", "310": "the SMS is too long", "311": "the same SMS went to this number a few seconds ago",
  "400": "the MSG91 template ID isn't right, or the template is archived", "401": "the MSG91 template isn't approved yet", "402": "the text has a word that MSG91 blocks", "403": "the MSG91 template is switched off",
  "407": "international numbers are blocked in your MSG91 account", "418": "our server's address isn't on the allowed list of your MSG91 account", "421": "it has ended the service for your account",
  "602": "the route is switched off", "603": "the sender ID is blocked", "604": "the number isn't valid",
};
// Not about this SMS: worth another try.
const TEMPORARY: Record<string, string> = {
  "301": "your MSG91 account has no balance left", "306": "the route isn't available now", "506": "it had a problem", "601": "it had a problem",
};

const REPORTS: Record<string, { eventType: "DELIVERED" | "FAILED"; reason?: string }> = {
  "1": { eventType: "DELIVERED" }, "2": { eventType: "FAILED", reason: "It couldn't be delivered" }, "9": { eventType: "FAILED", reason: "The number is on the do-not-disturb list" },
  "16": { eventType: "FAILED", reason: "The phone company refused it" }, "25": { eventType: "FAILED", reason: "The phone company refused it" },
  "17": { eventType: "FAILED", reason: "The number is blocked in MSG91" }, "20": { eventType: "FAILED", reason: "The country is blocked in MSG91" },
};

// The characters an ordinary SMS can hold (GSM 03.38 with its extension); anything else needs a Unicode SMS.
const GSM = new Set("@£$¥èéùìòÇ\nØø\rÅåΔ_ΦΓΛΩΠΨΣΘΞÆæßÉ !\"#¤%&'()*+,-./0123456789:;<=>?¡ABCDEFGHIJKLMNOPQRSTUVWXYZÄÖÑܧ¿abcdefghijklmnopqrstuvwxyzäöñüà\f^{}\\[~]|€");
export const needsUnicode = (body: string) => [...body].some((char) => !GSM.has(char));

export const msg91: SmsAdapter = {
  type: "MSG91",
  request({ recipient, body, sender, secrets, dlt }): SmsRequest {
    const mobiles = recipient.replace(/\D/g, "");
    const authkey = String(secrets.authKey ?? "");
    if (dlt.msg91) {
      return {
        url: FLOW_URL, method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json", authkey },
        body: JSON.stringify({ template_id: dlt.msg91.templateId, sender, short_url: "0", recipients: [{ ...dlt.msg91.variables, mobiles }] }),
      };
    }
    const form = new URLSearchParams({
      authkey, mobiles, message: body, sender, route: TRANSACTIONAL_ROUTE, response: "json",
      country: recipient.startsWith("+91") ? "91" : recipient.startsWith("+1") ? "1" : "0",
    });
    if (needsUnicode(body)) form.set("unicode", "1");
    if (dlt.templateId) form.set("DLT_TE_ID", dlt.templateId);
    return { url: PLAIN_URL, method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" }, body: form.toString() };
  },
  answer({ status, ok, text: raw }) {
    const parsed = parseJson(raw);
    // The two documentation pages show the answer with and without "data" around it.
    const said = parsed?.data && typeof parsed.data === "object" ? parsed.data : parsed;
    if (ok && String(said?.type).toLowerCase() === "success") return { providerMessageId: /^[A-Za-z0-9_-]{6,100}$/.test(text(said.message)) ? text(said.message) : null, error: null };
    const code = safeCode(said?.code) ?? safeCode(said?.apiError);
    const problem = (temporary: boolean, words: string): SmsProblem => ({ temporary, code, text: words });
    if (code && TEMPORARY[code]) return { providerMessageId: null, error: problem(true, TEMPORARY[code]) };
    if (code && REFUSED[code]) return { providerMessageId: null, error: problem(false, REFUSED[code]) };
    if (temporaryStatus(status)) return { providerMessageId: null, error: problem(true, "it can't take SMS now") };
    if (status === 401) return { providerMessageId: null, error: problem(false, "the auth key isn't right") };
    // Its own "error" is a no, whatever the number beside it. Without one it may have taken the SMS.
    if (unclearStatus(status) && !(ok && String(said?.type).toLowerCase() === "error")) return { providerMessageId: null, error: unclearProblem(status >= 500 ? String(status) : null) };
    return { providerMessageId: null, error: problem(false, said ? "it gave no reason we know" : "its answer couldn't be read") };
  },
  report(payload): SmsReport | null {
    const status = text(payload.status);
    const known = REPORTS[status];
    if (!known) return null;
    return {
      providerMessageId: text(payload.requestId) || null, eventType: known.eventType, from: null,
      detail: { status, ...(known.reason ? { reason: known.reason } : {}) },
    };
  },
};
