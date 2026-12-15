import type { CommEnv } from "../config";
import { CommConfigError } from "../errors";

// WP-7 (p1-3 Task P1-3.1): settings of the SES adapter. Read here by a small local function so the
// coordinator can wire them into config.ts later without changing the adapter. Every value that
// AWS checks (tenant, configuration sets, From addresses, account) comes from configuration and is
// never hardcoded in the adapter. Errors name the setting, never its value.
//
// Production values (LEDGER 2026-12-13, verified AWS facts; set them in .env.communications):
//   COMM_SES_TENANT_NAME=unnatify-platform
//   COMM_SES_CONFIGURATION_SET_AUTH=unnatify-prod-platform-auth
//   COMM_SES_CONFIGURATION_SET_SYSTEM=unnatify-prod-platform-system
//   COMM_SES_CONFIGURATION_SET_TEST=unnatify-prod-platform-test
//   COMM_SES_FROM_AUTH=no-reply@auth.unnatify.com
//   COMM_SES_FROM_SYSTEM=notifications@notify.unnatify.com
//   COMM_SES_EXPECTED_ACCOUNT_ID=433464105528

/**
 * off (default): nothing is sent. simulator: only *@simulator.amazonses.com. allowlist: simulator
 * plus the exact staff addresses in COMM_SES_TEST_RECIPIENTS. live: any recipient, and only when
 * COMM_SES_LIVE_CONFIRM carries the exact confirmation phrase AND the last GetAccount shows
 * production access and sending enabled.
 */
export const SES_MODES = ["off", "simulator", "allowlist", "live"] as const;
export type SesMode = (typeof SES_MODES)[number];

/** The exact value COMM_SES_LIVE_CONFIRM must hold before `live` is accepted. */
export const SES_LIVE_CONFIRMATION = "yes-send-to-real-recipients";
/** Production is pinned to Mumbai (spec §7, P0-35, LEDGER). */
export const SES_PRODUCTION_REGION = "ap-south-1";
export const SIMULATOR_DOMAIN = "simulator.amazonses.com";

export type SesConfigurationSets = Readonly<{ auth: string; system: string; test: string }>;
export type SesFromAddresses = Readonly<{ auth: string; system: string; displayName: string }>;

export type SesSettings = Readonly<{
  commEnv: CommEnv;
  region: string;
  mode: SesMode;
  /** True only when COMM_SES_LIVE_CONFIRM equals SES_LIVE_CONFIRMATION. */
  liveConfirmed: boolean;
  /** Staff test recipients (exact, lowercased). */
  testRecipients: readonly string[];
  /** Null only when mode is off. */
  tenantName: string | null;
  configurationSets: SesConfigurationSets | null;
  from: SesFromAddresses | null;
  replyTo: string | null;
  expectedAccountId: string | null;
  /** Local stand-in endpoint (loopback only); always null in production. */
  endpoint: string | null;
}>;

type Env = Record<string, string | undefined>;

const SES_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const ADDRESS = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[a-z0-9-]{1,63}(\.[a-z0-9-]{1,63})+$/;
const DISPLAY_NAME = /^[A-Za-z0-9 .,'&()_-]{1,64}$/;

/** Lowercases and validates one mailbox address (no display name, no CR/LF, no lists). */
export function normalizeAddress(value: string): string | null {
  if (typeof value !== "string" || /[\r\n\0,;<>\s]/.test(value.trim())) return null;
  const text = value.trim().toLowerCase();
  if (text.length > 254 || !ADDRESS.test(text)) return null;
  return text;
}

export function isSimulatorAddress(address: string): boolean {
  const normalized = normalizeAddress(address);
  return normalized !== null && normalized.slice(normalized.lastIndexOf("@") + 1) === SIMULATOR_DOMAIN;
}

function trim(value: string | undefined): string {
  return value?.trim() ?? "";
}

function required(name: string, value: string, pattern: RegExp): string {
  if (!value) throw new CommConfigError("SETTING_REQUIRED", name);
  if (!pattern.test(value)) throw new CommConfigError("SETTING_INVALID", name);
  return value;
}

function address(name: string, value: string): string {
  if (!value) throw new CommConfigError("SETTING_REQUIRED", name);
  const normalized = normalizeAddress(value);
  if (!normalized) throw new CommConfigError("SETTING_INVALID", name);
  return normalized;
}

function recipientList(value: string): string[] {
  const items = value
    .split(",")
    .map(item => item.trim())
    .filter(Boolean);
  const normalized = items.map(normalizeAddress);
  if (items.length > 50 || normalized.some(item => item === null)) {
    throw new CommConfigError("SETTING_INVALID", "COMM_SES_TEST_RECIPIENTS");
  }
  return [...new Set(normalized as string[])];
}

function endpointSetting(value: string, commEnv: CommEnv): string | null {
  if (!value) return null;
  if (commEnv === "production") throw new CommConfigError("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION", "COMM_SES_ENDPOINT");
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CommConfigError("SETTING_INVALID", "COMM_SES_ENDPOINT");
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  if (!["http:", "https:"].includes(url.protocol) || !loopback || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw new CommConfigError("SETTING_INVALID", "COMM_SES_ENDPOINT");
  }
  return url.origin;
}

/**
 * Validates a settings object (also used by the adapter, so hand-built settings get the same
 * checks). Throws CommConfigError naming the setting.
 */
export function assertSesSettings(settings: SesSettings): void {
  if (!(SES_MODES as readonly string[]).includes(settings.mode)) throw new CommConfigError("SETTING_INVALID", "COMM_SES_SEND_MODE");
  if (settings.commEnv === "production" && settings.region !== SES_PRODUCTION_REGION) {
    throw new CommConfigError("SES_REGION_NOT_ALLOWED", "AWS_REGION");
  }
  if (settings.commEnv === "production" && settings.endpoint !== null) {
    throw new CommConfigError("SES_ENDPOINT_FORBIDDEN_IN_PRODUCTION", "COMM_SES_ENDPOINT");
  }
  if (settings.mode === "live" && !settings.liveConfirmed) throw new CommConfigError("SES_LIVE_NOT_CONFIRMED", "COMM_SES_LIVE_CONFIRM");
  if (settings.mode === "off") return;
  if (!settings.tenantName || !SES_NAME.test(settings.tenantName)) throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_TENANT_NAME");
  const sets = settings.configurationSets;
  if (!sets) throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_CONFIGURATION_SET_AUTH");
  for (const [key, name] of [["auth", "COMM_SES_CONFIGURATION_SET_AUTH"], ["system", "COMM_SES_CONFIGURATION_SET_SYSTEM"], ["test", "COMM_SES_CONFIGURATION_SET_TEST"]] as const) {
    if (!SES_NAME.test(sets[key])) throw new CommConfigError("SETTING_INVALID", name);
  }
  if (new Set([sets.auth, sets.system, sets.test]).size !== 3) throw new CommConfigError("SES_CONFIGURATION_SETS_NOT_DISTINCT", "COMM_SES_CONFIGURATION_SET_TEST");
  const from = settings.from;
  if (!from) throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_FROM_AUTH");
  if (normalizeAddress(from.auth) !== from.auth) throw new CommConfigError("SETTING_INVALID", "COMM_SES_FROM_AUTH");
  if (normalizeAddress(from.system) !== from.system) throw new CommConfigError("SETTING_INVALID", "COMM_SES_FROM_SYSTEM");
  if (!DISPLAY_NAME.test(from.displayName)) throw new CommConfigError("SETTING_INVALID", "COMM_SES_FROM_NAME");
  if (settings.replyTo !== null && normalizeAddress(settings.replyTo) !== settings.replyTo) throw new CommConfigError("SETTING_INVALID", "COMM_SES_REPLY_TO");
  if (!settings.expectedAccountId || !/^[0-9]{12}$/.test(settings.expectedAccountId)) {
    throw new CommConfigError("SETTING_REQUIRED", "COMM_SES_EXPECTED_ACCOUNT_ID");
  }
}

/**
 * Reads the SES settings. `base` supplies what config.ts already validated (COMM_ENV, AWS_REGION).
 * With COMM_SES_SEND_MODE=off (the default) the identity settings may be absent.
 */
export function loadSesSettings(env: Env, base: { commEnv: CommEnv; awsRegion: string }): SesSettings {
  const modeText = trim(env.COMM_SES_SEND_MODE) || "off";
  if (!(SES_MODES as readonly string[]).includes(modeText)) throw new CommConfigError("SETTING_INVALID", "COMM_SES_SEND_MODE");
  const mode = modeText as SesMode;
  const confirmText = trim(env.COMM_SES_LIVE_CONFIRM);
  const liveConfirmed = confirmText === SES_LIVE_CONFIRMATION;
  if (confirmText && !liveConfirmed) throw new CommConfigError("SETTING_INVALID", "COMM_SES_LIVE_CONFIRM");
  const endpoint = endpointSetting(trim(env.COMM_SES_ENDPOINT), base.commEnv);
  const testRecipients = Object.freeze(recipientList(trim(env.COMM_SES_TEST_RECIPIENTS)));

  const enabled = mode !== "off";
  const optional = <T>(read: () => T): T | null => (enabled ? read() : null);
  const tenantName = optional(() => required("COMM_SES_TENANT_NAME", trim(env.COMM_SES_TENANT_NAME), SES_NAME));
  const configurationSets = optional(() =>
    Object.freeze({
      auth: required("COMM_SES_CONFIGURATION_SET_AUTH", trim(env.COMM_SES_CONFIGURATION_SET_AUTH), SES_NAME),
      system: required("COMM_SES_CONFIGURATION_SET_SYSTEM", trim(env.COMM_SES_CONFIGURATION_SET_SYSTEM), SES_NAME),
      test: required("COMM_SES_CONFIGURATION_SET_TEST", trim(env.COMM_SES_CONFIGURATION_SET_TEST), SES_NAME),
    }),
  );
  const from = optional(() =>
    Object.freeze({
      auth: address("COMM_SES_FROM_AUTH", trim(env.COMM_SES_FROM_AUTH)),
      system: address("COMM_SES_FROM_SYSTEM", trim(env.COMM_SES_FROM_SYSTEM)),
      displayName: trim(env.COMM_SES_FROM_NAME) || "Unnatify",
    }),
  );
  const replyToText = trim(env.COMM_SES_REPLY_TO);
  const replyTo = replyToText ? address("COMM_SES_REPLY_TO", replyToText) : null;
  const expectedAccountId = optional(() => required("COMM_SES_EXPECTED_ACCOUNT_ID", trim(env.COMM_SES_EXPECTED_ACCOUNT_ID), /^[0-9]{12}$/));

  const settings: SesSettings = Object.freeze({
    commEnv: base.commEnv,
    region: base.awsRegion,
    mode,
    liveConfirmed,
    testRecipients,
    tenantName,
    configurationSets,
    from,
    replyTo,
    expectedAccountId,
    endpoint,
  });
  assertSesSettings(settings);
  return settings;
}

/** A summary safe to log: names, flags and counts only (no recipient addresses). */
export function describeSesSettings(settings: SesSettings) {
  return {
    mode: settings.mode,
    liveConfirmed: settings.liveConfirmed,
    region: settings.region,
    tenantName: settings.tenantName,
    configurationSets: settings.configurationSets,
    testRecipientCount: settings.testRecipients.length,
    customEndpoint: settings.endpoint !== null,
    accountConfigured: settings.expectedAccountId !== null,
  };
}
