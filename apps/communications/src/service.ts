import type { Pool } from "pg";
import type Redis from "ioredis";
import { checkAwsCredentialsText, createAwsCredentials } from "./aws-credentials";
import { describeConfig, type ServiceConfig } from "./config";
import { createCrmClient, createCrmPingCheck, type CrmClient } from "./crm-client";
import { createCrmOperations } from "./crm-client/operations";
import { checkDatabase, createCommPool, type CheckResult } from "./db";
import type { InboxWriter } from "./events/inbox-writer";
import { createPgInboxWriter } from "./events/pg-inbox-writer";
import { createCertificateCache, createHttpsCertificateFetcher, type CertificateFetcher } from "./events/signing-certificate";
import { createSqsClient, createSqsPort } from "./events/sqs-client";
import { createSqsIntake, type PollInfo, type SqsIntake, type SqsPort } from "./events/sqs-intake";
import { createHealthServer, createReadiness, type ReadinessCheck } from "./health";
import { createDbHeartbeat, startHeartbeat } from "./heartbeat";
import type { Logger } from "./log";
import { createProvisioningCrmClient } from "./provisioning/crm-adapter";
import type { ProvisionerLoop } from "./provisioning/loop";
import { createProvisionerRuntime } from "./provisioning/runtime";
import type { SesProvisioningApi } from "./provisioning/ses-client";
import { checkRedis, createCommRedis } from "./redis";
import type { CommSecretName } from "./role";
import { parseDatabaseUrl, parseRedisUrl, parseSigningKeys, readSecretFile, secretFileChanged, type SecretFs, type SigningKeys } from "./secrets";
import { createSesAdapter, type SesAdapter } from "./ses/adapter";
import { createSesReadinessCheck } from "./ses/readiness";
import { createSesSdkClients } from "./ses/sdk-client";
import { describeSesSettings, type SesSettings } from "./ses/settings";
import { createTenantSesAdapter, createTenantSesApi, type TenantSesAdapter } from "./ses/tenant-adapter";
import { checkTenantSenderCredentialsFile } from "./ses/tenant-credentials";
import { createSenderDispatch, dispatchBlocker, type SenderDispatch, type SenderDispatchOptions } from "./sender-dispatch";
import { createShutdown, type Shutdown } from "./shutdown";

// Wires one role's runtime: its secret files, pools, heartbeat, readiness and drain. Dark by
// default: with COMM_SERVICE_ENABLED=false no work loop starts.
//   sender: builds the SES adapter (WP-7) and its readiness check; no AWS call at boot (the SDK
//           clients are lazy, credentials come only from the sender's own file). The dispatcher and
//           limiter (WP-6, sender-dispatch.ts) start only with COMM_SERVICE_ENABLED=true, a send
//           mode other than `off`, dispatch workloads and usable DB/Redis/signing-key files.
//   events: the SQS intake (WP-8) starts only with COMM_SERVICE_ENABLED=true AND
//           COMM_EVENTS_ENABLED=true and a usable comm_database_url; it writes the inbox through
//           the pg InboxWriter as comm_service and stops within the 20 s events drain.
//   provisioner (P2): no database, no Redis, no dispatcher, no SQS intake. Its loop
//           (provisioning/runtime.ts) starts only with COMM_SERVICE_ENABLED=true AND
//           COMM_TENANT_PROVISIONING_ENABLED=true and usable AWS + signing-key files; readiness is
//           its two files plus WP-3's crm_ping. It stops within the 30 s provisioner drain.

/** Readiness of the SQS intake: a poll finished within this window and the last one succeeded. */
export const EVENTS_INTAKE_STALE_MS = 60_000;

export type LoadedSecret = Readonly<{ name: CommSecretName; result: CheckResult; path: string; value: string | null }>;

export type RunningService = Readonly<{
  port: number;
  shutdown: Shutdown;
  readiness: { evaluate: ReturnType<typeof createReadiness>["evaluate"] };
  /** The sender's signing keys for WP-3 (null for events or when the file is not usable). */
  signingKeys: SigningKeys | null;
  /** The sender's SES adapter (WP-7) and its settings; null for events. */
  ses: Readonly<{ settings: SesSettings; adapter: SesAdapter }> | null;
  /** The events role's running SQS intake (WP-8); null when not started. */
  eventIntake: SqsIntake | null;
  /** P2 WP-J: the sender's tenant adapter; null unless COMM_TENANT_SEND_ENABLED=true and the tenant credential is usable. */
  tenantSes: TenantSesAdapter | null;
  /** The sender's dispatcher + limiter (WP-6); null when not started (dark, mode off, …). */
  dispatch: SenderDispatch | null;
  /** The provisioner role's work loop (P2); null for sender/events or when not started. */
  provisioner: ProvisionerLoop | null;
}>;

/** Test seams for the sender's dispatcher (tuning only; production uses the WP-6 defaults). */
export type DispatchDeps = Readonly<Pick<SenderDispatchOptions, "runtimeOptions" | "heartbeatIntervalMs">>;

/** Test seams for the events role (production builds the real SQS client, cert fetcher and pg writer). */
export type EventsDeps = Readonly<{ sqs?: SqsPort; inbox?: InboxWriter; fetchCertificate?: CertificateFetcher }>;

/** P2 WP-J test seam: build the tenant SES API from the tenant credential provider with a stand-in SDK. */
export type TenantSendDeps = Readonly<{ sdk?: Parameters<typeof createTenantSesApi>[0]["sdk"] }>;

/** Test seam for the provisioner role: an SES API stand-in (production builds the real SESv2 client). */
export type ProvisionerDeps = Readonly<{ api?: SesProvisioningApi }>;

function validate(config: ServiceConfig, name: CommSecretName, text: string): { result: CheckResult; value: string | null; keys?: SigningKeys } {
  const production = config.commEnv === "production";
  if (name === config.spec.awsSecret) {
    const check = checkAwsCredentialsText(text, config.spec.awsProfile);
    // The provider re-reads the file itself (aws-credentials.ts); nothing of it is kept here.
    return check.ok ? { result: { ok: true }, value: null } : { result: { ok: false, code: check.code }, value: null };
  }
  if (name === "comm_database_url") {
    const url = parseDatabaseUrl(text);
    return url ? { result: { ok: true }, value: url } : { result: { ok: false, code: "SECRET_FILE_INVALID" }, value: null };
  }
  if (name === "comm_redis_url") {
    const url = parseRedisUrl(text, production);
    return url ? { result: { ok: true }, value: url } : { result: { ok: false, code: "SECRET_FILE_INVALID" }, value: null };
  }
  if (name === "comm_signing_keys") {
    const keys = parseSigningKeys(text);
    return keys ? { result: { ok: true }, value: null, keys } : { result: { ok: false, code: "SECRET_FILE_INVALID" }, value: null };
  }
  // A file of the other role is never listed in this role's spec, so it never reaches here.
  return { result: { ok: false, code: "SECRET_FILE_UNEXPECTED" }, value: null };
}

export async function startService(
  config: ServiceConfig,
  // crmFetch: the sender's HTTP client for the CRM (tests inject a stand-in; default global fetch).
  deps: {
    log: Logger;
    fs?: SecretFs;
    heartbeatFile?: string | null;
    host?: string;
    crmFetch?: typeof fetch;
    events?: EventsDeps;
    dispatch?: DispatchDeps;
    provisioner?: ProvisionerDeps;
    tenantSend?: TenantSendDeps;
  },
): Promise<RunningService> {
  const { log } = deps;
  const production = config.commEnv === "production";
  log.info("starting", { config: describeConfig(config) });

  // 1. This role's secret files only.
  const files: Array<{ name: CommSecretName; path: string; loaded: ReturnType<typeof readSecretFile>; result: CheckResult; value: string | null }> = [];
  let signingKeys: SigningKeys | null = null;
  for (const name of config.spec.secrets) {
    const loaded = readSecretFile(config.secretsDir, name, { strictPermissions: production, fs: deps.fs });
    if (!loaded.ok) {
      files.push({ name, path: loaded.path, loaded, result: { ok: false, code: loaded.code }, value: null });
      log.warn("secret_file_unavailable", { file: name, code: loaded.code });
      continue;
    }
    const checked = validate(config, name, loaded.text);
    if (checked.keys) signingKeys = checked.keys;
    files.push({ name, path: loaded.path, loaded, result: checked.result, value: checked.value });
    if (!checked.result.ok) log.warn("secret_file_invalid", { file: name, code: checked.result.code });
  }
  const file = (name: CommSecretName) => files.find(entry => entry.name === name);

  // 2. Pools (lazy: nothing connects until readiness asks).
  const shutdown = createShutdown({ drainTimeoutMs: config.drainTimeoutMs, log });
  const databaseUrl = file("comm_database_url")?.value ?? null;
  const redisUrl = file("comm_redis_url")?.value ?? null;
  const pool: Pool | null = databaseUrl
    ? createCommPool({ connectionString: databaseUrl, max: config.dbPoolMax, applicationName: config.spec.heartbeatName, log })
    : null;
  const redis: Redis | null = redisUrl ? createCommRedis({ url: redisUrl, connectionName: config.spec.heartbeatName, log }) : null;

  // 3. Heartbeat.
  const heartbeat = startHeartbeat({
    name: config.spec.heartbeatName,
    file: deps.heartbeatFile === undefined ? `/tmp/${config.spec.heartbeatName}.heartbeat` : deps.heartbeatFile,
    log,
  });

  // 4. Readiness for this role. The db/redis checks exist only for roles that load those files
  // (sender, events); the provisioner has neither.
  const usesDatabase = config.spec.secrets.includes("comm_database_url");
  const usesRedis = config.spec.secrets.includes("comm_redis_url");
  const checks: ReadinessCheck[] = [
    ...files.map(entry => ({
      name: `file.${entry.name}`,
      run: (): CheckResult => {
        if (!entry.result.ok) return entry.result;
        // Rotation: the file changed since this process read it (credentials are cached).
        if (entry.loaded.ok && secretFileChanged(entry.path, entry.loaded.fingerprint, deps.fs)) return { ok: false, code: "stale_credentials" };
        return { ok: true };
      },
    })),
    ...(usesDatabase
      ? [{ name: "db", run: () => (pool ? checkDatabase(pool, production ? "comm_service" : null) : { ok: false as const, code: "SECRET_UNAVAILABLE" }) }]
      : []),
    ...(usesRedis ? [{ name: "redis", run: () => (redis ? checkRedis(redis, production) : { ok: false as const, code: "SECRET_UNAVAILABLE" }) }] : []),
    { name: "heartbeat", run: () => (heartbeat.isFresh() ? { ok: true } : { ok: false, code: "HEARTBEAT_STALE" }) },
    { name: "shutdown", run: () => (shutdown.isDraining() ? { ok: false, code: "DRAINING" } : { ok: true }) },
  ];
  // WP-3: the sender and the provisioner must reach the CRM's signed ping (web on comm-net,
  // internal API on, same signing key, clocks within 60 s). The events role never calls the CRM.
  let crmClient: CrmClient | null = null;
  if (config.sender) {
    crmClient = createCrmClient({ baseUrl: config.sender.crmInternalBaseUrl, keys: () => signingKeys, fetch: deps.crmFetch });
    checks.push({ name: "crm_ping", run: createCrmPingCheck(crmClient) });
  } else if (config.provisioner) {
    const baseUrl = config.provisioner.crmInternalBaseUrl;
    if (baseUrl) {
      crmClient = createCrmClient({ baseUrl, keys: () => signingKeys, fetch: deps.crmFetch });
      checks.push({ name: "crm_ping", run: createCrmPingCheck(crmClient) });
    } else {
      checks.push({ name: "crm_ping", run: () => ({ ok: false, code: "CRM_NOT_CONFIGURED" }) });
    }
  }

  // WP-7: the SES adapter. Building the SDK clients makes no network call; the STS account check
  // runs lazily before the first real send, and nothing is sent in mode `off` (the default).
  let ses: RunningService["ses"] = null;
  if (config.sender) {
    const settings = config.sender.ses;
    const { api } = createSesSdkClients({ settings, credentials: createAwsCredentials("sender", { secretsDir: config.secretsDir }) });
    const adapter = createSesAdapter({ settings, api, log });
    checks.push(createSesReadinessCheck({ settings, secretsDir: config.secretsDir, adapter }));
    log.info("ses_configured", { ses: describeSesSettings(settings) });
    ses = Object.freeze({ settings, adapter });
  }

  // P2 WP-J: the tenant-business adapter (WP-F, credential comm_aws_sender_tenant, approval A3). Built
  // only with COMM_TENANT_SEND_ENABLED=true AND a usable tenant credential file; readiness then
  // reports `tenant_sender`. Without it the sender never asks for tenant claims, and a tenant claim
  // already in flight is held (TENANT_SEND_DISABLED), never sent with the platform key.
  let tenantSes: TenantSesAdapter | null = null;
  if (config.sender && ses && config.sender.tenantSend.enabled) {
    const fileCheck = checkTenantSenderCredentialsFile({ secretsDir: config.secretsDir, strictPermissions: production, fs: deps.fs });
    if (!fileCheck.ok) {
      log.warn("tenant_sender_not_started", { code: fileCheck.code, note: "tenant messages wait in SQL; no tenant claim is taken" });
      checks.push({ name: "tenant_sender", run: () => fileCheck });
    } else {
      try {
        const platform = ses;
        const api = createTenantSesApi({ settings: platform.settings, secretsDir: config.secretsDir, fs: deps.fs, sdk: deps.tenantSend?.sdk });
        tenantSes = createTenantSesAdapter({ ses: platform.settings, tenant: config.sender.tenantSend, api, log, account: () => platform.adapter.lastAccountStatus() });
        const adapter = tenantSes;
        checks.push({ name: "tenant_sender", run: (): CheckResult => (adapter.pausedReason() ? { ok: false, code: adapter.pausedReason()! } : { ok: true }) });
        log.info("tenant_sender_configured", { enabled: true });
      } catch (error) {
        log.warn("tenant_sender_not_started", { code: (error as { code?: string }).code ?? "TENANT_SENDER_UNAVAILABLE" });
        checks.push({ name: "tenant_sender", run: () => ({ ok: false, code: "TENANT_SENDER_UNAVAILABLE" }) });
      }
    }
  }

  // WP-6: dispatcher + limiter (sender only; never in communications-events).
  let dispatch: SenderDispatch | null = null;
  let dispatchStartError: string | null = null;
  if (config.sender && ses && crmClient) {
    const blocker = dispatchBlocker({
      serviceEnabled: config.serviceEnabled,
      ses: ses.settings,
      workloads: config.sender.dispatchWorkloads,
      databaseReady: pool !== null,
      redisReady: redisUrl !== null,
      signingKeysReady: signingKeys !== null,
    });
    if (blocker) {
      if (config.serviceEnabled) log.warn("dispatch_not_started", { code: blocker, note: "messages wait in SQL; nothing is claimed" });
    } else {
      dispatch = createSenderDispatch({
        pool: pool!,
        redisUrl: redisUrl!,
        connectionName: config.spec.heartbeatName,
        crm: createCrmOperations(crmClient, { includeTenant: () => tenantSes !== null && tenantSes.pausedReason() === null }),
        ses,
        tenantSes,
        region: config.awsRegion,
        workloads: config.sender.dispatchWorkloads,
        queuePrefix: config.sender.queuePrefix,
        limits: config.sender.limits,
        targets: config.sender.latencyTargets,
        log,
        shutdown,
        contractVersion: config.contractVersion,
        ...deps.dispatch,
      });
      const running = dispatch;
      checks.push(...running.checks, {
        name: "dispatch",
        run: (): CheckResult => (running.started() ? { ok: true } : { ok: false, code: dispatchStartError ?? "DISPATCH_STARTING" }),
      });
    }
  }

  // WP-8: the SQS event intake (events role).
  let eventIntake: SqsIntake | null = null;
  const intakeSettings = config.events?.intake ?? null;
  if (config.events?.eventsEnabled && !config.serviceEnabled) {
    log.warn("events_intake_not_started", { code: "COMM_SERVICE_DISABLED", note: "COMM_EVENTS_ENABLED=true needs COMM_SERVICE_ENABLED=true" });
  } else if (config.serviceEnabled && intakeSettings) {
    const inbox = deps.events?.inbox ?? (pool ? createPgInboxWriter(pool) : null);
    if (!inbox) {
      log.warn("events_intake_not_started", { code: "SECRET_UNAVAILABLE", note: "comm_database_url is missing or invalid" });
      checks.push({ name: "events_intake", run: () => ({ ok: false, code: "EVENTS_INTAKE_NOT_STARTED" }) });
    } else {
      const sqs = deps.events?.sqs ?? createSqsPort(createSqsClient({ settings: intakeSettings, commEnv: config.commEnv, secretsDir: config.secretsDir }), intakeSettings.queueUrl);
      const pinnedHost = intakeSettings.pinnedCertHost;
      const certificates = createCertificateCache({ fetcher: deps.events?.fetchCertificate ?? createHttpsCertificateFetcher({ pinnedHost }), pinnedHost });
      const dbHeartbeat = pool ? createDbHeartbeat({ pool, worker: config.spec.heartbeatName, version: `contract-${config.contractVersion}`, log }) : null;
      let lastPoll: PollInfo | null = null;
      const startedAt = Date.now();
      eventIntake = createSqsIntake({
        sqs,
        inbox,
        certificates,
        settings: intakeSettings,
        log,
        onPoll: info => {
          lastPoll = info;
          if (info.ok) void dbHeartbeat?.write();
        },
        track: work => shutdown.track(work),
        // Review fix (22 Dec 2026, finding 1): after a database failure intake stops receiving until this answers.
        probe: pool
          ? async () => {
              try {
                await pool.query("select 1");
                return true;
              } catch {
                return false;
              }
            }
          : undefined,
      });
      checks.push({
        name: "events_intake",
        run: (): CheckResult => {
          const last: PollInfo | null = lastPoll;
          const at = last ? last.at.getTime() : startedAt;
          if (Date.now() - at > EVENTS_INTAKE_STALE_MS) return { ok: false, code: "EVENTS_INTAKE_STALE" };
          if (last && !last.ok) return { ok: false, code: "EVENTS_INTAKE_RECEIVE_FAILED" };
          return { ok: true };
        },
      });
    }
  }

  // P2: the provisioner loop (provisioner role only; the sender and events never build it). Dark
  // unless COMM_SERVICE_ENABLED=true AND COMM_TENANT_PROVISIONING_ENABLED=true.
  let provisioner: ProvisionerLoop | null = null;
  if (config.provisioner) {
    const settings = config.provisioner;
    const awsFileOk = file(config.spec.awsSecret)?.result.ok === true;
    const blocker = !settings.enabled
      ? "COMM_TENANT_PROVISIONING_DISABLED"
      : !config.serviceEnabled
        ? "COMM_SERVICE_DISABLED"
        : !signingKeys || !crmClient
          ? "SIGNING_KEYS_UNAVAILABLE"
          : !awsFileOk
            ? "AWS_CREDENTIALS_UNAVAILABLE"
            : null;
    if (blocker) {
      if (settings.enabled) {
        log.warn("provisioner_not_started", { code: blocker, note: "domain jobs wait in the CRM; nothing is claimed" });
        if (config.serviceEnabled) checks.push({ name: "provisioner", run: () => ({ ok: false, code: "PROVISIONER_NOT_STARTED" }) });
      }
    } else {
      provisioner = createProvisionerRuntime({
        settings,
        secretsDir: config.secretsDir,
        signingKeys: signingKeys!,
        log,
        track: work => shutdown.track(work),
        // The same signed WP-3 client as crm_ping (one base URL, one key source).
        crm: createProvisioningCrmClient(crmClient!),
        api: deps.provisioner?.api,
      });
      const loop = provisioner;
      if (loop) checks.push({ name: "provisioner", run: (): CheckResult => (loop.running ? { ok: true } : { ok: false, code: "PROVISIONER_STOPPED" }) });
    }
  }
  const readiness = createReadiness(checks);

  const server = createHealthServer({
    port: config.port,
    host: deps.host,
    role: config.role,
    isLive: () => heartbeat.isFresh(),
    readiness,
    details: () => ({
      heartbeat: config.spec.heartbeatName,
      serviceEnabled: config.serviceEnabled,
      draining: shutdown.isDraining(),
      contractVersion: config.contractVersion,
      // Review fix (22 Dec 2026, finding 2): workspaces paused on their own (the host check alerts on > 0).
      ...(tenantSes ? { tenantPauses: tenantSes.tenantPauses() } : {}),
    }),
    log,
  });
  const port = await server.listen();

  // 5. Drain order: stop intake (heartbeat; work loops register here later), wait, then close.
  shutdown.onStopIntake("heartbeat", () => heartbeat.stop());
  shutdown.onClose("health-server", () => server.close());
  if (pool) shutdown.onClose("db", () => pool.end());
  if (redis) shutdown.onClose("redis", () => void redis.disconnect());

  if (eventIntake) {
    const intake = eventIntake;
    // stop() returns at once (it aborts the long poll); a batch already received is tracked by
    // shutdown.track, so the events drain (20 s) waits for it. Abandoned work reappears after the
    // queue's visibility timeout.
    shutdown.onStopIntake("sqs-intake", () => intake.stop());
    void intake.start().catch(error => log.error("sqs_intake_failed", { err: error }));
  }

  if (provisioner) {
    const loop = provisioner;
    // stop() ends new cycles and waits for the current one (also tracked, so the 30 s drain applies).
    shutdown.onStopIntake("provisioner", async () => {
      await loop.stop();
    });
    loop.start();
    log.info("provisioner_running", { pollIntervalMs: config.provisioner?.pollIntervalMs, batchSize: config.provisioner?.batchSize });
  }

  if (dispatch) {
    // Not awaited: limiter.start() reads the persisted quota and GetAccount (bounded by the SES
    // adapter's deadline) before the runtime claims anything; readiness reports DISPATCH_STARTING.
    void dispatch.start().then(
      () => log.info("dispatch_running", { workloads: [...(config.sender?.dispatchWorkloads ?? [])] }),
      error => {
        dispatchStartError = "DISPATCH_START_FAILED";
        log.error("dispatch_start_failed", { err: error });
      },
    );
  }

  if (!config.serviceEnabled) {
    log.info("dark_mode", { note: "COMM_SERVICE_ENABLED=false: health and readiness only" });
  } else if (config.events && !eventIntake) {
    log.info("events_intake_disabled", { note: "COMM_EVENTS_ENABLED=false (or not startable): no SQS polling" });
  } else if (config.provisioner && !provisioner && !config.provisioner.enabled) {
    log.info("provisioner_disabled", { note: "COMM_TENANT_PROVISIONING_ENABLED=false: health only, no claim, no AWS client" });
  }
  return Object.freeze({ port, shutdown, readiness, signingKeys, ses, tenantSes, eventIntake, dispatch, provisioner });
}
