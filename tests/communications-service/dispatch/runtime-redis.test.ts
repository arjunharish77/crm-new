import Redis from "ioredis";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { COMM_WORKLOADS } from "../../../packages/communication-contracts/src/index";
import { claimJobId, createWorkloadQueues, queueName } from "../../../apps/communications/src/dispatch/queues";
import { createShutdown } from "../../../apps/communications/src/shutdown";
import { silentLog } from "../helpers";
import { claimFor, FakeCrm, FakeSender, MemoryAttemptStore } from "./fakes";
import { startStack, waitFor } from "./harness";

// The BullMQ runtime and the Lua limiter on a real, disposable Redis (COMM_TEST_REDIS_URL; the
// default suite stays hermetic). Uses its own logical database so FLUSHDB affects only this file.

const BASE = process.env.COMM_TEST_REDIS_URL;
const URL_DB = BASE ? BASE.replace(/\/\d*$/, "") + "/7" : "";

describe.skipIf(!BASE)("dispatch runtime on the comm Redis (BullMQ)", () => {
  let admin: Redis;
  beforeAll(async () => {
    admin = new Redis(URL_DB, { maxRetriesPerRequest: 1 });
    await admin.flushdb();
  });
  afterAll(async () => {
    await admin?.flushdb();
    await admin?.quit();
  });

  it("registers all six workload queues; a duplicate claim delivery is one job", async () => {
    const connection = new Redis(URL_DB, { maxRetriesPerRequest: null });
    const queues = createWorkloadQueues({ connection, prefix: "wp6reg" });
    expect([...queues.queues.keys()]).toEqual([...COMM_WORKLOADS]);
    expect([...queues.queues.values()].map(q => q.name)).toEqual(COMM_WORKLOADS.map(w => queueName("wp6reg", w)));
    const claim = claimFor();
    await queues.enqueue("auth", [{ claim, claimedAt: Date.now() }]);
    await queues.enqueue("auth", [{ claim, claimedAt: Date.now() }]);
    expect(await queues.backlog("auth")).toBe(1);
    const job = await queues.queues.get("auth")!.getJob(claimJobId(claim.claimId, claim.generation));
    expect(job?.opts).toMatchObject({ attempts: 1, priority: 1, removeOnComplete: true, removeOnFail: true });
    const snapshot = await queues.snapshot();
    expect(Object.keys(snapshot)).toEqual([...COMM_WORKLOADS]);
    expect(snapshot.auth.waiting).toBe(1);
    expect(snapshot.events).toEqual({ waiting: 0, active: 0, delayed: 0, oldestWaitingMs: null });
    await queues.close();
    await connection.quit();
  });

  it("sends every claimed message once; disabled workloads are never claimed", async () => {
    const stack = await startStack({ mode: "bullmq", redisUrl: URL_DB, workloads: ["auth", "transactional"], keyPrefix: "wp6rt1" });
    stack.crm.add("auth", 20);
    stack.crm.add("transactional", 15);
    stack.crm.add("campaign", 5);
    const done = await waitFor(() => (stack.crm.byStatus().SENT ?? 0) === 35, 15_000);
    await stack.stop();
    expect(done).toBe(true);
    expect(stack.crm.byStatus()).toEqual({ SENT: 35, QUEUED: 5 });
    expect(stack.crm.claimCalls.some(c => c.workload === "campaign")).toBe(false);
    expect(stack.sender.calls).toHaveLength(35);
    expect(new Set(stack.sender.calls.map(c => c.request.intentRef)).size).toBe(35);
  }, 30_000);

  it("Redis emptied mid-run: leases expire, CRM reclaims, usage is rebuilt; nothing is sent twice", async () => {
    const attempts = new MemoryAttemptStore();
    const crm = new FakeCrm(attempts);
    crm.leaseMs = 2_500;
    let firstCalls = 0;
    const sender = new FakeSender(async () => {
      firstCalls += 1;
      await new Promise(resolve => setTimeout(resolve, 150));
      return { outcome: "ACCEPTED", providerMessageId: `m-${Math.random().toString(36).slice(2)}`, networkCallMade: true };
    });
    const stack = await startStack({ mode: "bullmq", redisUrl: URL_DB, workloads: ["auth"], crm, attempts, sender, leaseSafetyMs: 500, keyPrefix: "wp6rt2", concurrency: { auth: 2 } });
    const refs = crm.add("auth", 40);
    await waitFor(() => firstCalls >= 6, 10_000);
    await admin.flushdb(); // the comm Redis loses queues, limiter state and the rebuilt marker
    const done = await waitFor(() => (crm.byStatus().SENT ?? 0) + (crm.byStatus().UNKNOWN_ACCEPTANCE ?? 0) === 40, 25_000, 50);
    const usage = await stack.store.usage(Date.now());
    await stack.stop();
    expect(done).toBe(true);
    for (const ref of refs) expect(stack.sender.sendsTo(ref)).toBeLessThanOrEqual(1);
    expect(stack.alerts.some(a => a.code === "COMM_USAGE_REBUILT")).toBe(true);
    // After the flush, the counter was rebuilt from the attempt rows, then counted on.
    expect(usage).toBe(attempts.attempts.length);
  }, 45_000);

  it("graceful drain: claiming stops, active jobs finish their send/result/report, nothing new starts", async () => {
    const attempts = new MemoryAttemptStore();
    const crm = new FakeCrm(attempts);
    const sender = new FakeSender(async () => {
      await new Promise(resolve => setTimeout(resolve, 400));
      return { outcome: "ACCEPTED", providerMessageId: "m-drain", networkCallMade: true };
    });
    const stack = await startStack({ mode: "bullmq", redisUrl: URL_DB, workloads: ["auth"], crm, attempts, sender, keyPrefix: "wp6rt3", concurrency: { auth: 2 } });
    crm.add("auth", 30);
    await waitFor(() => sender.calls.length + 2 >= 2 && attempts.attempts.length >= 2, 5_000);
    const shutdown = createShutdown({ drainTimeoutMs: 10_000, log: silentLog().log });
    shutdown.onStopIntake("dispatch", () => void shutdown.track(stack.runtime!.stopIntake()));
    const result = await shutdown.shutdown("SIGTERM");
    expect(result).toEqual({ drained: true, abandoned: 0 });
    // Every attempt that was written has its result and its report (no half-done sends).
    expect(attempts.results).toHaveLength(attempts.attempts.length);
    expect(crm.reports).toHaveLength(attempts.attempts.length);
    const after = sender.calls.length;
    await new Promise(resolve => setTimeout(resolve, 600));
    expect(sender.calls.length).toBe(after);
    expect(crm.byStatus().QUEUED ?? 0).toBeGreaterThan(0);
    await stack.stop();
  }, 30_000);
});
