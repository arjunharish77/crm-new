import { beforeEach, describe, expect, it, vi } from "vitest";

// ATK-03 (audit of January 2027): a form that asks for a code makes nothing before the visitor proved the address they
// typed, and one that is Off and quiet works as it always did. The codes themselves: tests/visitor-codes.test.ts.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const limits = vi.hoisted(() => ({ counted: [] as Array<{ key: string; limit: number }>, looked: [] as string[], refuse: "" }));
const flood = vi.hoisted(() => ({ on: false, counted: [] as unknown[] }));
const ready = vi.hoisted(() => ({ EMAIL: true, SMS: false, WHATSAPP: false }));
const engine = vi.hoisted(() => ({ send: vi.fn(), check: vi.fn(), spend: vi.fn() }));
const made = vi.hoisted(() => ({ leadCreated: vi.fn(), distribute: vi.fn(), automations: vi.fn() }));
const country = vi.hoisted(() => ({ refusal: null as string | null }));
const sql = vi.hoisted(() => ({ begun: 0 }));

vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, execute: db.execute, queryAsSystem: vi.fn(), jsonbParam: (value: unknown) => JSON.stringify(value ?? null) }));
vi.mock("@/lib/db/transaction", () => ({ withTransaction: async (_user: unknown, run: (tx: unknown) => Promise<unknown>) => { sql.begun += 1; return run({ tx: true, query: async () => ({ rows: [] }) }); } }));
vi.mock("@/lib/server/rate-limit", () => ({
  checkRateLimit: async ({ key, limit }: { key: string; limit: number }) => { limits.counted.push({ key, limit }); return { allowed: !limits.refuse || !key.startsWith(limits.refuse), remaining: 5, resetSeconds: 60 }; },
  peekRateLimit: async ({ key }: { key: string }) => { limits.looked.push(key); return { allowed: !limits.refuse || !key.startsWith(limits.refuse), remaining: 5, resetSeconds: 60 }; },
}));
vi.mock("@/lib/server/entry-flood", () => ({ isFlooded: async () => flood.on, countEntry: async (place: unknown, canAsk: unknown) => { flood.counted.push({ place, canAsk }); return flood.on; } }));
vi.mock("@/lib/server/visitor-codes/ready", () => ({ readyWays: async () => ready }));
vi.mock("@/lib/server/visitor-codes/engine", () => ({ sendVisitorCode: engine.send, checkVisitorCode: engine.check, spendVisitorProof: engine.spend }));
vi.mock("@/lib/server/visitor-codes/paid-codes", () => ({ codeCountryRefusal: async () => country.refusal }));
vi.mock("@/lib/server/visitor-codes/mail", () => ({ sendVisitorCodeMail: vi.fn() }));
vi.mock("@/lib/server/distribution-engine", () => ({ distributeRecord: made.distribute }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: made.automations }));
vi.mock("@/lib/server/webhook-outbox", () => ({ enqueueWebhookEvent: vi.fn() }));
vi.mock("@/lib/server/marketplace-events", () => ({ enqueueAppEvent: vi.fn() }));
vi.mock("@/lib/server/first-call/start", () => ({ startFirstCall: vi.fn(), startOf: vi.fn() }));
vi.mock("@/lib/repositories/leads-postgres", () => ({ runLeadCreatedAfterCommit: made.leadCreated }));
vi.mock("@/lib/server/capture/capture", () => ({ updateKnownLead: vi.fn(), captureOpportunity: vi.fn(), recordCapture: vi.fn(), followUpRepeat: vi.fn(), lockPerson: vi.fn(), findLead: async () => null }));
vi.mock("@/lib/server/capture/incoming", () => ({ cleanLead: async () => ({ payload: {}, incoming: [] }) }));
vi.mock("@/lib/server/capture/settings", () => ({ loadCaptureSettings: async () => ({ lead: { rules: {} }, opportunity: {} }) }));
vi.mock("@/lib/server/marketing-journeys", () => ({ recordAttributionTouch: vi.fn() }));
vi.mock("@/lib/server/entitlements", () => ({ assertFeatureEnabled: async () => undefined, isFeatureEnabledForTenant: async () => true }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({ saveCustomFieldValues: async () => [], loadCustomFieldValues: async () => new Map() }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ resolveLeadStatusForWrite: async () => "NEW" }));
vi.mock("@/lib/server/phone", async () => ({
  strictPhoneCheck: (await vi.importActual<typeof import("@/lib/server/phone")>("@/lib/server/phone")).strictPhoneCheck,
  tenantPhoneColumns: async (_tenantId: unknown, value: unknown) => ({ phone: (value as string) ?? null, phoneCountryCode: null, phoneNational: null }), getTenantPhoneCountry: async () => "IN",
}));

import { FORM_CODE_FIELD } from "@/lib/forms/code-protocol";
import { publishFormForTenant, recordFormProgressEvent, sendPublicFormCode, submitPublicForm, updateFormForTenant } from "@/lib/repositories/forms-postgres";

const EMAIL = { id: "q-email", label: "Email", type: "EMAIL", mapping: "lead.email" }, PHONE = { id: "q-phone", label: "Phone", type: "PHONE", mapping: "lead.phone" }, NAME = { id: "q-name", label: "Name", mapping: "lead.name" };
const CHALLENGE = "c".repeat(43);
let form: Record<string, any>;
const typed = { "lead.name": "Asha", "lead.email": "Asha@Example.com", "lead.phone": "+919800000101" };
const proof = (channel = "EMAIL", destination = "asha@example.com") => ({ id: "proof", channel, destination });
const inserted = (table: string) => db.queryOne.mock.calls.filter(([text]) => String(text).includes(`insert into "${table}"`));
/** The row written, by column. */
const rowOf = (table: string) => { const [text, values] = inserted(table)[0]; const columns = [...String(text).split(" values ")[0].matchAll(/[(,]\s*"?(\w+)"?/g)].map((match) => match[1]); return Object.fromEntries(columns.map((column, at) => [column, values[at]])); };
const refusal = async (work: Promise<unknown>) => work.then(() => { throw new Error("It went through"); }, (error) => error);

beforeEach(() => {
  process.env.JWT_SECRET ||= "x".repeat(40);
  form = { id: "form-1", tenantId: "tenant-1", name: "Enquiry", fields: [NAME, EMAIL, PHONE], config: { codeCheck: { mode: "ALWAYS" } }, isActive: true, rateLimit: 10, spamProtection: true, createdAt: "2026-01-01", updatedAt: "2026-01-01", publishedVersion: 1, draft: null, deletedAt: null };
  Object.assign(limits, { counted: [], looked: [], refuse: "" }); Object.assign(flood, { on: false, counted: [] }); Object.assign(ready, { EMAIL: true, SMS: false, WHATSAPP: false }); country.refusal = null; sql.begun = 0;
  for (const fake of [...Object.values(engine), ...Object.values(made), ...Object.values(db)]) fake.mockReset();
  engine.send.mockResolvedValue(CHALLENGE); engine.check.mockResolvedValue(proof()); made.distribute.mockResolvedValue({ assignedUserId: "rep" }); made.leadCreated.mockResolvedValue(undefined);
  db.query.mockResolvedValue([]); db.execute.mockResolvedValue(1);
  db.queryOne.mockImplementation(async (text: string) => {
    if (text.includes('from "Form" where id')) return form;
    if (text.includes('from "User"')) return { id: "owner" };
    if (text.includes('insert into "Lead"')) return { id: "lead-1", ownerId: null };
    if (text.includes('update "Form"')) return form;
    return { id: "row" };
  });
});

describe("a form that always asks for a code", () => {
  it("makes nothing before the code, says where it can go, and doesn't use up the limits", async () => {
    const error = await refusal(submitPublicForm("form-1", typed, { ip: "192.0.2.1" }));
    expect(error).toMatchObject({ status: 428, code: "CODE_NEEDED", extra: { ways: [{ way: "EMAIL", to: "asha@example.com" }] } });
    expect(sql.begun).toBe(0); expect(inserted("Lead")).toHaveLength(0); expect(inserted("FormSubmission")).toHaveLength(0);
    expect(limits.counted.some(({ key }) => key.startsWith("form-submit:"))).toBe(false); expect(limits.looked).toContain("form-submit:form-1");
  });
  it("saves exactly the proven address, says how it was proven, and hands that on", async () => {
    const result = await submitPublicForm("form-1", { ...typed, [FORM_CODE_FIELD]: { challenge: CHALLENGE, code: "123456" } }, { ip: "192.0.2.1" });
    expect(result).toMatchObject({ success: true, leadId: "lead-1" });
    expect(engine.check).toHaveBeenCalledWith({ kind: "FORM", tenantId: "tenant-1", id: "form-1" }, CHALLENGE, "123456");
    expect(rowOf("Lead").email).toBe("asha@example.com");
    expect(rowOf("FormSubmission")).toMatchObject({ provenBy: "EMAIL" }); expect(String(JSON.stringify(rowOf("FormSubmission").data))).not.toContain("Asha@Example.com");
    expect(engine.spend).toHaveBeenCalledTimes(1); expect(engine.spend.mock.calls[0][0]).toMatchObject({ tx: true });
    const entry = { source: "FORM", sourceId: "form-1", provenBy: "EMAIL" };
    expect(made.leadCreated.mock.calls[0][0]).toMatchObject({ publicEntry: entry }); expect(made.distribute.mock.calls[0][0]).toMatchObject({ publicEntry: entry });
    expect(limits.counted.filter(({ key }) => key === "form-submit:form-1")).toHaveLength(1);
  });
  it("takes the address out of a name and an address, as the form itself does", async () => {
    const error = await refusal(submitPublicForm("form-1", { ...typed, "lead.email": "Asha Rao <Asha@Example.com>" }));
    expect(error).toMatchObject({ status: 428, extra: { ways: [{ way: "EMAIL", to: "asha@example.com" }] } });
    await submitPublicForm("form-1", { ...typed, "lead.email": "Asha Rao <Asha@Example.com>", [FORM_CODE_FIELD]: { challenge: CHALLENGE, code: "123456" } });
    expect(rowOf("Lead").email).toBe("asha@example.com");
  });
  it("refuses a code that belongs to another address", async () => {
    engine.check.mockResolvedValue(proof("EMAIL", "somebody@example.com"));
    expect(await refusal(submitPublicForm("form-1", { ...typed, [FORM_CODE_FIELD]: { challenge: CHALLENGE, code: "123456" } }))).toMatchObject({ code: "CODE_ENDED" });
    expect(inserted("Lead")).toHaveLength(0);
  });
  it("needs the address itself, also when its question may stay empty", async () => {
    expect(await refusal(submitPublicForm("form-1", { "lead.name": "Asha" }))).toMatchObject({ status: 400, fields: { "q-email": expect.stringContaining("code") } });
  });
  it("offers a phone only where codes may go", async () => {
    ready.SMS = true; form.config.codeCheck.ways = ["EMAIL", "SMS"];
    expect((await refusal(submitPublicForm("form-1", typed))).extra.ways).toEqual([{ way: "EMAIL", to: "asha@example.com" }, { way: "SMS", to: "+919800000101" }]);
    country.refusal = "We can only send codes to phone numbers in India.";
    expect((await refusal(submitPublicForm("form-1", typed))).extra.ways).toEqual([{ way: "EMAIL", to: "asha@example.com" }]);
    form.config.codeCheck.ways = ["SMS"];
    expect(await refusal(submitPublicForm("form-1", typed))).toMatchObject({ fields: { "q-phone": "We can only send codes to phone numbers in India." } });
  });
  it("takes entries without one when it can't ask any more, and watches for a flood", async () => {
    form.fields = [NAME, PHONE];
    await submitPublicForm("form-1", { "lead.name": "Asha", "lead.phone": "+919800000101" });
    expect(rowOf("FormSubmission").provenBy).toBeNull(); expect(flood.counted).toHaveLength(1);
  });
  it("still keeps what fills in the hidden field as spam, without a code", async () => {
    expect(await submitPublicForm("form-1", { ...typed, hp_website_url: "x" })).toMatchObject({ success: true, leadId: null });
    expect(engine.check).not.toHaveBeenCalled(); expect(limits.counted.some(({ key }) => key === "form-submit:form-1")).toBe(true);
  });
  it("counts how often one connection tries", async () => {
    limits.refuse = "form-code-try:form-1";
    expect(await refusal(submitPublicForm("form-1", typed, { ip: "2001:db8:1:2:3::1" }))).toMatchObject({ message: "RATE_LIMITED" });
    expect(limits.counted[0].key).toBe("form-code-try:form-1:2001:db8:1:2::/64");
  });
});

describe("sending the code", () => {
  const ask = (way = "EMAIL", answers: Record<string, unknown> = typed) => sendPublicFormCode("form-1", { way, answers }, { ip: "192.0.2.1" });
  it("goes to what was typed into the form, and only the browser's half comes back", async () => {
    expect(await ask()).toEqual({ challenge: CHALLENGE });
    expect(engine.send.mock.calls[0].slice(0, 2)).toEqual([{ kind: "FORM", tenantId: "tenant-1", id: "form-1" }, { channel: "EMAIL", destination: "asha@example.com", connection: "192.0.2.1" }]);
  });
  it("isn't done for a way the form doesn't offer, for wrong answers, or when no code is needed", async () => {
    expect(await refusal(ask("SMS"))).toMatchObject({ status: 400 });
    expect(await refusal(ask("EMAIL", { "lead.email": "nonsense" }))).toMatchObject({ message: "FORM_VALIDATION" });
    form.config = {};
    expect(await refusal(ask())).toMatchObject({ status: 409, code: "CODE_NOT_NEEDED" });
    expect(engine.send).not.toHaveBeenCalled();
  });
  it("sends nothing for an entry that would be refused, or for a program that fills in everything", async () => {
    limits.refuse = "form-submit:form-1";
    expect(await refusal(ask())).toMatchObject({ message: "RATE_LIMITED" });
    limits.refuse = "";
    expect((await ask("EMAIL", { ...typed, hp_website_url: "x" })).challenge).toMatch(/^[\w-]{43}$/);
    expect(engine.send).not.toHaveBeenCalled();
  });
});

describe("a form that doesn't ask", () => {
  beforeEach(() => { form.config = {}; });
  it("works as before, with one count for the flood", async () => {
    await submitPublicForm("form-1", typed, { ip: "192.0.2.1" });
    expect(limits.counted).toEqual([{ key: "form-submit:form-1:ip:192.0.2.1", limit: 10 }, { key: "form-submit:form-1", limit: 2000 }]); expect(limits.looked).toEqual([]);
    expect(rowOf("Lead").email).toBe("Asha@Example.com"); expect(rowOf("FormSubmission").provenBy).toBeNull();
    expect(made.leadCreated.mock.calls[0][0].publicEntry).toEqual({ source: "FORM", sourceId: "form-1", provenBy: null });
    expect(flood.counted).toEqual([{ place: { kind: "FORM", tenantId: "tenant-1", id: "form-1", name: "Enquiry" }, canAsk: expect.any(Function) }]);
  });
  it("asks by itself in a flood, and counts that entry too", async () => {
    flood.on = true;
    expect(await refusal(submitPublicForm("form-1", typed))).toMatchObject({ code: "CODE_NEEDED" });
    expect(inserted("Lead")).toHaveLength(0); expect(flood.counted).toHaveLength(1);
  });
  it("has its own ceiling for an hour", async () => {
    form.config = { hourlyLimit: 120 }; await submitPublicForm("form-1", typed);
    form.config = { hourlyLimit: 1e9 }; await submitPublicForm("form-1", typed);
    expect(limits.counted.filter(({ key }) => key === "form-submit:form-1").map(({ limit }) => limit)).toEqual([120, 10_000]);
  });
});

describe("saving the setting", () => {
  const admin = { id: "admin", tenantId: "tenant-1", isTenantAdmin: true };
  it("refuses Always where no code can be sent, in plain words, and nothing is saved", async () => {
    form.fields = [NAME, PHONE];
    for (const save of [() => publishFormForTenant(admin, "form-1"), () => updateFormForTenant(admin, "form-1", { config: { codeCheck: { mode: "ALWAYS" } } })]) {
      form.draft = { fields: form.fields, config: { codeCheck: { mode: "ALWAYS" } } };
      expect((await refusal(save())).message).toMatch(/can't ask for a code/);
    }
    form.draft = { fields: [NAME], config: { codeCheck: { mode: "ALWAYS" } } };
    expect((await refusal(publishFormForTenant(admin, "form-1"))).message).toMatch(/no email or phone question/);
    expect(db.queryOne.mock.calls.some(([text]) => String(text).includes('update "Form"'))).toBe(false);
  });
  it("refuses a ceiling above the most", async () => {
    form.draft = { fields: form.fields, config: { hourlyLimit: 10_001 } };
    expect((await refusal(publishFormForTenant(admin, "form-1"))).message).toMatch(/1 to 10,000/);
  });
});

describe("ATK-05: how far a visitor got", () => {
  const visit = { sessionId: "3f0b7a52-6c1e-4f7e-9b1a-0d2c5e8f1a23", tabId: "details", tabIndex: 99 }, rows = () => db.execute.mock.calls.filter(([text]) => String(text).includes('"FormProgressEvent"'));
  beforeEach(() => { form.config = { tabs: [{ id: "you", label: "You" }, { id: "details", label: "Details" }] }; });
  it("is one row for a visit and a tab, with the tab's own place", async () => {
    await recordFormProgressEvent("form-1", visit);
    expect(rows()).toHaveLength(1); expect(String(rows()[0][0])).toMatch(/on conflict \("formId", "sessionId", "tabId"\) do nothing/); expect(rows()[0][1]).toContain(1); expect(rows()[0][1]).not.toContain(99);
  });
  it("keeps nothing for a visit that isn't a UUID or a tab the form doesn't have", async () => {
    await recordFormProgressEvent("form-1", { ...visit, sessionId: "anything" });
    await recordFormProgressEvent("form-1", { ...visit, tabId: "made-up" });
    expect(rows()).toHaveLength(0);
  });
  it("takes the one tab of a form without tabs", async () => {
    form.config = {}; await recordFormProgressEvent("form-1", { ...visit, tabId: "tab_1" }); expect(rows()).toHaveLength(1);
  });
  it("has a limit for the whole form", async () => {
    limits.refuse = "form-progress:form:form-1"; await recordFormProgressEvent("form-1", visit); expect(rows()).toHaveLength(0);
  });
});
