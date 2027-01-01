import { assertTenantModule } from "@/lib/server/module-entitlements";
import { isPhoneFormat, PhoneValidationError, type PhoneFormat } from "@/lib/phone";
import { PHONE_TOKEN_ALIASES, withAliases } from "@/lib/phone-token-names";
import { recordPhoneTokens } from "@/lib/server/phone-tokens";
import { loadCustomFieldValues } from "@/lib/repositories/custom-field-values-postgres";
import { randomUUID } from "crypto";
import { execute, query, queryOne, jsonbParam, type Queryable } from "@/lib/db/query";
import { DatabaseError } from "@/lib/db/errors";
import { OutboundTimeoutError, safeOutboundFetch } from "@/lib/server/safe-fetch";
import { openSecretJson, readStoredSecret, sealSecret, sealSecretJson, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { recordCredentialChange } from "@/lib/server/secret-access";
import { mergeSecretBag, SECRET_BAG_KEPT } from "@/lib/server/secret-bag-merge";
import { containsUrlMask, maskSensitiveUrl } from "@/lib/url-masking";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { replaceContacts } from "@/lib/server/contact-text";
import { hiddenFieldsOf, hideContactsInText, hideContactsInValue, isFieldHidden } from "@/lib/server/record-privacy";

// G5: the auth secrets are sealed for their workspace (AAD).
function integrationSecretContext(tenantId: string | null, integrationId: string): SecretContext {
  return { purpose: "external_integration.secret_config", tenantId, ref: credentialRef("external_integration.secret_config", integrationId) };
}

// The endpoint URL is sealed too (its query string often carries the target's API key, e.g.
// LeadSquared's xapikey): the "endpointUrl" column holds the sealed string. Legacy rows still hold
// the plain URL; readStoredSecret accepts it (until SECRET_REJECT_PLAINTEXT) and the next save or
// the rewrap job seals it. Screens and API responses only ever get the masked URL.
function endpointUrlContext(tenantId: string | null, integrationId: string): SecretContext {
  return { purpose: "external_integration.endpoint_url", tenantId, ref: credentialRef("external_integration.endpoint_url", integrationId) };
}

/** The real URL, for sending. Throws SecretDecryptError when the stored value can't be opened. */
function openEndpointUrl(stored: unknown, tenantId: string | null, integrationId: string): string {
  return readStoredSecret(typeof stored === "string" ? stored : null, endpointUrlContext(tenantId, integrationId)) ?? "";
}

/** A row as screens and API responses may see it: the endpoint URL opened and masked, never sealed or raw. */
function toPublicIntegration<T extends Record<string, any> | null | undefined>(row: T, tenantId: string | null): T {
  if (!row) return row;
  let endpointUrl = "";
  let endpointUrlUnreadable = false;
  try {
    endpointUrl = maskSensitiveUrl(openEndpointUrl(row.endpointUrl, tenantId, row.id));
  } catch {
    endpointUrlUnreadable = true; // the crypto module records the failure; the admin re-enters the URL
  }
  return { ...row, endpointUrl, endpointUrlUnreadable };
}

/** A URL typed by an admin: required, http(s), and never a masked URL pasted back. Errors name a code only. */
function normalizeEndpointUrl(input: unknown): string {
  const url = typeof input === "string" ? input.trim() : "";
  if (!url) throw new Error("ENDPOINT_URL_REQUIRED");
  if (containsUrlMask(url)) throw new Error("ENDPOINT_URL_MASKED");
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new Error("ENDPOINT_URL_INVALID");
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("ENDPOINT_URL_INVALID");
  return url;
}

/** Kept-value protocol for the URL: absent, blank or the "********" marker keeps the stored URL. */
function isKeptEndpointUrl(input: unknown): boolean {
  return input === undefined || input === null || (typeof input === "string" && (input.trim() === "" || input === SECRET_BAG_KEPT));
}

export const ENDPOINT_URL_ERRORS: Record<string, string> = {
  ENDPOINT_URL_REQUIRED: "Enter the endpoint URL",
  ENDPOINT_URL_INVALID: "Enter a valid http(s) endpoint URL",
  ENDPOINT_URL_MASKED: "The URL shown is masked. Type the full new URL, or leave the field blank to keep the saved one",
};

type TenantUser = {
  id: string;
  tenantId: string | null;
  // Who may open a record, and which of its fields they may see (record access below).
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  role?: { permissions?: any } | string | null;
  permissionTemplates?: any[] | null;
};

const REDACTED = "[REDACTED]";
const PUSH_TIMEOUT_MS = 15_000;
const PUSH_MAX_RESPONSE_BYTES = 256 * 1024;

export type IntegrationConfig = {
  phoneFormat?: PhoneFormat;
  payloadTemplate: string;
  headers?: Record<string, string>;
  queryParams?: Record<string, string>;
  apiKeyHeaderName?: string;
  apiKeyQueryParamName?: string;
};

export type IntegrationSecretConfig = {
  apiKey?: string;
  bearerToken?: string;
  basicUsername?: string;
  basicPassword?: string;
};

function tenantWhere(user: TenantUser, startIndex = 1) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  return { sql: `"tenantId" = $${startIndex}`, values: [user.tenantId] };
}

export async function listExternalIntegrationsForTenant(user: TenantUser) {
  await assertTenantModule(user, "DATA_PLATFORM");
  const tenant = tenantWhere(user);
  const rows = await query<any>(
    `select id, "tenantId", name, "targetSystem", "endpointUrl", "httpMethod", "authType", config, "isActive", "createdAt", "updatedAt"
     from "ExternalIntegration" where ${tenant.sql} order by "createdAt" desc`,
    tenant.values,
  );
  return rows.map((row) => toPublicIntegration(row, user.tenantId));
}

export async function getExternalIntegrationForTenant(user: TenantUser, id: string) {
  await assertTenantModule(user, "DATA_PLATFORM");
  const tenant = tenantWhere(user, 2);
  const row = await queryOne<any>(
    `select id, "tenantId", name, "targetSystem", "endpointUrl", "httpMethod", "authType", config, "isActive", "createdAt", "updatedAt"
     from "ExternalIntegration" where id = $1 and ${tenant.sql} limit 1`,
    [id, ...tenant.values],
  );
  return toPublicIntegration(row, user.tenantId);
}

export async function createExternalIntegrationForTenant(user: TenantUser, payload: Record<string, unknown>) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "DATA_PLATFORM");
  const now = new Date().toISOString();
  const integrationId = randomUUID();
  const endpointUrl = normalizeEndpointUrl(payload.endpointUrl);
  try {
    const created = await queryOne<any>(
      `insert into "ExternalIntegration"
        (id, "tenantId", name, "targetSystem", "endpointUrl", "httpMethod", "authType", config, "secretConfig", "isActive", "createdBy", "updatedBy", "createdAt", "updatedAt")
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$11,$12,$12)
       returning id, "tenantId", name, "targetSystem", "endpointUrl", "httpMethod", "authType", config, "isActive", "createdAt", "updatedAt"`,
      [
        integrationId,
        user.tenantId,
        String(payload.name ?? "").trim(),
        payload.targetSystem ? String(payload.targetSystem) : null,
        sealSecret(endpointUrl, endpointUrlContext(user.tenantId, integrationId)),
        String(payload.httpMethod ?? "POST").toUpperCase(),
        String(payload.authType ?? "NONE"),
        normalizeConfig(payload.config),
        sealSecretJson(normalizeSecretConfig(payload.secretConfig), integrationSecretContext(user.tenantId, integrationId)),
        payload.isActive !== false,
        user.id,
        now,
      ],
    );
    return toPublicIntegration(created, user.tenantId);
  } catch (error) {
    if (error instanceof DatabaseError && error.code === "23505") {
      throw new Error("DUPLICATE_INTEGRATION_NAME");
    }
    throw error;
  }
}

export async function updateExternalIntegrationForTenant(user: TenantUser, id: string, payload: Record<string, unknown>) {
  await assertTenantModule(user, "DATA_PLATFORM");
  const tenant = tenantWhere(user, 2);
  const columns: string[] = [];
  const values: unknown[] = [];
  let index = 3;

  const setColumn = (column: string, value: unknown) => {
    columns.push(`"${column}" = $${index}`);
    values.push(value);
    index += 1;
  };

  // The stored secrets, read only when the save needs them (kept-value checks, secret bag merge).
  let storedRow: { endpointUrl: unknown; secretConfig: unknown } | null | undefined;
  const loadStored = async () => {
    if (storedRow === undefined) {
      storedRow = await queryOne<{ endpointUrl: unknown; secretConfig: unknown }>(
        `select "endpointUrl", "secretConfig" from "ExternalIntegration" where id = $1 and ${tenant.sql} limit 1`,
        [id, ...tenant.values],
      );
    }
    return storedRow;
  };

  let endpointUrlChanged = false;
  if (!isKeptEndpointUrl(payload.endpointUrl)) {
    const typed = typeof payload.endpointUrl === "string" ? payload.endpointUrl.trim() : "";
    // A masked URL sent back unchanged (an API client round-tripping the GET) keeps the stored one.
    const stored = containsUrlMask(typed) ? await loadStored() : null;
    const keptRoundTrip = stored ? (() => {
      try {
        return maskSensitiveUrl(openEndpointUrl(stored.endpointUrl, user.tenantId, id)) === typed;
      } catch {
        return false;
      }
    })() : false;
    if (!keptRoundTrip) {
      setColumn("endpointUrl", sealSecret(normalizeEndpointUrl(typed), endpointUrlContext(user.tenantId, id)));
      endpointUrlChanged = true;
    }
  }

  // G5 §3.6 kept-value protocol: the screen shows secret fields blank; blank or "********" keeps
  // the stored value key by key, a typed value replaces it. Nothing typed: the bag is not touched.
  let changedSecretKeys: string[] = [];
  if (payload.secretConfig !== undefined) {
    const secretInput = normalizeSecretConfig(payload.secretConfig);
    const stored = Object.values(secretInput).some((value) => value !== undefined && value !== "") ? await loadStored() : null;
    const merge = mergeSecretBag(
      secretInput,
      () => openSecretJson(stored?.secretConfig ?? {}, integrationSecretContext(user.tenantId, id)),
      { emptyMeans: "keep" },
    );
    if (merge.changed) {
      setColumn("secretConfig", sealSecretJson(normalizeSecretConfig(merge.bag), integrationSecretContext(user.tenantId, id)));
      changedSecretKeys = merge.changedKeys;
    }
  }

  if (payload.name !== undefined) setColumn("name", String(payload.name).trim());
  if (payload.targetSystem !== undefined) setColumn("targetSystem", payload.targetSystem ? String(payload.targetSystem) : null);
  if (payload.httpMethod !== undefined) setColumn("httpMethod", String(payload.httpMethod).toUpperCase());
  if (payload.authType !== undefined) setColumn("authType", String(payload.authType));
  if (payload.config !== undefined) setColumn("config", normalizeConfig(payload.config));
  if (payload.isActive !== undefined) setColumn("isActive", Boolean(payload.isActive));
  setColumn("updatedBy", user.id);
  columns.push(`"updatedAt" = $${index}`);
  values.push(new Date().toISOString());

  try {
    const updated = await queryOne<any>(
      `update "ExternalIntegration" set ${columns.join(", ")}
       where id = $1 and ${tenant.sql}
       returning id, "tenantId", name, "targetSystem", "endpointUrl", "httpMethod", "authType", config, "isActive", "createdAt", "updatedAt"`,
      [id, ...tenant.values, ...values],
    );
    // G5 §3.5: a replaced secret gets its own CREDENTIAL_CHANGED row (key names only).
    if (updated && user.tenantId && changedSecretKeys.length) {
      await recordCredentialChange({ actor: user, purpose: "external_integration.secret_config", tenantId: user.tenantId, rowId: id, fields: changedSecretKeys });
    }
    if (updated && user.tenantId && endpointUrlChanged) {
      await recordCredentialChange({ actor: user, purpose: "external_integration.endpoint_url", tenantId: user.tenantId, rowId: id, fields: ["endpointUrl"] });
    }
    return toPublicIntegration(updated, user.tenantId);
  } catch (error) {
    if (error instanceof DatabaseError && error.code === "23505") {
      throw new Error("DUPLICATE_INTEGRATION_NAME");
    }
    throw error;
  }
}

export async function deleteExternalIntegrationForTenant(user: TenantUser, id: string) {
  await assertTenantModule(user, "DATA_PLATFORM");
  const tenant = tenantWhere(user, 2);
  const count = await execute(`delete from "ExternalIntegration" where id = $1 and ${tenant.sql}`, [id, ...tenant.values]);
  return count > 0;
}

function normalizeConfig(input: unknown): IntegrationConfig {
  const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  if (source.phoneFormat !== undefined && !isPhoneFormat(source.phoneFormat)) throw new PhoneValidationError("Select a valid phone output format.");
  return {
    phoneFormat: isPhoneFormat(source.phoneFormat) ? source.phoneFormat : "DASHED",
    payloadTemplate: typeof source.payloadTemplate === "string" ? source.payloadTemplate : "{}",
    headers: isStringRecord(source.headers) ? source.headers : undefined,
    queryParams: isStringRecord(source.queryParams) ? source.queryParams : undefined,
    apiKeyHeaderName: typeof source.apiKeyHeaderName === "string" ? source.apiKeyHeaderName : undefined,
    apiKeyQueryParamName: typeof source.apiKeyQueryParamName === "string" ? source.apiKeyQueryParamName : undefined,
  };
}

function normalizeSecretConfig(input: unknown): IntegrationSecretConfig {
  const source = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
  return {
    apiKey: typeof source.apiKey === "string" ? source.apiKey : undefined,
    bearerToken: typeof source.bearerToken === "string" ? source.bearerToken : undefined,
    basicUsername: typeof source.basicUsername === "string" ? source.basicUsername : undefined,
    basicPassword: typeof source.basicPassword === "string" ? source.basicPassword : undefined,
  };
}

function isStringRecord(value: unknown): value is Record<string, string> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

// Templates use the same {{key}} token pattern as the rest of the app (see renderTemplate in
// communications.ts) but MUST parse the template as JSON first and substitute typed values into
// the resulting object, rather than doing a raw string .replace() -- renderTemplate has zero
// JSON-escaping, so a Lead name containing a `"` would corrupt the JSON before it's even parsed.
function substituteTemplateValue(value: unknown, tokens: Record<string, unknown>, unresolved: Set<string>): unknown {
  if (typeof value === "string") {
    const exactMatch = value.match(/^\{\{\s*([\w.]+)\s*\}\}$/);
    if (exactMatch) {
      const key = exactMatch[1];
      if (!Object.hasOwn(tokens, key)) {
        unresolved.add(key);
        return "";
      }
      return tokens[key] ?? "";
    }
    return value.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, key) => {
      if (!Object.hasOwn(tokens, key)) {
        unresolved.add(key);
        return "";
      }
      return String(tokens[key] ?? "");
    });
  }
  if (Array.isArray(value)) return value.map((item) => substituteTemplateValue(item, tokens, unresolved));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, substituteTemplateValue(item, tokens, unresolved)]));
  }
  return value;
}

function buildPushBody(payloadTemplate: string, tokens: Record<string, unknown>) {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payloadTemplate && payloadTemplate.trim() ? payloadTemplate : "{}");
  } catch {
    throw new Error("INVALID_PAYLOAD_TEMPLATE");
  }
  const unresolved = new Set<string>();
  const body = substituteTemplateValue(parsed, tokens, unresolved);
  return { body, unresolvedTokens: Array.from(unresolved), fields: bodyFieldsOf(parsed) };
}

// --- Who may see what of a push (audit Jan 2027, AUTHZ-01 and AUTHZ-02) ---
// A push body is a record's fields merged into the integration's template. The history, the preview
// and the answer to a push used to give it whole to anyone of the workspace. Now the record must be
// one the person can open, and each part of the body follows their own field rules.

const HIDDEN_VALUE = "[hidden]";
type BodyFields = Record<string, string[]>;

/** The merge fields each part of a push body is filled from, by the part's path: { '["student","mobile"]': ["lead.phone"] }. */
function bodyFieldsOf(template: unknown, path: string[] = [], fields: BodyFields = {}): BodyFields {
  if (Array.isArray(template)) template.forEach((item, index) => bodyFieldsOf(item, [...path, String(index)], fields));
  else if (template && typeof template === "object") for (const [key, item] of Object.entries(template)) bodyFieldsOf(item, [...path, key], fields);
  else fields[JSON.stringify(path)] = typeof template === "string" ? [...template.matchAll(/\{\{\s*([\w.]+)\s*\}\}/g)].map((match) => match[1]) : [];
  return fields;
}

function isPartnerLogin(user: TenantUser) {
  return typeof user.role === "object" && !!user.role?.permissions?.isPartnerRole;
}

// The same test as the record's own page and its notes: the role's module level, record scope, the
// reporting line and an opportunity type with "View" off (assertRecordVisibleForUser). Loaded when
// first needed: lib/server/crm.ts is large and most of this file never asks.
async function canOpenRecord(user: TenantUser, type: "LEAD" | "OPPORTUNITY", id: string) {
  const { assertRecordVisibleForUser } = await import("@/lib/server/crm");
  try {
    await assertRecordVisibleForUser(user, type, id);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === "RECORD_NOT_FOUND") return false;
    throw error;
  }
}

/** Before anything of a record is read for a push: not the caller's to open reads as not there. Partner logins never push. */
async function assertPushRecordsOpen(user: TenantUser, leadId: string | null, opportunityId: string | null) {
  if (leadId && (isPartnerLogin(user) || !(await canOpenRecord(user, "LEAD", leadId)))) throw new Error("LEAD_NOT_FOUND");
  if (opportunityId && (isPartnerLogin(user) || !(await canOpenRecord(user, "OPPORTUNITY", opportunityId)))) throw new Error("OPPORTUNITY_NOT_FOUND");
}

/**
 * One reader of one push: whether they can open its lead and its opportunity (true when it has none), and
 * what decides their field rules. `opportunityTypeId` undefined: not known, so a field hidden for any type counts.
 */
type PushReader = { user: TenantUser; leadOpen: boolean; leadName?: string | null; opportunityOpen: boolean; opportunityTypeId?: string | null };

/** Whether a merge field is one this person may not see: hidden by their role or a permission template, or of a record they can't open. */
function pushFieldHidden(reader: PushReader, token: string): boolean {
  const [object, field = ""] = token.split(".");
  const { user } = reader;
  // "lead.phoneE164", "lead.phoneNational" and the like are the phone in another shape.
  const leadField = (name: string) => !reader.leadOpen || isFieldHidden(user, "leads", name) || (name.startsWith("phone") && isFieldHidden(user, "leads", "phone"));
  const opportunityField = (name: string) => !reader.opportunityOpen || isFieldHidden(user, "opportunities", name, reader.opportunityTypeId);
  if (object === "lead") return leadField(field);
  if (object === "opportunity") return opportunityField(field);
  // The owner's phone says who the owner is.
  if (object === "owner") return leadField("ownerId") || opportunityField("ownerId");
  return false;
}

// What this reader may not see of a push: a record they can't open counts whole. Both kinds of record
// count whatever the attempt is linked to today: a push of a lead with its opportunity keeps the
// opportunity's values after that opportunity is deleted.
function pushReaderHides(reader: PushReader) {
  const lead = hiddenFieldsOf(reader.user, "leads");
  const opportunity = hiddenFieldsOf(reader.user, "opportunities", reader.opportunityTypeId);
  const closed = !reader.leadOpen || !reader.opportunityOpen;
  return {
    any: closed || lead.length > 0 || opportunity.length > 0,
    // A phone number or an email address can be found in any text; other values can't.
    beyondContacts: closed || opportunity.length > 0 || lead.some((field) => field !== "phone" && field !== "email"),
  };
}

/** A push body as this person may see it. `fields`: what each part was filled from (bodyFieldsOf). */
function maskPushBody(reader: PushReader, body: unknown, fields: BodyFields): unknown {
  // A number or an address typed into a name, a company or a title goes too, as everywhere else.
  if (!pushReaderHides(reader).any) return hideContactsInValue(reader.user, body, reader.leadName);
  const walk = (value: unknown, path: string[]): unknown => {
    const filledFrom = Object.hasOwn(fields, JSON.stringify(path)) ? fields[JSON.stringify(path)] : null;
    if (filledFrom) return filledFrom.some((token) => pushFieldHidden(reader, token)) ? HIDDEN_VALUE : value;
    if (Array.isArray(value)) return value.map((item, index) => walk(item, [...path, String(index)]));
    if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, walk(item, [...path, key])]));
    // A part the template doesn't account for: it was changed after this was sent, so nobody can say which field it was.
    return HIDDEN_VALUE;
  };
  return hideContactsInValue(reader.user, walk(body, []), reader.leadName);
}

const URL_IN_TEXT = /https?:\/\/[^\s"'<>]+/gi;

/** A saved attempt for someone who manages integrations: everything, less what their own field rules hide. */
function attemptForManager(reader: PushReader, attempt: Record<string, any>, fields: BodyFields) {
  const { integrationConfig: _config, ...row } = attempt;
  const payload = row.requestPayload && typeof row.requestPayload === "object" ? row.requestPayload as Record<string, any> : null;
  const { fields: _fields, ...shown } = payload ?? ({} as Record<string, any>);
  const hides = pushReaderHides(reader);
  return {
    ...row,
    // Attempts saved before the URL was masked kept it raw (e.g. LeadSquared's xapikey): mask on read.
    requestPayload: payload ? { ...shown, ...(typeof payload.url === "string" ? { url: maskSensitiveUrl(payload.url) } : {}), ...("body" in payload ? { body: maskPushBody(reader, payload.body, fields) } : {}) } : row.requestPayload,
    // The outside system often sends the record back. Numbers and addresses are taken out by the reader's rules;
    // any other hidden field can't be found in it, so then the answer is kept back whole.
    ...(hides.beyondContacts && row.responseBody != null ? { responseBody: null, responseBodyHidden: true } : { responseBody: hideContactsInValue(reader.user, row.responseBody, reader.leadName) }),
    errorMessage: typeof row.errorMessage === "string" ? hideContactsInText(reader.user, row.errorMessage.replace(URL_IN_TEXT, (url: string) => maskSensitiveUrl(url))) : row.errorMessage,
  };
}

/** The same attempt for anyone else who can open the record: that it was sent, when, where to and how it went. */
function attemptStatusLine(attempt: Record<string, any>) {
  return {
    id: attempt.id as string,
    status: attempt.status as string,
    createdAt: attempt.createdAt,
    integrationName: (attempt.integrationName ?? null) as string | null,
    responseStatusCode: (attempt.responseStatusCode ?? null) as number | null,
    // No address of the outside system, and no number or email address whoever is reading.
    errorMessage: typeof attempt.errorMessage === "string" ? replaceContacts(attempt.errorMessage.replace(URL_IN_TEXT, "[address hidden]"), { phone: true, email: true }) : null,
  };
}

async function resolvePushTokens(tenantId: string, leadId: string | null, opportunityId: string | null, client?: Queryable) {
  const tokens: Record<string, unknown> = {};
  if (leadId) {
    const lead = await queryOne<Record<string, unknown>>('select * from "Lead" where "tenantId" = $1 and id = $2 limit 1', [tenantId, leadId], client);
    if (!lead) throw new Error("LEAD_NOT_FOUND");
    for (const [key, value] of Object.entries(lead)) tokens[`lead.${key}`] = value;
  }
  if (opportunityId) {
    const opportunity = await queryOne<Record<string, unknown>>('select * from "Opportunity" where "tenantId" = $1 and id = $2 limit 1', [tenantId, opportunityId], client);
    if (!opportunity) throw new Error("OPPORTUNITY_NOT_FOUND");
    for (const [key, value] of Object.entries(opportunity)) tokens[`opportunity.${key}`] = value;
  }
  return tokens;
}

function redactedSecretConfig(): IntegrationSecretConfig {
  return { apiKey: REDACTED, bearerToken: REDACTED, basicUsername: REDACTED, basicPassword: REDACTED };
}

function buildRequestUrl(integration: { endpointUrl: string; authType: string; config: IntegrationConfig; secretConfig: IntegrationSecretConfig }) {
  const url = new URL(integration.endpointUrl);
  for (const [key, value] of Object.entries(integration.config?.queryParams ?? {})) url.searchParams.set(key, value);
  if (integration.authType === "API_KEY_QUERY") {
    const paramName = integration.config?.apiKeyQueryParamName || "api_key";
    url.searchParams.set(paramName, integration.secretConfig?.apiKey || "");
  }
  return url;
}

function buildRequestHeaders(integration: { authType: string; config: IntegrationConfig; secretConfig: IntegrationSecretConfig }) {
  const headers: Record<string, string> = { "Content-Type": "application/json", ...(integration.config?.headers ?? {}) };
  if (integration.authType === "API_KEY_HEADER") {
    headers[integration.config?.apiKeyHeaderName || "X-API-Key"] = integration.secretConfig?.apiKey || "";
  } else if (integration.authType === "BEARER") {
    headers.Authorization = `Bearer ${integration.secretConfig?.bearerToken || ""}`;
  } else if (integration.authType === "BASIC") {
    const encoded = Buffer.from(`${integration.secretConfig?.basicUsername || ""}:${integration.secretConfig?.basicPassword || ""}`).toString("base64");
    headers.Authorization = `Basic ${encoded}`;
  }
  return headers;
}

function extractExternalRecordId(responseBody: unknown): string | null {
  if (!responseBody || typeof responseBody !== "object" || Array.isArray(responseBody)) return null;
  const record = responseBody as Record<string, unknown>;
  for (const key of ["id", "Id", "ID", "recordId", "leadId", "Message"]) {
    if (typeof record[key] === "string" || typeof record[key] === "number") return String(record[key]);
  }
  return null;
}

function tryParseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

async function customFieldsOf(tenantId: string, object: "LEAD" | "OPPORTUNITY", recordId: string) {
  return (await loadCustomFieldValues(tenantId, object, [recordId])).get(recordId) ?? {};
}

async function resolveExternalPushRequest(
  tenantId: string,
  integration: any,
  leadId: string | null,
  opportunityId: string | null,
) {
  const tokens = await resolvePushTokens(tenantId, leadId, opportunityId);
  const lead = leadId ? { ...Object.fromEntries(Object.entries(tokens).filter(([key]) => key.startsWith("lead.")).map(([key, value]) => [key.slice(5), value])), customFields: await customFieldsOf(tenantId, "LEAD", leadId) } : null;
  const opportunity = opportunityId ? { ownerId: tokens["opportunity.ownerId"], customFields: await customFieldsOf(tenantId, "OPPORTUNITY", opportunityId) } : null;
  const format = isPhoneFormat(integration.config?.phoneFormat) ? integration.config.phoneFormat : undefined; // else the workspace display format
  Object.assign(tokens, withAliases(await recordPhoneTokens(tenantId, { lead, opportunity }, { defaultFormat: format }), PHONE_TOKEN_ALIASES.externalPush));
  const { body, unresolvedTokens, fields } = buildPushBody(integration.config?.payloadTemplate ?? "{}", tokens);
  const method = String(integration.httpMethod || "POST").toUpperCase();
  const url = buildRequestUrl(integration);
  const headers = buildRequestHeaders(integration);
  const redactedIntegration = { ...integration, secretConfig: redactedSecretConfig() };
  // What previews and the push history keep: auth secrets as [REDACTED] and any credential in the
  // endpoint URL itself (userinfo, xapikey=..., token=...) masked.
  const redactedUrl = maskSensitiveUrl(buildRequestUrl(redactedIntegration).toString());
  const redactedHeaders = buildRequestHeaders(redactedIntegration);
  // For the masking of what the caller gets back: what each part of the body was filled from, and
  // what decides the caller's field rules (both records were checked before this ran).
  const reader = (user: TenantUser): PushReader => ({
    user, leadOpen: true, leadName: typeof tokens["lead.name"] === "string" ? tokens["lead.name"] : null,
    opportunityOpen: true, opportunityTypeId: opportunityId ? (tokens["opportunity.opportunityTypeId"] as string | null | undefined) ?? null : undefined,
  });
  return { method, url, headers, redactedUrl, redactedHeaders, body, unresolvedTokens, fields, reader };
}

// Loads a real, active ExternalIntegration scoped to this tenant -- the tenantId filter here IS
// the tenant-isolation check: a leadId/opportunityId from another tenant simply won't resolve in
// resolvePushTokens (also tenant-scoped), so cross-tenant data can never leak into a push.
async function loadActiveIntegration(user: TenantUser, integrationId: string) {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  const integration = await queryOne<any>(
    'select * from "ExternalIntegration" where "tenantId" = $1 and id = $2 and "isActive" = true limit 1',
    [user.tenantId, integrationId],
  );
  if (!integration) throw new Error("INTEGRATION_NOT_FOUND");
  return {
    ...integration,
    endpointUrl: openEndpointUrl(integration.endpointUrl, user.tenantId, integration.id),
    secretConfig: openSecretJson<IntegrationSecretConfig>(integration.secretConfig, integrationSecretContext(user.tenantId, integration.id)),
  };
}

export async function previewExternalIntegrationPush(
  user: TenantUser,
  integrationId: string,
  input: { leadId?: string | null; opportunityId?: string | null },
) {
  await assertTenantModule(user, "DATA_PLATFORM");
  // The record first: a preview answered with the whole merged body for any id of the workspace.
  await assertPushRecordsOpen(user, input.leadId ?? null, input.opportunityId ?? null);
  const integration = await loadActiveIntegration(user, integrationId);
  const resolved = await resolveExternalPushRequest(user.tenantId as string, integration, input.leadId ?? null, input.opportunityId ?? null);
  return {
    method: resolved.method,
    url: resolved.redactedUrl,
    headers: resolved.redactedHeaders,
    // What the caller may see of it: a field hidden from them is shown as hidden. The push itself sends the real values.
    body: maskPushBody(resolved.reader(user), resolved.body, resolved.fields),
    unresolvedTokens: resolved.unresolvedTokens,
    authType: integration.authType,
  };
}

export async function pushExternalIntegration(
  user: TenantUser,
  integrationId: string,
  input: { leadId?: string | null; opportunityId?: string | null },
) {
  await assertTenantModule(user, "DATA_PLATFORM");
  const leadId = input.leadId ?? null;
  const opportunityId = input.opportunityId ?? null;
  // Only a record the sender can open is sent anywhere.
  await assertPushRecordsOpen(user, leadId, opportunityId);
  const integration = await loadActiveIntegration(user, integrationId);
  const resolved = await resolveExternalPushRequest(user.tenantId as string, integration, leadId, opportunityId);

  let status: "SUCCESS" | "FAILED" = "FAILED";
  let responseStatusCode: number | null = null;
  let responseBody: unknown = null;
  let externalRecordId: string | null = null;
  let errorMessage: string | null = null;

  try {
    // SSRF guard, no redirects (the credentials must not follow one), 15 s, at most 256 KB of
    // the answer kept.
    const response = await safeOutboundFetch(resolved.url.toString(), {
      method: resolved.method,
      headers: resolved.headers,
      body: resolved.method === "GET" || resolved.method === "HEAD" ? undefined : JSON.stringify(resolved.body),
    }, { timeoutMs: PUSH_TIMEOUT_MS, maxResponseBytes: PUSH_MAX_RESPONSE_BYTES });
    responseStatusCode = response.status;
    responseBody = response.text ? (response.truncated ? response.text : tryParseJson(response.text)) : null;
    if (response.ok) {
      status = "SUCCESS";
      externalRecordId = extractExternalRecordId(responseBody);
    } else {
      errorMessage = `Request failed with status ${response.status}`;
    }
  } catch (error) {
    // Refused address, timeout or network failure: no status/body at all -- distinct from an
    // HTTP error status, which is handled above.
    errorMessage = error instanceof OutboundTimeoutError ? "Request timed out" : error instanceof Error ? error.message : "Network error";
  }

  const requestPayloadSnapshot = {
    method: resolved.method,
    url: resolved.redactedUrl,
    headers: resolved.redactedHeaders,
    body: resolved.body,
    unresolvedTokens: resolved.unresolvedTokens,
    // What each part of the body was filled from, so the history can hide a part from a reader whose
    // field rules hide that field, also after the template is changed.
    fields: resolved.fields,
  };

  const attempt = await queryOne<any>(
    `insert into "ExternalPushAttempt"
      (id, "tenantId", "integrationId", "leadId", "opportunityId", "requestPayload", "responseStatusCode", "responseBody", "externalRecordId", status, "errorMessage", "createdBy", "createdAt")
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
     returning *`,
    [
      randomUUID(),
      user.tenantId,
      integration.id,
      leadId,
      opportunityId,
      jsonbParam(requestPayloadSnapshot),
      responseStatusCode,
      jsonbParam(responseBody),
      externalRecordId,
      status,
      errorMessage,
      user.id,
      new Date().toISOString(),
    ],
  );

  // The outside system got the real values; the sender gets back what their own field rules show.
  return attempt ? attemptForManager(resolved.reader(user), attempt, resolved.fields) : attempt;
}

export async function listExternalPushAttemptsForRecord(
  user: TenantUser,
  input: { leadId?: string | null; opportunityId?: string | null },
): Promise<any[]> {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "DATA_PLATFORM");
  const leadId = input.leadId ?? null;
  const opportunityId = input.opportunityId ?? null;
  if (!leadId && !opportunityId) return [];
  // Only for someone who can open the record (it used to answer anyone of the workspace, for any id).
  // Partner logins get nothing: a push is the workspace's own business with the outside system.
  if (isPartnerLogin(user)) return [];
  const opened = new Map<string, Promise<boolean>>();
  const canOpen = (type: "LEAD" | "OPPORTUNITY", id: string) => opened.get(`${type}:${id}`) ?? opened.set(`${type}:${id}`, canOpenRecord(user, type, id)).get(`${type}:${id}`)!;
  if ((leadId && !(await canOpen("LEAD", leadId))) || (opportunityId && !(await canOpen("OPPORTUNITY", opportunityId)))) return [];

  const values: unknown[] = [user.tenantId];
  const orClauses: string[] = [];
  if (leadId) {
    values.push(leadId);
    orClauses.push(`ep."leadId" = $${values.length}`);
  }
  if (opportunityId) {
    values.push(opportunityId);
    orClauses.push(`ep."opportunityId" = $${values.length}`);
  }
  const attempts = await query<any>(
    `select ep.*, ei.name as "integrationName", ei.config as "integrationConfig"
     from "ExternalPushAttempt" ep
     left join "ExternalIntegration" ei on ei.id = ep."integrationId"
     where ep."tenantId" = $1 and (${orClauses.join(" or ")})
     order by ep."createdAt" desc
     limit 50`,
    values,
  );
  // Without the Integrations right: that it was sent and how it went, nothing of what was sent.
  if (!hasIntegrationsAccess(user)) return attempts.map(attemptStatusLine);

  // With it: the body by the reader's own field rules. An attempt can carry a second record (a lead's
  // push with one of its opportunities), which this reader may not be able to open.
  const idsOf = (column: "leadId" | "opportunityId") => [...new Set(attempts.map((attempt) => attempt[column]).filter((id): id is string => typeof id === "string"))];
  const opportunityIds = idsOf("opportunityId");
  const typeOf = new Map((opportunityIds.length
    ? await query<{ id: string; opportunityTypeId: string | null }>('select id, "opportunityTypeId" from "Opportunity" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, opportunityIds])
    : []).map((row) => [row.id, row.opportunityTypeId]));
  // The lead's name, to take it out of text where names are hidden from this reader.
  const nameOf = new Map((isFieldHidden(user, "leads", "name") && idsOf("leadId").length
    ? await query<{ id: string; name: string | null }>('select id, name from "Lead" where "tenantId" = $1 and id = any($2::text[])', [user.tenantId, idsOf("leadId")])
    : []).map((row) => [row.id, row.name]));
  return Promise.all(attempts.map(async (attempt) => {
    const reader: PushReader = {
      user,
      leadOpen: !attempt.leadId || await canOpen("LEAD", attempt.leadId), leadName: nameOf.get(attempt.leadId) ?? null,
      opportunityOpen: !attempt.opportunityId || await canOpen("OPPORTUNITY", attempt.opportunityId),
      opportunityTypeId: attempt.opportunityId ? typeOf.get(attempt.opportunityId) ?? null : undefined,
    };
    return attemptForManager(reader, attempt, savedBodyFields(attempt));
  }));
}

// What each part of a saved body was filled from: kept with the attempt since Jan 2027, and read
// from the integration's template as it is today for older ones.
function savedBodyFields(attempt: Record<string, any>): BodyFields {
  const saved = attempt.requestPayload?.fields;
  if (saved && typeof saved === "object" && !Array.isArray(saved)) return saved as BodyFields;
  try {
    const template = attempt.integrationConfig?.payloadTemplate;
    return bodyFieldsOf(JSON.parse(typeof template === "string" && template.trim() ? template : "{}"));
  } catch {
    return {};
  }
}
