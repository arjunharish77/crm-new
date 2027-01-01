import { beforeEach, describe, expect, it, vi } from "vitest";

// External push: who may read a record's push history, preview a push and send one (audit Jan 2027,
// AUTHZ-01 and AUTHZ-02). All three used to check the workspace only. They now ask first whether the
// person can open the lead or opportunity, and what comes back follows that person's own field rules.
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ ...db, jsonbParam: (value: unknown) => value }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined) }));
const crm = vi.hoisted(() => ({ assertRecordVisibleForUser: vi.fn() }));
vi.mock("@/lib/server/crm", () => crm);
const outbound = vi.hoisted(() => ({ safeOutboundFetch: vi.fn() }));
vi.mock("@/lib/server/safe-fetch", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/server/safe-fetch")>()), safeOutboundFetch: outbound.safeOutboundFetch }));

import { listExternalPushAttemptsForRecord, previewExternalIntegrationPush, pushExternalIntegration } from "@/lib/repositories/external-integrations-postgres";

const PHONE = "+919876543210";
const template = { student: { name: "{{lead.name}}", mobile: "{{lead.phone.e164}}", mail: "{{lead.email}}" }, source: "{{lead.source}}", note: "Call {{lead.name}} on {{lead.phone}}", deal: "{{opportunity.title}}", fixed: "CRM" };
const sentBody = { student: { name: "Asha Rao", mobile: PHONE, mail: "asha@example.com" }, source: "Walk-in", note: "Call Asha Rao on +91-9876543210", deal: "MBA Jan", fixed: "CRM" };
const integration = { id: "i-1", tenantId: "t-1", name: "University", endpointUrl: "https://uni.example/push?xapikey=k1", authType: "NONE", httpMethod: "POST", secretConfig: {}, isActive: true, config: { payloadTemplate: JSON.stringify(template) } };
const attemptRow = (changes: Record<string, unknown> = {}) => ({
  id: "a-1", tenantId: "t-1", integrationId: "i-1", integrationName: "University", integrationConfig: integration.config, leadId: "l-1", opportunityId: null,
  requestPayload: { method: "POST", url: "https://uni.example/push?xapikey=k1", headers: { "Content-Type": "application/json" }, body: sentBody, unresolvedTokens: [] },
  responseStatusCode: 422, responseBody: { error: `Duplicate of ${PHONE}`, contact: "asha@example.com" }, externalRecordId: null, status: "FAILED",
  errorMessage: `Request failed with status 422 for ${PHONE} at https://uni.example/push?xapikey=k1`, createdBy: "u-admin", createdAt: "2027-01-01T10:00:00.000Z", ...changes,
});

const role = (permissions: Record<string, unknown>) => ({ permissions: { recordAccess: "ALL", modules: { leads: "full", opportunities: "full", integrations: "none" }, ...permissions } });
const admin = { id: "u-admin", tenantId: "t-1", isTenantAdmin: true, role: role({}) };
const counsellor = { id: "u-rep", tenantId: "t-1", isTenantAdmin: false, role: role({ recordAccess: "OWN" }) };
const manager = (fieldPermissions: Record<string, unknown>) => ({ id: "u-int", tenantId: "t-1", isTenantAdmin: false, role: role({ modules: { leads: "full", opportunities: "full", integrations: "full" }, fieldPermissions }) });
const partner = { id: "u-partner", tenantId: "t-1", isTenantAdmin: false, role: role({ isPartnerRole: true, modules: { leads: "full", integrations: "full" } }) };

let attempts: Array<Record<string, unknown>> = [];
/** The ids this person can open; any other id reads as a record that does not exist. */
function canOpen(...ids: string[]) {
  crm.assertRecordVisibleForUser.mockImplementation(async (_user: unknown, _type: string, id: string) => { if (!ids.includes(id)) throw new Error("RECORD_NOT_FOUND"); });
}
const sqlOf = (mock: typeof db.query) => mock.mock.calls.map(([sql]) => String(sql));

beforeEach(() => {
  vi.clearAllMocks();
  attempts = [attemptRow()];
  canOpen("l-1", "o-1");
  db.query.mockImplementation(async (sql: string) => {
    if (sql.includes('from "ExternalPushAttempt"')) return attempts;
    if (sql.includes('from "Opportunity"')) return [{ id: "o-1", opportunityTypeId: "type-1" }];
    if (sql.includes('from "Lead"')) return [{ id: "l-1", name: "Asha Rao" }];
    return [];
  });
  db.queryOne.mockImplementation(async (sql: string, values: unknown[]) => {
    if (sql.includes('from "ExternalIntegration"')) return integration;
    if (sql.includes('from "Lead"')) return { id: "l-1", name: "Asha Rao", phone: PHONE, phoneCountryCode: "91", phoneNational: "9876543210", email: "asha@example.com", source: "Walk-in", ownerId: "u-owner" };
    if (sql.includes('from "Opportunity"')) return { id: "o-1", title: "MBA Jan", opportunityTypeId: "type-1", ownerId: "u-owner" };
    if (sql.includes('insert into "ExternalPushAttempt"')) return { id: values[0], tenantId: values[1], integrationId: values[2], leadId: values[3], opportunityId: values[4], requestPayload: values[5], responseStatusCode: values[6], responseBody: values[7], externalRecordId: values[8], status: values[9], errorMessage: values[10], createdBy: values[11], createdAt: values[12] };
    return null;
  });
  outbound.safeOutboundFetch.mockResolvedValue({ ok: true, status: 200, text: JSON.stringify({ id: "ext-9", echoed: PHONE }), truncated: false });
});

describe("push history of a record", () => {
  it("gives nothing for a lead the person can't open, and never reads the attempts", async () => {
    canOpen();
    await expect(listExternalPushAttemptsForRecord(counsellor, { leadId: "l-1" })).resolves.toEqual([]);
    expect(crm.assertRecordVisibleForUser).toHaveBeenCalledWith(counsellor, "LEAD", "l-1");
    expect(sqlOf(db.query).filter((sql) => sql.includes("ExternalPushAttempt"))).toEqual([]);
  });

  it("checks the opportunity the same way, and both when both are asked for", async () => {
    canOpen("l-1");
    await expect(listExternalPushAttemptsForRecord(admin, { opportunityId: "o-1" })).resolves.toEqual([]);
    await expect(listExternalPushAttemptsForRecord(admin, { leadId: "l-1", opportunityId: "o-1" })).resolves.toEqual([]);
    expect(crm.assertRecordVisibleForUser).toHaveBeenCalledWith(admin, "OPPORTUNITY", "o-1");
    expect(sqlOf(db.query).filter((sql) => sql.includes("ExternalPushAttempt"))).toEqual([]);
  });

  it("gives a partner login nothing, even for a lead of their own", async () => {
    await expect(listExternalPushAttemptsForRecord(partner, { leadId: "l-1" })).resolves.toEqual([]);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("gives someone without the Integrations right the status line only", async () => {
    const [row, ...rest] = await listExternalPushAttemptsForRecord({ ...counsellor, role: role({}) }, { leadId: "l-1" });
    expect(rest).toEqual([]);
    expect(row).toEqual({
      id: "a-1", status: "FAILED", createdAt: "2027-01-01T10:00:00.000Z", integrationName: "University", responseStatusCode: 422,
      errorMessage: "Request failed with status 422 for [number hidden] at [address hidden]",
    });
    // No request body, no answer of the outside system, no address of it.
    expect(JSON.stringify(row)).not.toMatch(/9876543210|asha@|uni\.example|Walk-in|requestPayload|responseBody/);
  });

  it("gives a workspace admin with nothing hidden the whole attempt, the address with its key masked", async () => {
    const [row] = await listExternalPushAttemptsForRecord(admin, { leadId: "l-1" }) as any[];
    expect(row.requestPayload.body).toEqual(sentBody);
    expect(row.responseBody).toEqual({ error: `Duplicate of ${PHONE}`, contact: "asha@example.com" });
    expect(row.requestPayload.url).not.toContain("k1");
    expect(row.integrationName).toBe("University");
    // What is only for the server stays there.
    expect(row.integrationConfig).toBeUndefined();
    expect(row.requestPayload.fields).toBeUndefined();
  });

  it("shows a hidden phone as hidden to someone who manages integrations, wherever it was merged in", async () => {
    const [row] = await listExternalPushAttemptsForRecord(manager({ leads: { phone: "hidden" } }), { leadId: "l-1" }) as any[];
    expect(row.requestPayload.body).toEqual({
      student: { name: "Asha Rao", mobile: "[hidden]", mail: "asha@example.com" }, source: "Walk-in", note: "[hidden]", deal: "MBA Jan", fixed: "CRM",
    });
    expect(row.responseBody).toEqual({ error: "Duplicate of [number hidden]", contact: "asha@example.com" });
    // A key in an address stays masked in the error text too.
    expect(row.errorMessage).toBe("Request failed with status 422 for [number hidden] at https://uni.example/push?xapikey=••••");
    expect(JSON.stringify(row)).not.toMatch(/9876543210/);
  });

  it("keeps back the outside system's answer when a field that can't be found in text is hidden", async () => {
    const [row] = await listExternalPushAttemptsForRecord(manager({ leads: { source: "hidden" } }), { leadId: "l-1" }) as any[];
    expect(row.requestPayload.body.source).toBe("[hidden]");
    expect(row.requestPayload.body.student).toEqual(sentBody.student);
    expect(row.responseBody).toBeNull();
    expect(row.responseBodyHidden).toBe(true);
  });

  it("hides the opportunity's fields in an attempt whose opportunity the person can't open", async () => {
    canOpen("l-1");
    attempts = [attemptRow({ opportunityId: "o-1" })];
    const [row] = await listExternalPushAttemptsForRecord(manager({}), { leadId: "l-1" }) as any[];
    expect(row.requestPayload.body.deal).toBe("[hidden]");
    expect(row.requestPayload.body.student).toEqual(sentBody.student);
    expect(row.responseBody).toBeNull();
  });

  it("hides what the template no longer accounts for, for someone with hidden fields", async () => {
    attempts = [attemptRow({ integrationConfig: { payloadTemplate: JSON.stringify({ fixed: "CRM", source: "{{lead.source}}" }) } })];
    const [row] = await listExternalPushAttemptsForRecord(manager({ leads: { phone: "hidden" } }), { leadId: "l-1" }) as any[];
    expect(row.requestPayload.body).toEqual({ student: { name: "[hidden]", mobile: "[hidden]", mail: "[hidden]" }, source: "Walk-in", note: "[hidden]", deal: "[hidden]", fixed: "CRM" });
  });

  it("uses the fields kept with the attempt when it was sent, whatever the template says today", async () => {
    attempts = [attemptRow({
      integrationConfig: { payloadTemplate: JSON.stringify({ mobile: "{{lead.source}}" }) },
      requestPayload: { method: "POST", url: "https://uni.example/push", headers: {}, body: { mobile: PHONE, city: "Pune" }, unresolvedTokens: [], fields: { '["mobile"]': ["lead.phone"], '["city"]': ["lead.source"] } },
    })];
    const [row] = await listExternalPushAttemptsForRecord(manager({ leads: { phone: "hidden" } }), { leadId: "l-1" }) as any[];
    expect(row.requestPayload.body).toEqual({ mobile: "[hidden]", city: "Pune" });
  });
});

describe("previewing a push", () => {
  it("answers like a missing record for a lead the person can't open, before anything of it is read", async () => {
    canOpen();
    await expect(previewExternalIntegrationPush(manager({}), "i-1", { leadId: "l-1" })).rejects.toThrow("LEAD_NOT_FOUND");
    canOpen("l-1");
    await expect(previewExternalIntegrationPush(manager({}), "i-1", { leadId: "l-1", opportunityId: "o-1" })).rejects.toThrow("OPPORTUNITY_NOT_FOUND");
    expect(sqlOf(db.queryOne).filter((sql) => /from "(Lead|Opportunity)"/.test(sql))).toEqual([]);
  });

  it("refuses a partner login", async () => {
    await expect(previewExternalIntegrationPush(partner, "i-1", { leadId: "l-1" })).rejects.toThrow("LEAD_NOT_FOUND");
    expect(db.queryOne).not.toHaveBeenCalled();
  });

  it("is built with the caller's field rules: hidden fields are shown as hidden", async () => {
    const preview = await previewExternalIntegrationPush(manager({ leads: { phone: "hidden", email: "hidden" } }), "i-1", { leadId: "l-1", opportunityId: "o-1" });
    expect(preview.body).toEqual({ student: { name: "Asha Rao", mobile: "[hidden]", mail: "[hidden]" }, source: "Walk-in", note: "[hidden]", deal: "MBA Jan", fixed: "CRM" });
    expect(JSON.stringify(preview)).not.toMatch(/9876543210|asha@/);
  });

  it("follows the opportunity type's own rules", async () => {
    const byType = { ...manager({}), permissionTemplates: [{ permissions: { fieldPermissions: { "opportunity:type-1": { title: "hidden" } } } }] };
    const preview = await previewExternalIntegrationPush(byType, "i-1", { leadId: "l-1", opportunityId: "o-1" });
    expect((preview.body as any).deal).toBe("[hidden]");
    expect((preview.body as any).student.mobile).toBe(PHONE);
  });

  it("shows everything to someone with nothing hidden", async () => {
    const preview = await previewExternalIntegrationPush(admin, "i-1", { leadId: "l-1", opportunityId: "o-1" });
    expect(preview.body).toEqual(sentBody);
  });
});

describe("sending a push", () => {
  it("sends nothing for a record the person can't open", async () => {
    canOpen();
    await expect(pushExternalIntegration(manager({}), "i-1", { leadId: "l-1" })).rejects.toThrow("LEAD_NOT_FOUND");
    expect(outbound.safeOutboundFetch).not.toHaveBeenCalled();
    expect(sqlOf(db.queryOne).filter((sql) => /from "Lead"|insert into/.test(sql))).toEqual([]);
  });

  it("sends the full values after the record check, and answers the sender by their own field rules", async () => {
    const sender = manager({ leads: { phone: "hidden" } });
    const attempt: any = await pushExternalIntegration(sender, "i-1", { leadId: "l-1", opportunityId: "o-1" });
    // The outside system gets the real record.
    expect(crm.assertRecordVisibleForUser).toHaveBeenCalledWith(sender, "LEAD", "l-1");
    expect(JSON.parse(outbound.safeOutboundFetch.mock.calls[0][1].body)).toEqual(sentBody);
    // So does the history row, with the fields each part was filled from.
    const stored = db.queryOne.mock.calls.find(([sql]) => String(sql).includes('insert into "ExternalPushAttempt"'))![1][5];
    expect(stored.body).toEqual(sentBody);
    expect(stored.fields['["student","mobile"]']).toEqual(["lead.phone.e164"]);
    // The sender, from whom the phone is hidden, does not get it back.
    expect(attempt.status).toBe("SUCCESS");
    expect(attempt.requestPayload.body.student).toEqual({ name: "Asha Rao", mobile: "[hidden]", mail: "asha@example.com" });
    expect(attempt.responseBody).toEqual({ id: "ext-9", echoed: "[number hidden]" });
    expect(JSON.stringify(attempt)).not.toMatch(/9876543210/);
  });
});

describe("pushing from an opportunity whose lead the person can't open", () => {
  it("the route names the lead as the part that isn't there, in the same words as for a lead that does not exist", async () => {
    vi.resetModules();
    canOpen("o-1");
    vi.doMock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => manager({})) }));
    const { POST } = await import("@/app/api/external-integrations/[id]/push/route");
    const ask = (body: unknown) => POST(new Request("http://localhost/api/external-integrations/i-1/push", { method: "POST", body: JSON.stringify(body) }), { params: Promise.resolve({ id: "i-1" }) });
    const closed = await ask({ leadId: "l-1", opportunityId: "o-1", dryRun: true });
    const missing = await ask({ leadId: "l-none", opportunityId: "o-1", dryRun: true });
    expect(closed.status).toBe(400);
    expect(await closed.json()).toEqual({ code: "LEAD_NOT_FOUND", message: "Lead not found. It may have been deleted, or you may not have access to it." });
    expect(await missing.json()).toEqual({ code: "LEAD_NOT_FOUND", message: "Lead not found. It may have been deleted, or you may not have access to it." });
    // The opportunity alone goes through.
    const alone = await ask({ leadId: null, opportunityId: "o-1", dryRun: true });
    expect(alone.status).toBe(200);
    expect((await alone.json()).body.deal).toBe("MBA Jan");
    vi.doUnmock("@/lib/server/auth");
  });

  it("the window then sends the opportunity alone, and only from an opportunity's own page", async () => {
    vi.doMock("@/components/auth/feature-gate", () => ({ useModuleEnabled: () => true }));
    vi.doMock("@/providers/auth-provider", () => ({ useAuth: () => ({ user: null }) }));
    vi.doMock("@/lib/api", () => ({ apiFetch: vi.fn() }));
    const { leadIsClosed } = await import("@/components/integrations/external-push-dialog");
    const refused = Object.assign(new Error("Lead not found"), { status: 400, body: { code: "LEAD_NOT_FOUND" } });
    expect(leadIsClosed(refused, { leadId: "l-1", opportunityId: "o-1" })).toBe(true);
    // On a lead's own page the lead is the record being pushed: nothing is left to send without it.
    expect(leadIsClosed(refused, { leadId: "l-1", opportunityId: null })).toBe(false);
    expect(leadIsClosed(refused, { leadId: null, opportunityId: "o-1" })).toBe(false);
    expect(leadIsClosed(Object.assign(new Error("Opportunity not found"), { body: { code: "OPPORTUNITY_NOT_FOUND" } }), { leadId: "l-1", opportunityId: "o-1" })).toBe(false);
    expect(leadIsClosed(new Error("Could not reach the app server"), { leadId: "l-1", opportunityId: "o-1" })).toBe(false);
    for (const name of ["@/components/auth/feature-gate", "@/providers/auth-provider", "@/lib/api"]) vi.doUnmock(name);
  });
});

describe("POST /api/external-integrations/[id]/push", () => {
  it("refuses a partner login whatever its role says about integrations", async () => {
    vi.resetModules();
    vi.doMock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => partner) }));
    const { POST } = await import("@/app/api/external-integrations/[id]/push/route");
    const response = await POST(new Request("http://localhost/api/external-integrations/i-1/push", { method: "POST", body: JSON.stringify({ leadId: "l-1", dryRun: true }) }), { params: Promise.resolve({ id: "i-1" }) });
    expect(response.status).toBe(403);
    vi.doUnmock("@/lib/server/auth");
  });
});
