import { beforeEach, describe, expect, it, vi } from "vitest";

// ATK-03 (audit of January 2027) for the enquiry of a portal: with a code, always or in a flood, nothing is made before
// the visitor proved the address they typed; set to Off and quiet, it works as it always did.
const limits = vi.hoisted(() => ({ counted: [] as string[], looked: [] as string[], refuse: "" }));
const flood = vi.hoisted(() => ({ on: false, counted: [] as unknown[] }));
const ready = vi.hoisted(() => ({ EMAIL: true, SMS: false, WHATSAPP: false }));
const engine = vi.hoisted(() => ({ send: vi.fn(), check: vi.fn() }));
const made = vi.hoisted(() => ({ lead: vi.fn(), told: vi.fn(), mail: vi.fn() }));
vi.mock("@/lib/server/rate-limit", () => ({
  checkRateLimit: async ({ key }: { key: string }) => { limits.counted.push(key); return { allowed: !limits.refuse || !key.startsWith(limits.refuse), remaining: 5, resetSeconds: 60 }; },
  peekRateLimit: async ({ key }: { key: string }) => { limits.looked.push(key); return { allowed: !limits.refuse || !key.startsWith(limits.refuse), remaining: 5, resetSeconds: 60 }; },
}));
vi.mock("@/lib/server/entry-flood", () => ({ isFlooded: async () => flood.on, countEntry: async (place: unknown) => { flood.counted.push(place); return flood.on; } }));
vi.mock("@/lib/server/visitor-codes/ready", () => ({ readyWays: async () => ready }));
vi.mock("@/lib/server/visitor-codes/engine", () => ({ sendVisitorCode: engine.send, checkVisitorCode: engine.check, spendVisitorProof: vi.fn() }));
vi.mock("@/lib/server/visitor-codes/paid-codes", () => ({ codeCountryRefusal: async () => null }));
vi.mock("@/lib/server/visitor-codes/mail", () => ({ sendVisitorCodeMail: made.mail }));
vi.mock("@/lib/server/portals/people", () => ({ leadFor: made.lead, phoneFor: async (_tenant: string, value: unknown) => (typeof value === "string" && value.trim() ? `+${value.replace(/\D/g, "")}` : null), portalSource: () => ({ kind: "PORTAL" }) }));
vi.mock("@/lib/server/portals/submissions", () => ({ answersShown: () => [], tellStaffOfLead: made.told }));
vi.mock("@/lib/server/portals/sync", async () => {
  const { allFields } = await vi.importActual<typeof import("@/lib/portals/forms")>("@/lib/portals/forms");
  return { leadAnswers: ({ form, answers }: { form: never; answers: Record<string, string> }) => { const of = (to: string) => { const field = allFields(form).find((entry) => entry.mapTo === to); return (field && answers[field.key]) || null; }; return { name: of("lead.name"), email: of("lead.email")?.toLowerCase() ?? null, phone: of("lead.phone"), company: null, custom: {} }; } };
});
vi.mock("@/lib/server/portals/site", () => ({ hashToken: (value: string) => `#${value}`, activePartner: async () => null, todayOf: () => "2027-01-01" }));

import { enquiryCodeProblem } from "@/lib/portals/enquiry-code";
import { formSchema } from "@/lib/portals/forms";
import { portalProblems } from "@/lib/portals/problems";
import { portalSettingsSchema, readPortalSettings } from "@/lib/portals/settings";
import { starterDocument } from "@/lib/portals/starters";
import { sendEnquiry, sendEnquiryCode } from "@/lib/server/portals/enquiry";

const field = (key: string, type: string, mapTo: string, more: object = {}) => ({ id: `q-${key}`, key, label: key, type, mapTo, ...more });
const enquiry = (fields: object[]) => formSchema.parse({ id: "ask", name: "Ask us", purpose: "ENQUIRY", steps: [{ id: "one", title: "One", fields }] });
const ALL = [field("name", "text", "lead.name"), field("email", "email", "lead.email"), field("phone", "phone", "lead.phone")];
const ALWAYS = { code: "ALWAYS", ways: [] as string[] };
const siteWith = (settings: object, fields: object[] = ALL, more: object = {}) => ({ tenantId: "tenant-1", portalId: "portal-1", isTest: false, portal: { id: "portal-1", name: "Apply" }, settings: readPortalSettings(settings), document: { site: { title: "Example" }, forms: [enquiry(fields)] }, ...more }) as never;
const CHALLENGE = "c".repeat(43), body = (more: object = {}) => ({ formId: "ask", answers: { name: "Asha", email: "Asha@Example.com", phone: "+91 98000 00101" }, consent: true, marketing: false, website: "", openFor: 9000, ...more });
const refusal = async (work: Promise<unknown>) => work.then(() => { throw new Error("It went through"); }, (error) => error);

beforeEach(() => {
  Object.assign(limits, { counted: [], looked: [], refuse: "" }); Object.assign(flood, { on: false, counted: [] }); Object.assign(ready, { EMAIL: true, SMS: false, WHATSAPP: false });
  for (const fake of [...Object.values(engine), ...Object.values(made)]) fake.mockReset();
  engine.send.mockResolvedValue(CHALLENGE); engine.check.mockResolvedValue({ id: "proof", channel: "EMAIL", destination: "asha@example.com" });
  made.lead.mockResolvedValue({ leadId: "lead-1", ownerId: "rep", isNew: true });
});

describe("the enquiry of a portal", () => {
  it("is taken as before when the code is off, says that nothing is proven, and is counted", async () => {
    expect(await sendEnquiry(siteWith({}), body(), "192.0.2.1")).toMatchObject({ title: "Thank you" });
    expect(made.lead.mock.calls[0][3]).toMatchObject({ email: "asha@example.com", phone: "+91 98000 00101", emailProven: false, phoneProven: false, enquiry: { proof: null } });
    expect(flood.counted).toEqual([{ kind: "PORTAL", tenantId: "tenant-1", id: "portal-1", name: "Apply" }]); expect(engine.check).not.toHaveBeenCalled();
  });
  it("makes nothing before the code when it always asks, and uses up no limit", async () => {
    expect(await refusal(sendEnquiry(siteWith({ enquiry: ALWAYS }), body(), "192.0.2.1"))).toMatchObject({ status: 428, code: "CODE_NEEDED", extra: { ways: [{ way: "EMAIL", to: "asha@example.com" }] } });
    expect(made.lead).not.toHaveBeenCalled(); expect(limits.counted).toEqual(["portal-enquiry-try:portal-1:#192.0.2.1"]); expect(limits.looked).toContain("portal-enquiry:portal:portal-1");
  });
  it("asks by itself in a flood, and counts on", async () => {
    flood.on = true;
    expect(await refusal(sendEnquiry(siteWith({}), body(), "192.0.2.1"))).toMatchObject({ code: "CODE_NEEDED" });
    expect(made.lead).not.toHaveBeenCalled(); expect(flood.counted).toHaveLength(1);
  });
  it("takes it with the code: exactly the proven address, and handed on as proven", async () => {
    await sendEnquiry(siteWith({ enquiry: ALWAYS }), body({ _code: { challenge: CHALLENGE, code: "123456" } }), "192.0.2.1");
    expect(engine.check).toHaveBeenCalledWith({ kind: "PORTAL", tenantId: "tenant-1", id: "portal-1" }, CHALLENGE, "123456");
    expect(made.lead.mock.calls[0][3]).toMatchObject({ email: "asha@example.com", emailProven: true, phoneProven: false, enquiry: { proof: { id: "proof", channel: "EMAIL" } } });
    expect(limits.counted).toContain("portal-enquiry:portal:portal-1");
  });
  it("saves a proven phone as it was proven, and refuses a code for another address", async () => {
    ready.SMS = true;
    const site = siteWith({ enquiry: { code: "ALWAYS", ways: ["SMS"] } });
    engine.check.mockResolvedValue({ id: "proof", channel: "SMS", destination: "+919800000101" });
    await sendEnquiry(site, body({ _code: { challenge: CHALLENGE, code: "123456" } }), "192.0.2.1");
    expect(made.lead.mock.calls[0][3]).toMatchObject({ phone: "+919800000101", phoneProven: true, emailProven: false });
    engine.check.mockResolvedValue({ id: "proof", channel: "SMS", destination: "+919800000999" });
    expect(await refusal(sendEnquiry(site, body({ _code: { challenge: CHALLENGE, code: "123456" } }), "192.0.2.1"))).toMatchObject({ code: "CODE_ENDED" });
    expect(made.lead).toHaveBeenCalledTimes(1);
  });
  it("keeps its trap and its timing: a program hears what a person would, and nothing is made or sent", async () => {
    const site = siteWith({ enquiry: ALWAYS });
    for (const more of [{ website: "x" }, { openFor: 100 }]) {
      expect(await sendEnquiry(site, body(more), "192.0.2.1")).toMatchObject({ title: "Thank you" });
      expect((await sendEnquiryCode(site, { ...body(more), way: "EMAIL" }, "192.0.2.1")).challenge).toMatch(/^[\w-]{43}$/);
    }
    expect(made.lead).not.toHaveBeenCalled(); expect(engine.send).not.toHaveBeenCalled();
  });
  it("never asks on staging", async () => { expect(await sendEnquiry(siteWith({ enquiry: ALWAYS }, ALL, { isTest: true }), body(), "192.0.2.1")).toMatchObject({ title: "Thank you" }); });
  it("takes enquiries without a code when it can't ask, and watches for a flood", async () => {
    await sendEnquiry(siteWith({ enquiry: ALWAYS }, [ALL[0], ALL[2]]), body(), "192.0.2.1");
    expect(made.lead).toHaveBeenCalledTimes(1); expect(flood.counted).toHaveLength(1);
  });
  it("sends the code to what was typed, under the portal's own name", async () => {
    const site = siteWith({ enquiry: ALWAYS });
    expect(await sendEnquiryCode(site, { ...body(), way: "EMAIL" }, "192.0.2.1")).toEqual({ challenge: CHALLENGE });
    expect(engine.send.mock.calls[0].slice(0, 2)).toEqual([{ kind: "PORTAL", tenantId: "tenant-1", id: "portal-1" }, { channel: "EMAIL", destination: "asha@example.com", connection: "192.0.2.1" }]);
    await engine.send.mock.calls[0][2].email("code-1", "123456");
    expect(made.mail.mock.calls[0][0]).toMatchObject({ workspace: "Example", to: "asha@example.com", code: "123456", sourceId: "portal-1" });
    expect(await refusal(sendEnquiryCode(site, { ...body(), way: "SMS" }, "192.0.2.1"))).toMatchObject({ status: 400 });
    expect(await refusal(sendEnquiryCode(siteWith({}), { ...body(), way: "EMAIL" }, "192.0.2.1"))).toMatchObject({ status: 409, code: "CODE_NOT_NEEDED" });
  });
});

describe("the setting", () => {
  it("isn't stored unless somebody chose it, so that an older version of the CRM still reads the settings", () => {
    expect("enquiry" in portalSettingsSchema.parse({})).toBe(false);
    expect(portalSettingsSchema.parse({ enquiry: { code: "ALWAYS" } }).enquiry).toEqual({ code: "ALWAYS", ways: [] });
  });
  it("can't be Always when a form of the portal can't ask", () => {
    const check = { mode: "ALWAYS", ways: [] } as const, emailOnly = { EMAIL: true, SMS: false, WHATSAPP: false }, problem = (fields: object[], ways: string[] = [], able = emailOnly) => enquiryCodeProblem({ forms: [enquiry(fields)] }, { ...check, ways } as never, able);
    expect(problem(ALL)).toBeNull();
    expect(problem([ALL[2]])?.message).toContain("SMS or WhatsApp");
    expect(problem([field("email", "email", "lead.email", { showIf: { match: "all", rules: [{ field: "phone", is: "filled" }] } }), ALL[2]])?.message).toContain("SMS or WhatsApp");
    expect(problem(ALL, ["SMS"])?.message).toContain("ways you chose");
    expect(problem([ALL[2]], [], { ...emailOnly, SMS: true })).toBeNull();
    expect(enquiryCodeProblem({ forms: [enquiry([ALL[2]])] }, { mode: "OFF", ways: [] }, emailOnly)).toBeNull();
  });
  it("is one of the things to put right before going live", () => {
    const document = starterDocument({ packKey: "education", name: "Example" }), codes = (known: object) => portalProblems({ ...document, forms: [...document.forms.filter((form) => form.purpose !== "ENQUIRY"), enquiry([ALL[2]])] }, known).filter((entry) => entry.code === "NO_CODE");
    expect(codes({ enquiryCode: { check: { mode: "ALWAYS", ways: [] }, ready: { EMAIL: true, SMS: false, WHATSAPP: false } } })).toMatchObject([{ level: "stop", formId: "ask" }]);
    expect(codes({})).toEqual([]);
  });
});
