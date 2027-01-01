import { beforeEach, describe, expect, it, vi } from "vitest";

const guard = vi.hoisted(() => vi.fn());
const held = vi.hoisted(() => ({ listHeld: vi.fn(async () => ({ entries: [] })), decideHeld: vi.fn(async () => ({ decided: 1, later: 0, went: 1, failed: [] })), entryLimitsOf: vi.fn(async () => ({})), saveEntryLimits: vi.fn(async () => ({})) }));
vi.mock("@/lib/server/auth", () => ({ requireTenantAdmin: guard }));
vi.mock("@/lib/server/entry-held", () => held);

import { GET, POST } from "@/app/api/settings/security/held-contact/route";
import { GET as readLimits, PUT } from "@/app/api/settings/security/held-contact/limits/route";

const ADDRESS = "http://crm.test/api/settings/security/held-contact";
const sent = (body: unknown, method = "POST") => new Request(ADDRESS, { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const limits = { messagesPerDay: 500, callsPerDay: 0, codeCountries: ["US"] };

beforeEach(() => { vi.clearAllMocks(); guard.mockReset().mockResolvedValue({ id: "a1", tenantId: "t1", isTenantAdmin: true }); });

describe("held messages and calls", () => {
  it("are for workspace admins only, in every route", async () => {
    for (const problem of [["FORBIDDEN", 403], ["UNAUTHORIZED", 401]] as const) {
      guard.mockRejectedValue(new Error(problem[0]));
      const answers = await Promise.all([GET(new Request(ADDRESS)), POST(sent({ decision: "RELEASE", ids: ["h1"] })), readLimits(new Request(ADDRESS)), PUT(sent(limits, "PUT"))]);
      expect(answers.map((answer) => answer.status)).toEqual([problem[1], problem[1], problem[1], problem[1]]);
    }
    for (const call of Object.values(held)) expect(call).not.toHaveBeenCalled();
  });

  it("need an open workspace", async () => {
    guard.mockResolvedValue({ id: "p1", tenantId: null, isPlatformAdmin: true });
    expect((await POST(sent({ decision: "DROP", ids: ["h1"] }))).status).toBe(403);
    expect(held.decideHeld).not.toHaveBeenCalled();
  });

  it("are listed by kind and place, a page at a time", async () => {
    await GET(new Request(`${ADDRESS}?kind=CALL&source=FORM&sourceId=f1&page=3&limit=50`));
    expect(held.listHeld).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), { kind: "CALL", source: "FORM", sourceId: "f1" }, 3, 50);
    await GET(new Request(`${ADDRESS}?page=x&limit=9999`));
    expect(held.listHeld).toHaveBeenLastCalledWith(expect.anything(), {}, 1, 25);
  });

  it("are decided by id or by filter, never by both and never without either", async () => {
    await POST(sent({ decision: "RELEASE", ids: ["h1", "h2"] }));
    expect(held.decideHeld).toHaveBeenCalledWith(expect.objectContaining({ id: "a1" }), "RELEASE", { ids: ["h1", "h2"] });
    await POST(sent({ decision: "DROP", all: { kind: "CALL", until: "2027-01-01T10:00:00.000Z" } }));
    expect(held.decideHeld).toHaveBeenLastCalledWith(expect.anything(), "DROP", { all: { kind: "CALL", until: "2027-01-01T10:00:00.000Z" } });
    held.decideHeld.mockClear();
    for (const body of [{ decision: "RELEASE" }, { decision: "RELEASE", ids: [] }, { decision: "RELEASE", all: {} }, { decision: "SEND", ids: ["h1"] }, { decision: "DROP", ids: Array.from({ length: 201 }, (_, at) => `h${at}`) }, { decision: "DROP", ids: ["h1"], all: { until: "2027-01-01T10:00:00.000Z" } }, null])
      expect((await POST(sent(body))).status).toBeGreaterThanOrEqual(400);
    expect(held.decideHeld).not.toHaveBeenCalled();
  });

  it("have limits of 0 to 100,000 and countries of the list", async () => {
    expect((await PUT(sent(limits, "PUT"))).status).toBe(200);
    expect(held.saveEntryLimits).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), limits);
    held.saveEntryLimits.mockClear();
    for (const change of [{ messagesPerDay: -1 }, { callsPerDay: 100_001 }, { messagesPerDay: 1.5 }, { callsPerDay: "9" }, { codeCountries: ["XX"] }, { codeCountries: ["us"] }, { other: 1 }])
      expect((await PUT(sent({ ...limits, ...change }, "PUT"))).status).toBeGreaterThanOrEqual(400);
    expect(held.saveEntryLimits).not.toHaveBeenCalled();
  });
});
