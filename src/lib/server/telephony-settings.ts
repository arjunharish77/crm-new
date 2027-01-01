import { randomUUID } from "crypto";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import { query, queryOne } from "@/lib/db/query";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { getCountryCallingCode } from "libphonenumber-js/max";
import { phoneKey, isPhoneFormat, PhoneValidationError } from "@/lib/phone";
import { telephonySource } from "@/lib/change-source";
import { createActivityForTenant, ensureSystemActivityType } from "@/lib/repositories/activities-postgres";
import { sealClickToCallHeaders, telephonyHeaderContext, telephonySecretContext } from "@/lib/server/telephony-secrets";
import { carryStoredSecret, keptSecretGuard, resolveKeptHeaders } from "@/lib/server/telephony-secret-view";
import { validateProviderTemplate } from "@/lib/server/telephony-request";
import { ensureCallUpdateToken } from "@/lib/server/telephony-call-update-token";
import { assertSafeOutboundUrl } from "@/lib/server/outbound-request-guard";
import { normalizeCallUpdateFieldMap, normalizeStatusMappings, normalizeTeamTelephony, normalizeUserAgentMappings, telephonyProviderKind, telephonyRequestType } from "@/lib/telephony-config";
import { canUseModule } from "@/lib/module-access";
import { hidePhoneColumnsFor, isLeadPhoneHiddenFor, maskFieldsForUser } from "@/lib/server/field-permissions";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { listOpportunitiesForTenant } from "@/lib/repositories/opportunities-postgres";
import { asUuidOrNull } from "@/lib/server/uuid";
import type { TenantUser } from "@/lib/server/crm";
import { hideContactsInValue } from "@/lib/server/record-privacy";
import { liveLead } from "@/lib/server/live-lead";
import { LEAD_PHONE_DIGITS_SQL, leadIdsWithNumberSql } from "@/lib/server/telephony-lead-match";

// A merge token ({{lead.phone}} or @LeadId) is replaced with a harmless value so the rest can be parsed.
const TOKEN_PATTERN = /\{\{[^{}]*\}\}|@[A-Za-z][A-Za-z0-9]*/g;

async function assertHttpsUrl(template: unknown) {
  let url: URL;
  try { url = new URL(String(template ?? "").trim().replace(TOKEN_PATTERN, "x")); } catch { throw new Error("TELEPHONY_URL_HTTPS_REQUIRED"); }
  if (url.protocol !== "https:") throw new Error("TELEPHONY_URL_HTTPS_REQUIRED");
  try { await assertSafeOutboundUrl(url.toString()); } catch { throw new Error("TELEPHONY_URL_UNSAFE"); }
}

function checkHeaderNames(headers: unknown) {
  if (!Array.isArray(headers)) return;
  for (const row of headers) {
    const key = String((row as Record<string, unknown> | null)?.key ?? "").trim();
    if (key && !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key)) throw new Error("TELEPHONY_HEADER_NAME_INVALID");
  }
}

function assertPanelSize(width: unknown, height: unknown) {
  for (const value of [width, height]) {
    const text = String(value ?? "").trim();
    if (!text) continue;
    const size = Number(text);
    if (!/^\d+$/.test(text) || size < 240 || size > 1600) throw new Error("TELEPHONY_PANEL_SIZE_INVALID");
  }
}

async function assertIdsInTenant(table: "User" | "Team", tenantId: string, ids: string[], code: string) {
  const unique = [...new Set(ids.filter(Boolean))];
  if (!unique.length) return;
  const rows = await query<{ id: string }>(`select id::text as id from "${table}" where "tenantId"::text = $1 and id::text = any($2::text[])`, [tenantId, unique]);
  const found = new Set(rows.map((row) => row.id));
  if (unique.some((id) => !found.has(id))) throw new Error(code);
}

// Two teams cannot share a number, and a team's incoming number cannot be the workspace's own.
function assertUniqueNumbers(inboundNumber: string, teams: Array<{ callerId: string; inboundNumber: string }>) {
  const owners = new Map<string, number>();
  teams.forEach((team, index) => {
    for (const number of new Set([team.callerId, team.inboundNumber].filter(Boolean))) {
      const owner = owners.get(number);
      if (owner !== undefined && owner !== index) throw new Error("TELEPHONY_TEAM_NUMBER_DUPLICATE");
      owners.set(number, index);
    }
    if (team.inboundNumber && team.inboundNumber === inboundNumber) throw new Error("TELEPHONY_TEAM_NUMBER_DUPLICATE");
  });
}

// The click-to-call and disposition requests share the same checks.
async function assertProviderRequest(input: { url: unknown; method: unknown; requestType: unknown; template: unknown; headers: unknown }) {
  const method = String(input.method ?? "POST").toUpperCase() === "GET" ? "GET" : "POST";
  const requestType = telephonyRequestType(input.requestType);
  if (method === "GET" && requestType !== "QUERY") throw new Error("TELEPHONY_GET_NEEDS_QUERY");
  if (String(input.url ?? "").trim()) await assertHttpsUrl(input.url);
  validateProviderTemplate(String(input.template ?? ""), requestType);
  checkHeaderNames(input.headers);
  return { method, requestType };
}

export async function getTelephonySettingsForTenant(user: TenantUser) {
  await assertTenantModule(user, "TELEPHONY");
  const data = await queryOne<any>(
    `select id, type, config, "isActive", "updatedAt", "webhookToken"
     from "IntegrationSetting"
     where type = 'TELEPHONY' and ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}
     limit 1`,
    user.tenantId ? [user.tenantId] : [],
  );
  return data ?? { type: "TELEPHONY", config: { provider: "", agentPopupUrl: "", clickToCallUrl: "" }, isActive: false };
}

// Validates and normalises a settings body exactly as a save would, without writing anything.
// The Test tab runs it on unsaved edits so its warnings match what Save would refuse.
export async function prepareTelephonySettings(user: TenantUser, config: Record<string, unknown>, existing: { id?: string; config?: Record<string, unknown> }): Promise<Record<string, unknown>> {
  for (const key of ["phoneFormat", "agentPhoneFormat"]) if (config[key] !== undefined && !isPhoneFormat(config[key])) throw new PhoneValidationError("Select a valid phone output format.");
  // The webhook secret (and its rotation-grace-window fields) are managed exclusively via
  // rotateTelephonyWebhookSecret -- always preserved here regardless of what the client sends,
  // so a general settings save (e.g. changing the Provider field) can never blow away the
  // live secret with a stale or absent value.
  const { plivoAuthToken, plivoAuthTokenEncrypted: _clientCiphertext, hasPlivoAuthToken: _clientFlag, connectorApiKey, connectorApiKeyEncrypted: _clientApiKeyCiphertext, hasConnectorApiKey: _clientApiKeyFlag, ...safeConfig } = config;
  const { encryptSecretAtRest } = await import("@/lib/server/secret-encryption");
  // Review fix 4: kept header values and a kept connector key only go to the server they were saved for.
  const guard = keptSecretGuard(existing.config, safeConfig);
  // Review fix M4: secrets copied from the row are re-sealed when stale (carryStoredSecret).
  const carry = (value: unknown, purpose: Parameters<typeof telephonySecretContext>[0]) => (user.tenantId ? carryStoredSecret(value, telephonySecretContext(purpose, user.tenantId, existing.id)) : value ?? null);
  const encryptedToken = typeof plivoAuthToken === "string" && plivoAuthToken.trim()
    ? encryptSecretAtRest(plivoAuthToken.trim(), telephonySecretContext("telephony.plivo_auth_token", user.tenantId!, existing.id))
    : carry(existing.config?.plivoAuthTokenEncrypted, "telephony.plivo_auth_token");
  if (String(safeConfig.provider ?? "").toLowerCase() === "plivo") {
    // Plivo numbers are saved in E.164 (+91...), so what the settings show is what Plivo dials.
    const { normalizePhone, plivoCountryCode } = await import("@/lib/server/plivo");
    const countryCodeInput = String(safeConfig.plivoDefaultCountryCode ?? "").trim();
    if (countryCodeInput && !/^\+?\d{1,3}$/.test(countryCodeInput)) throw new Error("PLIVO_COUNTRY_CODE_INVALID");
    safeConfig.plivoDefaultCountryCode = getCountryCallingCode(await getTenantPhoneCountry(user.tenantId));
    const countryCode = String(safeConfig.plivoDefaultCountryCode);
    for (const key of ["inboundNumber", "outboundCallerId", "defaultAgentNumber"] as const) {
      const value = String(safeConfig[key] ?? "").trim();
      if (!value) { safeConfig[key] = ""; continue; }
      const normalized = normalizePhone(value, countryCode);
      if (!normalized) throw new Error("PLIVO_PHONE_INVALID");
      safeConfig[key] = normalized;
    }
    const ringTimeout = String(safeConfig.plivoRingTimeoutSeconds ?? "").trim();
    if (ringTimeout && !(Number.isInteger(Number(ringTimeout)) && Number(ringTimeout) >= 10 && Number(ringTimeout) <= 120)) throw new Error("PLIVO_RING_TIMEOUT_INVALID");
    safeConfig.plivoRingTimeoutSeconds = ringTimeout ? Number(ringTimeout) : 30;
    safeConfig.plivoUnavailableMessage = String(safeConfig.plivoUnavailableMessage ?? "").trim().slice(0, 500);
    if (Boolean(config.isActive)) {
      if (!safeConfig.plivoAuthId || !encryptedToken) throw new Error("PLIVO_CREDENTIALS_MISSING");
      if (!safeConfig.outboundCallerId && !safeConfig.inboundNumber) throw new Error("PLIVO_CALLER_ID_MISSING");
      if (!safeConfig.defaultAgentNumber) throw new Error("PLIVO_DEFAULT_AGENT_MISSING");
      if ([safeConfig.inboundNumber, safeConfig.outboundCallerId].includes(safeConfig.defaultAgentNumber)) throw new Error("PLIVO_AGENT_NUMBER_CANNOT_BE_PLIVO_NUMBER");
    }
  }
  const kind = telephonyProviderKind(safeConfig.provider);
  if (!kind && config.isActive) throw new Error("TELEPHONY_PROVIDER_INVALID");
  if (kind === "custom") {
    const previous = String(safeConfig.provider ?? "").trim();
    safeConfig.customProviderName = String(safeConfig.customProviderName ?? (previous.toLowerCase() === "custom" ? "" : previous)).trim().slice(0, 60);
    safeConfig.provider = "custom";
  }
  const country = await getTenantPhoneCountry(user.tenantId);
  const e164 = (value: unknown, label: string) => {
    const text = String(value ?? "").trim();
    if (!text) return "";
    const normalized = phoneKey(text, country);
    if (!normalized) throw new Error(`TELEPHONY_PHONE_INVALID:${label}`);
    return normalized;
  };
  if (kind === "custom") {
    for (const [field, label] of [["inboundNumber", "Inbound number"], ["outboundCallerId", "Caller ID"], ["defaultAgentNumber", "Default agent phone"]] as const) safeConfig[field] = e164(safeConfig[field], label);
  }
  const userAgentMappings = normalizeUserAgentMappings(safeConfig.userAgentMappings).map((row) => ({ ...row, phoneNumber: e164(row.phoneNumber, "Agent phone") }));
  await assertIdsInTenant("User", user.tenantId!, userAgentMappings.map((row) => row.userId), "TELEPHONY_MAPPING_USER_UNKNOWN");
  safeConfig.userAgentMappings = userAgentMappings;
  safeConfig.callStatusMappings = normalizeStatusMappings(safeConfig.callStatusMappings);
  safeConfig.callUpdateFieldMap = normalizeCallUpdateFieldMap(safeConfig.callUpdateFieldMap);
  const teamTelephony = normalizeTeamTelephony(safeConfig.teamTelephony).map((row) => ({ ...row, callerId: e164(row.callerId, "Team caller ID"), inboundNumber: e164(row.inboundNumber, "Team number") }));
  await assertIdsInTenant("Team", user.tenantId!, teamTelephony.map((row) => row.teamId), "TELEPHONY_TEAM_UNKNOWN");
  assertUniqueNumbers(String(safeConfig.inboundNumber ?? ""), teamTelephony);
  safeConfig.teamTelephony = teamTelephony;
  for (const field of ["agentPanelUrl", "agentPopupUrl"] as const) if (String(safeConfig[field] ?? "").trim()) await assertHttpsUrl(safeConfig[field]);
  for (const row of teamTelephony) if (row.agentPanelUrl) await assertHttpsUrl(row.agentPanelUrl);
  assertPanelSize(safeConfig.agentPanelWidth, safeConfig.agentPanelHeight);
  delete safeConfig.clickToCallMode;
  let apiKeyCiphertext: unknown = carry(existing.config?.connectorApiKeyEncrypted, "telephony.connector_api_key");
  if (kind === "custom") {
    if (config.isActive && !String(safeConfig.clickToCallUrl ?? "").trim()) throw new Error("TELEPHONY_CUSTOM_URL_MISSING");
    const click = await assertProviderRequest({ url: safeConfig.clickToCallUrl, method: safeConfig.clickToCallMethod, requestType: safeConfig.clickToCallRequestType, template: safeConfig.clickToCallTemplate, headers: safeConfig.clickToCallHeaders });
    safeConfig.clickToCallMethod = click.method;
    safeConfig.clickToCallRequestType = click.requestType;
    safeConfig.clickToCallResponseCallIdPath = String(safeConfig.clickToCallResponseCallIdPath ?? "").trim().slice(0, 100);
    if (safeConfig.callDispositionEnabled) {
      const push = await assertProviderRequest({ url: safeConfig.callDispositionUrl, method: safeConfig.callDispositionMethod, requestType: safeConfig.callDispositionRequestType, template: safeConfig.callDispositionTemplate, headers: safeConfig.callDispositionHeaders });
      safeConfig.callDispositionMethod = push.method;
      safeConfig.callDispositionRequestType = push.requestType;
    }
    if (typeof connectorApiKey === "string" && connectorApiKey.trim()) apiKeyCiphertext = encryptSecretAtRest(connectorApiKey.trim(), telephonySecretContext("telephony.connector_api_key", user.tenantId!, existing.id));
    else if (apiKeyCiphertext && guard.connectorApiKey) throw new Error("TELEPHONY_CONNECTOR_KEY_KEPT_DESTINATION_CHANGED");
  }
  const mergedConfig: Record<string, unknown> = {
    ...safeConfig,
    // Header values (usually the dialler's API key) are stored encrypted and are write-only (G5 Q4):
    // the screen never gets them, and sends TELEPHONY_SECRET_KEPT for a value it keeps, which is
    // swapped for the stored value here (refusing, never dropping, one that can't be found).
    ...(safeConfig.clickToCallHeaders !== undefined ? { clickToCallHeaders: sealClickToCallHeaders(resolveKeptHeaders(safeConfig.clickToCallHeaders, existing.config?.clickToCallHeaders, { field: "clickToCallHeaders", tenantId: user.tenantId, settingId: existing.id, destinationChanged: guard.clickToCallHeaders }), telephonyHeaderContext("clickToCallHeaders", user.tenantId!, existing.id)) } : {}),
    ...(safeConfig.callDispositionHeaders !== undefined ? { callDispositionHeaders: sealClickToCallHeaders(resolveKeptHeaders(safeConfig.callDispositionHeaders, existing.config?.callDispositionHeaders, { field: "callDispositionHeaders", tenantId: user.tenantId, settingId: existing.id, destinationChanged: guard.callDispositionHeaders }), telephonyHeaderContext("callDispositionHeaders", user.tenantId!, existing.id)) } : {}),
    connectorApiKeyEncrypted: apiKeyCiphertext,
    plivoAuthTokenEncrypted: encryptedToken,
    webhookSecret: carry(existing.config?.webhookSecret, "telephony.webhook_secret"),
    webhookSecretChangedAt: existing.config?.webhookSecretChangedAt ?? null,
    previousWebhookSecret: carry(existing.config?.previousWebhookSecret, "telephony.webhook_secret"),
    previousWebhookSecretExpiresAt: existing.config?.previousWebhookSecretExpiresAt ?? null,
  };
  return mergedConfig;
}

// G5 §3.5: one CREDENTIAL_CHANGED row per secret the admin typed (names only, never values).
async function recordTelephonyCredentialChanges(user: TenantUser, settingId: string, config: Record<string, unknown>) {
  if (!user.tenantId) return;
  const { recordCredentialChange } = await import("@/lib/server/secret-access");
  const { TELEPHONY_SECRET_KEPT } = await import("@/lib/telephony-config");
  const typed = (value: unknown) => typeof value === "string" && value.trim() !== "" && value !== TELEPHONY_SECRET_KEPT;
  const typedHeaders = (value: unknown) => (Array.isArray(value) ? value : []).filter((row) => row && typed((row as Record<string, unknown>).value)).map((row) => String((row as Record<string, unknown>).key ?? "")).filter(Boolean);
  const changes: Array<[Parameters<typeof recordCredentialChange>[0]["purpose"], string[]]> = [
    ["telephony.plivo_auth_token", typed(config.plivoAuthToken) ? ["plivoAuthToken"] : []],
    ["telephony.connector_api_key", typed(config.connectorApiKey) ? ["connectorApiKey"] : []],
    ["telephony.click_to_call_header", typedHeaders(config.clickToCallHeaders)],
    ["telephony.disposition_header", typedHeaders(config.callDispositionHeaders)],
  ];
  for (const [purpose, fields] of changes) {
    if (fields.length) await recordCredentialChange({ actor: user, purpose, tenantId: user.tenantId, rowId: settingId, fields });
  }
}

export async function saveTelephonySettingsForTenant(user: TenantUser, config: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const now = new Date().toISOString();
  const existing = await getTelephonySettingsForTenant(user) as { id?: string; config?: Record<string, unknown>; webhookToken?: string | null };
  const mergedConfig = await prepareTelephonySettings(user, config, existing);
  const data = existing.id
    ? await queryOne<any>(
        // The signing-secret fields are owned by rotateTelephonyWebhookSecret: they are taken from the
        // row as it is at write time, so a rotation (or a rewrap) that lands during this save is kept.
        `update "IntegrationSetting"
         set config = $1::jsonb || jsonb_strip_nulls(jsonb_build_object(
               'webhookSecret', config->'webhookSecret', 'previousWebhookSecret', config->'previousWebhookSecret',
               'previousWebhookSecretExpiresAt', config->'previousWebhookSecretExpiresAt', 'webhookSecretChangedAt', config->'webhookSecretChangedAt')),
             "isActive" = $2, "updatedBy" = $3, "updatedAt" = $4
         where id = $5 and ${user.tenantId ? '"tenantId" = $6' : '"tenantId" is null'}
         returning id, type, config, "isActive", "updatedAt", "webhookToken"`,
        user.tenantId
          ? [mergedConfig, Boolean(config.isActive), asUuidOrNull(user.id), now, existing.id, user.tenantId]
          : [mergedConfig, Boolean(config.isActive), asUuidOrNull(user.id), now, existing.id],
      )
    : await queryOne<any>(
        `insert into "IntegrationSetting" (
           id, "tenantId", type, config, "isActive", "updatedBy", "createdAt", "updatedAt"
         ) values ($1, $2, 'TELEPHONY', $3, $4, $5, $6, $6)
         returning id, type, config, "isActive", "updatedAt", "webhookToken"`,
        [randomUUID(), user.tenantId, mergedConfig, Boolean(config.isActive), asUuidOrNull(user.id), now],
      );
  if (!data) throw new Error("TELEPHONY_SETTINGS_SAVE_FAILED");
  data.webhookToken = data.webhookToken ?? existing.webhookToken ?? await ensureCallUpdateToken(data.id, user.tenantId!);
  await createAuditLog(user, "UPDATE", "INTEGRATION_SETTING", data.id, null, { id: data.id, type: "TELEPHONY", isActive: data.isActive, provider: mergedConfig.provider }, { type: "TELEPHONY" });
  await recordTelephonyCredentialChanges(user, data.id, config);
  return data;
}

/** Call logs as this person may see them. A provider's own details can repeat the numbers, so those go through too. */
export async function listTelephonyCallLogsForTenant(user: TenantUser, limit = 100) {
  await assertTenantModule(user, "TELEPHONY");
  return visibleCallLogs(user, await readTelephonyCallLogs(user, limit));
}

/** The same list for a file, up to `most` calls. */
export async function listTelephonyCallLogsForFile(user: TenantUser, most: number) {
  await assertTenantModule(user, "TELEPHONY");
  return visibleCallLogs(user, await readTelephonyCallLogs(user, most, most));
}

function visibleCallLogs(user: TenantUser, rows: any[]) {
  return hidePhoneColumnsFor(user as any, rows).map((row) => ({ ...row, metadata: hideContactsInValue(user as any, row.metadata) }));
}

async function readTelephonyCallLogs(user: TenantUser, limit: number, most = 500) {
  const currentLimit = Math.min(most, Math.max(1, Number.isFinite(limit) ? limit : 100));
  return query<any>(
    `select id, provider, "callId", direction, "fromNumber", "toNumber", status, duration, "ringSeconds",
            ("recordingUrl" is not null) as "hasRecording", "agentId", "leadId", "opportunityId", "activityId", metadata,
            "startedAt", "endedAt", "createdAt"
     from "TelephonyCallLog"
     where ${user.tenantId ? '"tenantId" = $1' : '"tenantId" is null'}
     order by "startedAt" desc
     limit ${currentLimit}`,
    user.tenantId ? [user.tenantId] : [],
  );
}

export async function createTelephonyCallLogForTenant(user: TenantUser, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const now = new Date().toISOString();
  const callTypeId = await ensureSystemActivityType(user, "CALL");
  let activityId: string | null = null;

  if (input.leadId || input.opportunityId) {
    // A call logged by a phone provider is that provider's; a manually logged call stays the person's.
    const logger = input.provider && String(input.provider) !== "manual"
      ? { ...user, changeSource: telephonySource(String(input.provider), "create", input.callId ? String(input.callId) : null) }
      : user;
    const activity = await createActivityForTenant(logger, {
      typeId: callTypeId,
      leadId: input.leadId,
      opportunityId: input.opportunityId,
      outcome: input.status === "completed" ? "SUCCESS" : input.status ?? null,
      notes: [
        input.direction ? `Direction: ${input.direction}` : null,
        input.fromNumber ? `From: ${input.fromNumber}` : null,
        input.toNumber ? `To: ${input.toNumber}` : null,
        input.duration ? `Duration: ${input.duration}s` : null,
        input.recordingUrl ? "Recording available in CRM" : null,
      ].filter(Boolean).join("\n"),
    }, { system: true });
    activityId = activity.id;
  }

  // Another system can send a person the CRM doesn't know: the call is kept, with nobody.
  const agentId = input.agentId ? (await queryOne<{ id: string }>(`select id from "User" where "tenantId" = $1 and id = $2`, [user.tenantId, String(input.agentId)]))?.id ?? null : user.id;
  const data = await queryOne<any>(
    `insert into "TelephonyCallLog" (
       id, "tenantId", provider, "callId", direction, "fromNumber", "toNumber", status, duration,
       "recordingUrl", "agentId", "leadId", "opportunityId", "activityId", metadata, "startedAt", "endedAt", "createdAt"
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
     returning id, provider, "callId", direction, "fromNumber", "toNumber", status, duration,
               "recordingUrl", "agentId", "leadId", "opportunityId", "activityId", metadata,
               "startedAt", "endedAt", "createdAt"`,
    [
      randomUUID(),
      user.tenantId,
      input.provider ? String(input.provider) : "manual",
      input.callId ? String(input.callId) : randomUUID(),
      input.direction ? String(input.direction) : "OUTBOUND",
      input.fromNumber ? String(input.fromNumber) : null,
      input.toNumber ? String(input.toNumber) : null,
      input.status ? String(input.status) : "completed",
      input.duration == null ? null : Number(input.duration),
      input.recordingUrl ? String(input.recordingUrl) : null,
      agentId,
      asUuidOrNull(input.leadId),
      asUuidOrNull(input.opportunityId),
      asUuidOrNull(activityId),
      input.metadata ?? {},
      input.startedAt ? String(input.startedAt) : now,
      input.endedAt ? String(input.endedAt) : null,
      now,
    ],
  );
  if (!data) throw new Error("TELEPHONY_CALL_LOG_CREATE_FAILED");
  await createAuditLog(user, "CREATE", "TELEPHONY_CALL_LOG", data.id, null, data, null).catch(() => undefined);
  return data;
}

export async function getAgentPopupContextForTenant(user: TenantUser, input: Record<string, unknown>) {
  await assertTenantModule(user, "TELEPHONY");
  const phone = phoneKey(input.phoneNumber ?? input.fromNumber ?? input.toNumber ?? "", await getTenantPhoneCountry(user.tenantId));
  let lead: any = null;
  if (phone && user.tenantId && canUseModule(user as any, "leads", "read")) {
    // TR-I3: only a lead this user can open (record scope; fields masked below), as on the lead page.
    // The shared rule for a caller's number. Someone who may not see phone numbers finds a lead only by the number it
    // has now, so that typing a number never tells them it is another one of this person's.
    const clauses = ['"tenantId" = $1', isLeadPhoneHiddenFor(user as any) ? `${LEAD_PHONE_DIGITS_SQL} = $2 and ${liveLead()}` : `id = any(${leadIdsWithNumberSql()})`];
    const values: unknown[] = [user.tenantId, phone.replace(/\D/g, "")];
    applyRecordScopeClause(clauses, values, user as any, "LEAD", 1);
    lead = await queryOne<any>(`select id, name, email, phone, company, status, source, "ownerId" from "Lead" where ${clauses.join(" and ")} order by "updatedAt" desc limit 1`, values);
  }
  const opportunities = lead?.id && canUseModule(user as any, "opportunities", "read") ? await listOpportunitiesForTenant(user, 50) : { data: [] };
  const visibleOpportunityIds = new Set((opportunities.data ?? []).filter((opportunity: any) => opportunity.leadId === lead?.id).map((opportunity: any) => opportunity.id));
  return {
    lead: lead ? maskFieldsForUser(user, "leads", lead) : null,
    opportunities: (opportunities.data ?? []).filter((opportunity: any) => opportunity.leadId === lead?.id),
    // Calls for this number that are unlinked or linked to the lead/opportunities above; a call on
    // a record the user can't open is left out.
    recentCalls: phone
      ? visibleCallLogs(user, (await readTelephonyCallLogs(user, 20)).filter((call: any) =>
          (phoneKey(call.fromNumber) === phone || phoneKey(call.toNumber) === phone)
          && ((!call.leadId && !call.opportunityId) || (lead?.id && call.leadId === lead.id) || (call.opportunityId && visibleOpportunityIds.has(call.opportunityId)))))
      : [],
  };
}
