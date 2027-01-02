import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// In-memory caches never show one person's or workspace's data to the next person in the same
// browser tab.
const apiMocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", () => apiMocks);

import { dropOthersCaches, registerSessionCache, resetSessionCaches, sessionCacheScope, setSessionCacheScope } from "@/lib/session-cache-registry";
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

// The sign-in page has no sign-in state of its own, so each area starts a new one, with the browser's memory as it was.
describe("a new start of the sign-in state", () => {
  const reset = vi.fn();
  beforeEach(() => { reset.mockReset(); });

  it("keeps what the same person had, and drops another person's, workspace's or visit's", () => {
    const unregister = registerSessionCache(reset);
    asUser("t-1", "u-1");
    resetSessionCaches();
    reset.mockReset();
    dropOthersCaches();
    expect(reset).not.toHaveBeenCalled();
    for (const next of [() => asUser("t-1", "u-2"), () => asUser("t-2", "u-2"), () => asUser("t-2", "u-2", true), () => setSessionCacheScope({})]) {
      reset.mockReset();
      next();
      dropOthersCaches();
      expect(reset).toHaveBeenCalledTimes(1);
      dropOthersCaches();
      expect(reset).toHaveBeenCalledTimes(1);
    }
    unregister();
  });

  it("is checked by AuthProvider before anything is shown to the person it found", () => {
    const source = readFileSync("src/providers/auth-provider.tsx", "utf8");
    expect(source).toMatch(/setSessionCacheScope\(scopeOf\(profile\)\);\s*dropOthersCaches\(\);\s*if \(start\?\.user\) handOverStartUp\(start\.answers\);\s*setUser\(profile\);/);
  });
});

describe("signing out", () => {
  // Drawn once more for nobody, a page asked the server, was refused, and the browser went to the sign-in page a second
  // time, as if the session had expired and with the way back to the last person's page.
  it("takes the page away at once", () => {
    const source = readFileSync("src/providers/auth-provider.tsx", "utf8");
    const logout = source.slice(source.indexOf("const logout = "), source.indexOf("const value = "));
    expect(logout).toMatch(/^const logout = useCallback\(\(\) => \{\s*setLeaving\(true\);/);
    // Moves on once the server has ended the session, with a new page.
    expect(logout).toMatch(/Promise\.race\(\[ended,.*LONGEST_GOODBYE_MS.*\.then\(\(\) => openAfresh\('\/login'\)\)/);
    expect(source).toMatch(/\{leaving \? <p role="status".*Signing out…<\/p> : children\}/);
  });

  it("reads a new name without drawing the page for each step inside the CRM", () => {
    const source = readFileSync("src/providers/auth-provider.tsx", "utf8");
    const provider = source.slice(source.indexOf("export function AuthProvider"));
    expect(provider).not.toMatch(/usePathname|useRouter/);
    expect(provider).toContain("<AuthContext.Provider value={value}>");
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
    vi.stubGlobal("window", {}); // Kept in a browser only.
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
    vi.unstubAllGlobals();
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
