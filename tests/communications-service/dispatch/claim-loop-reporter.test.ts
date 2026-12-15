import { describe, expect, it } from "vitest";
import { createClaimLoop } from "../../../apps/communications/src/dispatch/claim-loop";
import type { ClaimJob } from "../../../apps/communications/src/dispatch/pipeline";
import { claimJobId } from "../../../apps/communications/src/dispatch/queues";
import { createOutcomeReporter, MAX_REPORT_TRIES, MemoryPendingReports, reportBackoffMs } from "../../../apps/communications/src/dispatch/reporter";
import { CrmOperationError } from "../../../apps/communications/src/dispatch/types";
import { silentLog } from "../helpers";
import { FakeCrm, MemoryAttemptStore } from "./fakes";

function loop(overrides: { backlog?: number; admissible?: boolean; crm?: FakeCrm } = {}) {
  const attempts = new MemoryAttemptStore();
  const crm = overrides.crm ?? new FakeCrm(attempts);
  const enqueued: ClaimJob[] = [];
  const l = createClaimLoop({
    workload: "auth",
    crm,
    enqueue: async jobs => (enqueued.push(...jobs), jobs.length),
    backlog: async () => overrides.backlog ?? 0,
    admissible: () => overrides.admissible ?? true,
    log: silentLog().log,
    batchSize: 10,
    maxBacklog: 25,
    idleMs: 250,
    random: () => 1,
  });
  return { l, crm, enqueued };
}

describe("claim loop", () => {
  it("claims a bounded batch and enqueues one job per claim", async () => {
    const { l, crm, enqueued } = loop();
    crm.add("auth", 12);
    crm.add("transactional", 5);
    expect(await l.tick()).toBe(0);
    expect(enqueued).toHaveLength(10);
    expect(enqueued.every(j => j.claim.workload === "auth")).toBe(true);
    expect(crm.claimCalls).toEqual([{ workload: "auth", batchSize: 10 }]);
    expect(await l.tick()).toBe(0);
    expect(enqueued).toHaveLength(12);
    expect(await l.tick()).toBe(250); // empty → idle pause
  });

  it("does not claim while the limiter cannot send this class or the backlog is full", async () => {
    const blocked = loop({ admissible: false });
    blocked.crm.add("auth", 3);
    expect(await blocked.l.tick()).toBeGreaterThanOrEqual(1_000);
    expect(blocked.crm.claimCalls).toHaveLength(0);
    const full = loop({ backlog: 25 });
    full.crm.add("auth", 3);
    await full.l.tick();
    expect(full.crm.claimCalls).toHaveLength(0);
    const partial = loop({ backlog: 22 });
    partial.crm.add("auth", 10);
    await partial.l.tick();
    expect(partial.crm.claimCalls[0].batchSize).toBe(3);
  });

  it("backs off exponentially after claim failures (no tight loop) and resets on success", async () => {
    const { l, crm } = loop();
    crm.failClaims = 4;
    const delays = [await l.tick(), await l.tick(), await l.tick(), await l.tick()];
    expect(delays).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(await l.tick()).toBe(250);
  });

  it("stop() ends run() promptly even during a pause", async () => {
    const { l } = loop();
    const running = l.run();
    await new Promise(resolve => setTimeout(resolve, 20));
    l.stop();
    await running;
    expect(l.stopped()).toBe(true);
  });

  it("job ids are deterministic per claim generation and BullMQ-safe", () => {
    expect(claimJobId("c:1", 1)).toBe(claimJobId("c:1", 1));
    expect(claimJobId("c:1", 1)).not.toBe(claimJobId("c:1", 2));
    expect(claimJobId("c:1", 1)).not.toBe(claimJobId("c_1", 1));
    expect(claimJobId("c:1", 1)).toMatch(/^cg_[0-9a-f]{40}$/);
  });
});

describe("outcome reporter", () => {
  const report = { claimId: "c1", generation: 1, attemptId: "a1", outcome: "ACCEPTED" as const, providerMessageId: "m1" };

  it("keeps retryable failures pending with backoff and delivers them later", async () => {
    let t = 0;
    let fail = 2;
    const delivered: unknown[] = [];
    const crm = {
      claim: async () => [],
      eligibility: async () => ({ ok: true as const }),
      payload: async () => ({ subject: "", html: "", text: "" }),
      releaseClaim: async () => ({ released: true, status: "QUEUED" }),
      reportOutcome: async (r: unknown) => {
        if (fail-- > 0) throw new CrmOperationError("CRM_UNAVAILABLE", { retryable: true, status: 503 });
        delivered.push(r);
      },
    };
    const pending = new MemoryPendingReports();
    const reporter = createOutcomeReporter({ crm, pending, log: silentLog().log, now: () => t });
    expect(await reporter.report(report)).toBe("QUEUED");
    expect(await reporter.flush()).toBe(0); // not due yet
    t += reportBackoffMs(0);
    expect(await reporter.flush()).toBe(0); // fails again, re-queued with tries 2
    expect((await pending.due(Number.MAX_SAFE_INTEGER, 5))[0].tries).toBe(2);
    t += reportBackoffMs(1);
    expect(await reporter.flush()).toBe(1);
    expect(delivered).toEqual([report]);
    expect(await pending.size()).toBe(0);
  });

  it("drops non-retryable refusals (CRM moved on) and gives up after the try limit", async () => {
    const { log, lines } = silentLog();
    const refused = createOutcomeReporter({
      crm: { claim: async () => [], eligibility: async () => ({ ok: true as const }), payload: async () => ({ subject: "", html: "", text: "" }), releaseClaim: async () => ({ released: true, status: "QUEUED" }), reportOutcome: async () => Promise.reject(new CrmOperationError("CLAIM_SUPERSEDED", { retryable: false, status: 409 })) },
      pending: new MemoryPendingReports(),
      log,
    });
    expect(await refused.report(report)).toBe("DROPPED");
    const pending = new MemoryPendingReports();
    const down = createOutcomeReporter({
      crm: { claim: async () => [], eligibility: async () => ({ ok: true as const }), payload: async () => ({ subject: "", html: "", text: "" }), releaseClaim: async () => ({ released: true, status: "QUEUED" }), reportOutcome: async () => Promise.reject(new Error("ECONNREFUSED")) },
      pending,
      log,
      now: () => Number.MAX_SAFE_INTEGER - 1,
    });
    await pending.add({ report, tries: MAX_REPORT_TRIES - 1 }, 0);
    await down.flush();
    expect(await pending.size()).toBe(0);
    expect(lines.some(l => l.includes("outcome_report_gave_up"))).toBe(true);
  });

  it("sweep re-reports recently recorded results (idempotent at the CRM)", async () => {
    const attempts = new MemoryAttemptStore();
    const crm = new FakeCrm(attempts);
    crm.add("auth", 1);
    const [claim] = await crm.claim({ workload: "auth", batchSize: 1 });
    attempts.attempts.push({ id: "attempt0000000000001", scope: "PLATFORM", targetId: claim.intentRef, tenantId: null, claimId: claim.claimId, claimGeneration: claim.generation, attemptNumber: 1, configurationSet: "x", correlationId: "att.attempt01", startedAt: new Date() });
    attempts.results.push({ id: "result00000000000001", attemptId: "attempt0000000000001", outcome: "ACCEPTED", providerMessageId: "m1", errorCode: null, retryAfterSeconds: null, finishedAt: new Date() });
    const reporter = createOutcomeReporter({ crm, pending: new MemoryPendingReports(), log: silentLog().log });
    expect(await reporter.sweep(attempts, new Date(Date.now() - 60_000))).toBe(1);
    expect(await reporter.sweep(attempts, new Date(Date.now() - 60_000))).toBe(1);
    expect(crm.reports).toHaveLength(1);
    expect(crm.byStatus()).toEqual({ SENT: 1 });
  });
});
