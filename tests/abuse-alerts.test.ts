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
