import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/phone", async (orig) => ({ ...(await orig<typeof import("@/lib/server/phone")>()), getTenantPhoneSettings: vi.fn(async () => ({ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" })) }));

import { buildProviderRequest, buildTelephonyTokens, maskSecretTokens, readResponseCallId, validateProviderTemplate } from "@/lib/server/telephony-request";

const ctx = {
  tenantId: "tenant-1",
  lead: { id: "lead-1", name: "Asha \"A\" Rao", email: "asha@example.com", status: "NEW", phone: "+919876543210", ownerId: "owner-1", customFields: { city: "Pune", alt_phone: "9123456780" } },
  opportunity: { id: "opp-1", title: "MBA Jan", stageName: "Counselling", amount: 125000, customFields: { batch: "B7" } },
  agent: { userId: "user-1", name: "Ravi", email: "ravi@example.com", phone: "+919000000001", agentId: "201" },
  ownerName: "Meera", callerId: "+918045000000", callLogId: "log-1",
  callbackUrl: "https://crm.example.com/api/integrations/telephony/webhook/u/s/t", connectorApiKey: "k3y",
};

describe("telephony tokens and requests", () => {
  beforeEach(() => {
    db.query.mockReset().mockResolvedValue([{ key: "alt_phone", object: "lead" }]); // custom PHONE fields
    db.queryOne.mockReset().mockResolvedValue({ phone: "+919111111111" }); // owner phone
  });

  it("builds every merge field, including opportunity, caller ID, call id and custom fields", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "E164", agentFormat: "NATIONAL" });
    expect(tokens).toMatchObject({
      "lead.id": "lead-1", "lead.email": "asha@example.com", "lead.status": "NEW", "lead.city": "Pune",
      "lead.phone": "+919876543210", "lead.phone.national": "9876543210", "lead.alt_phone.national": "9123456780",
      "owner.name": "Meera", "owner.phone.e164": "+919111111111",
      "agent.userId": "user-1", "agent.id": "201", "agent.extension": "201", "agent.name": "Ravi", "agent.phone": "9000000001",
      "callerId": "+91-8045000000", "callerId.national": "8045000000",
      "opportunity.title": "MBA Jan", "opportunity.stage": "Counselling", "opportunity.amount": "125000", "opportunity.batch": "B7",
      "call.id": "log-1", "callbackUrl": ctx.callbackUrl, "tenantId": "tenant-1", "connector.apiKey": "k3y",
    });
  });

  it("does not let a custom field named like a built-in field replace it", async () => {
    const tokens = await buildTelephonyTokens({ ...ctx, lead: { ...ctx.lead, customFields: { id: "spoof" } } }, { customerFormat: "E164", agentFormat: "E164" });
    expect(tokens["lead.id"]).toBe("lead-1");
  });

  it("JSON: escapes values and accepts both {{token}} and @alias", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "E164", agentFormat: "E164" });
    const built = buildProviderRequest({ url: "https://d.example.com/call", method: "POST", requestType: "JSON", headers: [{ key: "Authorization", value: "Bearer {{connector.apiKey}}" }],
      bodyTemplate: '{"name":"{{lead.name}}","lead":"@LeadId","ref":"{{call.id}}","cb":"@CallbackUrl"}' }, tokens);
    expect(JSON.parse(built.body!)).toEqual({ name: 'Asha "A" Rao', lead: "lead-1", ref: "log-1", cb: ctx.callbackUrl });
    expect(built.headers).toMatchObject({ "Content-Type": "application/json", Authorization: "Bearer k3y" });
  });

  it("QUERY: MCube-style GET with national numbers, encoded once", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "NATIONAL", agentFormat: "NATIONAL" });
    const built = buildProviderRequest({ url: "https://mcube.vmc.in/api/outboundcall", method: "GET", requestType: "QUERY", headers: [],
      bodyTemplate: '{"apikey":"{{connector.apiKey}}","exenumber":"{{agent.phone}}","custnumber":"{{lead.phone}}","url":"1","refid":"{{call.id}}","name":"{{lead.name}}"}' }, tokens);
    expect(built.body).toBeUndefined();
    const url = new URL(built.url);
    expect(Object.fromEntries(url.searchParams)).toEqual({ apikey: "k3y", exenumber: "9000000001", custnumber: "9876543210", url: "1", refid: "log-1", name: 'Asha "A" Rao' });
  });

  it("FORM: a=b&c=d text and JSON-object templates both encode once", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "NATIONAL", agentFormat: "NATIONAL" });
    const a = buildProviderRequest({ url: "https://d.example.com/c", method: "POST", requestType: "FORM", headers: [], bodyTemplate: "exenumber=@AgentNumberWithoutCC&custnumber={{lead.phone}}&refurl={{callbackUrl}}" }, tokens);
    expect(a.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    expect(Object.fromEntries(new URLSearchParams(a.body!))).toEqual({ exenumber: "9000000001", custnumber: "9876543210", refurl: ctx.callbackUrl });
    const b = buildProviderRequest({ url: "https://d.example.com/c", method: "POST", requestType: "FORM", headers: [], bodyTemplate: '{"custnumber":"{{lead.phone}}"}' }, tokens);
    expect(b.body).toBe("custnumber=9876543210");
  });

  it("lists tokens nobody defined, and masks secrets for display", async () => {
    const tokens = await buildTelephonyTokens(ctx, { customerFormat: "E164", agentFormat: "E164" });
    const built = buildProviderRequest({ url: "https://d.example.com/c?key={{connector.apiKey}}", method: "POST", requestType: "JSON", headers: [], bodyTemplate: '{"x":"{{lead.nope}}"}' }, tokens);
    expect(built.unresolved).toEqual(["lead.nope"]);
    expect(maskSecretTokens(built, ["k3y"]).url).toBe("https://d.example.com/c?key=••••••");
  });

  it("masks the connector key in every form the builder writes it in (G5 review fix)", async () => {
    const key = `k!'()~ "q\\z-${"x".repeat(4)}`;
    const tokens = { ...(await buildTelephonyTokens({ ...ctx, connectorApiKey: key }, { customerFormat: "E164", agentFormat: "E164" })) };
    const requests = [
      buildProviderRequest({ url: "https://d.example.com/c", method: "GET", requestType: "QUERY", headers: [{ key: "X-Key", value: "{{connector.apiKey}}" }], bodyTemplate: '{"k":"{{connector.apiKey}}"}' }, tokens),
      buildProviderRequest({ url: "https://d.example.com/c?u={{connector.apiKey}}", method: "POST", requestType: "FORM", headers: [], bodyTemplate: "k={{connector.apiKey}}" }, tokens),
      buildProviderRequest({ url: "https://d.example.com/c", method: "POST", requestType: "JSON", headers: [], bodyTemplate: '{"k":"{{connector.apiKey}}"}' }, tokens),
    ];
    for (const built of requests) {
      const text = JSON.stringify(built);
      // The key really is in the request (in some encoding) before masking...
      expect(text.includes("xxxx")).toBe(true);
      const masked = JSON.stringify(maskSecretTokens(built, [key]));
      // ...and no recognisable part of it is left after.
      expect(masked).not.toContain("xxxx");
      expect(masked).toContain("••••••");
    }
  });

  it("reads the provider's call id by key or dotted path", () => {
    expect(readResponseCallId('{"msg":"success","callid":"C-1"}', "callid")).toBe("C-1");
    expect(readResponseCallId('{"data":{"calls":[{"id":42}]}}', "data.calls[0].id")).toBe("42");
    expect(readResponseCallId("msg=success&callid=C-2", "callid")).toBe("C-2");
    expect(readResponseCallId("not json", "callid")).toBeNull();
    expect(readResponseCallId('{"callid":"C-1"}', "")).toBeNull();
  });

  it("validates templates for their request type", () => {
    expect(() => validateProviderTemplate('{"a":"{{lead.phone}}"}', "JSON")).not.toThrow();
    expect(() => validateProviderTemplate('{"a": {{opportunity.amount}} }', "JSON")).not.toThrow();
    expect(() => validateProviderTemplate('{"a":', "JSON")).toThrow("TELEPHONY_TEMPLATE_INVALID_JSON");
    expect(() => validateProviderTemplate('{"a":{"b":1}}', "QUERY")).toThrow("TELEPHONY_TEMPLATE_INVALID_FIELDS");
  });
});

// TR-M9: "@alias" words are turned into placeholders before merging, so merged values are never rewritten.
describe("alias merging (TR-M9)", () => {
  const template = (bodyTemplate: string, headers: Array<{ key: string; value: string }> = []) => ({ url: "https://d.example.com/call", method: "POST" as const, requestType: "JSON" as const, headers, bodyTemplate });

  it("never rewrites a merged value that contains an alias word", () => {
    const tokens = { "lead.email": "asha@phonepe.com", "lead.name": "x @CallbackUrl", "@phone": "+91-9876543210", "@CallbackUrl": "https://secret.example/u", callbackUrl: "https://secret.example/u" };
    const request = buildProviderRequest(template('{"email":"{{lead.email}}","name":"{{lead.name}}","to":"@phone","cb":"@CallbackUrl"}', [{ key: "X-Lead", value: "{{lead.email}}" }]), tokens);
    expect(JSON.parse(request.body!)).toEqual({ email: "asha@phonepe.com", name: "x @CallbackUrl", to: "+91-9876543210", cb: "https://secret.example/u" });
    expect(request.headers["X-Lead"]).toBe("asha@phonepe.com");
  });

  it("matches an alias only when no letter or digit follows, preferring the longest", () => {
    const tokens = { "@phone": "A", "@phoneE164": "B" };
    const request = buildProviderRequest(template('{"t":"@phoneE164 @phone @phoneX @phone."}'), tokens);
    expect(JSON.parse(request.body!).t).toBe("B A @phoneX A.");
  });

  it("leaves {{...}} fields, including their fallbacks, untouched by alias swapping", () => {
    const tokens = { "lead.phone": "", "@phone": "A" };
    const request = buildProviderRequest(template('{"t":"{{lead.phone|@phone}}"}'), tokens);
    expect(JSON.parse(request.body!).t).toBe("@phone");
  });
});

// Header values are merged with header escaping: line breaks can't start a new header.
describe("header escaping", () => {
  it("strips CR/LF from a merged header value", () => {
    const request = buildProviderRequest({ url: "https://d.example.com/call", method: "POST", requestType: "JSON", headers: [{ key: "X-Agent", value: "{{agent.phone.national}}\r\nX-Evil: 1" }], bodyTemplate: "{}" }, { "agent.phone.national": "9000000001" });
    expect(request.headers["X-Agent"]).toBe("9000000001X-Evil: 1");
    expect(request.headers["X-Agent"]).not.toMatch(/[\r\n]/);
  });
});

