import type { CommEnv } from "../config";
import { CommConfigError } from "../errors";
import { EVENTS_TOPIC_ARN } from "../../../../packages/communication-contracts/src/configuration-sets";
import { PROVISIONING_REGION } from "../../../../packages/communication-contracts/src/provisioning";

// Communications P2 domain-setup slice: settings of the provisioner role (owner decision Q2: a third
// container `communications-provisioner`, same image, COMM_ROLE=provisioner). Read by this local
// function so the coordinator can wire it into config.ts without changing the provisioner. Errors
// name the setting, never its value. Documented in deploy/vps/communications.env.example.
//
//   COMM_TENANT_PROVISIONING_ENABLED  false (default): health only, no claim, no AWS call (P2_PLAN §9)
//   COMM_SES_EXPECTED_ACCOUNT_ID      the 12-digit account every returned ARN must belong to (required when enabled)
//   CRM_INTERNAL_BASE_URL             where the signed claim/report operations live (required when enabled)
//   COMM_PROVISION_BATCH_SIZE         jobs per claim, 1-10 (default 5)
//   COMM_PROVISION_POLL_INTERVAL_MS   pause between cycles, 5 000-600 000 (default 30 000)
//   COMM_PROVISION_CALLS_PER_SECOND   SES management-call budget, 1-5 (default 1; p2-1 §7.2)
//   COMM_SES_PROVISION_ENDPOINT       loopback stand-in for local tests only; refused when COMM_ENV=production
//   COMM_TENANT_CONFIGURATION_SETS_ENABLED  P2 WP-F. false (default): the workspaces' configuration sets are
//                                     neither read nor created (no configuration-set call at all). true needs
//                                     approval A1 (topic policy) and the provisioner policy's
//                                     TenantConfigSets statement applied by the owner first.
//   COMM_SES_EVENTS_TOPIC_ARN         the SNS topic the sets publish to (the same value the events role
//                                     uses); required when configuration sets are on; ap-south-1 and
//                                     COMM_SES_EXPECTED_ACCOUNT_ID only.

export type ProvisionerSettings = Readonly<{
  commEnv: CommEnv;
  enabled: boolean;
  region: typeof PROVISIONING_REGION;
  expectedAccountId: string | null;
  crmInternalBaseUrl: string | null;
  batchSize: number;
  pollIntervalMs: number;
  callsPerSecond: number;
  endpoint: string | null;
  /** WP-F: read/create the workspaces' configuration sets. */
  configurationSetsEnabled: boolean;
  /** WP-F: the SNS topic of their event destination; non-null exactly when configurationSetsEnabled. */
  eventsTopicArn: string | null;
}>;

type Env = Record<string, string | undefined>;

function text(env: Env, name: string) {
  return env[name]?.trim() ?? "";
}

function bool(name: string, value: string): boolean {
  const lowered = value.toLowerCase();
  if (lowered === "" || lowered === "false" || lowered === "0") return false;
  if (lowered === "true" || lowered === "1") return true;
  throw new CommConfigError("SETTING_INVALID", name);
}

function int(name: string, value: string, fallback: number, min: number, max: number) {
  if (!value) return fallback;
  if (!/^[0-9]{1,9}$/.test(value)) throw new CommConfigError("SETTING_INVALID", name);
  const parsed = Number(value);
  if (parsed < min || parsed > max) throw new CommConfigError("SETTING_OUT_OF_RANGE", name);
  return parsed;
}

function baseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CommConfigError("SETTING_INVALID", "CRM_INTERNAL_BASE_URL");
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new CommConfigError("SETTING_INVALID", "CRM_INTERNAL_BASE_URL");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/** A loopback stand-in endpoint for tests; never in production. */
export function provisionEndpoint(value: string, commEnv: CommEnv): string | null {
  if (!value) return null;
  if (commEnv === "production") throw new CommConfigError("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION", "COMM_SES_PROVISION_ENDPOINT");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CommConfigError("SETTING_INVALID", "COMM_SES_PROVISION_ENDPOINT");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!["http:", "https:"].includes(url.protocol) || !loopback || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new CommConfigError("SETTING_INVALID", "COMM_SES_PROVISION_ENDPOINT");
  }
  return url.origin;
}

export function loadProvisionerSettings(env: Env, base: { commEnv: CommEnv; awsRegion: string }): ProvisionerSettings {
  // The provisioner works in Mumbai only, in every environment (owner decision Q3).
  if (base.awsRegion !== PROVISIONING_REGION) throw new CommConfigError("PROVISION_REGION_NOT_ALLOWED", "AWS_REGION");
  const enabled = bool("COMM_TENANT_PROVISIONING_ENABLED", text(env, "COMM_TENANT_PROVISIONING_ENABLED"));
  const accountText = text(env, "COMM_SES_EXPECTED_ACCOUNT_ID");
  if (accountText && !/^[0-9]{12}$/.test(accountText)) throw new CommConfigError("SETTING_INVALID", "COMM_SES_EXPECTED_ACCOUNT_ID");
  if (enabled && !accountText) throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_EXPECTED_ACCOUNT_ID");
  const crmText = text(env, "CRM_INTERNAL_BASE_URL");
  if (enabled && !crmText) throw new CommConfigError("SETTING_REQUIRED", "CRM_INTERNAL_BASE_URL");
  // WP-F: dark by default. The topic is read only when configuration sets are on.
  const configurationSetsEnabled = bool("COMM_TENANT_CONFIGURATION_SETS_ENABLED", env.COMM_TENANT_CONFIGURATION_SETS_ENABLED?.trim() ?? "");
  let eventsTopicArn: string | null = null;
  if (configurationSetsEnabled) {
    const topic = env.COMM_SES_EVENTS_TOPIC_ARN?.trim() ?? "";
    if (!topic) throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_EVENTS_TOPIC_ARN");
    const match = EVENTS_TOPIC_ARN.exec(topic);
    if (!match) throw new CommConfigError("SETTING_INVALID", "COMM_SES_EVENTS_TOPIC_ARN");
    if (!accountText) throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_EXPECTED_ACCOUNT_ID");
    if (match[1] !== accountText) throw new CommConfigError("SETTING_ACCOUNT_MISMATCH", "COMM_SES_EVENTS_TOPIC_ARN");
    eventsTopicArn = topic;
  }
  return Object.freeze({
    commEnv: base.commEnv,
    enabled,
    region: PROVISIONING_REGION,
    expectedAccountId: accountText || null,
    crmInternalBaseUrl: crmText ? baseUrl(crmText) : null,
    batchSize: int("COMM_PROVISION_BATCH_SIZE", text(env, "COMM_PROVISION_BATCH_SIZE"), 5, 1, 10),
    pollIntervalMs: int("COMM_PROVISION_POLL_INTERVAL_MS", text(env, "COMM_PROVISION_POLL_INTERVAL_MS"), 30_000, 5_000, 600_000),
    callsPerSecond: int("COMM_PROVISION_CALLS_PER_SECOND", text(env, "COMM_PROVISION_CALLS_PER_SECOND"), 1, 1, 5),
    endpoint: provisionEndpoint(text(env, "COMM_SES_PROVISION_ENDPOINT"), base.commEnv),
    configurationSetsEnabled,
    eventsTopicArn,
  });
}

export function describeProvisionerSettings(settings: ProvisionerSettings) {
  return {
    enabled: settings.enabled,
    region: settings.region,
    accountConfigured: settings.expectedAccountId !== null,
    crmInternalOrigin: settings.crmInternalBaseUrl ? new URL(settings.crmInternalBaseUrl).origin : null,
    batchSize: settings.batchSize,
    pollIntervalMs: settings.pollIntervalMs,
    callsPerSecond: settings.callsPerSecond,
    customEndpoint: settings.endpoint !== null,
    configurationSetsEnabled: settings.configurationSetsEnabled,
  };
}
