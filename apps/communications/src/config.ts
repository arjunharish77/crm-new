import { isAbsolute } from "node:path";
import {
  COMM_CONTRACT_VERSION,
  parseClaimableWorkloadList,
  type CommClaimableWorkload,
} from "../../../packages/communication-contracts/src/index";
import { CommConfigError } from "./errors";
import { parseEventIntakeSettings, type EventIntakeSettings } from "./events/settings";
import { loadLatencyTargets, loadLimiterSettings, type LatencyTargets, type LimiterSettings } from "./limits/settings";
import { describeProvisionerSettings, loadProvisionerSettings, type ProvisionerSettings } from "./provisioning/settings";
import { COMM_ROLE_SPECS, isCommRole, type CommRole, type CommRoleSpec } from "./role";
import { describeSesSettings, loadSesSettings, SES_MODES, type SesMode, type SesSettings } from "./ses/settings";
import { describeTenantSendSettings, loadTenantSendSettings, type TenantSendSettings } from "./ses/tenant-settings";

// Non-secret settings come from the environment (deploy/vps/.env.communications, documented in
// deploy/vps/communications.env.example and checked by `npm run env:check`). Secrets never come
// from the environment: they are files under COMM_SECRETS_DIR (secrets.ts). An invalid setting
// stops the process with a CommConfigError naming the setting, never its value.

/**
 * Ambient AWS credential settings. The service refuses to start when any is present (even empty):
 * each role must use only its own credentials file through an explicit provider
 * (aws-credentials.ts), never the SDK's default chain or a shared profile.
 */
export const FORBIDDEN_AWS_ENV = [
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_SHARED_CREDENTIALS_FILE",
] as const;

export const COMM_ENVS = ["development", "test", "production"] as const;
export type CommEnv = (typeof COMM_ENVS)[number];
export const LOG_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];
/** COMM_SES_SEND_MODE values; `off` is the default (WP-7 ses/settings.ts is the single parser). */
export const SES_SEND_MODES = SES_MODES;
export type SesSendMode = SesMode;

/** Hard ceiling for the comm_service pool until group 4 measures the real budget (p1-1 Task P1-1.2). */
export const COMM_DB_POOL_CEILING = 5;
const DEFAULT_SECRETS_DIR = "/run/secrets";
const DEFAULT_AWS_REGION = "ap-south-1";

type Env = Record<string, string | undefined>;

export type BaseConfig = Readonly<{
  role: CommRole;
  spec: CommRoleSpec;
  commEnv: CommEnv;
  secretsDir: string;
  awsRegion: string;
}>;

export type SenderSettings = Readonly<{
  crmInternalBaseUrl: string;
  dispatchWorkloads: readonly CommClaimableWorkload[];
  /**
   * The SES adapter's settings (COMM_SES_*), read by WP-7's loadSesSettings. Mode `off` (default)
   * sends nothing; `live` additionally needs COMM_SES_LIVE_CONFIRM and is still authorised per send
   * by the adapter's guard (fresh GetAccount with production access).
   */
  ses: SesSettings;
  /** WP-6 limiter settings (COMM_AUTH_RESERVED_*, COMM_QUOTA_*, …; every default is PROPOSED). */
  limits: LimiterSettings;
  /** WP-6 latency targets (COMM_TARGET_*, COMM_SES_ACCEPTANCE_ALERT_MS; PROPOSED). */
  latencyTargets: LatencyTargets;
  /** BullMQ queue prefix on the comm Redis (COMM_QUEUE_PREFIX, default `comm`). */
  queuePrefix: string;
  /**
   * P2 WP-F (ses/tenant-settings.ts): COMM_TENANT_SEND_ENABLED, default false. Nothing builds the
   * tenant adapter before WP-J, so this sends nothing yet even when true.
   */
  tenantSend: TenantSendSettings;
}>;

export type EventsSettings = Readonly<{
  /** COMM_EVENTS_ENABLED (default false): no SQS polling unless true. */
  eventsEnabled: boolean;
  /**
   * The SQS intake settings (COMM_SES_EVENTS_TOPIC_ARN, COMM_SES_EVENTS_QUEUE_URL, COMM_SQS_ENDPOINT),
   * read only when eventsEnabled, so a dark deploy needs none of them. Null when disabled.
   */
  intake: EventIntakeSettings | null;
}>;

export type ServiceConfig = BaseConfig &
  Readonly<{
    port: number;
    logLevel: LogLevel;
    /** false (default): health/readiness only; no claims, no SQS polling. */
    serviceEnabled: boolean;
    dbPoolMax: number;
    drainTimeoutMs: number;
    contractVersion: number;
    sender: SenderSettings | null;
    events: EventsSettings | null;
    /**
     * P2 provisioner settings (provisioning/settings.ts). COMM_TENANT_PROVISIONING_ENABLED=false
     * (default) means health only: no claim and no AWS client. Null for the sender and events.
     */
    provisioner: ProvisionerSettings | null;
  }>;

function oneOf<T extends string>(name: string, value: string | undefined, allowed: readonly T[], fallback?: T): T {
  const text = value?.trim() ?? "";
  if (!text) {
    if (fallback !== undefined) return fallback;
    throw new CommConfigError("SETTING_REQUIRED", name);
  }
  if (!(allowed as readonly string[]).includes(text)) throw new CommConfigError("SETTING_INVALID", name);
  return text as T;
}

function bool(name: string, value: string | undefined): boolean {
  const text = value?.trim().toLowerCase() ?? "";
  if (text === "" || text === "false" || text === "0") return false;
  if (text === "true" || text === "1") return true;
  throw new CommConfigError("SETTING_INVALID", name);
}

function int(name: string, value: string | undefined, fallback: number, min: number, max: number): number {
  const text = value?.trim() ?? "";
  if (!text) return fallback;
  if (!/^[0-9]{1,9}$/.test(text)) throw new CommConfigError("SETTING_INVALID", name);
  const parsed = Number(text);
  if (parsed < min || parsed > max) throw new CommConfigError("SETTING_OUT_OF_RANGE", name);
  return parsed;
}

/** Refuses ambient AWS credential settings (the five names in FORBIDDEN_AWS_ENV). */
export function assertNoAmbientAwsEnv(env: Env = process.env): void {
  for (const name of FORBIDDEN_AWS_ENV) {
    if (env[name] !== undefined) throw new CommConfigError("AWS_AMBIENT_CREDENTIALS_FORBIDDEN", name);
  }
}

/** The settings both the service and the credential-check command need. */
export function loadBaseConfig(env: Env = process.env): BaseConfig {
  assertNoAmbientAwsEnv(env);
  const roleText = env.COMM_ROLE?.trim() ?? "";
  if (!roleText) throw new CommConfigError("SETTING_REQUIRED", "COMM_ROLE");
  if (!isCommRole(roleText)) throw new CommConfigError("COMM_ROLE_INVALID", "COMM_ROLE");
  const commEnv = oneOf("COMM_ENV", env.COMM_ENV, COMM_ENVS, "production");
  const secretsDir = env.COMM_SECRETS_DIR?.trim() || DEFAULT_SECRETS_DIR;
  if (!isAbsolute(secretsDir)) throw new CommConfigError("SETTING_INVALID", "COMM_SECRETS_DIR");
  const awsRegion = env.AWS_REGION?.trim() || DEFAULT_AWS_REGION;
  if (!/^[a-z]{2}(-[a-z]+)+-[0-9]$/.test(awsRegion)) throw new CommConfigError("SETTING_INVALID", "AWS_REGION");
  return Object.freeze({ role: roleText, spec: COMM_ROLE_SPECS[roleText], commEnv, secretsDir, awsRegion });
}

function crmBaseUrl(value: string | undefined): string {
  const text = value?.trim() ?? "";
  if (!text) throw new CommConfigError("SETTING_REQUIRED", "CRM_INTERNAL_BASE_URL");
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    throw new CommConfigError("SETTING_INVALID", "CRM_INTERNAL_BASE_URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CommConfigError("SETTING_INVALID", "CRM_INTERNAL_BASE_URL");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

function queuePrefix(value: string | undefined): string {
  const text = value?.trim() ?? "";
  if (!text) return "comm";
  // The same rule as dispatch/queues.ts createWorkloadQueues.
  if (!/^[a-z][a-z0-9_-]{0,30}$/.test(text)) throw new CommConfigError("SETTING_INVALID", "COMM_QUEUE_PREFIX");
  return text;
}

/**
 * Reads and validates every setting for this role, then freezes the result. Role-irrelevant
 * settings are ignored (both containers read the same .env.communications).
 */
export function loadConfig(env: Env = process.env, options: { uid?: number | null } = {}): ServiceConfig {
  const base = loadBaseConfig(env);
  const uid = options.uid === undefined ? (process.getuid?.() ?? null) : options.uid;
  if (base.commEnv === "production" && uid === 0) throw new CommConfigError("COMM_RUNNING_AS_ROOT");

  const port = int("PORT", env.PORT, 8080, 1, 65_535);
  const logLevel = oneOf("LOG_LEVEL", env.LOG_LEVEL, LOG_LEVELS, "info");
  const serviceEnabled = bool("COMM_SERVICE_ENABLED", env.COMM_SERVICE_ENABLED);
  const poolText = env.COMM_DB_POOL_MAX?.trim() ?? "";
  if (/^[0-9]{1,9}$/.test(poolText) && Number(poolText) > COMM_DB_POOL_CEILING) {
    throw new CommConfigError("COMM_DB_POOL_MAX_ABOVE_CEILING", "COMM_DB_POOL_MAX");
  }
  const dbPoolMax = int("COMM_DB_POOL_MAX", env.COMM_DB_POOL_MAX, 3, 1, COMM_DB_POOL_CEILING);
  const drainTimeoutMs = int("COMM_DRAIN_TIMEOUT_MS", env.COMM_DRAIN_TIMEOUT_MS, base.spec.defaultDrainTimeoutMs, 1_000, 55_000);

  let sender: SenderSettings | null = null;
  let events: EventsSettings | null = null;
  let provisioner: ProvisionerSettings | null = null;
  if (base.role === "sender") {
    const workloads = parseClaimableWorkloadList(env.COMM_DISPATCH_WORKLOADS);
    if (!workloads.ok) throw new CommConfigError("SETTING_INVALID", "COMM_DISPATCH_WORKLOADS");
    sender = Object.freeze({
      crmInternalBaseUrl: crmBaseUrl(env.CRM_INTERNAL_BASE_URL),
      dispatchWorkloads: Object.freeze(workloads.workloads),
      ses: loadSesSettings(env, base),
      limits: loadLimiterSettings(env),
      latencyTargets: loadLatencyTargets(env),
      queuePrefix: queuePrefix(env.COMM_QUEUE_PREFIX),
      tenantSend: loadTenantSendSettings(env),
    });
  } else if (base.role === "events") {
    const eventsEnabled = bool("COMM_EVENTS_ENABLED", env.COMM_EVENTS_ENABLED);
    const intake = eventsEnabled
      ? parseEventIntakeSettings({
          topicArn: env.COMM_SES_EVENTS_TOPIC_ARN,
          queueUrl: env.COMM_SES_EVENTS_QUEUE_URL,
          // Local stand-in only; refused in production (SETTING_FORBIDDEN_IN_PRODUCTION).
          endpoint: env.COMM_SQS_ENDPOINT,
          awsRegion: base.awsRegion,
          commEnv: base.commEnv,
        })
      : null;
    events = Object.freeze({ eventsEnabled, intake });
  } else {
    provisioner = loadProvisionerSettings(env, base);
  }

  return Object.freeze({
    ...base,
    port,
    logLevel,
    serviceEnabled,
    dbPoolMax,
    drainTimeoutMs,
    contractVersion: COMM_CONTRACT_VERSION,
    sender,
    events,
    provisioner,
  });
}

/** A summary safe to log: names, flags and counts only (no recipient addresses, no secrets). */
export function describeConfig(config: ServiceConfig) {
  return {
    role: config.role,
    heartbeat: config.spec.heartbeatName,
    commEnv: config.commEnv,
    port: config.port,
    logLevel: config.logLevel,
    serviceEnabled: config.serviceEnabled,
    mountDir: config.secretsDir,
    files: [...config.spec.secrets],
    awsProfile: config.spec.awsProfile,
    awsRegion: config.awsRegion,
    dbPoolMax: config.dbPoolMax,
    drainTimeoutMs: config.drainTimeoutMs,
    contractVersion: config.contractVersion,
    sender: config.sender && {
      crmInternalOrigin: new URL(config.sender.crmInternalBaseUrl).origin,
      dispatchWorkloads: [...config.sender.dispatchWorkloads],
      ses: describeSesSettings(config.sender.ses),
      queuePrefix: config.sender.queuePrefix,
      tenantSend: describeTenantSendSettings(config.sender.tenantSend),
      limits: {
        bucketCapacitySeconds: config.sender.limits.bucketCapacitySeconds,
        authPriorityHoldMs: config.sender.limits.authPriorityHoldMs,
        authReserveMinRate: config.sender.limits.authReserveMinRate,
        alertThresholdsPct: [...config.sender.limits.alertThresholdsPct],
      },
    },
    events: config.events && {
      eventsEnabled: config.events.eventsEnabled,
      intake: config.events.intake && {
        topicArn: config.events.intake.topicArn,
        queueUrl: config.events.intake.queueUrl,
        customEndpoint: config.events.intake.endpoint !== null,
      },
    },
    provisioner: config.provisioner && describeProvisionerSettings(config.provisioner),
  };
}
