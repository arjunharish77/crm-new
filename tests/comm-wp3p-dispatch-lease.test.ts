import { beforeEach, describe, expect, it, vi } from "vitest";

// WP-3P finding F4 (docs/communications-p3/reports/WP-3P-FIXES-REPORT.md): a dispatch pass hands back the run
// leases it still holds when it ends, so the next pass picks the run up at once (one run was capped near 12/s by
// a 25 s pass followed by up to 120 s of an idle lease). Scripted connections; the native proof (frozen chunks,
// fixed keys, SIGKILL recovery, throughput) is scripts/comm-campaign-execution-e2e.ts and scripts/comm-load-e2e.ts.

const m = vi.hoisted(() => ({
  statements: [] as Array<{ tenantId: string; sql: string; params: unknown[] }>,
  candidates: [] as Array<{ runId: string; tenantId: string }>,
  releaseRowCount: 1,
  failRelease: false,
}));

vi.mock("@/lib/db/query", () => ({ queryAsSystem: vi.fn(async () => m.candidates) }));
vi.mock("@/lib/db/pool", () => ({
  withClient: async (work: (client: unknown) => Promise<unknown>) => work({ query: async () => ({ rows: [{ n: 0 }] }) }),
}));
vi.mock("@/lib/server/comm-reputation", () => ({
  loadReputationSettings: vi.fn(async () => ({ accountDailyQuota: 50_000 })),
  getAccountSendingStatus: vi.fn(async () => ({ readable: true, accepted24h: 0 })),
  checkSendingAllowance: vi.fn(),
}));
vi.mock("@/lib/server/communication-audience-expansion", () => ({ loadExecutionOwner: vi.fn(async () => ({ owner: { id: "u1" } })) }));
vi.mock("@/lib/server/comm-send-intent", () => ({ createSendIntent: vi.fn(), SendIntentError: class extends Error {}, storedIntentIdempotencyKey: (_e: string, k: string) => k }));
vi.mock("@/lib/server/communication-campaign-run-control", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/server/communication-campaign-run-control")>()),
  workerScope: async (tenantId: string, work: (tx: unknown) => Promise<unknown>) => work({
    query: async (sql: string, params: unknown[] = []) => {
      m.statements.push({ tenantId, sql, params });
      if (sql.includes(`set "leaseOwner" = null, "leaseUntil" = null`)) {
        if (m.failRelease) throw new Error("connection lost");
        return { rows: [], rowCount: m.releaseRowCount };
      }
      // prepareChunk: the execution owner, then the run row (skip locked: here held elsewhere -> NOT_CLAIMED).
      if (sql.includes(`coalesce(r."executionOwnerId", d."createdBy") as owner`)) return { rows: [{ owner: "u1" }], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    },
  }),
}));

import { dispatchCampaignRuns, releasePassLeases } from "@/lib/server/communication-campaign-execution";

const releases = () => m.statements.filter(s => s.sql.includes(`set "leaseOwner" = null, "leaseUntil" = null`));

beforeEach(() => {
  m.statements = [];
  m.candidates = [];
  m.releaseRowCount = 1;
  m.failRelease = false;
});

describe("WP-3P F4: the pass hands back its run leases", () => {
  it("releases, at the end of the pass, the lease of every run it took a turn for, fenced on this owner", async () => {
    m.candidates = [{ runId: "run-a", tenantId: "t1" }, { runId: "run-b", tenantId: "t2" }];
    const summary = await dispatchCampaignRuns({ leaseOwner: "worker-1", timeBudgetMs: 5_000 });
    expect(summary.candidates).toBe(2);
    const released = releases();
    expect(released.map(r => r.params)).toEqual([["t1", "run-a", "worker-1"], ["t2", "run-b", "worker-1"]]);
    // In each run's own workspace scope, and only where the lease is still this owner's.
    expect(released.map(r => r.tenantId)).toEqual(["t1", "t2"]);
    for (const r of released) expect(r.sql).toMatch(/where "tenantId" = \$1 and id = \$2 and "leaseOwner" = \$3/);
    expect(summary.leasesReleased).toBe(2);
    // The release is the last thing the pass does for a run (after every turn).
    const lastTurn = m.statements.map(s => s.sql).lastIndexOf(m.statements.find(s => s.sql.includes("for update of r skip locked"))!.sql);
    expect(m.statements.indexOf(released[0])).toBeGreaterThan(lastTurn);
  });

  it("never touches runs the pass did not take a turn for", async () => {
    await dispatchCampaignRuns({ leaseOwner: "worker-1" });
    expect(releases()).toEqual([]);
  });

  it("a lease another owner took (or a pause cleared) is left alone: rowCount 0 counts nothing", async () => {
    m.releaseRowCount = 0;
    expect(await releasePassLeases(new Map([["run-a", "t1"]]), "worker-1")).toBe(0);
  });

  it("a failed release never fails the pass: the lease then expires as before", async () => {
    m.failRelease = true;
    m.candidates = [{ runId: "run-a", tenantId: "t1" }];
    const summary = await dispatchCampaignRuns({ leaseOwner: "worker-1" });
    expect(summary.leasesReleased).toBe(0);
  });
});
