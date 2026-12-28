import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";

// UI review 23 Dec 2026, B10: a Super Admin outside a workspace doesn't ask for lead statuses, and
// neither they nor partners ask for the workspace's general settings.
const api = vi.hoisted(() => ({ apiFetch: vi.fn() }));
vi.mock("@/lib/api", () => api);
import { getLeadStatusesSnapshot, LEAD_STATUS_FALLBACK, loadLeadStatuses } from "@/lib/lead-statuses-store";
import { resetSessionCaches, sessionCacheScope, setSessionCacheScope } from "@/lib/session-cache-registry";

beforeEach(() => { api.apiFetch.mockReset(); setSessionCacheScope({}); resetSessionCaches(); });

describe("no requests the role can't make", () => {
  it("lead statuses: a Super Admin uses the built-in ones without a request", async () => {
    setSessionCacheScope({ tenantId: null, userId: "sa" });
    expect(sessionCacheScope().startsWith("platform:")).toBe(true);
    await loadLeadStatuses();
    expect(api.apiFetch).not.toHaveBeenCalled();
    expect(getLeadStatusesSnapshot()).toMatchObject({ statuses: LEAD_STATUS_FALLBACK, loaded: true, error: false });
  });

  it("lead statuses: people in a workspace still load theirs", async () => {
    setSessionCacheScope({ tenantId: "t1", userId: "u1" });
    api.apiFetch.mockResolvedValueOnce([]);
    await loadLeadStatuses();
    expect(api.apiFetch).toHaveBeenCalledWith("/lead-statuses");
  });

  it("general settings are read only inside a workspace, and not by partners", () => {
    const source = readFileSync("src/providers/general-settings-provider.tsx", "utf8");
    expect(source).toContain("const readsWorkspaceSettings = hasWorkspace && !isPartnerUser(");
    expect(source).toContain('readsWorkspaceSettings ? sharedGet<any>("/settings/general")');
  });
});
