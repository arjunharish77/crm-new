import Redis from "ioredis";
import type { CommClaimableWorkload } from "../../../packages/communication-contracts/src/index";
import { createClaimLoop, type ClaimLoop } from "../../../apps/communications/src/dispatch/claim-loop";
import { MemoryMetrics, percentiles, type Percentiles } from "../../../apps/communications/src/dispatch/metrics";
import { processClaim, type ClaimJob, type PipelineDeps } from "../../../apps/communications/src/dispatch/pipeline";
import { claimJobId } from "../../../apps/communications/src/dispatch/queues";
import { createOutcomeReporter, MemoryPendingReports } from "../../../apps/communications/src/dispatch/reporter";
import { createDispatchRuntime, DEFAULT_CONCURRENCY, DEFAULT_IDLE_MS, type DispatchRuntime } from "../../../apps/communications/src/dispatch/runtime";
import { createAlertEmitter, type CommPlatformAlert } from "../../../apps/communications/src/limits/alerts";
import { limitClassFor } from "../../../apps/communications/src/limits/budget";
import { createRateLimiter, type RateLimiter } from "../../../apps/communications/src/limits/limiter";
import { MemoryLimiterStore } from "../../../apps/communications/src/limits/memory-store";
import { createQuotaMonitor, type QuotaReading } from "../../../apps/communications/src/limits/quota";
import { RedisLimiterStore } from "../../../apps/communications/src/limits/redis-store";
import { DEFAULT_LATENCY_TARGETS, DEFAULT_LIMITER_SETTINGS, type LimiterSettings } from "../../../apps/communications/src/limits/settings";
import type { LimiterStore, MinuteCount } from "../../../apps/communications/src/limits/store";
import { silentLog } from "../helpers";
import { FakeCrm, FakeSender, MemoryAttemptStore, PROVIDER } from "./fakes";

// The whole dispatcher stack with fakes (no AWS, no CRM): FakeCrm (claim/lease/fence), FakeSender
// (SES stand-in), MemoryAttemptStore, the real limiter and the real pipeline. Two queue modes:
//   - "inline": an in-process queue per workload with the same worker concurrency (hermetic);
//   - "bullmq": the real BullMQ runtime and the Lua limiter on a disposable Redis.

export type StackOptions = Readonly<{
  mode: "inline" | "bullmq";
  redisUrl?: string;
  workloads: readonly CommClaimableWorkload[];
  quota?: QuotaReading;
  settings?: LimiterSettings;
  crm?: FakeCrm;
  attempts?: MemoryAttemptStore;
  sender?: FakeSender;
  leaseSafetyMs?: number;
  concurrency?: Partial<Record<CommClaimableWorkload, number>>;
  idleMs?: Partial<Record<CommClaimableWorkload, number>>;
  keyPrefix?: string;
}>;

export type Stack = Readonly<{
  crm: FakeCrm;
  attempts: MemoryAttemptStore;
  sender: FakeSender;
  limiter: RateLimiter;
  store: LimiterStore;
  metrics: MemoryMetrics;
  alerts: CommPlatformAlert[];
  runtime: DispatchRuntime | null;
  redis: Redis | null;
  stop(): Promise<void>;
}>;

export function attemptsUsageSource(attempts: MemoryAttemptStore) {
  return {
    async recentUsage(nowMs: number): Promise<MinuteCount[]> {
      const counts = new Map<number, number>();
      for (const a of attempts.attempts) {
        const ms = a.startedAt.getTime();
        if (ms > nowMs - 24 * 3_600_000 - 60_000) counts.set(Math.floor(ms / 60_000), (counts.get(Math.floor(ms / 60_000)) ?? 0) + 1);
      }
      return [...counts.entries()].map(([minute, count]) => ({ minute, count }));
    },
  };
}

export async function startStack(options: StackOptions): Promise<Stack> {
  const settings = options.settings ?? DEFAULT_LIMITER_SETTINGS;
  const attempts = options.attempts ?? new MemoryAttemptStore();
  const crm = options.crm ?? new FakeCrm(attempts);
  const sender = options.sender ?? new FakeSender();
  const { log } = silentLog();
  const metrics = new MemoryMetrics(100_000);
  const alerts: CommPlatformAlert[] = [];
  let redis: Redis | null = null;
  let store: LimiterStore;
  if (options.mode === "bullmq") {
    redis = new Redis(options.redisUrl!, { maxRetriesPerRequest: null, enableReadyCheck: false });
    store = new RedisLimiterStore(redis, { prefix: options.keyPrefix ?? settings.redisKeyPrefix, account: PROVIDER.account, region: PROVIDER.region });
  } else {
    store = new MemoryLimiterStore();
  }
  const emitter = createAlertEmitter({ sink: { emit: async a => void alerts.push(a) }, store, settings, log });
  const reading = options.quota ?? { maxSendRate: 14, max24HourSend: 50_000, sentLast24Hours: null };
  const quota = createQuotaMonitor({ source: { read: async () => reading }, store, settings, alerts: emitter, log });
  const limiter = createRateLimiter({ store, quota, rebuild: attemptsUsageSource(attempts), alerts: emitter, settings, log });
  await limiter.start();
  const reporter = createOutcomeReporter({ crm, pending: new MemoryPendingReports(), log });
  const pipeline: Omit<PipelineDeps, "isDraining"> = {
    crm,
    sender,
    attempts,
    limiter,
    reporter,
    provider: PROVIDER,
    log,
    metrics,
    alerts: emitter,
    targets: DEFAULT_LATENCY_TARGETS,
    leaseSafetyMs: options.leaseSafetyMs,
  };

  if (options.mode === "bullmq") {
    const runtime = createDispatchRuntime({
      connection: redis!,
      queuePrefix: `wp6t${Math.random().toString(36).slice(2, 8)}`,
      workloads: options.workloads,
      concurrency: options.concurrency,
      idleMs: options.idleMs,
      pipeline,
      limiter,
      reporter,
      attempts,
      log,
    });
    await runtime.start();
    return Object.freeze({
      crm,
      attempts,
      sender,
      limiter,
      store,
      metrics,
      alerts,
      runtime,
      redis,
      async stop() {
        await runtime.close();
        limiter.stop();
        await redis!.quit();
      },
    });
  }

  // Inline mode: the same claim loops and pipeline with an in-process queue per workload.
  let draining = false;
  const loops: ClaimLoop[] = [];
  const runs: Array<Promise<void>> = [];
  for (const workload of options.workloads) {
    const cls = limitClassFor(workload)!;
    const queue: ClaimJob[] = [];
    const ids = new Set<string>();
    let active = 0;
    let notify: (() => void) | null = null;
    const loop = createClaimLoop({
      workload,
      crm,
      enqueue: async jobs => {
        for (const job of jobs) {
          const id = claimJobId(job.claim.claimId, job.claim.generation);
          if (ids.has(id)) continue;
          ids.add(id);
          queue.push(job);
        }
        notify?.();
        return jobs.length;
      },
      backlog: async () => queue.length + active,
      admissible: () => !draining && limiter.admissible(cls),
      log,
      batchSize: 10,
      maxBacklog: 25,
      idleMs: options.idleMs?.[workload] ?? DEFAULT_IDLE_MS[workload],
    });
    loops.push(loop);
    runs.push(loop.run());
    const concurrency = options.concurrency?.[workload] ?? DEFAULT_CONCURRENCY[workload];
    for (let i = 0; i < concurrency; i += 1) {
      runs.push(
        (async () => {
          while (!draining || queue.length) {
            const job = queue.shift();
            if (!job) {
              if (draining) break;
              await new Promise<void>(resolve => {
                notify = resolve;
                setTimeout(resolve, 50);
              });
              continue;
            }
            active += 1;
            try {
              await processClaim(job, { ...pipeline, isDraining: () => draining });
            } finally {
              active -= 1;
              ids.delete(claimJobId(job.claim.claimId, job.claim.generation));
            }
          }
        })(),
      );
    }
  }
  return Object.freeze({
    crm,
    attempts,
    sender,
    limiter,
    store,
    metrics,
    alerts,
    runtime: null,
    redis: null,
    async stop() {
      draining = true;
      for (const loop of loops) loop.stop();
      await Promise.all(runs);
      limiter.stop();
    },
  });
}

export async function waitFor(predicate: () => boolean, timeoutMs: number, stepMs = 25): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (predicate()) return true;
    await new Promise(resolve => setTimeout(resolve, stepMs));
  }
  return predicate();
}

// ------------------------------------------------------------------------------------------------
// Performance harness
// ------------------------------------------------------------------------------------------------

export type PerfScenario = Readonly<{
  name: string;
  mode: "inline" | "bullmq";
  redisUrl?: string;
  durationMs: number;
  warmupMs: number;
  /** Average auth arrivals per second (Poisson: bursty). */
  authRate: number;
  /** Shared (transactional + campaign) arrivals per second, plus an initial campaign backlog. */
  sharedRate: number;
  sharedBacklog: number;
  /** Fake SES latency per call (ms). */
  sesLatency: () => number;
  /** Fake CRM operation latency (ms). */
  crmLatencyMs: number;
}>;

export type PerfReport = Readonly<{
  scenario: string;
  mode: string;
  durationS: number;
  windowS: number;
  authMeasured: number;
  authNotSent: number;
  queueWait: Percentiles;
  processing: Percentiles;
  sesCall: Percentiles;
  endToEnd: Percentiles;
  sharedSentPerS: number;
  authSentPerS: number;
  totalSentPerS: number;
  maxSendsInAnySecond: number;
  limiterWaitAuth: Percentiles;
}>;

export async function runPerf(scenario: PerfScenario): Promise<PerfReport> {
  const attempts = new MemoryAttemptStore();
  attempts.latencyMs = 2;
  const crm = new FakeCrm(attempts);
  crm.latencyMs = scenario.crmLatencyMs;
  const sender = new FakeSender(async () => {
    await new Promise(resolve => setTimeout(resolve, scenario.sesLatency()));
    return { outcome: "ACCEPTED", providerMessageId: `msg-${Math.random().toString(36).slice(2)}`, networkCallMade: true };
  });
  const stack = await startStack({
    mode: scenario.mode,
    redisUrl: scenario.redisUrl,
    workloads: ["auth", "transactional", "campaign"],
    crm,
    attempts,
    sender,
    keyPrefix: `wp6perf${Math.random().toString(36).slice(2, 8)}`,
  });

  if (scenario.sharedBacklog) crm.add("campaign", scenario.sharedBacklog, "tenant-big");
  const start = Date.now();
  const measureFrom = start + scenario.warmupMs;
  const end = start + scenario.durationMs;
  const authCreated = new Map<string, number>();
  // The same bursty arrivals in every run: with real chance about 1 run in 350 had too few to measure.
  const random = seeded(20261228);
  let nextAuth = start + expo(scenario.authRate, random);
  let sharedOwed = 0;
  let lastTick = start;
  let tenant = 0;
  while (Date.now() < end) {
    const t = Date.now();
    while (nextAuth <= t) {
      const [ref] = crm.add("auth", 1, "platform");
      crm.intents.get(ref)!.createdAt = nextAuth;
      if (nextAuth >= measureFrom) authCreated.set(ref, nextAuth);
      nextAuth += expo(scenario.authRate, random);
    }
    sharedOwed += ((t - lastTick) / 1000) * scenario.sharedRate;
    lastTick = t;
    while (sharedOwed >= 1) {
      tenant += 1;
      crm.add(tenant % 2 ? "transactional" : "campaign", 1, `tenant-${tenant % 5}`);
      sharedOwed -= 1;
    }
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  // Let in-flight auth finish (bounded), then stop.
  await waitFor(() => [...authCreated.keys()].every(ref => crm.intents.get(ref)!.status === "SENT"), 15_000, 50);
  await stack.stop();

  const queueWait: number[] = [];
  const processing: number[] = [];
  const sesCall: number[] = [];
  const endToEnd: number[] = [];
  let authNotSent = 0;
  const callsByIntent = new Map(sender.calls.map(c => [c.request.intentRef, c]));
  for (const [ref, createdAt] of authCreated) {
    const intent = crm.intents.get(ref)!;
    const call = callsByIntent.get(ref);
    if (intent.status !== "SENT" || !call || intent.claimedAt === null) {
      authNotSent += 1;
      continue;
    }
    queueWait.push(intent.claimedAt - createdAt);
    processing.push(call.startedAt - intent.claimedAt);
    sesCall.push(call.finishedAt - call.startedAt);
    endToEnd.push(call.finishedAt - createdAt);
  }
  const windowS = (end - measureFrom) / 1000;
  const inWindow = sender.calls.filter(c => c.startedAt >= measureFrom && c.startedAt < end);
  const starts = inWindow.map(c => c.startedAt).sort((a, b) => a - b);
  let maxInSecond = 0;
  for (let i = 0, j = 0; i < starts.length; i += 1) {
    while (starts[i] - starts[j] >= 1_000) j += 1;
    maxInSecond = Math.max(maxInSecond, i - j + 1);
  }
  const authSent = inWindow.filter(c => c.request.workload === "auth").length;
  return Object.freeze({
    scenario: scenario.name,
    mode: scenario.mode,
    durationS: scenario.durationMs / 1000,
    windowS,
    authMeasured: authCreated.size,
    authNotSent,
    queueWait: percentiles(queueWait),
    processing: percentiles(processing),
    sesCall: percentiles(sesCall),
    endToEnd: percentiles(endToEnd),
    sharedSentPerS: (inWindow.length - authSent) / windowS,
    authSentPerS: authSent / windowS,
    totalSentPerS: inWindow.length / windowS,
    maxSendsInAnySecond: maxInSecond,
    limiterWaitAuth: stack.metrics.summary("limiter_wait", "auth"),
  });
}

function expo(ratePerS: number, random: () => number): number {
  return (-Math.log(1 - random()) / ratePerS) * 1000;
}

/** Repeatable numbers from 0 up to 1 (mulberry32). */
function seeded(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

export function formatPerf(r: PerfReport): string {
  const p = (x: Percentiles) => `p50 ${Math.round(x.p50)} / p95 ${Math.round(x.p95)} / p99 ${Math.round(x.p99)} / max ${Math.round(x.max)} ms (n=${x.count})`;
  return [
    `[${r.scenario}] mode=${r.mode} duration=${r.durationS}s (measured ${r.windowS}s) auth measured=${r.authMeasured} not sent=${r.authNotSent}`,
    `  auth queue wait (intent→claim): ${p(r.queueWait)}`,
    `  auth processing (claim→SES call): ${p(r.processing)}`,
    `  auth SES call (fake): ${p(r.sesCall)}`,
    `  auth end-to-end (intent→accepted): ${p(r.endToEnd)}`,
    `  auth limiter wait: ${p(r.limiterWaitAuth)}`,
    `  throughput: shared ${r.sharedSentPerS.toFixed(2)}/s, auth ${r.authSentPerS.toFixed(2)}/s, total ${r.totalSentPerS.toFixed(2)}/s, max sends in any 1 s window ${r.maxSendsInAnySecond}`,
  ].join("\n");
}
