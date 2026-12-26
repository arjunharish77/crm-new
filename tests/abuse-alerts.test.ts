import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ queryOne: vi.fn(), notify: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ queryOne: mocks.queryOne }));
vi.mock("@/lib/server/notifications", () => ({ createUserNotification: mocks.notify }));

import { alertAbuseThresholdCrossed } from "@/lib/server/abuse-alerts";

beforeEach(() => {
  vi.clearAllMocks();
  mocks.notify.mockResolvedValue(undefined);
});

describe("rate-limit abuse alerts", () => {
  it("names the person who went over the per-person limit (22 Dec 2026)", async () => {
    mocks.queryOne
      .mockResolvedValueOnce({ id: "owner" })
      .mockResolvedValueOnce({ name: "Nikhil Behera" });
    await alertAbuseThresholdCrossed("tenant-a", "GENERAL_USER", "user u-1", { userId: "u-1", limitPerMinute: 1200 });

    expect(mocks.queryOne.mock.calls[1][1]).toEqual(["u-1", "tenant-a"]);
    const sent = mocks.notify.mock.calls[0][0];
    expect(sent).toMatchObject({ tenantId: "tenant-a", userId: "owner", category: "SECURITY" });
    expect(sent.message).toContain("Nikhil Behera");
    expect(sent.message).toContain("1,200");
    expect(sent.message).not.toContain("u-1");
    expect(sent.data).toMatchObject({ type: "abuse.rateLimitThreshold", category: "GENERAL_USER", detail: "user u-1", userId: "u-1", userName: "Nikhil Behera" });
  });

  it("says which screens and requests were busiest, and doesn't claim it happened several times (26 Dec 2026)", async () => {
    mocks.queryOne.mockResolvedValueOnce({ id: "owner" }).mockResolvedValueOnce({ name: "Anisha Acharya" });
    const activity = {
      counted: 900,
      pages: [
        { page: "/dashboard/leads/:id", label: "Leads record pages", requests: 828, share: 92, different: 40 },
        { page: "/dashboard/tasks", label: "Tasks", requests: 72, share: 8, different: 1 },
      ],
      actions: [{ action: "GET /api/leads/:id", requests: 270, share: 30 }],
    };
    await alertAbuseThresholdCrossed("tenant-a", "GENERAL_USER", "user u-1", { userId: "u-1", limitPerMinute: 1200, activity });
    const sent = mocks.notify.mock.calls[0][0];
    expect(sent.message).toBe(
      "Anisha Acharya made more than 1,200 requests in a minute, so some of them were refused for up to a minute. Busiest screens: Leads record pages (92%, 40 different records), Tasks (8%). Busiest requests: GET /api/leads/:id (30%). This usually means many pages were opened at once. A screen that keeps loading by itself, a browser add-on or a script can also cause it.",
    );
    expect(sent.data).toMatchObject({ userId: "u-1", activity });
  });

  it("leaves the busiest list out when nothing was counted", async () => {
    mocks.queryOne.mockResolvedValueOnce({ id: "owner" }).mockResolvedValueOnce({ name: "Anisha Acharya" });
    await alertAbuseThresholdCrossed("tenant-a", "GENERAL_USER", "user u-1", { userId: "u-1", limitPerMinute: 1200 });
    const { message } = mocks.notify.mock.calls[0][0];
    expect(message).not.toContain("Busiest");
    expect(message).not.toContain("several times");
  });

  it("still alerts, without a name, when the person can't be found", async () => {
    mocks.queryOne.mockResolvedValueOnce({ id: "owner" }).mockResolvedValueOnce(null);
    await alertAbuseThresholdCrossed("tenant-a", "GENERAL_USER", "user u-2", { userId: "u-2", limitPerMinute: 1200 });
    const sent = mocks.notify.mock.calls[0][0];
    expect(sent.message).toContain("A user");
    expect(sent.data).toMatchObject({ userId: "u-2", userName: null });
  });

  it("keeps the general wording for other limits", async () => {
    mocks.queryOne.mockResolvedValueOnce({ id: "owner" });
    await alertAbuseThresholdCrossed("tenant-a", "GENERAL_TENANT", "tenant tenant-a");
    expect(mocks.queryOne).toHaveBeenCalledTimes(1);
    expect(mocks.notify.mock.calls[0][0].message).toBe(
      "GENERAL_TENANT has hit its rate limit repeatedly in the last 10 minutes (tenant tenant-a). This may indicate abuse, a misconfigured integration, or a runaway script.",
    );
  });

  it("never fails the request that tripped it", async () => {
    mocks.queryOne.mockResolvedValueOnce({ id: "owner" }).mockRejectedValueOnce(new Error("db down"));
    await expect(alertAbuseThresholdCrossed("tenant-a", "GENERAL_USER", "user u-3", { userId: "u-3", limitPerMinute: 1200 })).resolves.toBeUndefined();
    expect(mocks.notify.mock.calls[0][0].message).toContain("A user");
  });
});
