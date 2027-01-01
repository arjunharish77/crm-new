import { describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ ...db, jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/server/module-entitlements", () => ({ assertTenantModule: vi.fn(async () => undefined) }));
// A preview asks whether the caller can open the record (tests/external-push-access.test.ts); here they can.
vi.mock("@/lib/server/crm", () => ({ assertRecordVisibleForUser: vi.fn(async () => undefined) }));

import { previewExternalIntegrationPush } from "@/lib/repositories/external-integrations-postgres";

const template = { a: "{{lead.phone}}", b: "{{lead.phone.e164}}", c: "{{lead.phone.countryCodeDigits}}", d: "{{lead.phoneE164}}", e: "{{lead.phoneCountryCode}}", f: "{{owner.phone.national}}", g: "{{lead.phone.nationalDial}}" };

function setup(config: Record<string, unknown>, displayFormat: string | null = null) {
  db.queryOne.mockImplementation(async (sql: string) => {
    if (sql.includes('from "ExternalIntegration"')) return { id: "i1", endpointUrl: "https://x.example/p", authType: "NONE", httpMethod: "POST", secretConfig: {}, config: { payloadTemplate: JSON.stringify(template), ...config } };
    if (sql.includes('from "Lead"')) return { id: "l", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210", ownerId: "u-2" };
    if (sql.includes('from "User"')) return { phone: "+919000000001" };
    return displayFormat ? { country: "IN", displayFormat } : null; // TenantConfig
  });
  db.query.mockResolvedValue([]);
}

describe("external push phone tokens", () => {
  it("resolves every variant, keeps legacy aliases and uses the integration format for the bare token", async () => {
    setup({ phoneFormat: "DIGITS" });
    const result = await previewExternalIntegrationPush({ id: "u", tenantId: "t" }, "i1", { leadId: "l" });
    expect(result.body).toEqual({ a: "919876543210", b: "+919876543210", c: "91", d: "+919876543210", e: "+91", f: "9000000001", g: "09876543210" });
    expect(result.unresolvedTokens).toEqual([]);
  });

  it("falls back to the workspace display format when the integration has none", async () => {
    setup({}, "E164");
    const result = await previewExternalIntegrationPush({ id: "u", tenantId: "t" }, "i1", { leadId: "l" });
    expect((result.body as any).a).toBe("+919876543210");
  });

  it("keeps DASHED as the push default", async () => {
    setup({});
    const result = await previewExternalIntegrationPush({ id: "u", tenantId: "t" }, "i1", { leadId: "l" });
    expect((result.body as any).a).toBe("+91-9876543210");
  });
});
