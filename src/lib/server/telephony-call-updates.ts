import { randomUUID, timingSafeEqual } from "crypto";
import { asUuidOrNull } from "@/lib/server/uuid";
import { queryOne, queryOneAsSystem } from "@/lib/db/query";
import { runInWorkspace, runWithTenantContext } from "@/lib/db/tenant-context";
import { phoneKey } from "@/lib/phone";
import type { CountryCode } from "@/lib/phone-formats";
import {
  CRM_CALL_STATUSES, mapProviderStatus, normalizeCallUpdateFieldMap, normalizeStatusMappings, telephonyProviderKind,
  type CallUpdateFieldMap, type CrmCallStatus, type StatusMapping,
} from "@/lib/telephony-config";
import { getTenantTimeZone, zonedWallClockToUTC } from "@/lib/server/date-format";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { openCallUpdateToken } from "@/lib/server/telephony-call-update-token";
import { agentKeyFromPayload, leadOwnerForInboundCall, userIdForAgentKey } from "@/lib/server/telephony-agents";
import { findSingleLeadByPhone } from "@/lib/server/telephony-lead-match";
import { recordTelephonyCallEvent } from "@/lib/server/telephony-webhook";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isPlainObject = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

// ---- Parsing ---------------------------------------------------------------------------------
const FORM_BODY = /^[^=&\s{[]+=[^&]*(&[^=&\s]+=[^&]*)*$/;

// Diallers send JSON, a form, or only a query string. Query fields sit under body fields.
export function parseCallUpdateRequest(input: { method: string; contentType: string; rawBody: string; query: URLSearchParams }): Record<string, unknown> | null {
  const fromQuery = Object.fromEntries(input.query);
  if (input.method.toUpperCase() === "GET" || !input.rawBody.trim()) return fromQuery;
  const raw = input.rawBody.trim();
  const isForm = input.contentType.toLowerCase().includes("x-www-form-urlencoded") || (!/^[{[]/.test(raw) && FORM_BODY.test(raw));
  if (isForm) return { ...fromQuery, ...Object.fromEntries(new URLSearchParams(raw)) };
  try {
    const body = JSON.parse(raw);
    return isPlainObject(body) ? { ...fromQuery, ...body } : null;
  } catch {
    return null;
  }
}

const looseKey = (value: string) => value.toLowerCase().replace(/[_-]/g, "");

// A dotted path into the payload; each step is an exact key, else the first key that matches
// ignoring case, "_" and "-".
export function readPayloadField(payload: Record<string, unknown>, path: string): unknown {
  let current: unknown = payload;
  for (const step of String(path ?? "").split(".").map((part) => part.trim()).filter(Boolean)) {
    if (!isPlainObject(current)) return undefined;
    if (Object.prototype.hasOwnProperty.call(current, step)) { current = current[step]; continue; }
    const wanted = looseKey(step);
    const found = Object.keys(current).find((candidate) => looseKey(candidate) === wanted);
    if (found === undefined) return undefined;
    current = current[found];
  }
  return current;
}

// ---- Normalising -----------------------------------------------------------------------------
export type NormalizedCallUpdate = {
  crmCallId: string | null; providerCallId: string | null; direction: "INBOUND" | "OUTBOUND" | null;
  fromNumber: string | null; toNumber: string | null; status: CrmCallStatus | null; rawStatus: string | null;
  duration: number | null; ringSeconds: number | null; recordingUrl: string | null; agentKey: string | null; startedAt: string | null; endedAt: string | null;
  // Digits kept when a number could not be read as a phone number (the field above is then null).
  rawFromNumber?: string; rawToNumber?: string;
};

const scalar = (value: unknown): string | null => {
  if (typeof value === "string") return value.trim() || null;
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  return null;
};

function parseDirection(value: unknown): "INBOUND" | "OUTBOUND" | null {
  const word = (scalar(value) ?? "").toLowerCase();
  if (["in", "inbound", "incoming", "ib", "1"].includes(word)) return "INBOUND";
  if (["out", "outbound", "outgoing", "ob", "click2call", "c2c", "2"].includes(word)) return "OUTBOUND";
  return null;
}

export function parseDuration(value: unknown): number | null {
  const text = scalar(value);
  if (!text) return null;
  if (/^\d+(\.\d+)?$/.test(text)) return Math.round(Number(text));
  const clock = /^(?:(\d+):)?(\d{1,2}):(\d{2})$/.exec(text);
  if (clock) return Number(clock[1] ?? 0) * 3600 + Number(clock[2]) * 60 + Number(clock[3]);
  return null;
}

// A field named like ring time may hold a clock time or something else: more than a day of ringing isn't one.
export function parseRingTime(value: unknown): number | null {
  const seconds = parseDuration(value);
  return seconds !== null && seconds <= 86_400 ? seconds : null;
}

function parseTime(value: unknown, timeZone: string): string | null {
  const text = scalar(value);
  if (!text) return null;
  const valid = (date: Date) => (Number.isNaN(date.getTime()) ? null : date.toISOString());
  if (/^\d{10}$/.test(text)) return valid(new Date(Number(text) * 1000));
  if (/^\d{13}$/.test(text)) return valid(new Date(Number(text)));
  if (/^\d{4}-\d{2}-\d{2}T.*(Z|[+-]\d{2}:?\d{2})$/i.test(text)) return valid(new Date(text));
  const wall = (year: number, month: number, day: number, hour: number, minute: number, second: number) =>
    month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59
      ? null
      : valid(new Date(zonedWallClockToUTC(year, month, day, hour, minute, timeZone).getTime() + second * 1000));
  const ymd = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (ymd) return wall(+ymd[1], +ymd[2], +ymd[3], +ymd[4], +ymd[5], Number(ymd[6] ?? 0));
  const dmy = /^(\d{2})-(\d{2})-(\d{4})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(text);
  if (dmy) return wall(+dmy[3], +dmy[2], +dmy[1], +dmy[4], +dmy[5], Number(dmy[6] ?? 0));
  return null;
}

function parseNumber(value: unknown, country: CountryCode): { e164: string | null; raw?: string } {
  const text = scalar(value);
  if (!text) return { e164: null };
  const e164 = phoneKey(text, country);
  if (e164) return { e164 };
  return { e164: null, raw: text.replace(/\D/g, "") || undefined };
}

export function normalizeCallUpdate(
  payload: Record<string, unknown>,
  options: { fieldMap: CallUpdateFieldMap; statusMappings: StatusMapping[]; country: CountryCode; timeZone: string },
): NormalizedCallUpdate {
  const read = (field: keyof CallUpdateFieldMap) => readPayloadField(payload, options.fieldMap[field]);
  const crmCallId = scalar(read("crmCallId"));
  const from = parseNumber(read("from"), options.country);
  const to = parseNumber(read("to"), options.country);
  const rawStatus = scalar(read("status"));
  const recordingUrl = scalar(read("recordingUrl"));
  const update: NormalizedCallUpdate = {
    crmCallId: crmCallId && UUID_PATTERN.test(crmCallId) ? crmCallId : null,
    providerCallId: scalar(read("providerCallId"))?.slice(0, 200) ?? null,
    direction: parseDirection(read("direction")),
    fromNumber: from.e164,
    toNumber: to.e164,
    status: rawStatus ? mapProviderStatus(rawStatus, options.statusMappings) : null,
    rawStatus,
    duration: parseDuration(read("duration")),
    ringSeconds: parseRingTime(read("ringTime")),
    recordingUrl: recordingUrl && recordingUrl.length <= 2000 && /^https?:\/\//i.test(recordingUrl) && URL.canParse(recordingUrl) ? recordingUrl : null,
    // The configured field, else the names diallers use (MCUBE: emp_phone); junk values are no agent.
    agentKey: agentKeyFromPayload((field) => readPayloadField(payload, field), options.fieldMap.agentId),
    startedAt: parseTime(read("startedAt"), options.timeZone),
    endedAt: parseTime(read("endedAt"), options.timeZone),
  };
  if (from.raw) update.rawFromNumber = from.raw;
  if (to.raw) update.rawToNumber = to.raw;
  return update;
}

// ---- Correlating and recording ---------------------------------------------------------------
export type CallUpdateResult = {
  callLogId: string; matchedBy: "crm-call-id" | "provider-call-id" | "provider-and-call-id" | "new"; status: string;
  leadId: string | null; agentUserId: string | null; unmappedStatus: string | null; deduped: boolean;
};

type CallRow = {
  id: string; provider: string; callId: string; status: string;
  agentId: string | null; agentSource: string | null; direction: string | null; leadId: string | null; fromNumber: string | null;
};
const ROW_COLUMNS = `id, provider, "callId", status, "agentId"::text as "agentId", metadata->>'agentSource' as "agentSource", direction, "leadId"::text as "leadId", "fromNumber"`;

export type CallAttribution = { userId: string | null; source: "dialler" | "lead-owner" | null };

// Who a call update is attributed to (22 Dec 2026 review: UNext / MCUBE):
// 1. the agent the dialler names (userIdForAgentKey: any number format, never guessed) — always wins;
// 2. else, for an inbound call, the caller's lead owner (owner decision 22 Dec: the person the CRM's
//    routing told the dialler to ring) — but never over an agent the dialler already named for this call;
// 3. else nobody (never the workspace's oldest user, the old placeholder).
export async function attributeCallUpdate(
  tenantId: string,
  config: Record<string, unknown>,
  input: { agentKey: string | null; row: CallRow | null; direction: string | null; fromNumber: string | null; leadId: string | null; country?: CountryCode },
): Promise<CallAttribution> {
  if (input.agentKey) {
    const named = await userIdForAgentKey(tenantId, config, input.agentKey, input.country);
    if (named) return { userId: named, source: "dialler" };
  }
  const direction = input.direction ?? input.row?.direction ?? null;
  if (direction !== "INBOUND") return { userId: null, source: null };
  // A known agent stays: only an empty agent, or an earlier lead-owner guess, may be (re)filled.
  if (input.row?.agentId && input.row.agentSource !== "lead-owner") return { userId: null, source: null };
  const owner = await leadOwnerForInboundCall(tenantId, { fromNumber: input.fromNumber ?? input.row?.fromNumber ?? null, leadId: input.leadId ?? input.row?.leadId ?? null });
  return owner ? { userId: owner, source: "lead-owner" } : { userId: null, source: null };
}

// Finds the call an update belongs to without changing anything: the echoed CRM call id, else
// the provider call id, else the older (provider, call id) pair. Shared by the real ingest and
// the Test-tab simulator so they can't disagree.
export async function findCallRowForUpdate(
  tenantId: string,
  update: NormalizedCallUpdate,
  options: { provider?: string; legacyCallId?: string | null },
): Promise<{ row: CallRow | null; matchedBy: CallUpdateResult["matchedBy"] }> {
  let row: CallRow | null = null;
  let matchedBy: CallUpdateResult["matchedBy"] = "new";
  if (update.crmCallId) {
    row = await queryOne<CallRow>(
      `select ${ROW_COLUMNS} from "TelephonyCallLog" where id = $1 and "tenantId" = $2 and provider <> 'plivo'`,
      [update.crmCallId, tenantId],
    );
    if (row) matchedBy = "crm-call-id";
  }
  if (!row && update.providerCallId) {
    row = await queryOne<CallRow>(
      `select ${ROW_COLUMNS} from "TelephonyCallLog" where "tenantId" = $1 and "providerCallId" = $2 and provider <> 'plivo' order by "createdAt" desc limit 1`,
      [tenantId, update.providerCallId],
    );
    if (row) matchedBy = "provider-call-id";
  }
  if (!row && options.legacyCallId) {
    row = await queryOne<CallRow>(
      `select ${ROW_COLUMNS} from "TelephonyCallLog" where "tenantId" = $1 and provider = $2 and "callId" = $3 and provider <> 'plivo' limit 1`,
      [tenantId, options.provider ?? "custom", options.legacyCallId],
    );
    if (row) matchedBy = "provider-and-call-id";
  }
  return { row, matchedBy };
}

export async function ingestCallUpdate(
  tenantId: string,
  update: NormalizedCallUpdate,
  options: {
    config: Record<string, unknown>; provider?: string; leadId?: string | null; opportunityId?: string | null;
    legacyCallId?: string | null; source: "call-update-url" | "signed-webhook" | "simulator"; metadata?: Record<string, unknown>;
  },
): Promise<CallUpdateResult> {
  const { row, matchedBy } = await findCallRowForUpdate(tenantId, update, options);

  const direction = update.direction ?? (row || update.crmCallId ? null : "INBOUND");

  let leadId = options.leadId ?? null;
  if (!row && !leadId && direction === "INBOUND" && update.fromNumber) {
    leadId = (await findSingleLeadByPhone(tenantId, update.fromNumber))?.id ?? null;
  }
  const attribution = await attributeCallUpdate(tenantId, options.config, { agentKey: update.agentKey, row, direction, fromNumber: update.fromNumber, leadId });
  const agentUserId = attribution.userId;

  const unmappedStatus = update.status ? null : update.rawStatus;
  const status = update.status ?? (row ? row.status : update.endedAt || update.duration ? "completed" : "ringing");
  const provider = row ? row.provider : options.provider ?? "custom";
  const callId = row ? row.callId : update.providerCallId ?? randomUUID();
  const now = new Date().toISOString();

  const recorded = await recordTelephonyCallEvent(tenantId, {
    provider,
    callId,
    providerCallId: update.providerCallId ?? undefined,
    direction: direction ?? undefined,
    fromNumber: update.fromNumber ?? undefined,
    toNumber: update.toNumber ?? undefined,
    status,
    duration: update.duration ?? undefined,
    ringSeconds: update.ringSeconds ?? undefined,
    recordingUrl: update.recordingUrl ?? undefined,
    agentId: agentUserId ?? undefined,
    leadId: leadId ?? undefined,
    opportunityId: options.opportunityId ?? undefined,
    startedAt: update.startedAt ?? undefined,
    endedAt: update.endedAt ?? undefined,
    metadata: {
      ...(options.metadata ?? {}),
      source: options.source,
      lastUpdateAt: now,
      rawStatus: update.rawStatus,
      unmappedStatus,
      ...(update.agentKey ? { agentKey: update.agentKey } : {}),
      // Who the call is attributed to and why (dialler | lead-owner); kept from earlier updates when unset.
      ...(agentUserId ? { agentSource: attribution.source } : {}),
      // routedUserId is the popup's "the dialler named this agent" hint; a lead-owner guess leaves the
      // popup to its own lead-owner rule (same person, labelled as such).
      ...(attribution.source === "dialler" ? { routedUserId: agentUserId } : {}),
      ...(update.rawFromNumber ? { rawFrom: update.rawFromNumber } : {}),
      ...(update.rawToNumber ? { rawTo: update.rawToNumber } : {}),
    },
  }, agentUserId ? { id: agentUserId, tenantId } : undefined);

  return {
    callLogId: String(recorded.id),
    matchedBy,
    status: String(recorded.status ?? status),
    leadId: recorded.leadId ?? leadId ?? null,
    agentUserId,
    unmappedStatus,
    deduped: !!recorded.deduped,
  };
}

// The signature proves who sent the body, not that its ids are real: a lead or opportunity id that
// is not one of this workspace's records is left off the call. (It used to be stored on the call
// row, and the call's activity then failed, so the dialler got an error after the row was written.)
async function recordIdInWorkspace(table: "Lead" | "Opportunity", tenantId: string, value: unknown): Promise<string | null> {
  const id = typeof value === "string" || typeof value === "number" ? String(value).trim() : "";
  if (!id) return null;
  // Named by workspace in the statement itself: this endpoint has a signature, not a signed-in person.
  const row = await queryOneAsSystem<{ id: string }>(`select id::text as id from "${table}" where "tenantId" = $1 and id::text = $2 limit 1`, [tenantId, id]);
  return row?.id ?? null;
}

// The HMAC-signed endpoint: the body uses the CRM's own field names.
export async function ingestSignedCallUpdate(tenantId: string, body: Record<string, unknown>): Promise<CallUpdateResult> {
  const setting = await queryOne<{ config: Record<string, unknown> | null }>(
    `select config from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`,
    [tenantId],
  );
  const config = setting?.config ?? {};
  const [country, timeZone] = await Promise.all([getTenantPhoneCountry(tenantId), getTenantTimeZone(tenantId)]);
  const rawStatus = scalar(body.status);
  const normalized = normalizeCallUpdate(
    { ...body, crmCallId: body.crmCallId, providerCallId: body.callId, from: body.fromNumber, to: body.toNumber, agentId: body.agentId },
    { fieldMap: normalizeCallUpdateFieldMap({}), statusMappings: normalizeStatusMappings(config.callStatusMappings), country, timeZone },
  );
  // A status already in the CRM's own vocabulary (this endpoint's contract) is kept as sent.
  const crmStatus = rawStatus && (CRM_CALL_STATUSES as readonly string[]).includes(rawStatus) ? (rawStatus as CrmCallStatus) : null;
  const update = { ...normalized, status: crmStatus ?? normalized.status };
  const [leadId, opportunityId] = await Promise.all([recordIdInWorkspace("Lead", tenantId, body.leadId), recordIdInWorkspace("Opportunity", tenantId, body.opportunityId)]);
  return ingestCallUpdate(tenantId, update, {
    config,
    provider: String(body.provider || "custom"),
    leadId,
    opportunityId,
    legacyCallId: body.callId ? String(body.callId) : null,
    source: "signed-webhook",
    metadata: isPlainObject(body.metadata) ? body.metadata : undefined,
  });
}

// ---- The secret call-update URL ----------------------------------------------------------------
export type ReceiveCallUpdateResult =
  | { ok: true; callLogId: string; matchedBy: CallUpdateResult["matchedBy"] }
  | { ok: false; reason: SecretUrlRefusal | "BAD_BODY" };

function tokensMatch(expected: string, supplied: string) {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(supplied, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

export type SecretUrlSetting = { id: string; tenantId: string; isActive: boolean; webhookToken: string | null; config: Record<string, unknown> };
export type SecretUrlRefusal = "NOT_FOUND" | "INVALID_TOKEN" | "INACTIVE" | "WRONG_PROVIDER" | "MODULE_OFF" | "RATE_LIMITED";

// The checks every secret telephony URL shares (call updates, inbound routing lookup): the setting
// id names the workspace, the token in the path is the credential, and the custom connector must be
// on with the Telephony module enabled. Each URL kind has its own rate-limit bucket.
export async function authorizeSecretTelephonyUrl(settingId: string, token: string, rateKey: string): Promise<{ ok: true; setting: SecretUrlSetting } | { ok: false; reason: SecretUrlRefusal }> {
  // Pre-tenant lookup: the setting id is what tells us the workspace. TR-M8: a malformed id is the
  // same uniform "not found" as an unknown one (it used to reach the uuid column and return 500).
  if (!asUuidOrNull(settingId)) return { ok: false, reason: "NOT_FOUND" };
  const setting = await queryOneAsSystem<SecretUrlSetting>(
    `select id, "tenantId", "isActive", "webhookToken", config from "IntegrationSetting" where id = $1 and type = 'TELEPHONY' limit 1`,
    [String(settingId ?? "").slice(0, 64)],
  );
  if (!setting) return { ok: false, reason: "NOT_FOUND" };
  // G5 review fix 7: the stored token is sealed (or legacy plain text until the rewrap); it is opened
  // for this workspace and compared in constant time. The lookup is by setting id, never by token.
  const expected = openCallUpdateToken(setting.webhookToken, setting.tenantId, setting.id);
  if (!expected || !tokensMatch(expected, String(token ?? ""))) return { ok: false, reason: "INVALID_TOKEN" };
  if (!setting.isActive) return { ok: false, reason: "INACTIVE" };
  if (telephonyProviderKind(setting.config?.provider) !== "custom") return { ok: false, reason: "WRONG_PROVIDER" };
  if (!(await runInWorkspace(setting.tenantId, () => isModuleEnabledForTenant(setting.tenantId, "TELEPHONY")))) return { ok: false, reason: "MODULE_OFF" };
  const limit = await checkRateLimit({ key: `${rateKey}:${setting.id}`, limit: 600, windowSeconds: 60 });
  if (!limit.allowed) return { ok: false, reason: "RATE_LIMITED" };
  return { ok: true, setting };
}

export async function receiveCallUpdateForSetting(input: { settingId: string; token: string; method: string; contentType: string; rawBody: string; query: URLSearchParams }): Promise<ReceiveCallUpdateResult> {
  const authorized = await authorizeSecretTelephonyUrl(input.settingId, input.token, "telephony-call-update");
  if (!authorized.ok) return authorized;
  const { setting } = authorized;
  const payload = parseCallUpdateRequest(input);
  if (!payload) return { ok: false, reason: "BAD_BODY" };
  return runWithTenantContext({ tenantId: setting.tenantId, userId: null, roleId: null }, async () => {
    const config = setting.config ?? {};
    const update = normalizeCallUpdate(payload, {
      fieldMap: normalizeCallUpdateFieldMap(config.callUpdateFieldMap),
      statusMappings: normalizeStatusMappings(config.callStatusMappings),
      country: await getTenantPhoneCountry(setting.tenantId),
      timeZone: await getTenantTimeZone(setting.tenantId),
    });
    const result = await ingestCallUpdate(setting.tenantId, update, { config, source: "call-update-url" });
    return { ok: true as const, callLogId: result.callLogId, matchedBy: result.matchedBy };
  });
}

// ---- Dry run -----------------------------------------------------------------------------------
export type CallUpdateSimulation = {
  normalized: NormalizedCallUpdate;
  unmappedStatus: string | null;
  // What recording this update would do. Nothing is written, so these are predictions.
  wouldMatch: { matchedBy: CallUpdateResult["matchedBy"]; callLogId: string | null; currentStatus: string | null };
  resultingStatus: string;
  direction: "INBOUND" | "OUTBOUND" | null;
  leadId: string | null;
  agentUserId: string | null;
};

// Parses, maps, normalises and correlates exactly like ingestCallUpdate, but only reads. It never
// calls recordTelephonyCallEvent, so no call log, activity, automation or notification is created.
export async function simulateCallUpdate(
  tenantId: string,
  payload: Record<string, unknown>,
  options: { config: Record<string, unknown>; fieldMap?: unknown; statusMappings?: unknown },
): Promise<CallUpdateSimulation> {
  const [country, timeZone] = await Promise.all([getTenantPhoneCountry(tenantId), getTenantTimeZone(tenantId)]);
  const normalized = normalizeCallUpdate(payload, {
    fieldMap: normalizeCallUpdateFieldMap(options.fieldMap ?? options.config.callUpdateFieldMap),
    statusMappings: normalizeStatusMappings(options.statusMappings ?? options.config.callStatusMappings),
    country,
    timeZone,
  });
  const { row, matchedBy } = await findCallRowForUpdate(tenantId, normalized, {});
  const direction = normalized.direction ?? (row || normalized.crmCallId ? null : "INBOUND");
  const leadId = !row && direction === "INBOUND" && normalized.fromNumber ? (await findSingleLeadByPhone(tenantId, normalized.fromNumber))?.id ?? null : null;
  // The same attribution a real update gets, so the Test tab can't disagree with it.
  const agentUserId = (await attributeCallUpdate(tenantId, options.config, { agentKey: normalized.agentKey, row, direction, fromNumber: normalized.fromNumber, leadId, country })).userId;
  return {
    normalized,
    unmappedStatus: normalized.status ? null : normalized.rawStatus,
    wouldMatch: { matchedBy, callLogId: row?.id ?? null, currentStatus: row?.status ?? null },
    resultingStatus: normalized.status ?? (row ? row.status : normalized.endedAt || normalized.duration ? "completed" : "ringing"),
    direction,
    leadId,
    agentUserId,
  };
}
