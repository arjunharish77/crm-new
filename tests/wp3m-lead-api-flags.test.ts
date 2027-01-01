import { beforeEach, describe, expect, it, vi } from "vitest";

// P3 WP-3M: the lead API (session POST/PATCH, API-key /api/v1/leads and /api/v1/leads-with-opportunity) and
// the website push (signed inbound webhook) accept the four flags as optional JSON booleans: invalid values
// are refused (400 / VALIDATION), a flag the caller can't edit is skipped and reported (NOT_EDITABLE), API
// keys get access from their own scope, and the results come back as `contactFlagResults`.

const crm = vi.hoisted(() => ({ createLeadForTenant: vi.fn(), updateLeadForTenant: vi.fn(), listLeadsForTenant: vi.fn(), getLeadForTenant: vi.fn(), createAuditLog: vi.fn() }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn(), requireTenantAdmin: vi.fn() }));
const apiKeys = vi.hoisted(() => ({
  key: { id: "key-1", createdBy: "owner-1", name: "Website", permissions: { leads: "full" } as Record<string, unknown> },
  runApiKeyRequest: vi.fn(),
  buildApiKeyWriteActor: vi.fn(async () => ({ id: "owner-1", tenantId: "t1", apiKeyId: "key-1", changeSource: { kind: "API_KEY", id: "key-1", label: "Website" } })),
}));
const createRecords = vi.hoisted(() => ({ createApiRecords: vi.fn() }));

const db = vi.hoisted(() => ({ query: vi.fn(async () => []), queryOne: vi.fn(), queryOneAsSystem: vi.fn(), execute: vi.fn(async () => 1), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/server/module-entitlements", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/module-entitlements")>()), assertModuleEnabled: vi.fn(async () => undefined), assertTenantModule: vi.fn(async () => undefined) }));
vi.mock("@/lib/server/crm", () => crm);
// The capture step itself is checked on a database (scripts/capture-rules-smoke.ts).
vi.mock("@/lib/server/capture/capture", () => ({
  runCapture: async ({ actor, lead, answer }: any) => {
    const made = await crm.createLeadForTenant(actor, lead.values, null, lead.contactFlags ? { contactFlags: lead.contactFlags } : {});
    return { answer: answer({ lead: { result: "CREATED", leadId: made.id, lead: made, fields: [], matchedBy: null }, settings: { answer: "UPDATED", answers: {} } }), outcome: null };
  },
}));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/api-keys", async () => {
  class ApiKeyAuthenticationError extends Error { constructor(readonly reason: string) { super(reason); } }
  return {
    ApiKeyAuthenticationError,
    buildApiKeyWriteActor: apiKeys.buildApiKeyWriteActor,
    hasApiKeyPermission: (permissions: Record<string, unknown>, module: string, action: string) => {
      const scope = permissions?.[module];
      return scope === "full" || (!!scope && typeof scope === "object" && (scope as Record<string, unknown>)[action] === true);
    },
    runApiKeyRequest: vi.fn(async (_request: Request, _ctx: unknown, handler: (input: unknown) => unknown) => handler({ apiKey: apiKeys.key, tenantId: "t1" })),
  };
});
vi.mock("@/lib/server/create-records", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/create-records")>()), createApiRecords: createRecords.createApiRecords }));

// What the repository does with `options.contactFlags` (leads-postgres.ts): the intake runs in the
// transaction; here it is applied to a lead whose current flags the test chooses.
let current: Record<string, boolean> = {};
async function runIntake(options: { contactFlags?: import("@/lib/server/contact-flag-intake").FlagIntake } | undefined) {
  if (!options?.contactFlags) return;
  const { applyFlagIntakeToLead } = await import("@/lib/server/contact-flag-intake");
  const tx = { query: vi.fn(async (sql: string) => ({ rows: sql.includes("select") ? [current] : [] })) };
  await applyFlagIntakeToLead(tx as never, "t1", "lead-1", options.contactFlags);
}

const json = (body: unknown, method = "POST", headers: Record<string, string> = {}) =>
  ({ method, headers: { "content-type": "application/json", authorization: "Bearer key-1.secret", ...headers }, body: JSON.stringify(body) });
const params = (id: string) => ({ params: Promise.resolve({ id }) });

beforeEach(() => {
  current = { doNotEmail: false, doNotCall: false, doNotSms: false, doNotWhatsapp: false };
  apiKeys.key.permissions = { leads: "full" };
  crm.createLeadForTenant.mockReset().mockImplementation(async (_user, _payload, _key, options) => { await runIntake(options); return { id: "lead-1", name: "Asha" }; });
  crm.updateLeadForTenant.mockReset().mockImplementation(async (_user, _id, _payload, options) => { await runIntake(options); return { id: "lead-1", name: "Asha" }; });
  createRecords.createApiRecords.mockReset().mockResolvedValue({ lead: { id: "lead-1" }, opportunity: { id: "opp-1" } });
  auth.requireCurrentUser.mockReset().mockResolvedValue({ id: "u1", tenantId: "t1" });
});

describe("session lead API", () => {
  it("POST /api/leads: flags pass to the create with the user's field permissions; results in the response", async () => {
    auth.requireCurrentUser.mockResolvedValue({ id: "u1", tenantId: "t1", permissionTemplates: [{ permissions: { fieldPermissions: { lead: { doNotCall: "readonly" } } } }] });
    const { POST } = await import("@/app/api/leads/route");
    const response = await POST(new Request("https://x/api/leads", json({ name: "Asha", doNotEmail: true, doNotCall: true, doNotSms: null })));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ id: "lead-1", name: "Asha", contactFlagResults: { doNotEmail: "SET", doNotCall: "NOT_EDITABLE" } });
    const options = crm.createLeadForTenant.mock.calls[0][3];
    expect(options.contactFlags.context).toEqual({ source: "USER", actor: { kind: "USER", userId: "u1" }, sourceRef: "api:leads" });
    expect(options.contactFlags.access.doNotCall).toBe("readonly");
  });

  it("POST /api/leads: a non-boolean flag is refused before anything is written; no flags = no intake, plain response", async () => {
    const { POST } = await import("@/app/api/leads/route");
    const bad = await POST(new Request("https://x/api/leads", json({ name: "Asha", doNotEmail: "yes" })));
    expect(bad.status).toBe(400);
    expect((await bad.json()).message).toContain("doNotEmail must be true or false");
    expect(crm.createLeadForTenant).not.toHaveBeenCalled();
    const plain = await POST(new Request("https://x/api/leads", json({ name: "Asha" })));
    expect(await plain.json()).toEqual({ id: "lead-1", name: "Asha" });
    // No flags = no intake; the creator owns a lead made in the CRM (owner decision, 16 Dec 2026).
    expect(crm.createLeadForTenant.mock.calls[0][3]).toEqual({ creatorOwns: true });
  });

  it("PATCH /api/leads/{id}: false never clears a flag that is on (KEPT_ON); true turns one on", async () => {
    current = { ...current, doNotEmail: true };
    const { PATCH } = await import("@/app/api/leads/[id]/route");
    const response = await PATCH(new Request("https://x/api/leads/lead-1", json({ doNotEmail: false, doNotWhatsapp: true }, "PATCH")), params("lead-1"));
    expect(response.status).toBe(200);
    expect((await response.json()).contactFlagResults).toEqual({ doNotEmail: "KEPT_ON", doNotWhatsapp: "SET" });
    const bad = await PATCH(new Request("https://x/api/leads/lead-1", json({ doNotSms: 1 }, "PATCH")), params("lead-1"));
    expect(bad.status).toBe(400);
  });
});

describe("API-key lead API", () => {
  it("POST /api/v1/leads: a key with lead create scope may set the flags (history names the key)", async () => {
    const { POST } = await import("@/app/api/v1/leads/route");
    const response = await POST(new Request("https://x/api/v1/leads", json({ name: "Asha", email: "asha@pupil.example", doNotEmail: true })));
    expect(response.status).toBe(201);
    expect((await response.json()).contactFlagResults).toEqual({ doNotEmail: "SET" });
    const options = crm.createLeadForTenant.mock.calls[0][3];
    expect(options.contactFlags.context).toEqual({ source: "USER", actor: { kind: "USER", userId: "owner-1" }, sourceRef: "api-key:key-1" });
  });

  it("POST /api/v1/leads: a key scope that withholds the flags skips them (NOT_EDITABLE); the lead is still created", async () => {
    apiKeys.key.permissions = { leads: { create: true, contactFlags: false } };
    const { POST } = await import("@/app/api/v1/leads/route");
    const response = await POST(new Request("https://x/api/v1/leads", json({ name: "Asha", doNotEmail: true, doNotSms: false })));
    expect(response.status).toBe(201);
    expect((await response.json()).contactFlagResults).toEqual({ doNotEmail: "NOT_EDITABLE", doNotSms: "NOT_EDITABLE" });
  });

  it("POST /api/v1/leads: strict schema refuses a non-boolean flag with a clear message", async () => {
    const { POST } = await import("@/app/api/v1/leads/route");
    const response = await POST(new Request("https://x/api/v1/leads", json({ name: "Asha", doNotCall: "no" })));
    expect(response.status).toBe(400);
    expect((await response.json()).message).toContain("doNotCall must be true or false");
    expect(crm.createLeadForTenant).not.toHaveBeenCalled();
  });

  it("POST /api/v1/leads-with-opportunity: the lead's flags travel with the key's scope", async () => {
    apiKeys.key.permissions = { leads: "full", opportunities: "full" };
    const { POST } = await import("@/app/api/v1/leads-with-opportunity/route");
    const response = await POST(new Request("https://x/api/v1/leads-with-opportunity", json({ lead: { name: "Asha", doNotEmail: true }, opportunity: { title: "MBA", opportunityTypeId: "t" } }, "POST", { "idempotency-key": "web-1" })));
    expect(response.status).toBe(201);
    const [, kind, , key, options] = createRecords.createApiRecords.mock.calls[0];
    expect([kind, key]).toEqual(["combined", "web-1"]);
    expect(options.leadContactFlags.ok).toBe(true);
    expect(options.leadContactFlags.intake.cells).toEqual({ doNotEmail: { kind: "value", value: true } });
    expect(options.leadContactFlags.intake.access.doNotEmail).toBe("editable");
  });
});

describe("website push (signed inbound webhook)", () => {
  it("validation refuses a non-boolean flag; booleans and null pass", async () => {
    const { validateInboundLeadPayload } = await import("@/lib/server/inbound-webhooks");
    expect(validateInboundLeadPayload({ name: "A", doNotEmail: "true" })).toBe("doNotEmail must be true or false");
    expect(validateInboundLeadPayload({ name: "A", doNotEmail: true, doNotSms: null })).toBeNull();
  });

  it("captureInboundLead: the flags are written with the new lead (workspace credential: all editable); results returned", async () => {
    db.queryOne.mockImplementation(async (sql: string) => (String(sql).includes('from "User"') ? { id: "owner-1", tenantId: "t1" } : String(sql).includes('insert into "InboundWebhookEvent"') ? { id: "event-1" } : null));
    const { captureInboundLead } = await import("@/lib/server/inbound-webhooks");
    const result = await captureInboundLead("t1", { name: "Asha", email: "asha@pupil.example", doNotEmail: false, doNotWhatsapp: true }, "web-9");
    expect(result).toMatchObject({ duplicate: false, leadId: "lead-1", lead: { contactFlagResults: { doNotEmail: "OFF", doNotWhatsapp: "SET" } } });
    const options = crm.createLeadForTenant.mock.calls[0][3];
    expect(options.contactFlags.context).toEqual({ source: "USER", actor: { kind: "USER", userId: "owner-1" }, sourceRef: "inbound-webhook" });
    expect(Object.values(options.contactFlags.access)).toEqual(["editable", "editable", "editable", "editable"]);
    await expect(captureInboundLead("t1", { name: "Asha", doNotCall: "yes" })).rejects.toThrow("VALIDATION:doNotCall must be true or false");
  });
});
