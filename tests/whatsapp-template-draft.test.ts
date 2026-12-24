import { afterEach, describe, expect, it, vi } from "vitest";
import { metaCreateTemplate, setMetaHttpForTests, type MetaHttp } from "@/lib/server/whatsapp/meta-client";
import { draftComponents, draftProblems, metaTemplateRequest, templateFields, templateNameFrom, type TemplateDraft } from "@/lib/whatsapp/templates";

// A WhatsApp template written in the CRM (owner, 23 Dec 2026): what the form refuses before Meta does,
// and what is sent to Meta.
const draft = (change: Partial<TemplateDraft> = {}): TemplateDraft => ({
  name: "fee_reminder", language: "en", category: "UTILITY", header: "Fees for {{1}}", body: "Hi {{1}}, your fee of {{2}} is due on Friday.", footer: "Reply STOP to opt out",
  buttons: [{ type: "QUICK_REPLY", text: "Call me" }, { type: "URL", text: "Pay now", url: "https://example.edu/pay" }, { type: "PHONE_NUMBER", text: "Call us", phone: "+91 98765 43210" }],
  examples: { "header.1": "MBA", "body.1": "Asha", "body.2": "₹50,000" }, ...change,
});

describe("writing a WhatsApp template in the CRM", () => {
  it("turns a title into the name Meta allows", () => {
    expect(templateNameFrom("Fee reminder (Aug 2026)!")).toBe("fee_reminder_aug_2026");
    expect(templateNameFrom("  ")).toBe("");
  });
  it("accepts a complete draft and stores it like a synced template", () => {
    expect(draftProblems(draft())).toEqual([]);
    const components = draftComponents(draft());
    expect(components.map((part) => part.type)).toEqual(["HEADER", "BODY", "FOOTER", "BUTTONS"]);
    expect(templateFields(components).map((field) => field.key)).toEqual(["header.1", "body.1", "body.2"]);
    expect(draftComponents(draft({ header: " ", footer: "", buttons: [] })).map((part) => part.type)).toEqual(["BODY"]);
  });
  it("says what is wrong in plain words", () => {
    const problems = (change: Partial<TemplateDraft>) => draftProblems(draft(change)).join(" | ");
    expect(problems({ name: "Fee Reminder" })).toContain("small letters");
    expect(problems({ body: "" })).toContain("Write the message");
    expect(problems({ body: "Hi {{1}}, pay {{3}} now.", examples: { "header.1": "MBA", "body.1": "A", "body.3": "B" } })).toContain("1, 2, 3 without gaps");
    expect(problems({ body: "{{1}} your fee is due.", examples: { "header.1": "MBA", "body.1": "A" } })).toContain("can't start or end with a blank");
    expect(problems({ body: "Hi {{1}} {{2}}, welcome." })).toContain("between two blanks");
    expect(problems({ header: "For {{1}} and {{2}}" })).toContain("one blank");
    expect(problems({ footer: "Bye {{1}}" })).toContain("footer can't have a blank");
    expect(problems({ buttons: [{ type: "URL", text: "Pay", url: "http://example.edu" }] })).toContain("https://");
    expect(problems({ buttons: [{ type: "PHONE_NUMBER", text: "Call", phone: "98765" }] })).toContain("country code");
    expect(problems({ examples: { "header.1": "MBA", "body.1": "Asha" } })).toContain("Give an example for blank 2");
    expect(problems({ language: "xx" })).toContain("Choose a language");
  });
  it("sends Meta the examples and clean phone numbers", () => {
    const request = metaTemplateRequest(draft()) as { name: string; components: Array<Record<string, any>> };
    expect(request.name).toBe("fee_reminder");
    expect(request.components[0]).toMatchObject({ type: "HEADER", format: "TEXT", example: { header_text: ["MBA"] } });
    expect(request.components[1]).toMatchObject({ type: "BODY", example: { body_text: [["Asha", "₹50,000"]] } });
    expect(request.components[3].buttons[2]).toEqual({ type: "PHONE_NUMBER", text: "Call us", phone_number: "+919876543210" });
    expect(metaTemplateRequest(draft({ header: "", body: "Thanks for visiting.", examples: {} })).components).toEqual([{ type: "BODY", text: "Thanks for visiting." }, { type: "FOOTER", text: "Reply STOP to opt out" }, expect.anything()]);
  });
});

describe("handing the template to Meta", () => {
  const credentials = { accessToken: "stand-in-token", appSecret: "stand-in-secret" };
  const answer = (status: number, body: unknown) => ({ status, ok: status < 400, text: typeof body === "string" ? body : JSON.stringify(body) });
  const respond = (http: MetaHttp) => { const spy = vi.fn(http); setMetaHttpForTests(spy); return spy; };
  afterEach(() => setMetaHttpForTests(null));

  it("posts to the account's templates and reads the review state", async () => {
    const http = respond(async () => answer(200, { id: "123", status: "pending", category: "UTILITY" }));
    expect(await metaCreateTemplate(credentials, "777", metaTemplateRequest(draft()))).toEqual({ ok: true, id: "123", status: "PENDING", category: "UTILITY" });
    const [url, init] = http.mock.calls[0];
    expect(url).toContain("/777/message_templates?appsecret_proof=");
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body)).name).toBe("fee_reminder");
    expect(url).not.toContain(credentials.accessToken);
  });
  it("gives Meta's own words when it refuses, and says when Meta can't be reached", async () => {
    respond(async () => answer(400, { error: { code: 100, message: "Invalid parameter", error_user_title: "Name taken", error_user_msg: "There is already  English content\nfor this template." } }));
    expect(await metaCreateTemplate(credentials, "777", {})).toEqual({ ok: false, unavailable: false, message: "Name taken: There is already English content for this template." });
    respond(async () => answer(502, "<html>"));
    expect(await metaCreateTemplate(credentials, "777", {})).toEqual({ ok: false, unavailable: true, message: null });
    respond(async () => { throw new Error("socket closed"); });
    expect(await metaCreateTemplate(credentials, "777", {})).toEqual({ ok: false, unavailable: true, message: null });
  });
});
