import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { PoolClient } from "pg";
import { beforeEach, describe, expect, it, vi } from "vitest";

// WP-3P finding F5 (docs/communications-p3/reports/WP-3P-FIXES-REPORT.md): the projection job loops batches
// within a time budget (as the nonce purge does) instead of one batch of 100 per 5 s tick (a 20 events/s
// ceiling). Scripted connection: every row takes the recorded-failure path (FAILED, retrying), which is enough
// to count rows and batches. The native rate is measured by scripts/comm-load-e2e.ts phase 1.

vi.mock("@/lib/server/logger", () => ({ logEvent: vi.fn() }));
vi.mock("@/lib/db/pool", () => ({ getPool: () => { throw new Error("connections are injected"); } }));

import { COMM_PROJECTION_JOB_LIMIT, COMM_PROJECTION_JOB_TIME_BUDGET_MS, projectProviderEvents } from "@/lib/server/comm-projection";

const s = { batches: [] as number[], served: 0, lockOk: true, delayMs: 0, connects: 0, nextId: 0 };
const ids = (n: number) => Array.from({ length: n }, () => ({ id: `inbox_${String(++s.nextId).padStart(12, "0")}` }));

function client(): PoolClient {
  s.connects += 1;
  return {
    release: () => undefined,
    query: async (sql: string) => {
      if (s.delayMs) await new Promise(done => setTimeout(done, s.delayMs));
      if (sql === "commit") return { command: "COMMIT", rows: [] };
      if (sql === "begin" || sql === "rollback") return { command: sql.toUpperCase(), rows: [] };
      if (sql.startsWith("select set_config")) return { rows: [] };
      if (sql.includes("pg_try_advisory_xact_lock")) return { rows: [{ ok: s.lockOk }] };
      if (sql.includes(`p.status = 'PENDING' and p."leaseExpiresAt" is null`)) return { rows: [] }; // due retries
      if (sql.includes(`as mark from public."CommunicationEventProjection"`)) return { rows: [] }; // no mark: full discovery
      if (sql.includes("where not exists (select 1 from public.\"CommunicationEventProjection\" p where p.\"inboxId\" = i.id)")) {
        const n = s.batches[s.served++] ?? 0;
        return { rows: ids(n) };
      }
      if (sql.includes("from comm.provider_event_inbox where id = $1")) throw new Error("scripted row failure");
      if (sql.startsWith(`insert into public."CommunicationEventProjection"`)) return { rows: [] };
      if (sql.includes(`from public."CommunicationEventProjection" where "inboxId" = $1 for update`)) return { rows: [{ status: "PENDING", attempts: 0, leaseExpiresAt: null }] };
      if (sql.includes(`set status = 'FAILED'`)) return { rows: [], rowCount: 1 };
      throw new Error(`unexpected SQL: ${sql.slice(0, 80)}`);
    },
  } as unknown as PoolClient;
}
const connect = async () => client();

beforeEach(() => Object.assign(s, { batches: [], served: 0, lockOk: true, delayMs: 0, connects: 0 }));

describe("WP-3P F5: projection batches looped within a time budget", () => {
  it("loops full batches until a short batch shows the inbox is drained", async () => {
    s.batches = [5, 5, 3, 5];
    const result = await projectProviderEvents({ connect, limit: 5, timeBudgetMs: 10_000 });
    expect(result.batches).toBe(3);
    expect(result.examined).toBe(13);
    expect(result.failedRetrying).toBe(13);
    expect(s.connects).toBe(3); // one connection per batch, released in between
  });

  it("stops when the time budget is used up, even with more to do", async () => {
    s.batches = Array.from({ length: 1000 }, () => 5);
    s.delayMs = 2;
    const started = Date.now();
    const result = await projectProviderEvents({ connect, limit: 5, timeBudgetMs: 150 });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(result.batches).toBeGreaterThan(0);
    expect(result.batches).toBeLessThan(1000);
  });

  it("stops after a batch in which every row was held by another runner (no spinning)", async () => {
    s.batches = [5, 5, 5];
    s.lockOk = false;
    const result = await projectProviderEvents({ connect, limit: 5, timeBudgetMs: 10_000 });
    expect(result).toMatchObject({ batches: 1, examined: 5, skipped: 5 });
  });

  it("without a time budget it is one batch, as before", async () => {
    s.batches = [5, 5];
    const result = await projectProviderEvents({ connect, limit: 5 });
    expect(result).toMatchObject({ batches: 1, examined: 5 });
  });

  it("refuses an invalid budget", async () => {
    await expect(projectProviderEvents({ connect, timeBudgetMs: 0 })).rejects.toThrow("COMM_PROJECTION_BUDGET_INVALID");
    await expect(projectProviderEvents({ connect, timeBudgetMs: 120_000 })).rejects.toThrow("COMM_PROJECTION_BUDGET_INVALID");
  });

  it("the registered worker entry uses the job constants (500 per batch, 4.5 s within the 5 s tick)", () => {
    expect([COMM_PROJECTION_JOB_LIMIT, COMM_PROJECTION_JOB_TIME_BUDGET_MS]).toEqual([500, 4_500]);
    const worker = readFileSync(join(__dirname, "..", "scripts", "worker.ts"), "utf8");
    expect(worker).toContain(`"communications.projectProviderEvents": () => projectProviderEvents({ limit: 500, timeBudgetMs: 4_500,`);
    const registry = readFileSync(join(__dirname, "..", "src", "lib", "server", "job-registry.ts"), "utf8");
    expect(registry).toMatch(/"communications\.projectProviderEvents": \{\s*name: "communications\.projectProviderEvents", queueClass: "realtime", isRecurring: true,\s*repeatMs: 5_000,/);
  });
});
