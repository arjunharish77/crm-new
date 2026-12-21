import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { DEFAULT_OPS_THRESHOLDS, evaluateOpsThresholds } from "@/lib/server/ops-thresholds";

// Phase B B3-1 (built 22 Dec 2026; OPS-3): the limits the 5-minute host check judges the app by.
const healthy = {
  worker: "ok",
  queues: { realtime: { waiting: 0, active: 1, delayed: 0, failed: 0 }, operational: { waiting: 3, active: 0, delayed: 2, failed: 0 }, heavy: { waiting: 0, active: 0, delayed: 0, failed: 0 }, ml: { waiting: 0, active: 0, delayed: 0, failed: 0 } },
  deadLetters24h: 0, outboxOverdue: 0, webhookOutboxOverdue: 0, platformAlertBacklog: 0,
};

describe("ops thresholds (OPS-3)", () => {
  it("passes a healthy system", () => {
    expect(evaluateOpsThresholds(healthy)).toEqual({ ok: true, breaches: [] });
  });
  it("treats an unreadable number as a breach, never as healthy", () => {
    expect(evaluateOpsThresholds({ ...healthy, queues: { ...healthy.queues, ml: null }, outboxOverdue: null }).breaches)
      .toEqual(["queue:ml:unreadable", "metric:outboxOverdue:unreadable"]);
    expect(evaluateOpsThresholds({ ...healthy, queues: null }).breaches).toEqual(["queues:unreadable"]);
  });
  it("flags a stale or unknown worker", () => {
    expect(evaluateOpsThresholds({ ...healthy, worker: "stale" }).breaches).toContain("worker:stale");
    expect(evaluateOpsThresholds({ ...healthy, worker: "unknown" }).breaches).toContain("worker:unknown");
  });
  it("flags a queue backlog or failures with the queue name and no record data", () => {
    const result = evaluateOpsThresholds({ ...healthy, queues: { ...healthy.queues, operational: { waiting: 900, active: 0, delayed: 0, failed: 51 } } });
    expect(result.breaches).toEqual([`queue:operational:waiting>${DEFAULT_OPS_THRESHOLDS.queueWaiting}`, "queue:operational:failed>50"]);
  });
  it("flags overdue outboxes, dead letters and the platform-alert backlog", () => {
    const result = evaluateOpsThresholds({ ...healthy, outboxOverdue: 51, webhookOutboxOverdue: 60, deadLetters24h: 21, platformAlertBacklog: 26 });
    expect(result.breaches).toEqual(["dead-letters-24h>20", "outbox:overdue>50", "webhook-outbox:overdue>50", "platform-alerts:backlog>25"]);
  });
  it("the metrics script selects counts only and has a --check mode", () => {
    const script = readFileSync("scripts/ops/ops-metrics.ts", "utf8");
    for (const sql of script.match(/`select[^`]+`/g) ?? []) expect(sql).toMatch(/^`select count\(\*\)::int as count from/);
    expect(script).toContain('process.argv.includes("--check")');
  });
});
