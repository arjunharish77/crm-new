import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory caches never show one person's or workspace's data to the next person in the same
// browser tab.
const apiMocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", () => apiMocks);

import { registerSessionCache, resetSessionCaches, sessionCacheScope, setSessionCacheScope } from "@/lib/session-cache-registry";
import { fetchCached, invalidateViewsMetadataCache } from "@/lib/views-metadata-cache";
import { loadAvailableForms } from "@/lib/available-forms-cache";

const asUser = (tenantId: string, userId: string, impersonating = false) => setSessionCacheScope({ tenantId, userId, impersonating });

beforeEach(() => {
  setSessionCacheScope({});
  resetSessionCaches();
  apiMocks.apiFetch.mockReset();
});

describe("registry", () => {
  it("builds a scope from workspace, person and impersonation", () => {
    expect(sessionCacheScope()).toBe("signed-out");
    expect(asUser("t-1", "u-1")).toBe(true);
    expect(sessionCacheScope()).toBe("t-1:u-1");
    expect(asUser("t-1", "u-1")).toBe(false);
    asUser("t-1", "u-1", true);
    expect(sessionCacheScope()).toBe("t-1:u-1:imp");
    setSessionCacheScope({ tenantId: null, userId: "pa-1" });
    expect(sessionCacheScope()).toBe("platform:pa-1");
  });

  it("reset calls every registered cache, even after one throws", () => {
    const first = vi.fn(() => { throw new Error("boom"); });
    const second = vi.fn();
    const unregisterFirst = registerSessionCache(first);
    const unregisterSecond = registerSessionCache(second);
    resetSessionCaches();
    expect(first).toHaveBeenCalled();
    expect(second).toHaveBeenCalled();
    unregisterFirst();
    unregisterSecond();
  });
});

describe("views metadata cache", () => {
  it("never serves workspace A's users to workspace B", async () => {
    asUser("t-a", "u-a");
    const loaderA = vi.fn(async () => ["Asha (A)"]);
    expect(await fetchCached("users", loaderA)).toEqual(["Asha (A)"]);
    asUser("t-b", "u-b");
    const loaderB = vi.fn(async () => ["Bala (B)"]);
    expect(await fetchCached("users", loaderB)).toEqual(["Bala (B)"]);
    expect(loaderB).toHaveBeenCalledTimes(1);
  });

  it("is emptied by a reset and by invalidate", async () => {
    asUser("t-a", "u-a");
    const loader = vi.fn(async () => ["x"]);
    await fetchCached("teams", loader);
    await fetchCached("teams", loader);
    expect(loader).toHaveBeenCalledTimes(1);
    resetSessionCaches();
    await fetchCached("teams", loader);
    expect(loader).toHaveBeenCalledTimes(2);
    invalidateViewsMetadataCache("teams");
    await fetchCached("teams", loader);
    expect(loader).toHaveBeenCalledTimes(3);
  });
});

describe("contextual forms cache", () => {
  it("loads again for a different person, and after a reset", async () => {
    apiMocks.apiFetch.mockResolvedValueOnce([{ id: "form-a" }]).mockResolvedValueOnce([{ id: "form-b" }]).mockResolvedValueOnce([{ id: "form-b2" }]);
    asUser("t-a", "u-a");
    expect(await loadAvailableForms("LEAD_DETAIL")).toEqual([{ id: "form-a" }]);
    expect(await loadAvailableForms("LEAD_DETAIL")).toEqual([{ id: "form-a" }]);
    asUser("t-b", "u-b");
    expect(await loadAvailableForms("LEAD_DETAIL")).toEqual([{ id: "form-b" }]);
    resetSessionCaches();
    expect(await loadAvailableForms("LEAD_DETAIL")).toEqual([{ id: "form-b2" }]);
    expect(apiMocks.apiFetch).toHaveBeenCalledTimes(3);
    expect(apiMocks.apiFetch).toHaveBeenCalledWith("/forms/available?placement=LEAD_DETAIL");
  });
});
