import { beforeEach, describe, expect, it, vi } from "vitest";

// Lead statuses belong to one workspace + person; a failure is visible and retried instead of
// silently showing the five built-in statuses forever.
const apiMocks = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", () => apiMocks);

import { getLeadStatusesSnapshot, loadLeadStatuses } from "@/lib/lead-statuses-store";
import { resetSessionCaches, setSessionCacheScope } from "@/lib/session-cache-registry";

const status = (key: string, label: string) => ({ id: key, key, label, tone: "info", category: "OPEN", order: 10, isActive: true });

beforeEach(() => {
  apiMocks.apiFetch.mockReset();
  setSessionCacheScope({});
  resetSessionCaches();
});

describe("lead statuses store", () => {
  it("a new identity starts from an unloaded snapshot, not the previous workspace's statuses", async () => {
    setSessionCacheScope({ tenantId: "t-a", userId: "u-a" });
    apiMocks.apiFetch.mockResolvedValueOnce([status("ENQUIRY", "Enquiry (A)")]);
    await loadLeadStatuses();
    expect(getLeadStatusesSnapshot().statuses[0].label).toBe("Enquiry (A)");

    setSessionCacheScope({ tenantId: "t-b", userId: "u-b" });
    const fresh = getLeadStatusesSnapshot();
    expect(fresh.loaded).toBe(false);
    expect(fresh.statuses.some((row) => row.label === "Enquiry (A)")).toBe(false);
    expect(getLeadStatusesSnapshot()).toBe(fresh); // stable object for useSyncExternalStore
  });

  it("drops a late response that belongs to the previous identity", async () => {
    setSessionCacheScope({ tenantId: "t-a", userId: "u-a" });
    let resolveA: (rows: unknown) => void = () => undefined;
    apiMocks.apiFetch.mockReturnValueOnce(new Promise((resolve) => { resolveA = resolve; }));
    const pending = loadLeadStatuses();
    setSessionCacheScope({ tenantId: "t-b", userId: "u-b" });
    resolveA([status("ENQUIRY", "Enquiry (A)")]);
    await pending;
    expect(getLeadStatusesSnapshot().statuses.some((row) => row.label === "Enquiry (A)")).toBe(false);
  });

  it("a failed load is reported, and loading again retries", async () => {
    setSessionCacheScope({ tenantId: "t-a", userId: "u-a" });
    apiMocks.apiFetch.mockRejectedValueOnce(new Error("offline"));
    await loadLeadStatuses();
    expect(getLeadStatusesSnapshot()).toMatchObject({ loaded: true, error: true });
    apiMocks.apiFetch.mockResolvedValueOnce([status("ENQUIRY", "Enquiry")]);
    await loadLeadStatuses();
    expect(getLeadStatusesSnapshot()).toMatchObject({ loaded: true, error: false });
    expect(getLeadStatusesSnapshot().statuses[0].label).toBe("Enquiry");
  });

  it("sign-out clears the snapshot even within the same scope string", async () => {
    setSessionCacheScope({ tenantId: "t-a", userId: "u-a" });
    apiMocks.apiFetch.mockResolvedValueOnce([status("ENQUIRY", "Enquiry")]);
    await loadLeadStatuses();
    resetSessionCaches();
    expect(getLeadStatusesSnapshot().loaded).toBe(false);
  });
});
