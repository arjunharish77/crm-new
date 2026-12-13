import { beforeEach, describe, expect, it, vi } from "vitest";

// TR-I3: the workspace-wide call list is for people who manage telephony.
const mocks = vi.hoisted(() => ({ user: {} as any, list: vi.fn(async () => [{ id: "call-1" }]) }));
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => mocks.user) }));
vi.mock("@/lib/server/crm", () => ({ listTelephonyCallLogsForTenant: mocks.list, createTelephonyCallLogForTenant: vi.fn() }));

import { GET } from "@/app/api/integrations/telephony/call-logs/route";

const get = () => GET(new Request("http://localhost/api/integrations/telephony/call-logs"));

describe("GET /api/integrations/telephony/call-logs (TR-I3)", () => {
  beforeEach(() => mocks.list.mockClear());

  it("refuses a rep without Integrations access", async () => {
    mocks.user = { id: "rep-1", tenantId: "t", role: { permissions: { modules: { integrations: "read" } } } };
    expect((await get()).status).toBe(403);
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it.each([
    ["a workspace admin", { isTenantAdmin: true }],
    ["Integrations = Full", { role: { permissions: { modules: { integrations: "full" } } } }],
  ])("allows %s", async (_label, extra) => {
    mocks.user = { id: "u", tenantId: "t", ...extra };
    expect((await get()).status).toBe(200);
  });
});
