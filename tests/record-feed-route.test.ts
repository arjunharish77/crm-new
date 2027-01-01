import { beforeEach, describe, expect, it, vi } from "vitest";

const feed = vi.hoisted(() => vi.fn());
const history = vi.hoisted(() => vi.fn());
const legacy = vi.hoisted(() => vi.fn());
vi.mock("@/lib/server/auth", () => ({ requireCurrentUser: vi.fn(async () => ({ id: "u1", tenantId: "t1" })) }));
vi.mock("@/lib/server/record-feed", () => ({ getRecordFeedForUser: feed }));
vi.mock("@/lib/server/record-history", () => ({ getRecordHistoryForUser: history, RECORD_HISTORY_TYPES: ["LEAD", "OPPORTUNITY", "CASE", "APPLICATION", "TASK"] }));
vi.mock("@/lib/server/crm", () => ({ getGovernanceHistoryForTenant: legacy }));

import { GET as getFeed } from "@/app/api/records/[entityType]/[entityId]/feed/route";
import { GET as getHistory } from "@/app/api/governance/history/[entityType]/[entityId]/route";

const params = (entityType: string, entityId = "x1") => ({ params: Promise.resolve({ entityType, entityId }) });

beforeEach(() => {
  feed.mockReset().mockResolvedValue({ items: [], nextCursor: null });
  history.mockReset().mockResolvedValue({ items: [], nextCursor: null });
  legacy.mockReset().mockResolvedValue([]);
});

describe("record feed routes", () => {
  it("passes the paging options to the feed", async () => {
    const response = await getFeed(new Request("http://x/api?cursor=abc&kind=notes&since=2026-12-01T00:00:00.000Z"), params("lead"));
    expect(response.status).toBe(200);
    expect(feed).toHaveBeenCalledWith(expect.anything(), "LEAD", "x1", { cursor: "abc", kind: "notes", since: "2026-12-01T00:00:00.000Z", tickets: true, held: true });
  });

  it("answers 404 when the person can't open the record and 400 for other record types", async () => {
    feed.mockRejectedValue(new Error("RECORD_NOT_FOUND"));
    expect((await getFeed(new Request("http://x/api"), params("opportunity"))).status).toBe(404);
    expect((await getFeed(new Request("http://x/api"), params("task"))).status).toBe(400);
  });

  it("history: records with a history tab use the paged builder, hidden record is 404, other types keep the old reader", async () => {
    await getHistory(new Request("http://x/api?cursor=c1"), params("LEAD"));
    expect(history).toHaveBeenCalledWith(expect.anything(), "LEAD", "x1", "c1");
    history.mockRejectedValue(new Error("HISTORY_NOT_FOUND"));
    expect((await getHistory(new Request("http://x/api"), params("opportunity"))).status).toBe(404);
    await getHistory(new Request("http://x/api"), params("PARTNER"));
    expect(legacy).toHaveBeenCalledTimes(1);
  });
});
