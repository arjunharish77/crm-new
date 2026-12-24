import { beforeEach, describe, expect, it, vi } from "vitest";

// Owner decision Q3 (23 Dec 2026): one Campaigns list from both engines. The SQL itself was checked on a
// disposable PostgreSQL 16; here the rights, the two independent parts, the order and the paging.
const db = vi.hoisted(() => ({
  emailAllowed: true,
  marketing: true,
  fail: new Set<string>(),
  rows: { COMM_V1: [] as any[], LEGACY: [] as any[] } as Record<string, any[]>,
  calls: [] as Array<{ sql: string; params: any[] }>,
}));
vi.mock("@/lib/db/transaction", () => ({
  withTransaction: async (_user: unknown, fn: (tx: any) => Promise<unknown>) => fn({
    query: async (sql: string, params: any[]) => {
      db.calls.push({ sql, params });
      const engine = params[1];
      if (db.fail.has(engine)) throw new Error("connection lost");
      const matching = db.rows[engine].filter((row) => !params[2] || row.channel === params[2]);
      if (sql.includes("group by c.status")) {
        const counts = new Map<string, number>();
        for (const row of matching) counts.set(row.status, (counts.get(row.status) ?? 0) + 1);
        return { rows: [...counts].map(([status, n]) => ({ status, n })) };
      }
      return { rows: matching.filter((row) => !params[4] || params[4].includes(row.status)).slice(0, params[5]) };
    },
  }),
}));
vi.mock("@/lib/server/comm-gates", () => ({
  loadTenantCommunicationGateSnapshot: async () => ({}),
  evaluateCommunicationAction: (_action: string, _snapshot: unknown, actor: any) => ({ allowed: db.emailAllowed && (actor.isTenantAdmin || actor.rights.emailCampaignsApprove) }),
}));
vi.mock("@/lib/server/module-entitlements", () => ({ isModuleEnabledForTenant: async () => db.marketing }));
vi.mock("@/lib/server/communication-campaigns", () => ({ CampaignServiceError: class extends Error {} }));

import { campaignDateText, sourceNotice } from "@/components/communications/campaigns/campaign-directory-list";
import { campaignHref } from "@/lib/campaign-directory";
import { listCampaignDirectory, parseDirectoryQuery } from "@/lib/server/campaign-directory";

const admin = { id: "a", tenantId: "t1", isTenantAdmin: true };
const approver = { id: "b", tenantId: "t1", role: { permissions: { emailCampaignsApprove: true } } };
const row = (id: string, minute: number, over: object = {}) => ({ id, name: id, channel: "SMS", status: "DRAFT", updatedAt: new Date(Date.UTC(2026, 11, 1, 0, minute)), ...over });
const query = (text = "") => parseDirectoryQuery(new URLSearchParams(text));

beforeEach(() => {
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  Object.assign(db, { emailAllowed: true, marketing: true, calls: [] });
  db.fail.clear();
  db.rows = {
    COMM_V1: [row("e2", 5, { channel: "EMAIL" }), row("e1", 1, { channel: "EMAIL", status: "COMPLETED" })],
    LEGACY: [row("m2", 4), row("m1", 2, { channel: "WHATSAPP" })],
  };
});

describe("one list from both engines", () => {
  it("merges newest first and pages across both", async () => {
    const first = await listCampaignDirectory(admin, query("pageSize=3"));
    expect(first.campaigns.map((campaign) => campaign.id)).toEqual(["e2", "m2", "m1"]);
    expect([first.total, first.statusCounts]).toEqual([4, { DRAFT: 3, COMPLETED: 1 }]);
    expect((await listCampaignDirectory(admin, query("pageSize=3&page=2"))).campaigns.map((campaign) => campaign.id)).toEqual(["e1"]);
  });

  it("each row opens the page that can open it (B7)", () => {
    expect(campaignHref({ id: "e1", engine: "COMM_V1" })).toBe("/dashboard/communications/campaigns/e1");
    expect(campaignHref({ id: "m1", engine: "LEGACY" })).toBe("/dashboard/marketing/campaigns/m1");
  });

  it("an email approver who isn't an admin sees email campaigns only; others are refused", async () => {
    const list = await listCampaignDirectory(approver, query());
    expect(list.campaigns.map((campaign) => campaign.id)).toEqual(["e2", "e1"]);
    expect(list.sources).toEqual({ email: "ok", messages: "off" });
    expect(db.calls.some((call) => call.params[1] === "LEGACY")).toBe(false);
    await expect(listCampaignDirectory({ id: "c", tenantId: "t1" }, query())).rejects.toThrow("FORBIDDEN");
    await expect(listCampaignDirectory({ ...admin, isPartner: true }, query())).rejects.toThrow("FORBIDDEN");
  });

  it("a workspace without the newer email campaigns still lists its message campaigns", async () => {
    db.emailAllowed = false;
    expect((await listCampaignDirectory(admin, query())).sources).toEqual({ email: "off", messages: "ok" });
  });

  it("one part failing is said, not hidden; both failing is an error", async () => {
    db.fail.add("COMM_V1");
    const list = await listCampaignDirectory(admin, query());
    expect(list.campaigns.map((campaign) => campaign.id)).toEqual(["m2", "m1"]);
    expect(sourceNotice(list.sources)).toMatch(/isn't complete/);
    expect(sourceNotice({ email: "off", messages: "ok" })).toBeNull();
    db.fail.add("LEGACY");
    await expect(listCampaignDirectory(admin, query())).rejects.toThrow("CAMPAIGN_DIRECTORY_UNAVAILABLE");
  });

  it("filters by channel and by status, and ignores values it doesn't know", async () => {
    expect((await listCampaignDirectory(admin, query("channel=WHATSAPP"))).campaigns.map((campaign) => campaign.id)).toEqual(["m1"]);
    const sent = await listCampaignDirectory(admin, query("status=sent"));
    expect([sent.total, sent.campaigns.map((campaign) => campaign.id)]).toEqual([1, ["e1"]]);
    expect(query("channel=FAX&status=x&page=-2&pageSize=9999")).toEqual({ search: "", channel: null, group: null, page: 1, pageSize: 100 });
  });

  it("the date says what it is", () => {
    const base = { sentAt: null, plannedAt: null, repeats: false, updatedAt: "2026-12-01T00:00:00Z" };
    expect(campaignDateText({ ...base, status: "DRAFT" }).label).toBe("Changed");
    expect(campaignDateText({ ...base, status: "SCHEDULED", plannedAt: "2026-12-30T00:00:00Z" }).label).toBe("Planned");
    expect(campaignDateText({ ...base, status: "COMPLETED", sentAt: "2026-12-02T00:00:00Z" }).label).toBe("Sent");
  });
});
