import { createHmac, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";

// MSG91, Plivo and Twilio with made-up answers: nothing here reaches a provider. Keys are made at run time.
vi.mock("server-only", () => ({}));
const { query, queryOne, webApi } = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), webApi: vi.fn() }));
vi.mock("@/lib/server/safe-fetch", () => ({ safeOutboundFetch: webApi, safeOutboundStream: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query, queryOne, execute: vi.fn(), queryAsSystem: vi.fn(), queryOneAsSystem: vi.fn(), executeAsSystem: vi.fn(), jsonbParam: (value: unknown) => value }));

import { codeText } from "@/lib/communication-copy/codes";
import { cleanSmsConfig, smsConfigProblem, SMS_CONNECTORS, SMS_PROVIDERS } from "@/lib/sms/providers";
import { matchSmsTemplate, SMS_CODE_DEFAULT_TEXT, smsFields, smsTemplateProblem, smsTemplateSettings } from "@/lib/sms/template-settings";
import { sendUnqueuedMessage } from "@/lib/server/communications";
import { sendConnectorSms, smsAdapter, smsTransport } from "@/lib/server/sms";
import { dltForSms } from "@/lib/server/sms/dlt";
import { msg91, needsUnicode } from "@/lib/server/sms/msg91";
import { plivoSms } from "@/lib/server/sms/plivo";
import { twilio, twilioSignature } from "@/lib/server/sms/twilio";
import { NO_DLT } from "@/lib/server/sms/types";
import { isPermanentSendError } from "@/lib/server/smtp-sender";
import { isUnclearSendError } from "@/lib/server/unclear-send";

const secret = () => randomUUID().replaceAll("-", "");
const TO = "+919800000001";
const CODE = "482913";
const BODY = `${CODE} is your sign-in code.`;
const CALLBACK = "https://crm.example.com/api/communications/webhooks/provider/p1/token";

const setups = {
  MSG91: { config: { senderId: "CAMPUS", dltEntityId: "110000001" } as Record<string, string>, secretConfig: { authKey: secret() } as Record<string, string> },
  PLIVO: { config: { senderId: "+14150000000", authId: secret().slice(0, 20) } as Record<string, string>, secretConfig: { authToken: secret() } as Record<string, string> },
  TWILIO: { config: { senderId: "+14150000000", accountSid: `AC${secret()}` } as Record<string, string>, secretConfig: { authToken: secret() } as Record<string, string> },
};
type Type = keyof typeof setups;

const realFetch = smsTransport.fetch;
afterEach(() => { smsTransport.fetch = realFetch; query.mockReset(); queryOne.mockReset(); webApi.mockReset(); });

function answers(status: number, body: unknown) {
  const calls: { url: string; init: any }[] = [];
  smsTransport.fetch = (async (url: string, init: any) => {
    calls.push({ url: String(url), init });
    return { status, ok: status >= 200 && status < 300, headers: new Headers(), text: typeof body === "string" ? body : JSON.stringify(body), truncated: false };
  }) as unknown as typeof smsTransport.fetch;
  return calls;
}
const send = (type: Type, extra: Record<string, unknown> = {}) =>
  sendConnectorSms({ provider: { providerType: type, ...setups[type] }, sender: setups[type].config.senderId, recipient: TO, body: BODY, dlt: NO_DLT, statusCallback: null, ...extra });
const failure = async (work: Promise<unknown>) => work.then(() => { throw new Error("it was sent"); }, (error: Error) => error);

describe("the fields of each provider", () => {
  it("accepts a full setup and names what is missing", () => {
    for (const type of SMS_CONNECTORS) {
      expect(smsConfigProblem(type, setups[type].config, setups[type].secretConfig)).toBeNull();
      expect(smsConfigProblem(type, {}, {})).toMatch(/^Fill in /);
      expect(smsConfigProblem(type, setups[type].config, {})).toMatch(/^Fill in Auth (key|token)\.$/);
      expect(smsConfigProblem(type, setups[type].config, {}, true)).toBeNull();
    }
    expect(smsConfigProblem("TWILIO", { ...setups.TWILIO.config, senderId: `MG${secret()}` }, setups.TWILIO.secretConfig)).toBeNull();
    expect(smsConfigProblem("MSG91", { ...setups.MSG91.config, dltEntityId: "" }, setups.MSG91.secretConfig)).toBeNull();
  });
  it("refuses an id that could change the address it goes to", () => {
    expect(smsConfigProblem("PLIVO", { ...setups.PLIVO.config, authId: "../../v2/Account" }, setups.PLIVO.secretConfig)).toBeTruthy();
    expect(smsConfigProblem("TWILIO", { ...setups.TWILIO.config, accountSid: "AC/../x" }, setups.TWILIO.secretConfig)).toBeTruthy();
  });
  it("keeps only the known settings, and no secret among them", () => {
    expect(cleanSmsConfig("MSG91", { senderId: " CAMPUS ", authKey: "x", endpointUrl: "https://example.com", dltEntityId: "" })).toEqual({ senderId: "CAMPUS" });
    for (const type of SMS_CONNECTORS) expect(SMS_PROVIDERS[type].fields.filter((field) => field.secret)).toHaveLength(1);
  });
});

describe("requests", () => {
  it("MSG91 with its template: the key in a header, the values by name", async () => {
    const calls = answers(200, { type: "success", message: "3563626b6f70313233343536" });
    const sent = await send("MSG91", { dlt: { entityId: null, templateId: "1107", msg91: { templateId: "flow1234", variables: { OTP: CODE, mobiles: "1" } } } });
    expect(sent.providerMessageId).toBe("3563626b6f70313233343536");
    expect(calls[0].url).toBe("https://control.msg91.com/api/v5/flow");
    expect(calls[0].init.headers.authkey).toBe(setups.MSG91.secretConfig.authKey);
    expect(JSON.parse(calls[0].init.body)).toEqual({ template_id: "flow1234", sender: "CAMPUS", short_url: "0", recipients: [{ OTP: CODE, mobiles: "919800000001" }] });
  });
  it("MSG91 without one: a form with the DLT id, and Unicode only when it is needed", async () => {
    const calls = answers(200, { type: "success", message: "request123" });
    await send("MSG91", { dlt: { entityId: "1", templateId: "1107000", msg91: null } });
    await send("MSG91", { body: "नमस्ते", recipient: "+447700900123" });
    const [plain, hindi] = calls.map((call) => new URLSearchParams(call.init.body));
    expect(calls[0].url).toBe("https://api.msg91.com/api/v2/sendsms");
    expect(calls[0].url).not.toContain("authkey");
    expect(Object.fromEntries(plain)).toMatchObject({ mobiles: "919800000001", message: BODY, sender: "CAMPUS", route: "4", country: "91", DLT_TE_ID: "1107000" });
    expect(plain.has("unicode")).toBe(false);
    expect(Object.fromEntries(hindi)).toMatchObject({ message: "नमस्ते", unicode: "1", country: "0", mobiles: "447700900123" });
    expect(hindi.has("DLT_TE_ID")).toBe(false);
    expect([needsUnicode("Fee: €5 [paid] ~ {ok}"), needsUnicode("₹500"), needsUnicode("Hi 🙂")]).toEqual([false, true, true]);
  });
  it("Plivo", async () => {
    const calls = answers(202, { message: "message(s) queued", message_uuid: ["db3ce55a"], api_id: "x" });
    expect(await send("PLIVO", { statusCallback: CALLBACK, body: "नमस्ते 🙂" })).toEqual({ providerMessageId: "db3ce55a" });
    expect(calls[0].url).toBe(`https://api.plivo.com/v1/Account/${setups.PLIVO.config.authId}/Message/`);
    expect(JSON.parse(calls[0].init.body)).toEqual({ src: "+14150000000", dst: TO, text: "नमस्ते 🙂", type: "sms", url: CALLBACK, method: "POST" });
    const [id, token] = Buffer.from(calls[0].init.headers.Authorization.replace("Basic ", ""), "base64").toString().split(":");
    expect([id, token]).toEqual([setups.PLIVO.config.authId, setups.PLIVO.secretConfig.authToken]);
  });
  it("Twilio, from a number or from a messaging service", async () => {
    const calls = answers(201, { sid: "SM1", status: "queued", error_code: null });
    expect(await send("TWILIO", { statusCallback: CALLBACK, body: "नमस्ते" })).toEqual({ providerMessageId: "SM1" });
    const service = `MG${secret()}`;
    await send("TWILIO", { sender: service });
    expect(calls[0].url).toBe(`https://api.twilio.com/2010-04-01/Accounts/${setups.TWILIO.config.accountSid}/Messages.json`);
    expect(Object.fromEntries(new URLSearchParams(calls[0].init.body))).toEqual({ To: TO, From: "+14150000000", Body: "नमस्ते", StatusCallback: CALLBACK });
    expect(Object.fromEntries(new URLSearchParams(calls[1].init.body))).toEqual({ To: TO, MessagingServiceSid: service, Body: BODY });
  });
});

describe("errors", () => {
  // Each answer repeats the number, the text and a key, as a real one might.
  const noisy = (type: Type, body: Record<string, unknown>) => ({ ...body, more_info: `${TO} ${BODY} ${Object.values(setups[type].secretConfig)[0]}` });
  const cases: [Type, number, Record<string, unknown>, boolean][] = [
    ["MSG91", 200, { type: "error", message: BODY, code: "202" }, true],
    ["MSG91", 200, { type: "error", message: BODY, code: 203 }, true],
    ["MSG91", 401, { type: "error", message: BODY, code: "207" }, true],
    ["MSG91", 200, { type: "error", message: BODY, code: "211" }, true],
    ["MSG91", 200, { type: "error", message: BODY, code: "301" }, false],
    ["MSG91", 200, { type: "error", message: BODY }, true],
    ["PLIVO", 400, { error: BODY }, true],
    ["PLIVO", 401, { error: BODY }, true],
    ["PLIVO", 404, { error: BODY }, true],
    ["PLIVO", 429, { error: BODY }, false],
    ["PLIVO", 503, { error: BODY }, false],
    ["TWILIO", 400, { code: 21211, message: BODY, status: 400 }, true],
    ["TWILIO", 400, { code: 21606, message: BODY, status: 400 }, true],
    ["TWILIO", 401, { code: 20003, message: BODY, status: 401 }, true],
    ["TWILIO", 429, { code: 20429, message: BODY, status: 429 }, false],
    ["TWILIO", 400, { code: 21611, message: BODY, status: 400 }, false],
    ["TWILIO", 201, { sid: "SM1", status: "failed", error_code: 30007, body: BODY }, true],
  ];
  it.each(cases)("%s %i %o", async (type, status, body, permanent) => {
    answers(status, noisy(type, body));
    const error = await failure(send(type));
    expect(isPermanentSendError(error)).toBe(permanent);
    expect(error.message).toMatch(permanent ? /^SMS_REFUSED: / : /^SMS_TEMPORARY: /);
    expect(codeText(error.message)).not.toMatch(/SMS_|undefined/);
    expectNothingLeaks(type, error);
  });
  it.each(SMS_CONNECTORS)("%s: an answer that isn't readable, and no answer", async (type) => {
    answers(200, `<html>${BODY}</html>`);
    const strange = await failure(send(type));
    expect([isPermanentSendError(strange), isUnclearSendError(strange)]).toEqual([false, true]); // It may have gone out: sending again could send it twice.
    expectNothingLeaks(type, strange);
    smsTransport.fetch = (async () => { throw new Error(`connect failed ${BODY} ${Object.values(setups[type].secretConfig)[0]}`); }) as unknown as typeof smsTransport.fetch;
    const silent = await failure(send(type));
    expect([isPermanentSendError(silent), isUnclearSendError(silent)]).toEqual([false, true]);
    expect(silent.cause).toBeUndefined();
    expectNothingLeaks(type, silent);
  });
  it("never calls a provider that isn't set up", async () => {
    const calls = answers(200, {});
    const error = await failure(sendConnectorSms({ provider: { providerType: "TWILIO", config: {}, secretConfig: {} }, sender: "", recipient: TO, body: BODY, dlt: NO_DLT, statusCallback: null }));
    expect(isPermanentSendError(error)).toBe(true);
    expect(calls).toHaveLength(0);
  });
  function expectNothingLeaks(type: Type, error: Error) {
    const seen = `${error.message} ${error.stack ?? ""}`;
    for (const value of [CODE, TO.slice(3), ...Object.values(setups[type].secretConfig)]) expect(seen).not.toContain(value);
  }
});

describe("delivery reports", () => {
  it("MSG91", () => {
    expect(msg91.report({ requestId: "r1", telNum: "919800000001", status: "1" })).toEqual({ providerMessageId: "r1", eventType: "DELIVERED", from: null, detail: { status: "1" } });
    expect(msg91.report({ requestId: "r1", telNum: "919800000001", status: 9, failureReason: BODY })).toMatchObject({ eventType: "FAILED", detail: { reason: expect.stringContaining("do-not-disturb") } });
    expect(msg91.report({ requestId: "r1", status: "0" })).toBeNull();
    expect(msg91.verify).toBeUndefined();
  });
  it("Plivo", () => {
    expect(plivoSms.report({ MessageUUID: "m1", Status: "delivered", To: "1" })).toEqual({ providerMessageId: "m1", eventType: "DELIVERED", from: null, detail: { status: "delivered" } });
    expect(plivoSms.report({ MessageUUID: "m2", ParentMessageUUID: "m1", Status: "undelivered", ErrorCode: "30" })).toMatchObject({ providerMessageId: "m1", eventType: "UNDELIVERED", detail: { errorCode: "30", reason: "It was held back as spam" } });
    expect(plivoSms.report({ MessageUUID: "m1", Status: "sent" })).toBeNull();
    expect(plivoSms.report({ MessageUUID: "m3", From: "919800000001", To: "14150000000", Text: "STOP" })).toMatchObject({ eventType: "INBOUND", from: TO, detail: { text: "STOP" } });
  });
  it("Twilio", () => {
    expect(twilio.report({ MessageSid: "SM1", MessageStatus: "delivered", To: TO })).toEqual({ providerMessageId: "SM1", eventType: "DELIVERED", from: null, detail: { status: "delivered" } });
    expect(twilio.report({ MessageSid: "SM1", MessageStatus: "failed", ErrorCode: "30006" })).toMatchObject({ eventType: "FAILED", detail: { errorCode: "30006" } });
    expect(twilio.report({ MessageSid: "SM1", MessageStatus: "sent" })).toBeNull();
    expect(twilio.report({ MessageSid: "SM2", SmsStatus: "received", From: TO, Body: "Stop please", OptOutType: "STOP" })).toMatchObject({ eventType: "INBOUND", from: TO, detail: { text: "STOP" } });
  });
});

describe("signatures", () => {
  const form = new URLSearchParams({ MessageSid: "SM1", MessageStatus: "delivered", To: TO, Body: "नमस्ते" });
  it("Twilio: the address and the sorted fields", async () => {
    const authToken = secret();
    const signed = [...form.keys()].sort().map((key) => key + form.get(key)).join("");
    const signature = createHmac("sha1", authToken).update(CALLBACK + signed).digest("base64");
    expect(twilioSignature(CALLBACK, form, authToken)).toBe(signature);
    const check = (headers: Record<string, string>, over: Record<string, unknown> = {}) => twilio.verify!({ url: CALLBACK, form, headers: new Headers(headers), secrets: { authToken }, ...over });
    expect(await check({ "X-Twilio-Signature": signature })).toBe(true);
    expect(await check({})).toBe(false);
    expect(await check({ "X-Twilio-Signature": signature }, { url: `${CALLBACK}x` })).toBe(false);
    expect(await check({ "X-Twilio-Signature": signature }, { form: new URLSearchParams({ MessageSid: "SM1", MessageStatus: "failed" }) })).toBe(false);
    expect(await check({ "X-Twilio-Signature": signature }, { secrets: { authToken: secret() } })).toBe(false);
    expect(await check({ "X-Twilio-Signature": signature }, { secrets: {} })).toBe(false);
  });
  it("Plivo: V3 when there is one, V2 when there isn't", async () => {
    const authToken = secret(), nonce = randomUUID();
    const hmac = (value: string) => createHmac("sha256", authToken).update(value).digest("base64");
    const v3 = hmac(`${CALLBACK}?${[...form.keys()].sort().map((key) => key + form.get(key)).join("")}.${nonce}`);
    const v2 = hmac(CALLBACK + nonce);
    const check = (headers: Record<string, string>, url = CALLBACK) => plivoSms.verify!({ url, form, headers: new Headers(headers), secrets: { authToken } });
    const { verifyPlivoV3Signature } = await import("@/lib/server/plivo");
    const v3Good = verifyPlivoV3Signature(CALLBACK, form, nonce, v3, authToken);
    expect(await check({ "X-Plivo-Signature-V3": v3, "X-Plivo-Signature-V3-Nonce": nonce })).toBe(v3Good);
    expect(v3Good).toBe(true);
    expect(await check({ "X-Plivo-Signature-V2": v2, "X-Plivo-Signature-V2-Nonce": nonce })).toBe(true);
    expect(await check({ "X-Plivo-Signature-V2": v2, "X-Plivo-Signature-V2-Nonce": randomUUID() })).toBe(false);
    expect(await check({ "X-Plivo-Signature-V2": v2, "X-Plivo-Signature-V2-Nonce": nonce }, `${CALLBACK}x`)).toBe(false);
    // A wrong V3 isn't saved by a good V2.
    expect(await check({ "X-Plivo-Signature-V3": hmac("other"), "X-Plivo-Signature-V3-Nonce": nonce, "X-Plivo-Signature-V2": v2, "X-Plivo-Signature-V2-Nonce": nonce })).toBe(false);
    expect(await check({})).toBe(false);
  });
});

describe("templates", () => {
  it("cleans the ids and says what is wrong with them", () => {
    expect(smsTemplateSettings({ sms: { dltTemplateId: " 1107161 ", msg91TemplateId: "", msg91Variables: { a: "b" }, other: 1 } })).toEqual({ dltTemplateId: "1107161" });
    expect(smsTemplateSettings({ sms: { msg91TemplateId: "flow12", msg91Variables: { leadName: "NAME", course: "", x: "a b" } } })).toEqual({ msg91TemplateId: "flow12", msg91Variables: { leadName: "NAME" } });
    for (const odd of [null, 1, "x", { sms: [] }, { sms: "x" }]) expect(smsTemplateSettings(odd)).toEqual({});
    expect(smsTemplateProblem({ sms: { dltTemplateId: "11 07" } }, "Hi")).toMatch(/DLT template ID/);
    expect(smsTemplateProblem({ sms: { msg91TemplateId: "flow12" } }, "Hi {{lead.name}}")).toMatch(/name it has in MSG91/);
    expect(smsTemplateProblem({ sms: { msg91TemplateId: "flow12", msg91Variables: { a: "X", b: "X" } } }, "{{a}} {{b}}")).toMatch(/same name/);
    expect(smsTemplateProblem({ sms: { msg91TemplateId: "flow12", msg91Variables: { "lead.name": "NAME" } } }, "Hi {{lead.name}}")).toBeNull();
    expect(smsFields("{{a}} {{ b | there }} {{a}} {{snippet:sign}}")).toEqual(["a", "b"]);
  });
  it("finds the values again in the finished text", () => {
    expect(matchSmsTemplate("Hi {{name}}, your {{course}} fee is due. Bye {{name}}", "Hi Asha, your B.Sc. fee is due. Bye Asha")?.values).toEqual({ name: "Asha", course: "B.Sc." });
    expect(matchSmsTemplate("Hi {{name}}, bye {{name}}", "Hi Asha, bye Ravi")).toBeNull();
    expect(matchSmsTemplate("Hi {{name}}.", "Hi A. B..")?.values).toEqual({ name: "A. B." });
    expect(matchSmsTemplate("Hello there", "Hello there")?.values).toEqual({});
    expect(matchSmsTemplate("Hello there", "Hello there!")).toBeNull();
    expect(matchSmsTemplate("ab{{x}}ba", "aba")).toBeNull();
    expect(matchSmsTemplate(SMS_CODE_DEFAULT_TEXT, SMS_CODE_DEFAULT_TEXT.replace("{{code}}", CODE))?.values).toEqual({ code: CODE });
    const long = "a".repeat(5000);
    const started = Date.now();
    matchSmsTemplate(Array.from({ length: 200 }, (_, i) => `a{{v${i}}}`).join("") + "b", long);
    expect(Date.now() - started).toBeLessThan(500);
  });
  it("picks the registered template and never sends the text to the database", async () => {
    const row = (id: string, body: string, sms: unknown) => ({ id, body, lockedHeader: null, lockedFooter: null, metadata: { sms } });
    query.mockResolvedValue([
      row("wide", "{{a}} {{b}}", { dltTemplateId: "9999" }),
      row("t1", "{{code}} is your sign-in code.", { dltTemplateId: "1107", msg91TemplateId: "flow12", msg91Variables: { code: "OTP" } }),
      row("t2", "Hi {{name}}. {{snippet:sign}}", { dltTemplateId: "2208", msg91TemplateId: "flow34" }),
    ]);
    expect(await dltForSms("w1", { body: BODY }, { dltEntityId: "77" })).toEqual({ entityId: "77", templateId: "1107", msg91: { templateId: "flow12", variables: { OTP: CODE } } });
    expect(JSON.stringify(query.mock.calls)).not.toContain(CODE);
    // Too little fixed text to be sure of, unless the message names it; and a snippet can't go through MSG91's template.
    expect(await dltForSms("w1", { body: "Hi Asha. Regards" }, {})).toEqual(NO_DLT);
    expect(await dltForSms("w1", { body: "Hi Asha. Regards", templateId: "t2" }, {})).toEqual({ entityId: null, templateId: "2208", msg91: null });
    expect(await dltForSms("w1", { body: "Something else entirely", templateId: "t1" }, {})).toEqual({ entityId: null, templateId: "1107", msg91: null });
  });
  it("knows only its own types", () => {
    expect(["SMTP", "GENERIC_HTTP", "", null, "toString"].map(smsAdapter)).toEqual([null, null, null, null, null]);
  });
});

describe("another provider's web API", () => {
  const generic = (config: Record<string, unknown>) => queryOne.mockImplementation(async (sql: string) =>
    sql.includes('from "CommunicationProviderConfig"') ? { id: "p1", tenantId: "w1", channel: "SMS", providerType: "GENERIC_HTTP", config: { endpointUrl: "https://sms.example.com/send", ...config }, secretConfig: {} } : null);
  const sms = { id: "m1", tenantId: "w1", channel: "SMS" as const, recipient: TO, body: BODY, templateId: null };
  it("fills the sender and the DLT ids where the request asks for them", async () => {
    generic({ senderId: "CAMPUS", dltEntityId: "77", bodyTemplate: { to: "{{recipient}}", from: "{{sender}}", text: "{{body}}", entity: "{{dltEntityId}}", template: "{{dltTemplateId}}" } });
    query.mockResolvedValue([{ id: "t1", body: "{{code}} is your sign-in code.", lockedHeader: null, lockedFooter: null, metadata: { sms: { dltTemplateId: "1107" } } }]);
    webApi.mockResolvedValue({ status: 200, ok: true, text: JSON.stringify({ messageId: "g1" }) });
    expect(await sendUnqueuedMessage(sms)).toEqual({ providerMessageId: "g1" });
    expect(JSON.parse(webApi.mock.calls[0][1].body)).toEqual({ to: TO, from: "CAMPUS", text: BODY, entity: "77", template: "1107" });
  });
  it("doesn't look for a template when the request has no place for its id", async () => {
    generic({ bodyTemplate: { to: "{{recipient}}", text: "{{body}}" } });
    webApi.mockResolvedValue({ status: 200, ok: true, text: "{}" });
    expect(await sendUnqueuedMessage(sms)).toEqual({ providerMessageId: null });
    expect(query).not.toHaveBeenCalled();
  });
});

describe("the settings windows", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { SmsConnectorFields, smsProviderProblem } = await import("@/app/dashboard/settings/integrations/sms-provider-fields");
  const { SmsTemplateFields } = await import("@/app/dashboard/settings/integrations/sms-template-fields");
  const provider = (type: string, over: Record<string, unknown> = {}) => ({ id: "p1", name: "Texts", channel: "SMS" as const, providerType: type, isActive: true, publicConfig: {}, secretConfig: {}, ...over });
  const none = () => undefined;

  it.each(SMS_CONNECTORS)("%s: its own fields, the key hidden, no code words", (type) => {
    const html = renderToStaticMarkup(createElement(SmsConnectorFields, { type, provider: provider(type), keysSaved: true, onChange: none }));
    for (const field of SMS_PROVIDERS[type].fields) expect(html).toContain(`>${field.label}`);
    expect(html.match(/type="password"/g)).toHaveLength(1);
    expect(html).toContain("Saved (hidden)");
    expect(html).not.toMatch(/JSON|real account|connector\b(?!=)/i);
    expect(smsProviderProblem(provider(type), true)).toMatch(/^Fill in /);
    expect(smsProviderProblem(provider("GENERIC_HTTP"), true)).toBeNull();
  });
  it("a template: a plain warning without a DLT id, and MSG91's names only where MSG91 is used", () => {
    const template = (sms?: unknown) => ({ name: "Welcome", channel: "SMS" as const, category: "NURTURE", body: "Hi {{leadName}}", isActive: true, metadata: sms ? { sms } : undefined });
    const html = (providers: string[], sms?: unknown) => renderToStaticMarkup(createElement(SmsTemplateFields, { template: template(sms), providers: providers.map((type) => provider(type)), onChange: none }));
    expect(html(["MSG91"])).toContain("There is no DLT template ID");
    expect(html(["MSG91"])).toContain("MSG91 template ID");
    expect(html(["MSG91"])).not.toContain("Names in MSG91");
    const filled = html(["MSG91"], { dltTemplateId: "1107", msg91TemplateId: "flow12" });
    expect(filled).toContain("Names in MSG91");
    expect(filled).toContain("{{leadName}}");
    expect(filled).not.toContain("There is no DLT template ID");
    expect(html(["GENERIC_HTTP"])).not.toContain("MSG91");
    expect(html(["TWILIO"])).not.toContain("There is no DLT template ID");
  });
});
