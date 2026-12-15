import { describe, expect, it } from "vitest";
import { MemoryMetrics } from "../../../apps/communications/src/dispatch/metrics";
import { processClaim, type ClaimJob, type PipelineDeps } from "../../../apps/communications/src/dispatch/pipeline";
import { createOutcomeReporter, MemoryPendingReports } from "../../../apps/communications/src/dispatch/reporter";
import { DEFAULT_LATENCY_TARGETS } from "../../../apps/communications/src/limits/settings";
import { silentLog } from "../helpers";
import { FakeCrm, FakeSender, MemoryAttemptStore, PROVIDER } from "./fakes";

// Redis-loss recovery without Redis (p1-2 Task P1-2.7 recovery.test): the in-process "queue" is a
// plain array standing in for the comm Redis. Mid-run it is emptied (jobs lost), some messages are
// caught between the attempt row and the provider call / result row. After the leases expire the
// CRM reclaims: messages with no attempt are sent once; messages with an open attempt become
// UNKNOWN_ACCEPTANCE; no message is ever sent twice. The real-Redis version is in runtime-redis.test.ts.

describe("Redis-loss recovery", () => {
  it("no message is sent twice; open attempts end as UNKNOWN_ACCEPTANCE", async () => {
    const attempts = new MemoryAttemptStore();
    let t = Date.now();
    const crm = new FakeCrm(attempts, () => t);
    crm.leaseMs = 60_000;
    const sender = new FakeSender();
    const { log } = silentLog();
    const reporter = createOutcomeReporter({ crm, pending: new MemoryPendingReports(), log });
    const deps: PipelineDeps = {
      crm,
      sender,
      attempts,
      limiter: { acquire: async () => ({ kind: "granted", mode: "redis", source: "auth", budget: null as never }) },
      reporter,
      provider: PROVIDER,
      log,
      metrics: new MemoryMetrics(),
      alerts: null,
      targets: DEFAULT_LATENCY_TARGETS,
      now: () => t,
      sleep: async () => {},
      leaseSafetyMs: 5_000,
    };

    const refs = crm.add("auth", 30);
    let queue: ClaimJob[] = (await crm.claim({ workload: "auth", batchSize: 25 })).map(claim => ({ claim, claimedAt: t }));
    // Process 10 normally.
    for (const job of queue.splice(0, 10)) await processClaim(job, deps);
    // 3 jobs crash after the attempt row (process killed during the provider call or before the result row).
    const crashed = queue.splice(0, 3);
    for (const job of crashed) {
      const crashingAttempts = Object.create(attempts) as MemoryAttemptStore;
      crashingAttempts.insertResult = async () => {
        throw new Error("process killed");
      };
      await processClaim(job, { ...deps, attempts: crashingAttempts, sleep: async () => {} });
    }
    // Redis emptied: the remaining 12 claimed jobs are lost.
    const lost = queue.length;
    queue = [];
    expect(lost).toBe(12);

    // Leases expire; the CRM reclaims everything due (the 5 never-claimed + 12 lost), not the 3 open.
    t += 61_000;
    for (let round = 0; round < 5; round += 1) {
      queue = (await crm.claim({ workload: "auth", batchSize: 25 })).map(claim => ({ claim, claimedAt: t }));
      for (const job of queue) await processClaim(job, deps);
    }

    for (const ref of refs) expect(sender.sendsTo(ref)).toBeLessThanOrEqual(1);
    expect(crm.byStatus()).toEqual({ SENT: 27, UNKNOWN_ACCEPTANCE: 3 });
    for (const job of crashed) expect(crm.intents.get(job.claim.intentRef)!.status).toBe("UNKNOWN_ACCEPTANCE");
    expect(sender.calls).toHaveLength(30);
  });

  it("a stalled duplicate of an in-flight job never sends a second time", async () => {
    const attempts = new MemoryAttemptStore();
    const crm = new FakeCrm(attempts);
    let release!: () => void;
    const gate = new Promise<void>(resolve => (release = resolve));
    const sender = new FakeSender(async () => {
      await gate;
      return { outcome: "ACCEPTED", providerMessageId: "m-1", networkCallMade: true };
    });
    const { log } = silentLog();
    const deps: PipelineDeps = {
      crm,
      sender,
      attempts,
      limiter: { acquire: async () => ({ kind: "granted", mode: "redis", source: "auth", budget: null as never }) },
      reporter: createOutcomeReporter({ crm, pending: new MemoryPendingReports(), log }),
      provider: PROVIDER,
      log,
      metrics: new MemoryMetrics(),
      alerts: null,
      targets: DEFAULT_LATENCY_TARGETS,
    };
    crm.add("auth", 1);
    const [claim] = await crm.claim({ workload: "auth", batchSize: 1 });
    const first = processClaim({ claim, claimedAt: Date.now() }, deps);
    await new Promise(resolve => setTimeout(resolve, 10));
    const second = await processClaim({ claim, claimedAt: Date.now() }, deps); // stalled-job re-run
    expect(second).toMatchObject({ status: "SKIPPED", reason: "OPEN_ATTEMPT" });
    release();
    expect(await first).toMatchObject({ status: "SENT", outcome: "ACCEPTED" });
    expect(sender.calls).toHaveLength(1);
  });
});
