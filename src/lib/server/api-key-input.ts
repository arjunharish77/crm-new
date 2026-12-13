import { isIP } from "node:net";

// B15: API-key settings are checked before any write, so a bad value is a clear 400 instead of a
// database error, and nothing is half-saved. Unknown fields are ignored, as before.
export type ApiKeyModulePermissions = Record<string, "full" | Record<string, boolean>>;
export type ApiKeySettingsInput = {
  name?: unknown;
  permissions?: unknown;
  ipAllowlist?: unknown;
  rateLimitPerMinute?: unknown;
  expiresAt?: unknown;
};
export type ApiKeySettings = {
  name?: string;
  permissions?: ApiKeyModulePermissions;
  ipAllowlist?: string[] | null;
  rateLimitPerMinute?: number;
  expiresAt?: string | null;
};

export const API_KEY_NAME_MAX = 200;
export const API_KEY_RATE_LIMIT_MAX = 100_000;
const MAX_MODULES = 50;
const MAX_ACTIONS = 20;
const MAX_IPS = 100;
const SCOPE_NAME = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

export type ApiKeyInputField = "name" | "permissions" | "ipAllowlist" | "rateLimitPerMinute" | "expiresAt";
const invalid = (field: ApiKeyInputField): never => { throw new Error(`API_KEY_INPUT_INVALID:${field}`); };
const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

function parsePermissions(value: unknown): ApiKeyModulePermissions {
  if (!isPlainObject(value)) return invalid("permissions");
  const entries = Object.entries(value);
  if (entries.length > MAX_MODULES) invalid("permissions");
  const result: ApiKeyModulePermissions = {};
  for (const [moduleName, scope] of entries) {
    if (!SCOPE_NAME.test(moduleName)) invalid("permissions");
    if (scope === "full") { result[moduleName] = "full"; continue; }
    if (!isPlainObject(scope)) return invalid("permissions");
    const actions = Object.entries(scope);
    if (actions.length > MAX_ACTIONS) invalid("permissions");
    const checked: Record<string, boolean> = {};
    for (const [action, allowed] of actions) {
      if (!SCOPE_NAME.test(action) || typeof allowed !== "boolean") return invalid("permissions");
      checked[action] = allowed;
    }
    result[moduleName] = checked;
  }
  return result;
}

// Authentication compares the caller's address exactly, so only single IPv4/IPv6 addresses can
// ever match; a CIDR range or host name would silently block every request.
function parseIpAllowlist(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length > MAX_IPS) return invalid("ipAllowlist");
  const ips = new Set<string>();
  for (const entry of value) {
    if (typeof entry !== "string") invalid("ipAllowlist");
    const ip = (entry as string).trim();
    if (!isIP(ip)) invalid("ipAllowlist");
    ips.add(ip);
  }
  return ips.size ? [...ips] : null;
}

function parseRateLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return invalid("rateLimitPerMinute");
  const rounded = Math.round(value);
  if (rounded < 1 || rounded > API_KEY_RATE_LIMIT_MAX) invalid("rateLimitPerMinute");
  return rounded;
}

// A past expiry would create a key that can never be used; revoke is the way to stop a key.
function parseExpiresAt(value: unknown, now: number): string | null {
  if (value === null) return null;
  if (typeof value !== "string" || value.length > 64) return invalid("expiresAt");
  const time = Date.parse(value);
  if (!Number.isFinite(time) || time <= now) invalid("expiresAt");
  return new Date(time).toISOString();
}

/** Validate create (all fields optional except name) or edit (only supplied fields) input. */
export function parseApiKeySettings(input: unknown, mode: "create" | "update", now = Date.now()): ApiKeySettings {
  const body: ApiKeySettingsInput = isPlainObject(input) ? input : {};
  const settings: ApiKeySettings = {};
  if (body.name !== undefined || mode === "create") {
    if (body.name !== undefined && typeof body.name !== "string") invalid("name");
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) throw new Error("API_KEY_NAME_REQUIRED");
    if (name.length > API_KEY_NAME_MAX) invalid("name");
    settings.name = name;
  }
  if (body.permissions !== undefined) settings.permissions = parsePermissions(body.permissions);
  else if (mode === "create") settings.permissions = {};
  if (body.ipAllowlist !== undefined) settings.ipAllowlist = parseIpAllowlist(body.ipAllowlist);
  else if (mode === "create") settings.ipAllowlist = null;
  if (body.rateLimitPerMinute !== undefined) settings.rateLimitPerMinute = parseRateLimit(body.rateLimitPerMinute);
  else if (mode === "create") settings.rateLimitPerMinute = 60;
  if (body.expiresAt !== undefined) settings.expiresAt = parseExpiresAt(body.expiresAt, now);
  else if (mode === "create") settings.expiresAt = null;
  return settings;
}

const FIELD_MESSAGES: Record<ApiKeyInputField, string> = {
  name: `Name must be text of at most ${API_KEY_NAME_MAX} characters`,
  permissions: "Permissions must map module names to \"full\" or to actions set to true or false",
  ipAllowlist: `Allowed IPs must be a list of up to ${MAX_IPS} single IPv4 or IPv6 addresses (ranges are not supported)`,
  rateLimitPerMinute: `Rate limit must be a whole number from 1 to ${API_KEY_RATE_LIMIT_MAX} requests per minute`,
  expiresAt: "Expiry must be a valid date in the future, or empty for no expiry",
};

/** User-facing text for an API_KEY_INPUT_INVALID:<field> error, or null for other errors. */
export function apiKeyInputErrorMessage(error: unknown): string | null {
  if (!(error instanceof Error) || !error.message.startsWith("API_KEY_INPUT_INVALID:")) return null;
  return FIELD_MESSAGES[error.message.split(":")[1] as ApiKeyInputField] ?? "Invalid API key settings";
}
