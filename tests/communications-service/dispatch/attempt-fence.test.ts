import { describe, expect, it } from "vitest";
import { ATTEMPT_FENCE_CATALOG_SQL, createAttemptFenceMonitor, isAttemptFenceError } from "../../../apps/communications/src/dispatch/attempt-fence";
import { createPgAttemptStore, newCommId } from "../../../apps/communications/src/dispatch/attempts";
import type { AttemptRow } from "../../../apps/communications/src/dispatch/types";
import { silentLog } from "../helpers";
import { PROVIDER } from "./fakes";

// Review M-3, hermetic: the SQLSTATE mapping (claim lost) and the fence monitor's fail-closed rules.
// The real catalog/probe behaviour runs on PG16 in attempt-fence-pg.test.ts and attempts-pg.test.ts.

const fenceError = () => Object.assign(new Error("COMM_ATTEMPT_FENCE: the claim is not the current lease of its message"), { code: "P0001" });
const goodRow = { enabledAlways: true, beforeInsertRow: true, expectedFunction: true, definer: true, fixedSearchPath: true, publicRevoked: true, ownerReads: true };

function fakePool(options: { rows?: Array<Record<string, boolean>>; catalogThrows?: boolean; insert?: () => void }) {
  const calls = { catalog: 0, probes: 0, rollbacks: 0, released: 0 };
  const pool = {
    async query(sql: string) {
      if (sql !== ATTEMPT_FENCE_CATALOG_SQL) throw new Error("unexpected query");
      calls.catalog += 1;
      if (options.catalogThrows) throw Object.assign(new Error("connection refused"), { code: "ECONNREFUSED" });
      return { rows: options.rows ?? [goodRow] };
    },
    async connect() {
      return {
        async query(sql: string) {
          if (sql.startsWith("insert into comm.attempt")) {
            calls.probes += 1;
            (options.insert ?? (() => { throw fenceError(); }))();
          }
          if (sql === "rollback") calls.rollbacks += 1;
          return { rows: [] };
        },
        release() {
          calls.released += 1;
        },
      };
    },
  };
  return { pool: pool as never, calls };
}

describe("claim fence SQLSTATE mapping", () => {
  it("recognises only P0001 with the COMM_ATTEMPT_FENCE prefix", () => {
    expect(isAttemptFenceError(fenceError())).toBe(true);
    expect(isAttemptFenceError(Object.assign(new Error("COMM_APPEND_ONLY: attempt rows cannot be changed"), { code: "42501" }))).toBe(false);
    expect(isAttemptFenceError(Object.assign(new Error("some other raise"), { code: "P0001" }))).toBe(false);
    expect(isAttemptFenceError(Object.assign(new Error("COMM_ATTEMPT_FENCE"), { code: "23503" }))).toBe(false);
    expect(isAttemptFenceError(null)).toBe(false);
  });

  it("the pg attempt store maps the fence to CLAIM_LOST (non-retryable, nothing written) and rethrows anything else", async () => {
    const row: AttemptRow = { id: newCommId(), scope: "PLATFORM", targetId: "i1", tenantId: null, claimId: newCommId(), claimGeneration: 1, attemptNumber: 1, configurationSet: "s", correlationId: `att.${newCommId()}`, startedAt: new Date() };
    const failing = (error: Error) => createPgAttemptStore({ query: async () => { throw error; } } as never);
    expect(await failing(fenceError()).insertAttempt(row, PROVIDER)).toBe("CLAIM_LOST");
    expect(await failing(Object.assign(new Error("dup"), { code: "23505" })).insertAttempt(row, PROVIDER)).toBe("DUPLICATE");
    await expect(failing(Object.assign(new Error("other"), { code: "P0001" })).insertAttempt(row, PROVIDER)).rejects.toThrow("other");
    await expect(failing(Object.assign(new Error("fk"), { code: "23503" })).insertAttempt(row, PROVIDER)).rejects.toThrow("fk");
  });
});

describe("attempt fence monitor", () => {
  it("healthy only after a passing check; probes at start, then at most once per interval; always rolls back", async () => {
    let t = 0;
    const { pool, calls } = fakePool({});
    const { log } = silentLog();
    const monitor = createAttemptFenceMonitor({ pool, log, probeIntervalMs: 1_000, now: () => t });
    expect(monitor.healthy()).toBe(false);
    expect(await monitor.check()).toEqual({ ok: true });
    expect(monitor.healthy()).toBe(true);
    t = 500;
    await monitor.check();
    expect([calls.catalog, calls.probes]).toEqual([2, 1]);
    t = 1_500;
    await monitor.check();
    expect([calls.catalog, calls.probes, calls.rollbacks, calls.released]).toEqual([3, 2, 2, 2]);
  });

  it("each broken catalog property fails closed with its own code", async () => {
    const codes: Record<string, string> = {
      expectedFunction: "ATTEMPT_FENCE_WRONG_FUNCTION",
      beforeInsertRow: "ATTEMPT_FENCE_WRONG_TIMING",
      enabledAlways: "ATTEMPT_FENCE_NOT_ENABLED_ALWAYS",
      definer: "ATTEMPT_FENCE_NOT_DEFINER",
      fixedSearchPath: "ATTEMPT_FENCE_SEARCH_PATH",
      publicRevoked: "ATTEMPT_FENCE_PUBLIC_EXECUTE",
      ownerReads: "ATTEMPT_FENCE_OWNER_CANNOT_READ",
    };
    for (const [key, code] of Object.entries(codes)) {
      const { pool, calls } = fakePool({ rows: [{ ...goodRow, [key]: false }] });
      const { log } = silentLog();
      expect(await createAttemptFenceMonitor({ pool, log }).check(), key).toEqual({ ok: false, code });
      expect(calls.probes, key).toBe(0);
    }
    const { log } = silentLog();
    expect(await createAttemptFenceMonitor({ pool: fakePool({ rows: [] }).pool, log }).check()).toEqual({ ok: false, code: "ATTEMPT_FENCE_MISSING" });
    expect(await createAttemptFenceMonitor({ pool: fakePool({ catalogThrows: true }).pool, log }).check()).toEqual({ ok: false, code: "ATTEMPT_FENCE_CHECK_FAILED" });
  });

  it("an insert that is not refused by the fence (accepted, or refused by something else) is ATTEMPT_FENCE_NOT_ENFORCED and is rolled back", async () => {
    for (const insert of [() => undefined, () => { throw Object.assign(new Error("fk"), { code: "23503" }); }]) {
      const { pool, calls } = fakePool({ insert });
      const { log } = silentLog();
      expect(await createAttemptFenceMonitor({ pool, log }).check()).toEqual({ ok: false, code: "ATTEMPT_FENCE_NOT_ENFORCED" });
      expect(calls.rollbacks).toBe(1);
    }
  });

  it("logs loudly on failure (throttled while it stays broken) and once when restored; becomes unhealthy again on a later failure", async () => {
    let t = 0;
    const rows = [goodRow];
    const pool = fakePool({ rows }).pool;
    const lines: string[] = [];
    const at = (level: string) => (msg: string, fields?: Record<string, unknown>) => void lines.push(JSON.stringify({ level, msg, ...fields }));
    const log = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error") };
    const monitor = createAttemptFenceMonitor({ pool, log, now: () => t });
    expect((await monitor.check()).ok).toBe(true);
    rows[0] = { ...goodRow, enabledAlways: false };
    await monitor.check();
    t = 10_000;
    await monitor.check();
    expect(lines.filter(line => line.includes("attempt_fence_unavailable"))).toHaveLength(1);
    expect(monitor.healthy()).toBe(false);
    t = 70_000;
    await monitor.check();
    expect(lines.filter(line => line.includes("attempt_fence_unavailable"))).toHaveLength(2);
    expect(lines.find(line => line.includes("attempt_fence_unavailable"))).toContain('"level":"error"');
    rows[0] = goodRow;
    expect((await monitor.check()).ok).toBe(true);
    expect(monitor.healthy()).toBe(true);
    expect(lines.filter(line => line.includes("attempt_fence_restored"))).toHaveLength(1);
  });
});
