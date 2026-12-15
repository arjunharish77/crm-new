import type { Pool } from "pg";
import type Redis from "ioredis";
import type { CommClaimableWorkload } from "../../../packages/communication-contracts/src/index";
import type { CheckResult } from "./db";
import { createAttemptFenceMonitor } from "./dispatch/attempt-fence";
import { createPgAttemptStore } from "./dispatch/attempts";
import { MemoryMetrics } from "./dispatch/metrics";
import { createBullConnection } from "./dispatch/queues";
import { createOutcomeReporter, RedisPendingReports } from "./dispatch/reporter";
import { createDispatchRuntime, type DispatchRuntime, type DispatchRuntimeOptions } from "./dispatch/runtime";
import type { CrmOperations, DispatchSender, ProviderScope } from "./dispatch/types";
import type { ReadinessCheck } from "./health";
import { createDbHeartbeat } from "./heartbeat";
import { createAlertEmitter, logAlertSink } from "./limits/alerts";
import { createRateLimiter, type RateLimiter } from "./limits/limiter";
import { createQuotaMonitor, type QuotaSource } from "./limits/quota";
import { createLimiterRedis, RedisLimiterStore } from "./limits/redis-store";
import type { LatencyTargets, LimiterSettings } from "./limits/settings";
import { createAttemptUsageSource } from "./limits/usage-rebuild";
import type { Logger } from "./log";
import type { SesAdapter } from "./ses/adapter";
import { createAccountPauseWatch } from "./ses/pause-watch";
import type { TenantSesAdapter, TenantSendWorkload } from "./ses/tenant-adapter";
import type { SesSettings } from "./ses/settings";
import type { Shutdown } from "./shutdown";

// Wiring WP-6 (dispatcher + limiter) into the sender role, per WP-6-REPORT §6 and the coordinator's
// rulings (2026-12-13): rate bucket 1 s and auth priority hold 250 ms stay the defaults; service
// alerts are log lines only (logAlertSink) until comm.service_alert exists; tenant claims are
// skipped (P2). Only the sender ever builds this; the events container never dispatches.
//
// The dispatcher starts only when ALL hold (otherwise messages simply wait in SQL):
//   COMM_SERVICE_ENABLED=true, COMM_SES_SEND_MODE != off, COMM_DISPATCH_WORKLOADS not empty,
//   the comm_service database URL, the comm Redis URL and the signing keys are usable.
// So with the default `off` nothing is claimed, no attempt row is written and GetAccount is not
// called; the SES adapter's own guard still refuses every send that the mode does not allow.
//
// Review M-3: start() first proves the comm.attempt claim fence (migration 0183) is present and
// works (dispatch/attempt-fence.ts). Without it the dispatcher does not start (error log, readiness
// `attempt_fence` + `dispatch` fail). Once running, the fence is re-checked every minute; while it is
// missing or broken no claim is taken and a job already queued releases its claim before writing an
// attempt row.

/**
 * WP-7 SesSendResult → WP-6 DispatchSendResult. Only auth / transactional are sendable in P1.
 * Review I-2 (2026-12-13): the CRM names the test configuration set for simulator recipients; the
 * adapter only uses that set when asked (`test: true`), so a claim naming it is passed on as a test
 * send. The adapter still checks the set, the recipient (send-mode guard) and everything else.
 */
export function createSesDispatchSender(adapter: Pick<SesAdapter, "send">, options: { testConfigurationSet?: string | null } = {}): DispatchSender {
  const sender: DispatchSender = {
    async send(request) {
      if (request.workload !== "auth" && request.workload !== "transactional") {
        return { outcome: "REJECTED", errorCode: "WORKLOAD_NOT_SENDABLE", networkCallMade: false };
      }
      const result = await adapter.send({
        scope: request.scope,
        category: request.category as "AUTHENTICATION" | "SYSTEM",
        workload: request.workload,
        intentRef: request.intentRef,
        attemptId: request.attemptId,
        to: request.to,
        subject: request.subject,
        text: request.text,
        ...(request.html !== undefined ? { html: request.html } : {}),
        from: request.from,
        ...(request.replyTo !== undefined ? { replyTo: request.replyTo } : {}),
        configurationSet: request.configurationSet,
        ...(options.testConfigurationSet && request.configurationSet === options.testConfigurationSet ? { test: true } : {}),
      });
      if (result.outcome === "ACCEPTED") return { outcome: "ACCEPTED", providerMessageId: result.providerMessageId, networkCallMade: true };
      return {
        outcome: result.outcome,
        errorCode: result.errorCode,
        ...(result.retryAfterSeconds !== undefined ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
        networkCallMade: result.networkCallMade,
      };
    },
  };
  return Object.freeze(sender);
}

/**
 * P2 WP-J: TENANT claims go to WP-F's tenant adapter (tenant credential, the workspace's own set,
 * its verified domains, the claim's binding). With no usable tenant adapter (COMM_TENANT_SEND_ENABLED
 * off or the credential file unusable) the send is held TRANSIENT TENANT_SEND_DISABLED (a CRM hold
 * code: the message waits, no budget spent) without any network call. The sender also stops asking
 * for tenant claims then (createCrmOperations includeTenant), so this is only the in-flight case.
 */
export function createTenantDispatchSender(adapter: Pick<TenantSesAdapter, "send"> | null): DispatchSender {
  const sender: DispatchSender = {
    async send(request) {
      if (request.scope !== "TENANT" || !request.tenant) return { outcome: "REJECTED", errorCode: "TENANT_SCOPE_REQUIRED", networkCallMade: false };
      if (!adapter) return { outcome: "TRANSIENT", errorCode: "TENANT_SEND_DISABLED", retryAfterSeconds: 300, networkCallMade: false };
      if (request.workload !== "interactive" && request.workload !== "transactional" && request.workload !== "campaign") {
        return { outcome: "REJECTED", errorCode: "WORKLOAD_NOT_SENDABLE", networkCallMade: false };
      }
      const binding = request.tenant.binding;
      const result = await adapter.send({
        scope: "TENANT",
        workload: request.workload as TenantSendWorkload,
        intentRef: request.intentRef,
        attemptId: request.attemptId,
        to: request.to,
        subject: request.subject,
        text: request.text,
        ...(request.html !== undefined ? { html: request.html } : {}),
        from: request.from,
        ...(request.tenant.fromName ? { fromName: request.tenant.fromName } : {}),
        ...(request.replyTo !== undefined ? { replyTo: request.replyTo } : {}),
        configurationSet: request.configurationSet,
        binding: { tenantOpaqueId: binding.sesTenantRef, sesTenantName: binding.sesTenantName, verifiedDomains: binding.verifiedDomains },
        ...(request.tenant.listUnsubscribe ? { listUnsubscribe: request.tenant.listUnsubscribe } : {}),
        ...(request.tenant.listUnsubscribePost ? { listUnsubscribePost: request.tenant.listUnsubscribePost } : {}),
      });
      if (result.outcome === "ACCEPTED") return { outcome: "ACCEPTED", providerMessageId: result.providerMessageId, networkCallMade: true };
      return {
        outcome: result.outcome,
        errorCode: result.errorCode,
        ...(result.retryAfterSeconds !== undefined ? { retryAfterSeconds: result.retryAfterSeconds } : {}),
        networkCallMade: result.networkCallMade,
      };
    },
  };
  return Object.freeze(sender);
}

/** One DispatchSender for the pipeline: PLATFORM -> the P1 platform adapter (unchanged), TENANT -> the tenant sender. */
export function createScopedDispatchSender(platform: DispatchSender, tenant: DispatchSender): DispatchSender {
  return Object.freeze({ send: (request: Parameters<DispatchSender["send"]>[0]) => (request.scope === "TENANT" ? tenant.send(request) : platform.send(request)) });
}

/** WP-7 accountStatus() (SES GetAccount) as the limiter's quota source. Throws when the read failed. */
export function createSesQuotaSource(adapter: Pick<SesAdapter, "accountStatus">): QuotaSource {
  const source: QuotaSource = {
    async read() {
      const result = await adapter.accountStatus();
      if (!result.ok) throw new Error(`GETACCOUNT_FAILED:${result.failure.errorCode}`);
      const status = result.status;
      if (status.maxSendRate == null || status.max24HourSend == null) throw new Error("GETACCOUNT_INCOMPLETE");
      return { maxSendRate: status.maxSendRate, max24HourSend: status.max24HourSend, sentLast24Hours: status.sentLast24Hours, sendingEnabled: status.sendingEnabled };
    },
  };
  return Object.freeze(source);
}

/** Why the dispatcher will not start, or null when it may. */
export function dispatchBlocker(input: {
  serviceEnabled: boolean;
  ses: SesSettings;
  workloads: readonly CommClaimableWorkload[];
  databaseReady: boolean;
  redisReady: boolean;
  signingKeysReady: boolean;
}): string | null {
  if (!input.serviceEnabled) return "COMM_SERVICE_DISABLED";
  if (input.ses.mode === "off") return "SES_SEND_MODE_OFF";
  if (input.workloads.length === 0) return "NO_DISPATCH_WORKLOADS";
  if (!input.ses.expectedAccountId) return "SES_ACCOUNT_NOT_CONFIGURED";
  if (!input.databaseReady) return "DATABASE_UNAVAILABLE";
  if (!input.redisReady) return "REDIS_UNAVAILABLE";
  if (!input.signingKeysReady) return "SIGNING_KEYS_UNAVAILABLE";
  return null;
}

export type SenderDispatchOptions = Readonly<{
  pool: Pool;
  redisUrl: string;
  connectionName: string;
  crm: CrmOperations;
  ses: Readonly<{ settings: SesSettings; adapter: SesAdapter }>;
  /** P2 WP-J: the tenant adapter when COMM_TENANT_SEND_ENABLED=true and the tenant credential is usable; else null. */
  tenantSes?: TenantSesAdapter | null;
  region: string;
  workloads: readonly CommClaimableWorkload[];
  queuePrefix: string;
  limits: LimiterSettings;
  targets: LatencyTargets;
  log: Logger;
  shutdown: Shutdown;
  contractVersion: number;
  /** Test seam: override runtime tuning (idle poll, concurrency, batch). */
  runtimeOptions?: Partial<Pick<DispatchRuntimeOptions, "concurrency" | "batchSize" | "maxBacklog" | "idleMs" | "sweepWindowMs">>;
  heartbeatIntervalMs?: number;
  /** How often the running dispatcher re-checks the claim fence (default 60 s). */
  attemptFenceIntervalMs?: number;
}>;

export type SenderDispatch = Readonly<{
  runtime: DispatchRuntime;
  limiter: RateLimiter;
  /** quota + limiter + attempt_fence readiness checks (pushed by the caller before readiness is evaluated). */
  checks: readonly ReadinessCheck[];
  /** Starts the limiter (persisted quota, GetAccount, rebuild) and the runtime. */
  start(): Promise<void>;
  started(): boolean;
}>;

/** Builds the dispatch stack (opens the two comm Redis connections; no AWS or CRM call yet). */
export function createSenderDispatch(options: SenderDispatchOptions): SenderDispatch {
  const { log, shutdown, limits, ses } = options;
  const account = ses.settings.expectedAccountId;
  if (!account) throw new Error("SES_ACCOUNT_NOT_CONFIGURED");
  const scope: ProviderScope = Object.freeze({ provider: "SES", account, region: options.region });

  const limiterRedis: Redis = createLimiterRedis(options.redisUrl, `${options.connectionName}-limits`);
  limiterRedis.on("error", () => undefined); // reported through the limiter (local mode) and readiness
  const store = new RedisLimiterStore(limiterRedis, { prefix: limits.redisKeyPrefix, account, region: scope.region });
  // Coordinator ruling: service alerts are logs only for now (comm.service_alert / A03 later).
  const alerts = createAlertEmitter({ sink: logAlertSink(log), store, settings: limits, log });
  const quota = createQuotaMonitor({ source: createSesQuotaSource(ses.adapter), store, settings: limits, alerts, log });
  // WP-3P F7: after an account-level pause the adapters resume by themselves once GetAccount reports
  // SendingEnabled again (probed every 10 s while paused), without a restart.
  const pauseWatch = createAccountPauseWatch({
    quota,
    adapters: [
      { name: "platform", pausedReason: () => ses.adapter.pausedReason(), resume: () => ses.adapter.resume() },
      options.tenantSes ? { name: "tenant", pausedReason: () => options.tenantSes!.pausedReason(), resume: () => options.tenantSes!.resume() } : null,
    ],
    log,
  });
  const attempts = createPgAttemptStore(options.pool);
  const fence = createAttemptFenceMonitor({ pool: options.pool, log });
  const limiter = createRateLimiter({ store, quota, rebuild: createAttemptUsageSource(options.pool, scope), alerts, settings: limits, log });

  const bull: Redis = createBullConnection(options.redisUrl, `${options.connectionName}-queues`);
  bull.on("error", error => log.warn("dispatch_redis_error", { code: (error as NodeJS.ErrnoException).code ?? "UNKNOWN" }));
  const reporter = createOutcomeReporter({ crm: options.crm, pending: new RedisPendingReports(bull, `${options.queuePrefix}:reports:pending`), log });
  const runtime = createDispatchRuntime({
    connection: bull,
    queuePrefix: options.queuePrefix,
    workloads: options.workloads,
    pipeline: {
      crm: options.crm,
      sender: createScopedDispatchSender(
        createSesDispatchSender(ses.adapter, { testConfigurationSet: ses.settings.configurationSets?.test ?? null }),
        createTenantDispatchSender(options.tenantSes ?? null),
      ),
      attempts,
      limiter,
      reporter,
      provider: scope,
      log,
      metrics: new MemoryMetrics(),
      alerts,
      targets: options.targets,
      attemptFenceReady: fence.healthy,
    },
    // Claims are taken only while the claim fence is healthy (and the limiter admits the class).
    limiter: { admissible: cls => fence.healthy() && limiter.admissible(cls) },
    reporter,
    attempts,
    log,
    shutdown,
    ...options.runtimeOptions,
  });

  // Closed after the dispatch queues (Shutdown closes in reverse registration order and the runtime
  // registers "dispatch-queues" when it starts, i.e. after these).
  shutdown.onClose("bull", async () => {
    await bull.quit().catch(() => bull.disconnect());
  });
  shutdown.onClose("limiter-redis", () => void limiterRedis.disconnect());

  // Durable heartbeat with the queue ages (comm.service_heartbeat."queueAgesMs").
  const dbHeartbeat = createDbHeartbeat({ pool: options.pool, worker: options.connectionName, version: `contract-${options.contractVersion}`, log });
  let beat: NodeJS.Timeout | null = null;
  let fenceTimer: NodeJS.Timeout | null = null;
  let isStarted = false;

  const checks: ReadinessCheck[] = [
    {
      // P1-2.8: not ready while the quota was never read (no safe capacity), or sending is disabled.
      name: "quota",
      run: (): CheckResult => {
        if (!isStarted) return { ok: false, code: "DISPATCH_NOT_STARTED" };
        const reason = quota.unavailableReason();
        if (reason) return { ok: false, code: reason };
        return limiter.status().quotaAgeMs === null ? { ok: false, code: "QUOTA_UNKNOWN" } : { ok: true };
      },
    },
    {
      // Local mode (comm Redis unavailable: auth on the 1/s local budget, non-auth stopped) is degraded.
      name: "limiter",
      run: (): CheckResult => (limiter.status().mode === "local" ? { ok: false, code: "LIMITER_LOCAL_MODE" } : { ok: true }),
    },
    // Review M-3: the comm.attempt claim fence is present and refuses a stale attempt.
    { name: "attempt_fence", run: () => fence.check() },
  ];

  return Object.freeze({
    runtime,
    limiter,
    checks,
    started: () => isStarted,
    async start() {
      // Fail closed before anything else (no GetAccount, no claim) when the claim fence is not there.
      const fenced = await fence.check();
      if (!fenced.ok) throw new Error(`ATTEMPT_FENCE_UNAVAILABLE:${fenced.code}`);
      await limiter.start();
      shutdown.onStopIntake("limiter", () => limiter.stop());
      if (shutdown.isDraining()) return;
      await runtime.start();
      isStarted = true;
      const write = () =>
        void runtime
          .queueAgesMs()
          .then(ages => dbHeartbeat.write(ages as Record<string, number>))
          .catch(error => log.warn("heartbeat_queue_ages_failed", { err: error }));
      write();
      beat = setInterval(write, options.heartbeatIntervalMs ?? 15_000);
      beat.unref();
      fenceTimer = setInterval(() => void fence.check(), options.attemptFenceIntervalMs ?? 60_000);
      fenceTimer.unref();
      pauseWatch.start();
      shutdown.onStopIntake("dispatch-heartbeat", () => {
        if (beat) clearInterval(beat);
        if (fenceTimer) clearInterval(fenceTimer);
        pauseWatch.stop();
      });
    },
  });
}
