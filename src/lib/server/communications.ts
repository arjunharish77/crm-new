import { GROUP_PASS_MS, inGroups } from "@/lib/server/in-groups";
import { redactForLog } from "@/lib/log-redaction";
import { formatPhone, phoneKey, isPhoneFormat, PhoneValidationError } from "@/lib/phone";
import { PHONE_TOKEN_ALIASES, escapeToken, renderTokens, withAliases, type TokenEscape } from "@/lib/phone-token-names";
import { phoneTokenSet } from "@/lib/server/phone-tokens";
import { getPhoneInputCountry } from "@/lib/server/phone";
import { reserveMonthlyMessage } from "@/lib/server/usage-limits";
import { EMERGENCY_STOP_ACTIVE_SQL, EMERGENCY_STOP_REASON, isCommunicationEmergencyStopActive } from "@/lib/server/comm-emergency-stop";
import { randomBytes, randomUUID, timingSafeEqual } from "crypto";
import { getTenantContext, runWithTenantContext } from "@/lib/db/tenant-context";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { query, queryOne, execute, jsonbParam, queryAsSystem, queryOneAsSystem, executeAsSystem, type Queryable } from "@/lib/db/query";
import { createAuditLog } from "@/lib/server/crm";
import { runAutomationsForEvent } from "@/lib/repositories/automations-postgres";
import { refreshNextBestActionsForRecord } from "@/lib/server/next-best-action";
import { enqueueWebhookEvent } from "@/lib/server/webhook-outbox";
import { openSecretJson, readStoredSecret, sealSecret, sealSecretJson, secretJsonKeys, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef } from "@/lib/server/secret-locations";
import { recordCredentialChange, recordSecretReveal } from "@/lib/server/secret-access";
import { mergeSecretBag } from "@/lib/server/secret-bag-merge";
import { enqueueAppEvent } from "@/lib/server/marketplace-events";
import { safeOutboundFetch } from "@/lib/server/safe-fetch";
import { assertSafeSmtpDestination } from "@/lib/server/outbound-request-guard";
import { isPermanentSendError, PermanentSendError, sendSmtpEmail } from "@/lib/server/smtp-sender";
import { isUnclearSendError, nothingWasSent, UnclearSendError } from "@/lib/server/unclear-send";
import { sendConnectorSms, smsAdapter } from "@/lib/server/sms";
import { dltForSms } from "@/lib/server/sms/dlt";
import { NO_DLT } from "@/lib/server/sms/types";
import { SMS_PROVIDERS, cleanSmsConfig, isSmsConnector, smsConfigProblem, type SmsConnectorType } from "@/lib/sms/providers";
import { smsTemplateProblem, smsTemplateSettings } from "@/lib/sms/template-settings";
import { appBaseUrlString } from "@/lib/app-url";
import { getTenantTimeZone, timeZoneFromFeatureFlags, zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { leadMarketingCounts } from "@/lib/server/marketing-frequency";
import { bestEffort } from "@/lib/db/transaction-safety";
import { withUserManagementContext } from "@/lib/server/user-management-context";
import { withTransaction } from "@/lib/db/transaction";
import type { ChangeSource } from "@/lib/change-source";
import { actorUserId, systemActor } from "@/lib/server/system-actor";
import { legacyPreferenceBlock, mirrorLegacyConsent, mirrorLegacySuppression } from "@/lib/server/comm-preferences";
import { phoneChannelBlockedByFlag } from "@/lib/server/contact-flags";
import { EMAIL_ROUTING_SQL, emailRoutingFromRow, readEmailRouting } from "@/lib/server/comm-email-routing-read";
import {
  LEGACY_EMAIL_CONNECTOR_BLOCKED,
  decideLegacyEmailRoute,
  legacyEmailConnectorBlocked,
  legacyEntryRouteFor,
  type EmailRouting,
  type LegacyEmailRouteDecision,
} from "@/lib/communication-routing/email-routing";
import { hideContactsInText, hideContactsInValue, visibleAddress } from "@/lib/server/record-privacy";
import { heldMessageColumn, mergedFieldsPayload, mergedTokenFields, mergeFieldLists, readablePayload, TEXT_LEFT_OUT } from "@/lib/server/merged-fields";
import { UserError } from "@/lib/user-error";

type TenantUser = {
  id: string;
  tenantId: string | null;
  email?: string | null;
};

type Channel = "EMAIL" | "WHATSAPP" | "SMS";

type ProviderInput = {
  id?: string;
  channel: Channel;
  providerType: "SMTP" | "GENERIC_HTTP" | SmsConnectorType;
  name: string;
  config?: Record<string, unknown>;
  secretConfig?: Record<string, unknown>;
  isActive?: boolean;
};

type TemplateInput = {
  id?: string;
  channel: Channel;
  name: string;
  subject?: string | null;
  body: string;
  tokens?: string[];
  metadata?: Record<string, unknown>;
  isActive?: boolean;
};

type SenderIdentityInput = {
  id?: string;
  channel: Channel;
  name: string;
  address: string;
  providerConfigId?: string | null;
  isDefault?: boolean;
  isVerified?: boolean;
  metadata?: Record<string, unknown>;
};

type LawfulBasis = "CONSENT" | "CONTRACT" | "LEGITIMATE_INTEREST" | "LEGAL_OBLIGATION";

type ConsentInput = {
  entityType: string;
  entityId: string;
  channel: Channel;
  status: "OPTED_IN" | "OPTED_OUT";
  source?: string | null;
  lawfulBasis?: LawfulBasis | null;
};

type SuppressionInput = {
  channel: Channel;
  address: string;
  reason?: string | null;
  expiresAt?: string | null;
};

type OutboxInput = {
  channel: Channel;
  recipient: string;
  subject?: string | null;
  body?: string | null;
  templateId?: string | null;
  tokens?: Record<string, unknown>;
  providerConfigId?: string | null;
  senderIdentityId?: string | null;
  sourceType?: string | null;
  sourceId?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  payload?: Record<string, unknown>;
  // The record fields the caller already merged into `subject` and `body` (merged-fields.ts), kept in the
  // message's payload so a person who may not see one of them doesn't read it in the message. Left out for
  // text a person typed, and when it isn't known. A template's own fields are worked out here.
  mergedFields?: string[] | null;
  // The caller wrote `subject`/`body` itself (a manual message, an automation step), with no
  // record values merged in, so {{snippet:key}} in it is expanded. Text that already contains
  // record values must expand snippets before merging them (see expandSnippetsForTenant), or a
  // value like a lead's name could pull in snippets.
  expandSnippets?: boolean;
  // Journey channel-fallback (gap checklist Module 8, item 8): when the primary send is blocked
  // (suppressed/opted-out/fatigue-capped) or later exhausts its retries and reaches FAILED, a
  // fallback send is queued on `fallback.channel` to `fallback.recipient` -- never chained
  // further (a fallback send never carries its own `fallback`). `delayMinutes` only applies to
  // the FAILED-triggered path (processCommunicationOutbox); the blocked-at-enqueue path sends
  // the fallback immediately, since there's nothing left to wait on.
  fallback?: {
    channel: Channel;
    recipient: string;
    subject?: string | null;
    body: string;
    mergedFields?: string[] | null;
    delayMinutes?: number;
    // false = only fire from the delayed, FAILED-branch path (processCommunicationOutbox)
    // once retries are exhausted, never immediately just because the primary send was
    // blocked at enqueue time (suppressed/fatigue-capped/excluded). Defaults to true.
    immediate?: boolean;
  } | null;
  // Per-node throttle/quiet-hours (item 8's "per-channel throttle rules"), embedded directly on
  // the outbox row rather than looked up by sourceId the way MarketingCampaign's own
  // throttle/quietHours already are -- a journey step has no single canonical "campaign row" to
  // look these up from, so the caller (the send_email automation node) resolves and passes them
  // through directly. `throttleKey` scopes the rolling-window send count (e.g. `${automationId}:${nodeId}`).
  deliveryControls?: { throttlePerMinute?: number | null; quietHours?: Record<string, unknown> | null; throttleKey?: string | null } | null;
  // Explicit schedule override, used by the FAILED-triggered fallback path to honor
  // `fallback.delayMinutes` -- defaults to "now" (the existing behavior) when omitted.
  scheduledAt?: string | null;
  // P2 WP-N: for a workspace routed to SES, the producer's declared email category and consent purpose
  // (the automation send_email node's emailCategory / purposeKey). Ignored on the legacy path.
  emailIntent?: { category?: string | null; purposeKey?: string | null } | null;
  /** A verified Communications sender the producer chose (portals). Ignored on the legacy path. */
  commSenderId?: string | null;
  // P2 WP-N: an idempotency key for the routed (SES) intent, when the producer has a natural one.
  idempotencyKey?: string | null;
  // P3 WP-3N: an automation / journey step that sends an approved template version (catalogue, WP-3B) by id
  // through the Communications intent (WP-3C delivery pipeline). Never sent on the legacy path: refused there
  // with TEMPLATE_STEP_REQUIRES_COMMUNICATIONS (the legacy path keeps plain text only).
  templateStep?: boolean;
  // P3 WP-3N / WP-3J: the automation (a journey's own automation for journey steps) that sent the email; the
  // routed WORKFLOW actor carries it so routing rules can match on the workflow. Ignored on the legacy path.
  automationId?: string | null;
};

type DeliveryControls = {
  throttlePerMinute: number;
  quietHours: Record<string, unknown>;
};

function normalizeChannel(channel: unknown): Channel {
  const value = String(channel ?? "").toUpperCase();
  if (value === "EMAIL" || value === "WHATSAPP" || value === "SMS") return value;
  throw new Error("INVALID_COMMUNICATION_CHANNEL");
}

function normalizeAddress(channel: Channel, address: string) {
  const value = String(address ?? "").trim();
  if (!value) throw new UserError("RECIPIENT_REQUIRED", "Enter who this goes to.");
  return channel === "EMAIL" ? value.toLowerCase() : value.replace(/\s+/g, "");
}

// G5: provider secrets are sealed for their own workspace and purpose (AAD), so a value copied to
// another workspace's row or the other column fails to open.
function providerSecretContext(tenantId: string, rowId?: string | null): SecretContext {
  return { purpose: "comm_provider.secret_config", tenantId, ref: credentialRef("comm_provider.secret_config", rowId) };
}
function providerTokenContext(tenantId: string, rowId?: string | null): SecretContext {
  return { purpose: "comm_provider.webhook_token", tenantId, ref: credentialRef("comm_provider.webhook_token", rowId) };
}

function redactProvider(row: any) {
  // secretConfig is a sealed envelope; mask the real key names inside it.
  const { webhookToken: _webhookToken, inserted: _inserted, ...rest } = row;
  const secretKeys = secretJsonKeys(rest.secretConfig, providerSecretContext(row.tenantId, row.id));
  return { ...rest, secretConfig: secretKeys.length ? Object.fromEntries(secretKeys.map((key) => [key, "********"])) : {} };
}

// The connector's own delivery-webhook address (admins paste it into the provider). The token in
// its path is a credential (G5 §3.6): lists and reads carry only `webhookConfigured` and the URL with
// the token masked. The full URL is returned once when the connector is created or the URL is
// replaced, and otherwise only by the audited reveal; each of those writes a REVEAL row. It is
// never written to the audit log.
// 64 hex chars, stored sealed; the webhook route finds the connector by id and compares this.
function newWebhookToken(tenantId: string, rowId?: string | null) {
  return sealSecret(randomBytes(32).toString("hex"), providerTokenContext(tenantId, rowId));
}

export const PROVIDER_WEBHOOK_TOKEN_MASK = "********";

function providerWebhookBase(rowId: string) {
  return `${appBaseUrlString()}/api/communications/webhooks/provider/${encodeURIComponent(rowId)}/`;
}

function providerWebhookUrl(row: { id: string; tenantId: string; webhookToken?: string | null }) {
  let token: string | null = null;
  try {
    token = readStoredSecret(row.webhookToken, providerTokenContext(row.tenantId, row.id));
  } catch {
    token = null;
  }
  return token ? `${providerWebhookBase(row.id)}${token}` : null;
}

function toAdminProvider(row: any) {
  const webhookConfigured = !!row.webhookToken;
  return { ...redactProvider(row), webhookConfigured, webhookUrlMasked: webhookConfigured ? `${providerWebhookBase(row.id)}${PROVIDER_WEBHOOK_TOKEN_MASK}` : null };
}

async function recordProviderWebhookReveal(user: TenantUser, tenantId: string, rowId: string, reason: "create" | "rotate" | "reveal") {
  await recordSecretReveal({ actor: user as any, purpose: "comm_provider.webhook_token", tenantId, rowId, field: "webhookToken", reason });
}

// The only place provider credentials are opened: right before sending.
export function withOpenProviderSecrets<T extends { id?: string; secretConfig?: unknown }>(row: T | null, tenantId: string): (T & { secretConfig: Record<string, any> }) | null {
  if (!row) return null;
  return { ...row, secretConfig: openSecretJson(row.secretConfig, providerSecretContext(tenantId, row.id)) };
}

function extractTokens(text: string) {
  return [...new Set([...text.matchAll(/\{\{\s*([a-zA-Z0-9_.-]+)\s*\}\}/g)].map((match) => match[1]))];
}

// Thin wrapper over the shared renderer: an empty or missing token falls back to its default.
export function renderTemplate(text: string, tokens: Record<string, unknown> = {}, tokenDefaults: Record<string, unknown> = {}, escape: TokenEscape = "none") {
  const merged: Record<string, unknown> = { ...tokenDefaults };
  for (const [key, value] of Object.entries(tokens)) if (value !== undefined && value !== null && value !== "") merged[key] = value;
  return renderTokens(text, merged, { escape });
}

export async function listCommunicationProvidersForTenant(user: TenantUser) {
  const tenantId = requireTenantId(user);
  const rows = await query<any>(
    `select id, "tenantId", channel, "providerType", name, config, "secretConfig", "isActive", "webhookToken", "createdAt", "updatedAt"
     from "CommunicationProviderConfig"
     where "tenantId" = $1
     order by channel asc, name asc`,
    [tenantId],
  );
  return rows.map(toAdminProvider);
}

/** A setting that can't be saved, in words for the person who typed it (the route shows the message). */
export class MessagingSettingError extends Error {
  readonly code = "MESSAGING_SETTING_INVALID";
}

export async function upsertCommunicationProviderForTenant(user: TenantUser, input: ProviderInput) {
  if (input.config?.phoneFormat !== undefined && !isPhoneFormat(input.config.phoneFormat)) throw new PhoneValidationError("Select a valid phone output format.");
  const tenantId = requireTenantId(user);
  const channel = normalizeChannel(input.channel);
  const smsConnector = channel === "SMS" && isSmsConnector(input.providerType) ? input.providerType : null;
  if (!smsConnector && isSmsConnector(input.providerType)) throw new MessagingSettingError("This provider is for SMS only.");
  const providerType = smsConnector ?? (input.providerType === "SMTP" ? "SMTP" : "GENERIC_HTTP");
  const name = String(input.name ?? "").trim();
  if (!name) throw new UserError("PROVIDER_NAME_REQUIRED", "Give the provider a name.");
  // Refuse an SMTP host/port the worker must never connect to when it is saved, not only when sending.
  const smtpHost = String(input.config?.host ?? "").trim();
  if (providerType === "SMTP" && smtpHost) await assertSafeSmtpDestination(smtpHost, Number(input.config?.port ?? 587));
  // P2 WP-N (Q14): once the workspace's legacy email connector is BLOCKED (on SES, rollback window
  // over), an EMAIL connector can't be created or switched on again; saving one as inactive is allowed.
  // WhatsApp and SMS connectors are never affected.
  if (channel === "EMAIL" && input.isActive !== false && legacyEmailConnectorBlocked(emailRoutingFromRow(await queryOne(EMAIL_ROUTING_SQL, [tenantId])).state)) {
    throw new Error(LEGACY_EMAIL_CONNECTOR_BLOCKED);
  }
  const now = new Date().toISOString();
  // G5 §3.6 kept-value protocol: the screen only ever sees saved keys as "********". The input is
  // merged into the stored bag (absent or "********" keeps the stored value, null removes a key, a
  // "********" with nothing stored behind it is refused), so a round trip never writes the marker.
  if (smsConnector) {
    // Only this provider's own keys, without the spaces a copied key often brings along.
    input = { ...input, secretConfig: Object.fromEntries(SMS_PROVIDERS[smsConnector].fields.filter((field) => field.secret && input.secretConfig?.[field.key] != null)
      .map((field) => [field.key, String(input.secretConfig?.[field.key]).trim()])) };
  }
  const hasSecretInput = !!input.secretConfig && typeof input.secretConfig === "object" && Object.values(input.secretConfig).some((value) => value !== undefined);
  const existing = hasSecretInput || channel === "SMS"
    ? await queryOne<{ id: string; secretConfig: unknown; providerType?: string }>(
      `select id, "secretConfig", "providerType" from "CommunicationProviderConfig" where "tenantId" = $1 and channel = $2 and name = $3 limit 1`,
      [tenantId, channel, name],
    )
    : null;
  const rowId = existing?.id || input.id || randomUUID();
  // One provider's keys are never kept for another one.
  const typeChanged = channel === "SMS" && !!existing?.providerType && existing.providerType !== providerType;
  const savedSecrets = () => (existing && !typeChanged ? openSecretJson(existing.secretConfig, providerSecretContext(tenantId, existing.id)) : {});
  const secretMerge = mergeSecretBag(input.secretConfig, savedSecrets);
  const secretsChanged = secretMerge.changed || typeChanged;
  let config = input.config ?? {};
  if (smsConnector) {
    config = cleanSmsConfig(smsConnector, input.config);
    let secrets = secretMerge.bag;
    // Nothing typed: the saved ones have to be there, and readable, or they are asked for again.
    if (!secretMerge.changed) try { secrets = savedSecrets(); } catch { secrets = {}; }
    const problem = smsConfigProblem(smsConnector, config, secrets);
    if (problem) throw new MessagingSettingError(problem);
  }
  const row = await queryOne<any>(
    `insert into "CommunicationProviderConfig"
      (id, "tenantId", channel, "providerType", name, config, "secretConfig", "isActive", "createdBy", "updatedBy", "createdAt", "updatedAt", "webhookToken")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9, $10, $10, $11)
     on conflict ("tenantId", channel, name) do update set
       "providerType" = excluded."providerType",
       config = excluded.config,
       "secretConfig" = case when $12::boolean then excluded."secretConfig" else "CommunicationProviderConfig"."secretConfig" end,
       "isActive" = excluded."isActive",
       "updatedBy" = excluded."updatedBy",
       "updatedAt" = excluded."updatedAt"
     returning id, "tenantId", channel, "providerType", name, config, "secretConfig", "isActive", "webhookToken", "createdAt", "updatedAt", (xmax = 0) as inserted`,
    [
      rowId,
      tenantId,
      channel,
      providerType,
      name,
      config,
      secretsChanged ? sealSecretJson(secretMerge.bag, providerSecretContext(tenantId, rowId)) : {},
      input.isActive !== false,
      user.id,
      now,
      newWebhookToken(tenantId, rowId),
      secretsChanged,
    ],
  );
  if (!row) throw new Error("COMMUNICATION_PROVIDER_UPSERT_FAILED");
  await createAuditLog(user as any, "UPDATE", "COMMUNICATION_PROVIDER", row.id, null, redactProvider(row), { channel }).catch(() => undefined);
  // G5 §3.5: changed secret keys get their own CREDENTIAL_CHANGED row (key names, never values).
  const changedSecretKeys = secretMerge.changedKeys;
  if (changedSecretKeys.length) {
    await recordCredentialChange({ actor: user as any, purpose: "comm_provider.secret_config", tenantId, rowId: row.id, fields: changedSecretKeys }).catch(() => undefined);
  }
  // A new connector's webhook URL is shown once (REVEAL, reason create). If that row can't be
  // written the connector is still saved, without the URL: the admin uses Reveal later.
  if (row.inserted === true) {
    const webhookUrl = providerWebhookUrl(row);
    if (webhookUrl) {
      try {
        await recordProviderWebhookReveal(user, tenantId, row.id, "create");
        return { ...toAdminProvider(row), webhookUrl };
      } catch {
        return toAdminProvider(row);
      }
    }
  }
  return toAdminProvider(row);
}

const TEMPLATE_COLUMNS = `id, "tenantId", channel, name, subject, body, tokens, metadata, version, locale, "approvalStatus",
  "declaredTokens", "tokenDefaults", "lockedHeader", "lockedFooter", "approvedBy", "approvedAt", "isActive", "createdBy", "createdAt", "updatedAt", "editorType"`;

// "Current" = the highest-numbered isActive row per (channel, name, locale) -- editing a
// template inserts a new version rather than overwriting (Module 8 item 12), matching the
// AiPromptTemplate/KnowledgeBaseArticle versioning precedent used elsewhere this session.
export async function listCommunicationTemplatesForTenant(user: TenantUser) {
  const tenantId = requireTenantId(user);
  return query<any>(
    `select distinct on (channel, name, locale) ${TEMPLATE_COLUMNS}
     from "CommunicationTemplate"
     where "tenantId" = $1 and "isActive" = true
     order by channel asc, name asc, locale asc, version desc`,
    [tenantId],
  );
}

export async function listCommunicationTemplateVersionsForTenant(user: TenantUser, channel: Channel, name: string, locale = "en") {
  const tenantId = requireTenantId(user);
  return query<any>(
    `select ${TEMPLATE_COLUMNS} from "CommunicationTemplate"
     where "tenantId" = $1 and channel = $2 and name = $3 and locale = $4
     order by version desc`,
    [tenantId, normalizeChannel(channel), name, locale],
  );
}

export async function listSenderIdentitiesForTenant(user: TenantUser) {
  const tenantId = requireTenantId(user);
  return query<any>(
    `select id, "tenantId", channel, name, address, "providerConfigId", "isDefault", "isVerified", metadata, "createdAt", "updatedAt"
     from "SenderIdentity"
     where "tenantId" = $1 and "kind" is null
     order by channel asc, "isDefault" desc, name asc`,
    [tenantId],
  );
}

export async function upsertSenderIdentityForTenant(user: TenantUser, input: SenderIdentityInput) {
  const tenantId = requireTenantId(user);
  const channel = normalizeChannel(input.channel);
  const name = String(input.name ?? "").trim();
  const address = normalizeAddress(channel, input.address);
  if (!name) throw new UserError("SENDER_IDENTITY_NAME_REQUIRED", "Give the sender a name.");
  const now = new Date().toISOString();
  const row = await withTransaction({ id: user.id, tenantId }, async (tx) => {
    // A failed save must also roll back its default reset. Lock only this tenant/channel so
    // concurrent default/address changes cannot leave multiple defaults or duplicate senders.
    await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`communication-senders:${tenantId}:${channel}`]);
    if (input.providerConfigId) {
      const provider = await queryOne<{ id: string }>(
        `select id from "CommunicationProviderConfig" where "tenantId" = $1 and id = $2 and channel = $3`,
        [tenantId, input.providerConfigId, channel], tx,
      );
      if (!provider) throw new Error("COMMUNICATION_PROVIDER_NOT_FOUND");
    }
    const existing = await queryOne<{ id: string }>(
      `select id from "SenderIdentity"
       where "tenantId" = $1 and channel = $2 and "kind" is null and ${channel === "EMAIL" ? 'address = $3' : `regexp_replace(address, '[^0-9]', '', 'g') = regexp_replace($3, '[^0-9]', '', 'g')`}
       limit 1`,
      [tenantId, channel, address], tx,
    );
    if (input.id && existing && input.id !== existing.id) throw new Error("SENDER_IDENTITY_CONFLICT");
    if (input.isDefault !== false) {
      await query(
        `update "SenderIdentity" set "isDefault" = false, "updatedAt" = $1
         where "tenantId" = $2 and channel = $3 and "kind" is null`,
        [now, tenantId, channel], tx,
      );
    }
    const saved = await queryOne<any>(
    `insert into "SenderIdentity"
      (id, "tenantId", channel, name, address, "providerConfigId", "isDefault", "isVerified", metadata, "createdBy", "createdAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $11)
     on conflict (id) do update set
       name = excluded.name,
       address = excluded.address,
       "providerConfigId" = excluded."providerConfigId",
       "isDefault" = excluded."isDefault",
       "isVerified" = excluded."isVerified",
       metadata = excluded.metadata,
       "updatedAt" = excluded."updatedAt"
     where "SenderIdentity"."tenantId" = excluded."tenantId" and "SenderIdentity".channel = excluded.channel and "SenderIdentity"."kind" is null
     returning id, "tenantId", channel, name, address, "providerConfigId", "isDefault", "isVerified", metadata, "createdAt", "updatedAt"`,
    [
      input.id || existing?.id || randomUUID(),
      tenantId,
      channel,
      name,
      address,
      input.providerConfigId || null,
      input.isDefault !== false,
      input.isVerified === true,
      input.metadata ?? {},
      user.id,
      now,
    ], tx,
    );
    if (!saved) throw new Error("SENDER_IDENTITY_NOT_FOUND");
    return saved;
  });
  await createAuditLog(user as any, "UPDATE", "SENDER_IDENTITY", row.id, null, row, { channel }).catch(() => undefined);
  return row;
}

export async function listCommunicationSuppressionsForTenant(user: TenantUser) {
  const tenantId = requireTenantId(user);
  const rows = await query<any>(
    `select id, "tenantId", channel, address, reason, "createdAt"
     from "CommunicationSuppression"
     where "tenantId" = $1
     order by "createdAt" desc
     limit 500`,
    [tenantId],
  );
  return rows.map((row) => ({ ...row, address: visibleAddress(user as any, row.address), reason: hideContactsInText(user as any, row.reason) }));
}

export async function upsertCommunicationConsentForTenant(user: TenantUser, input: ConsentInput) {
  const tenantId = requireTenantId(user);
  const channel = normalizeChannel(input.channel);
  const entityType = String(input.entityType ?? "").trim().toUpperCase();
  const entityId = String(input.entityId ?? "").trim();
  if (!entityType || !entityId) throw new UserError("CONSENT_ENTITY_REQUIRED", "Choose whose consent this is.");
  const status = input.status === "OPTED_OUT" ? "OPTED_OUT" : "OPTED_IN";
  const now = new Date().toISOString();
  const row = await queryOne<any>(
    `insert into "CommunicationConsent"
      (id, "tenantId", "entityType", "entityId", channel, status, source, "lawfulBasis", "capturedAt", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
     on conflict ("tenantId", "entityType", "entityId", channel) do update set
       status = excluded.status,
       source = excluded.source,
       "lawfulBasis" = excluded."lawfulBasis",
       "updatedAt" = excluded."updatedAt"
     returning id, "tenantId", "entityType", "entityId", channel, status, source, "lawfulBasis", "capturedAt", "updatedAt"`,
    [randomUUID(), tenantId, entityType, entityId, channel, status, input.source || "MANUAL", input.lawfulBasis || null, now],
  );
  if (!row) throw new Error("COMMUNICATION_CONSENT_UPSERT_FAILED");
  // CommunicationConsent itself is upsert-only (one row per tenant+entity+channel, prior
  // state overwritten) -- this is the real, append-only "channel consent history" the
  // checklist names, independent of whatever AuditLog happens to retain generically.
  await execute(
    `insert into "CommunicationConsentHistory" (id, "tenantId", "entityType", "entityId", channel, status, "lawfulBasis", source, "changedBy", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [randomUUID(), tenantId, entityType, entityId, channel, status, input.lawfulBasis || null, input.source || "MANUAL", user.id, now],
  );
  // P2 WP-H: the consent record (0181) is the source of truth both send paths read; mirror into it.
  await mirrorLegacyConsent({ tenantId, entityType, entityId, channel, status, lawfulBasis: input.lawfulBasis || null, source: "LEGACY_ADMIN", actorUserId: user.id });
  await createAuditLog(user as any, "UPDATE", "COMMUNICATION_CONSENT", row.id, null, row, { channel, entityType, entityId }).catch(() => undefined);
  return row;
}

// Current consent per channel for one record (one row per channel that has been recorded).
export async function listCurrentConsentForTenant(user: TenantUser, entityType: string, entityId: string) {
  const tenantId = requireTenantId(user);
  return query(
    `select channel, status, "lawfulBasis", source, "capturedAt", "updatedAt"
     from "CommunicationConsent"
     where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3`,
    [tenantId, entityType.toUpperCase(), entityId],
  );
}

export async function listConsentHistoryForTenant(user: TenantUser, entityType: string, entityId: string) {
  const tenantId = requireTenantId(user);
  return query(
    `select id, channel, status, "lawfulBasis", source, "changedBy", "createdAt"
     from "CommunicationConsentHistory"
     where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3
     order by "createdAt" desc`,
    [tenantId, entityType.toUpperCase(), entityId],
  );
}

export async function suppressCommunicationAddressForTenant(user: TenantUser, input: SuppressionInput) {
  const tenantId = requireTenantId(user);
  const channel = normalizeChannel(input.channel);
  const address = channel === "EMAIL" ? normalizeAddress(channel, input.address) : formatPhone(input.address, "E164", await getPhoneInputCountry(tenantId, input.address));
  const now = new Date().toISOString();
  const row = await queryOne<any>(
    `insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "expiresAt", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict ("tenantId", channel, address) do update set reason = excluded.reason, "expiresAt" = excluded."expiresAt"
     returning id, "tenantId", channel, address, reason, "expiresAt", "createdAt"`,
    [randomUUID(), tenantId, channel, address, input.reason || "MANUAL", input.expiresAt || null, now],
  );
  if (!row) throw new Error("COMMUNICATION_SUPPRESSION_UPSERT_FAILED");
  // P2 WP-H: mirror email suppressions into the tenant suppression list (0181).
  if (channel === "EMAIL") await mirrorLegacySuppression({ tenantId, address, legacyReason: input.reason || "MANUAL", source: "LEGACY_ADMIN", expiresAt: input.expiresAt || null, createdBy: user.id });
  await createAuditLog(user as any, "CREATE", "COMMUNICATION_SUPPRESSION", row.id, null, row, { channel }).catch(() => undefined);
  return row;
}

// Worker job (communications.processSuppressionExpiry) -- modeled directly on
// processExpiredExportFiles/expireCallRecordings' exact shape. Suppressions created with no
// expiresAt (the default -- a hard bounce or explicit legal hold) are permanent and untouched;
// only ones an admin explicitly time-boxed are ever removed.
// WP07 (F04): BACKGROUND_JOB, disposition B -- deletes expired suppressions across every tenant.
export async function processDueSuppressionExpiry(limit = 100) {
  const processed = await executeAsSystem(
    `delete from "CommunicationSuppression"
     where id = any(
       select id from "CommunicationSuppression" where "expiresAt" is not null and "expiresAt" <= $1 limit $2
     )`,
    [new Date().toISOString(), limit],
  );
  return { processed };
}

type TemplateGovernanceInput = TemplateInput & {
  locale?: string;
  declaredTokens?: string[];
  tokenDefaults?: Record<string, string>;
  lockedHeader?: string | null;
  lockedFooter?: string | null;
};

function findUndeclaredTokens(text: string, declaredTokens: string[]): string[] {
  return extractTokens(text).filter((token) => !declaredTokens.includes(token));
}

// Deliberately does NOT reuse the `PrivilegedActionRequest` approval primitive (used 3x
// elsewhere this session for reassignment/AI-send/case-macro-reply): template approval is a
// content-review gate, not a specific mutating action needing distinct-approver enforcement or
// undo semantics, so it follows the simpler `MarketingCampaign.status`-style plain status flip
// instead. Every edit resets to DRAFT -- a previously APPROVED template must be re-approved
// after any change, which is the entire point of a governance gate.
export async function upsertCommunicationTemplateForTenant(user: TenantUser, input: TemplateGovernanceInput) {
  const tenantId = requireTenantId(user);
  const channel = normalizeChannel(input.channel);
  const name = String(input.name ?? "").trim();
  if (!name || !input.body?.trim()) throw new UserError("TEMPLATE_NAME_BODY_REQUIRED", "Give the template a name and some text.");
  const locale = String(input.locale ?? "en").trim() || "en";
  const tokens = input.tokens?.length ? input.tokens : extractTokens(`${input.subject ?? ""}\n${input.body}`);
  const declaredTokens = input.declaredTokens?.length ? input.declaredTokens : tokens;
  let metadata = input.metadata ?? {};
  if (channel === "SMS" && metadata.sms !== undefined) {
    const problem = smsTemplateProblem(metadata, input.body);
    if (problem) throw new MessagingSettingError(problem);
    const { sms: _typed, ...others } = metadata;
    const sms = smsTemplateSettings(metadata);
    metadata = Object.keys(sms).length ? { ...others, sms } : others;
  }

  // IN-02 (21 Dec 2026): a template designed in Communications › Templates (blocks, rich text or custom
  // HTML) is edited there only. A plain-text save here would add a plain version to its history.
  const existing = await queryOne<{ version: number; editorType?: string | null }>(
    `select max(version) as version, (array_agg("editorType" order by version desc))[1] as "editorType"
       from "CommunicationTemplate" where "tenantId" = $1 and channel = $2 and name = $3 and locale = $4`,
    [tenantId, channel, name, locale],
  );
  if (existing?.editorType && existing.editorType !== "plain") throw new Error("TEMPLATE_DESIGNED_IN_BUILDER");
  const nextVersion = (existing?.version ?? 0) + 1;
  const now = new Date().toISOString();
  const row = await queryOne<any>(
    `insert into "CommunicationTemplate"
      (id, "tenantId", channel, name, subject, body, tokens, metadata, version, locale, "approvalStatus",
       "declaredTokens", "tokenDefaults", "lockedHeader", "lockedFooter", "isActive", "createdBy", "createdAt", "updatedAt")
     values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'DRAFT',$11,$12,$13,$14,$15,$16,$17,$17)
     returning ${TEMPLATE_COLUMNS}`,
    [
      randomUUID(),
      tenantId,
      channel,
      name,
      input.subject || null,
      input.body,
      tokens,
      metadata,
      nextVersion,
      locale,
      declaredTokens,
      input.tokenDefaults ?? {},
      input.lockedHeader || null,
      input.lockedFooter || null,
      input.isActive !== false,
      user.id,
      now,
    ],
  );
  if (!row) throw new Error("COMMUNICATION_TEMPLATE_UPSERT_FAILED");
  await createAuditLog(user as any, "CREATE", "COMMUNICATION_TEMPLATE", row.id, null, { channel, name, version: nextVersion }, { channel, name }).catch(
    () => undefined,
  );
  return { ...row, tokenWarnings: findUndeclaredTokens(`${row.subject ?? ""}\n${row.body}`, declaredTokens) };
}

// Workspace messaging settings (decided 2026-10-03). No row = defaults (approval not required).
export async function getMessagingSettingsForTenant(user: TenantUser) {
  const tenantId = requireTenantId(user);
  const row = await queryOne<any>(
    `select "requireTemplateApproval", "updatedBy", "updatedAt" from "MessagingSettings" where "tenantId" = $1`,
    [tenantId],
  );
  return { requireTemplateApproval: !!row?.requireTemplateApproval, updatedBy: row?.updatedBy ?? null, updatedAt: row?.updatedAt ?? null };
}

export async function updateMessagingSettingsForTenant(user: TenantUser, input: { requireTemplateApproval?: unknown }) {
  const tenantId = requireTenantId(user);
  if (typeof input.requireTemplateApproval !== "boolean") throw new Error("MESSAGING_SETTINGS_INVALID");
  const before = await getMessagingSettingsForTenant(user);
  const now = new Date().toISOString();
  await execute(
    `insert into "MessagingSettings" ("tenantId", "requireTemplateApproval", "updatedBy", "updatedAt")
     values ($1, $2, $3, $4)
     on conflict ("tenantId") do update set "requireTemplateApproval" = excluded."requireTemplateApproval",
       "updatedBy" = excluded."updatedBy", "updatedAt" = excluded."updatedAt"`,
    [tenantId, input.requireTemplateApproval, user.id === "system" ? null : user.id, now],
  );
  const after = await getMessagingSettingsForTenant(user);
  await createAuditLog(user as any, "UPDATE", "MESSAGING_SETTINGS", tenantId, before, after, { requireTemplateApproval: input.requireTemplateApproval }).catch(() => undefined);
  return after;
}

async function templateApprovalRequired(tenantId: string, client?: Queryable) {
  const row = await queryOne<{ requireTemplateApproval: boolean }>(
    `select "requireTemplateApproval" from "MessagingSettings" where "tenantId" = $1`,
    [tenantId],
    client,
  );
  return !!row?.requireTemplateApproval;
}

// Why a template version can't be sent, or null. A Rejected version never sends (owner, 27 Dec 2026);
// Draft and Waiting for approval send unless the workspace requires approval.
async function templateSendRefusal(tenantId: string, statuses: string[], client?: Queryable): Promise<"TEMPLATE_REJECTED" | "TEMPLATE_NOT_APPROVED" | null> {
  if (statuses.includes("REJECTED")) return "TEMPLATE_REJECTED";
  if (statuses.some((status) => status !== "APPROVED") && (await templateApprovalRequired(tenantId, client))) return "TEMPLATE_NOT_APPROVED";
  return null;
}

// Every template version a send uses is checked. Campaigns check this before launching so a launch
// never stops halfway.
export async function assertTemplatesSendableForTenant(tenantId: string, templateIds: Array<string | null | undefined>, client?: Queryable) {
  const ids = [...new Set(templateIds.filter((id): id is string => !!id))];
  if (!ids.length) return;
  const rows = await query<{ id: string; approvalStatus: string }>(
    `select id, "approvalStatus" from "CommunicationTemplate" where "tenantId" = $1 and id = any($2::text[])`,
    [tenantId, ids],
    client,
  );
  const refused = await templateSendRefusal(tenantId, rows.map((row) => row.approvalStatus), client);
  if (refused) throw new Error(refused);
}

// Review order (decided 2026-10-03): Draft -> Waiting for approval -> Approved or Rejected. An Approved
// version stays Approved, and a Rejected one stays Rejected (owner, 27 Dec 2026: it never sends until it
// is corrected and saved again); saving creates a new Draft version. When the workspace requires
// approval, the template's author can't approve it themselves.
const TEMPLATE_APPROVAL_FROM: Record<"PENDING_APPROVAL" | "APPROVED" | "REJECTED", string[]> = {
  PENDING_APPROVAL: ["DRAFT"],
  APPROVED: ["PENDING_APPROVAL"],
  REJECTED: ["PENDING_APPROVAL"],
};

export async function setTemplateApprovalStatusForTenant(
  user: TenantUser,
  templateId: string,
  status: "PENDING_APPROVAL" | "APPROVED" | "REJECTED",
) {
  const tenantId = requireTenantId(user);
  const current = await queryOne<{ approvalStatus: string; createdBy: string | null }>(
    `select "approvalStatus", "createdBy" from "CommunicationTemplate" where "tenantId" = $1 and id = $2`,
    [tenantId, templateId],
  );
  if (!current) throw new Error("COMMUNICATION_TEMPLATE_NOT_FOUND");
  if (status === "APPROVED" && current.createdBy && current.createdBy === user.id && (await templateApprovalRequired(tenantId))) {
    throw new Error("TEMPLATE_SELF_APPROVAL");
  }
  const now = new Date().toISOString();
  // The status guard is part of the update, so two reviewers acting at once can't both win.
  const row = await queryOne<any>(
    `update "CommunicationTemplate"
     set "approvalStatus" = $1,
         "approvedBy" = case when $1 = 'APPROVED' then $2 else "approvedBy" end,
         "approvedAt" = case when $1 = 'APPROVED' then $3::timestamptz else "approvedAt" end,
         "updatedAt" = $3
     where "tenantId" = $4 and id = $5 and "approvalStatus" = any($6::text[])
     returning ${TEMPLATE_COLUMNS}`,
    [status, user.id, now, tenantId, templateId, TEMPLATE_APPROVAL_FROM[status]],
  );
  if (!row) throw new Error("TEMPLATE_APPROVAL_INVALID_TRANSITION");
  await createAuditLog(user as any, "UPDATE", "COMMUNICATION_TEMPLATE", row.id, { approvalStatus: current.approvalStatus }, { approvalStatus: status }, {}).catch(() => undefined);
  return row;
}

export async function listMarketingSnippetsForTenant(user: TenantUser) {
  const tenantId = requireTenantId(user);
  return query<any>(
    `select id, "tenantId", key, body, "createdAt", "updatedAt" from "MarketingSnippet" where "tenantId" = $1 order by key asc`,
    [tenantId],
  );
}

export async function upsertMarketingSnippetForTenant(user: TenantUser, input: { id?: string; key: string; body: string }) {
  const tenantId = requireTenantId(user);
  const key = String(input.key ?? "").trim();
  if (!key || !input.body?.trim()) throw new UserError("SNIPPET_KEY_BODY_REQUIRED", "Give the snippet a key and some text.");
  const now = new Date().toISOString();
  const row = await queryOne<any>(
    `insert into "MarketingSnippet" (id, "tenantId", key, body, "createdBy", "updatedBy", "createdAt", "updatedAt")
     values ($1,$2,$3,$4,$5,$5,$6,$6)
     on conflict ("tenantId", key) do update set body = excluded.body, "updatedBy" = excluded."updatedBy", "updatedAt" = excluded."updatedAt"
     returning id, "tenantId", key, body, "createdAt", "updatedAt"`,
    [input.id || randomUUID(), tenantId, key, input.body, user.id, now],
  );
  if (!row) throw new Error("SNIPPET_UPSERT_FAILED");
  return row;
}

export async function deleteMarketingSnippetForTenant(user: TenantUser, snippetId: string) {
  const tenantId = requireTenantId(user);
  await execute(`delete from "MarketingSnippet" where "tenantId" = $1 and id = $2`, [tenantId, snippetId]);
}

async function substituteSnippets(tenantId: string, text: string, client?: Queryable): Promise<string> {
  const keys = [...new Set([...text.matchAll(/\{\{\s*snippet:([a-zA-Z0-9_.-]+)\s*\}\}/g)].map((match) => match[1]))];
  if (!keys.length) return text;
  const rows = await query<any>(`select key, body from "MarketingSnippet" where "tenantId" = $1 and key = any($2::text[])`, [tenantId, keys], client);
  const map = new Map(rows.map((r: any) => [r.key, r.body]));
  return text.replace(/\{\{\s*snippet:([a-zA-Z0-9_.-]+)\s*\}\}/g, (_match, key) => map.get(key) ?? "");
}

// Locked header/footer (item 12) are appended around the rendered body at send time -- not
// stored merged into the template's own `body` -- so editing the locked section later doesn't
// require re-editing every template that uses it.
async function applyTemplateGovernance(tenantId: string, template: any, body: string, client?: Queryable): Promise<string> {
  let result = body;
  if (template.lockedHeader) result = `${await substituteSnippets(tenantId, template.lockedHeader, client)}\n${result}`;
  if (template.lockedFooter) result = `${result}\n${await substituteSnippets(tenantId, template.lockedFooter, client)}`;
  return result;
}

// Expands {{snippet:key}} in text someone wrote (a campaign body, a template). Call it before
// merging record values into the text, so a value can't pull in snippets.
export async function expandSnippetsForTenant(tenantId: string, text: string, client?: Queryable) {
  return substituteSnippets(tenantId, text, client);
}

export async function isSuppressed(tenantId: string, channel: Channel, recipient: string, client?: Queryable) {
  if (channel !== "EMAIL") recipient = formatPhone(recipient, "E164", await getPhoneInputCountry(tenantId, recipient, client));
  const row = await queryOne<any>(
    `select id from "CommunicationSuppression"
     where "tenantId" = $1 and channel = $2 and ${channel === "EMAIL" ? 'address = $3' : `regexp_replace(address, '[^0-9]', '', 'g') = regexp_replace($3, '[^0-9]', '', 'g')`}
     limit 1`,
    [tenantId, channel, recipient],
    client,
  );
  return !!row;
}

export async function isOptedOut(tenantId: string, channel: Channel, entityType?: string | null, entityId?: string | null, client?: Queryable) {
  if (!entityType || !entityId) return false;
  const row = await queryOne<any>(
    `select status from "CommunicationConsent"
     where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3 and channel = $4
     limit 1`,
    [tenantId, entityType, entityId, channel],
    client,
  );
  return row?.status === "OPTED_OUT";
}

// Contact fatigue governance (gap checklist Module 8, item 10). Both checks are scoped to
// marketing-originated sends only (queueCommunicationForTenant only calls these for
// sourceType MARKETING_CAMPAIGN/AUTOMATION) -- transactional/system communications sharing the
// same outbox (password resets, case replies, report deliveries) must never be capped or
// blackout-blocked.
// MF-01 (owner, 21 Dec 2026): a no-marketing date runs midnight to midnight in the WORKSPACE time zone
// (it used to be UTC, so an IST date ran 05:30 to 05:30). The zone comes in the same query.
export function exclusionWindowToday(timeZone: string, now = new Date()): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

async function checkExclusionWindow(tenantId: string, client?: Queryable): Promise<string | null> {
  const settings = await queryOne<any>(
    `select f."exclusionWindows", c."featureFlags"
       from "MarketingFatigueSettings" f left join "TenantConfig" c on c."tenantId" = f."tenantId"
      where f."tenantId" = $1`,
    [tenantId],
    client,
  );
  const windows: Array<{ startDate?: string; endDate?: string; reason?: string }> = settings?.exclusionWindows ?? [];
  const today = exclusionWindowToday(timeZoneFromFeatureFlags(settings?.featureFlags));
  const active = windows.find((w) => w?.startDate && w?.endDate && w.startDate <= today && today <= w.endDate);
  return active ? active.reason || "EXCLUSION_WINDOW" : null;
}

async function checkFatigueCap(
  tenantId: string,
  channel: Channel,
  entityType?: string | null,
  entityId?: string | null,
  client?: Queryable,
): Promise<string | null> {
  if (!entityType || !entityId) return null;
  const settings = await queryOne<any>(
    `select "dailyCapPerContact", "weeklyCapPerContact", "monthlyCapPerContact", "channelCaps"
     from "MarketingFatigueSettings" where "tenantId" = $1`,
    [tenantId],
    client,
  );
  if (!settings) return null;
  const channelCap = Number((settings.channelCaps ?? {})[channel]);
  const checks: Array<{ label: string; sinceMs: number; cap: number | null; channelScoped?: boolean }> = [
    { label: "DAILY_CAP", sinceMs: 24 * 60 * 60 * 1000, cap: settings.dailyCapPerContact ? Number(settings.dailyCapPerContact) : null },
    { label: "WEEKLY_CAP", sinceMs: 7 * 24 * 60 * 60 * 1000, cap: settings.weeklyCapPerContact ? Number(settings.weeklyCapPerContact) : null },
    { label: "MONTHLY_CAP", sinceMs: 30 * 24 * 60 * 60 * 1000, cap: settings.monthlyCapPerContact ? Number(settings.monthlyCapPerContact) : null },
    {
      label: "CHANNEL_DAILY_CAP",
      sinceMs: 24 * 60 * 60 * 1000,
      cap: Number.isFinite(channelCap) && channelCap > 0 ? channelCap : null,
      channelScoped: true,
    },
  ];
  // One limit per lead whichever way a WhatsApp message goes out (owner's answer 12, 25 Dec 2026). For a lead,
  // each limit also counts the templates that campaigns and automations sent through the workspace's own
  // WhatsApp account: the limits over every channel always, WhatsApp's own daily limit when this message is a
  // WhatsApp one. The counting is the account route's own (leadMarketingCounts), so the two routes agree.
  // A message about an opportunity goes to its lead's phone or email, so it counts, and is stopped, by that
  // lead's limit (campaigns and journeys for opportunities, owner decision, 27 Dec 2026).
  if (entityType === "LEAD" || entityType === "OPPORTUNITY") {
    if (!checks.some((check) => check.cap)) return null;
    if (entityType === "OPPORTUNITY") {
      const leadId = (await queryOne<{ leadId: string | null }>(`select "leadId" from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, entityId], client))?.leadId;
      if (!leadId) return null;
      entityId = leadId;
    }
    const have = (await leadMarketingCounts(tenantId, [entityId], channel, client)).get(entityId) ?? { day: 0, week: 0, month: 0, channelDay: 0 };
    const counted: Record<string, number> = { DAILY_CAP: have.day, WEEKLY_CAP: have.week, MONTHLY_CAP: have.month, CHANNEL_DAILY_CAP: have.channelDay };
    return checks.find((check) => check.cap && counted[check.label] >= check.cap)?.label ?? null;
  }
  for (const check of checks) {
    if (!check.cap) continue;
    const since = new Date(Date.now() - check.sinceMs).toISOString();
    const row = await queryOne<{ count: number }>(
      `select count(*)::int as count
       from "CommunicationOutbox"
       where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3
         and "createdAt" >= $4
         and status <> 'SUPPRESSED'
         ${check.channelScoped ? `and channel = $5` : ""}`,
      check.channelScoped ? [tenantId, entityType, entityId, since, channel] : [tenantId, entityType, entityId, since],
      client,
    );
    if ((row?.count ?? 0) >= check.cap) return check.label;
  }
  return null;
}

export async function getFatigueSettingsForTenant(user: TenantUser) {
  await assertTenantModule(user, "MARKETING");
  const tenantId = requireTenantId(user);
  const row = await queryOne<any>(`select * from "MarketingFatigueSettings" where "tenantId" = $1`, [tenantId]);
  return (
    row ?? {
      tenantId,
      dailyCapPerContact: null,
      weeklyCapPerContact: null,
      monthlyCapPerContact: null,
      channelCaps: {},
      exclusionWindows: [],
    }
  );
}

export async function upsertFatigueSettingsForTenant(
  user: TenantUser,
  input: {
    dailyCapPerContact?: number | null;
    weeklyCapPerContact?: number | null;
    monthlyCapPerContact?: number | null;
    channelCaps?: Record<string, number>;
    exclusionWindows?: Array<{ startDate: string; endDate: string; reason?: string }>;
  },
) {
  await assertTenantModule(user, "MARKETING");
  const tenantId = requireTenantId(user);
  const row = await queryOne<any>(
    `insert into "MarketingFatigueSettings"
      ("tenantId", "dailyCapPerContact", "weeklyCapPerContact", "monthlyCapPerContact", "channelCaps", "exclusionWindows", "updatedBy", "updatedAt")
     values ($1, $2, $3, $4, $5, $6, $7, now())
     on conflict ("tenantId") do update set
       "dailyCapPerContact" = excluded."dailyCapPerContact",
       "weeklyCapPerContact" = excluded."weeklyCapPerContact",
       "monthlyCapPerContact" = excluded."monthlyCapPerContact",
       "channelCaps" = excluded."channelCaps",
       "exclusionWindows" = excluded."exclusionWindows",
       "updatedBy" = excluded."updatedBy",
       "updatedAt" = now()
     returning *`,
    [
      tenantId,
      input.dailyCapPerContact ?? null,
      input.weeklyCapPerContact ?? null,
      input.monthlyCapPerContact ?? null,
      input.channelCaps ?? {},
      jsonbParam(input.exclusionWindows ?? []),
      user.id,
    ],
  );
  if (!row) throw new Error("FATIGUE_SETTINGS_UPSERT_FAILED");
  await createAuditLog(user as any, "UPDATE", "MARKETING_FATIGUE_SETTINGS", tenantId, null, row, {}).catch(() => undefined);
  return row;
}

// PHONE deliberately kept out of the EMAIL/WHATSAPP/SMS `Channel` union above -- that type
// also gates CommunicationProviderConfig/CommunicationTemplate/the outbox pipeline, none of
// which have any PHONE-specific sending logic, so widening it there would let a "PHONE
// provider"/"PHONE template" be created that silently does nothing. These two functions reuse
// the exact same CommunicationSuppression/CommunicationConsent tables (their channel CHECK
// constraint was widened to include PHONE specifically for this reuse) without going through
// the shared Channel-typed API at all -- narrow, telephony-specific entry points instead of
// a broad type change with a real footgun.
export async function isPhoneSuppressed(tenantId: string, phoneNumber: string, client?: Queryable) {
  const normalized = phoneKey(phoneNumber, await getPhoneInputCountry(tenantId, phoneNumber, client));
  if (!normalized) return true;
  const row = await queryOne<any>(
    `select id from "CommunicationSuppression" where "tenantId" = $1 and channel = 'PHONE' and regexp_replace(address, '[^0-9]', '', 'g') = regexp_replace($2, '[^0-9]', '', 'g') limit 1`,
    [tenantId, normalized],
    client,
  );
  return !!row;
}

export async function isPhoneOptedOut(tenantId: string, entityType?: string | null, entityId?: string | null, client?: Queryable) {
  if (!entityType || !entityId) return false;
  const row = await queryOne<any>(
    `select status from "CommunicationConsent" where "tenantId" = $1 and "entityType" = $2 and "entityId" = $3 and channel = 'PHONE' limit 1`,
    [tenantId, entityType, entityId],
    client,
  );
  return row?.status === "OPTED_OUT";
}

async function getTemplate(tenantId: string, templateId: string, client?: Queryable) {
  return queryOne<any>(
    `select id, channel, subject, body, "tokenDefaults", "lockedHeader", "lockedFooter", "approvalStatus", "editorType",
            coalesce(jsonb_array_length(case when jsonb_typeof("variableSchema") = 'array' then "variableSchema" else '[]'::jsonb end), 0) as "variableCount"
     from "CommunicationTemplate"
     where "tenantId" = $1 and id = $2 and "isActive" = true
     limit 1`,
    [tenantId, templateId],
    client,
  );
}

// `client` lets a caller running inside its own transaction (the automation engine's
// send_email/WhatsApp/SMS action node) queue through this exact same consent/suppression
// path with the insert scoped to that transaction, instead of duplicating the checks.
export async function queueCommunicationForTenant(user: TenantUser, input: OutboxInput, client?: Queryable): Promise<any> {
  if (client) return queueCommunicationOnClient(user, input, client);
  return withUserManagementContext(requireTenantId(user), user, context => withTransaction(context, tx => queueCommunicationOnClient(user, input, tx)));
}

async function queueCommunicationOnClient(user: TenantUser, input: OutboxInput, client?: Queryable): Promise<any> {
  const tenantId = requireTenantId(user);
  const channel = normalizeChannel(input.channel);
  const recipient = channel === "EMAIL" ? normalizeAddress(channel, input.recipient) : formatPhone(input.recipient, "E164", await getPhoneInputCountry(tenantId, input.recipient, client));
  // P2 WP-A: the platform emergency stop comes first (spec §4: platform safety). A message asked for
  // while it is active is recorded as SUPPRESSED with reason COMMUNICATIONS_PAUSED and is never sent
  // later, whatever the caller (API, workflow, campaign, case, report). Read on this transaction.
  const paused = await isCommunicationEmergencyStopActive(client);
  // P3 WP-3K hook (owner/coordinator 2026-12-14): an ENFORCED reputation state holds the workspace on
  // this path too, like the stop: PAUSED holds everything, RESTRICTED holds marketing sources only.
  // Recorded as SUPPRESSED with REPUTATION_PAUSED / REPUTATION_RESTRICTED; never thrown here.
  const reputationHold = paused ? null : await legacyReputationHold(tenantId, input.sourceType, client, channel);

  // P2 WP-N (Q14): the workspace's email route, decided once for this message (P0 invariant 3). Routed
  // email goes through WP-J's intent path and never reaches the B10 SMTP/HTTP connector.
  if (channel === "EMAIL") {
    const routing = client ? await readEmailRouting(client, tenantId) : emailRoutingFromRow(await queryOne(EMAIL_ROUTING_SQL, [tenantId]));
    const decision = decideLegacyEmailRoute(routing, { tenantId, recipient, userId: actorUserId(user), source: legacyEntryRouteFor(input.sourceType).canarySource });
    if (decision.route === "COMM_SERVICE") return queueRoutedEmail(user, tenantId, recipient, input, routing, decision, paused ? EMERGENCY_STOP_REASON : reputationHold, client);
    // P3 WP-3N: a template-version step needs the Communications path (the legacy path keeps plain text only).
    if (input.templateStep) throw new Error("TEMPLATE_STEP_REQUIRES_COMMUNICATIONS");
  }

  // B16 (legacy path only; a routed message ignores the legacy provider/sender ids): a chosen
  // provider/sender must be this workspace's and on this message's channel (IDs are global keys; the
  // worker would otherwise silently fall back to the default at send time).
  if (input.providerConfigId && !(await queryOne('select id from "CommunicationProviderConfig" where "tenantId" = $1 and id = $2 and channel = $3', [tenantId, input.providerConfigId, channel], client))) {
    throw new Error("COMMUNICATION_PROVIDER_NOT_FOUND");
  }
  // P2 WP-J (WP-G finding): a Communications (SES) sender ("kind" set) is never usable on this legacy
  // path, so B10 can't send it through the tenant's own SMTP/HTTP provider.
  if (input.senderIdentityId && !(await queryOne('select id from "SenderIdentity" where "tenantId" = $1 and id = $2 and channel = $3 and "kind" is null', [tenantId, input.senderIdentityId, channel], client))) {
    throw new Error("SENDER_IDENTITY_NOT_FOUND");
  }
  const blockReason = !paused && !reputationHold ? await legacyRecipientBlock(tenantId, channel, recipient, input, client) : null;
  const suppressed = !!blockReason;

  // Fatigue/exclusion-window checks only apply to marketing-originated sends -- never to
  // transactional/system communications sharing the same outbox.
  let fatigueReason: string | null = null;
  if (!paused && !reputationHold && !suppressed && (input.sourceType === "MARKETING_CAMPAIGN" || input.sourceType === "AUTOMATION")) {
    fatigueReason = (await checkExclusionWindow(tenantId, client)) || (await checkFatigueCap(tenantId, channel, input.entityType, input.entityId, client));
  }
  let blocked = paused || !!reputationHold || suppressed || !!fatigueReason;

  const { subject, body, mergedFields } = await legacyMessageContent(tenantId, channel, input, client, false);
  // Monthly message limit (Module 21): reserved only for a send that would otherwise go out, and
  // only after validation, in the caller's transaction -- so a refused or rolled-back send never
  // consumes the allowance. A send over the limit is recorded as SUPPRESSED with the reason.
  let limitReason: string | null = null;
  if (!blocked && !(await reserveMonthlyMessage(tenantId, input.sourceType, client))) {
    limitReason = "MONTHLY_MESSAGE_LIMIT_REACHED";
    blocked = true;
  }
  const now = new Date().toISOString();
  const payload = {
    ...(input.payload ?? {}),
    ...(input.fallback ? { fallback: input.fallback } : {}),
    ...(input.deliveryControls ? { deliveryControls: input.deliveryControls } : {}),
    ...mergedFieldsPayload(mergedFields),
  };
  const row = await queryOne<any>(
    `insert into "CommunicationOutbox"
      (id, "tenantId", channel, "providerConfigId", "senderIdentityId", "templateId", recipient, subject, body,
       payload, status, "nextAttemptAt", "sourceType", "sourceId", "entityType", "entityId", "createdBy", "createdAt", "updatedAt", dispatcher)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $18, 'LEGACY')
     returning id, "tenantId", channel, recipient, subject, body, payload, status, attempts, "nextAttemptAt",
               "sourceType", "sourceId", "entityType", "entityId", "createdAt", "updatedAt"`,
    [
      randomUUID(),
      tenantId,
      channel,
      input.providerConfigId || null,
      input.senderIdentityId || null,
      input.templateId || null,
      recipient,
      subject,
      body,
      payload,
      blocked ? "SUPPRESSED" : "QUEUED",
      input.scheduledAt || now,
      input.sourceType || null,
      input.sourceId || null,
      input.entityType || null,
      input.entityId || null,
      // B17: system work (worker fallback, inbound acknowledgement, survey) has no User row.
      actorUserId(user),
      now,
    ],
    client,
  );
  if (!row) throw new Error("COMMUNICATION_OUTBOX_INSERT_FAILED");
  await logMessageActivity(client, (activities, tx) => activities.createMessageActivity({
    tenantId, outboxId: row.id, channel, entityType: row.entityType, entityId: row.entityId, recipient,
    subject, body, status: row.status, sourceType: row.sourceType, sourceId: row.sourceId, createdBy: actorUserId(user),
    changeSource: (user as { changeSource?: ChangeSource | null }).changeSource ?? null,
  }, tx));
  if (blocked) {
    await recordDeliveryEvent(
      tenantId,
      row.id,
      channel,
      "SUPPRESSED",
      paused ? { reason: EMERGENCY_STOP_REASON } : reputationHold ? { reason: reputationHold } : fatigueReason || limitReason ? { reason: fatigueReason ?? limitReason }
        : blockReason && blockReason !== "SUPPRESSED" ? { reason: blockReason } : {},
      input.entityType,
      input.entityId,
      client,
    );
    // Immediate fallback-on-block (item 8): a fallback send never carries its own `fallback`,
    // so this never chains further than one hop.
    // No fallback while paused (or held by reputation): it would be blocked by the same hold.
    if (!paused && !reputationHold && input.fallback && input.fallback.immediate !== false) {
      const fallback = input.fallback;
      await bestEffort(client, "communication_fallback", (c) => queueCommunicationForTenant(
        user,
        {
          channel: fallback.channel,
          recipient: fallback.recipient,
          subject: fallback.subject ?? null,
          body: fallback.body,
          mergedFields: fallback.mergedFields,
          sourceType: input.sourceType,
          sourceId: input.sourceId,
          entityType: input.entityType,
          entityId: input.entityId,
          payload: { fallbackFromOutboxId: row.id, fallbackReason: fatigueReason || "SUPPRESSED" },
        },
        c,
      ));
    }
  }
  return row;
}

// The message text the legacy producer asked for: a plain template rendered with legacy tokens,
// snippets and template governance, or the caller's own text. A new-model template (blocks / rich
// text / custom HTML, or declared variables bound to record fields) can't be rendered here: refused on
// the legacy path (TEMPLATE_REQUIRES_COMMUNICATIONS_PATH), passed by id on the routed (SES) path.
async function legacyMessageContent(tenantId: string, channel: Channel, input: OutboxInput, client: Queryable | undefined, allowNewModel: boolean) {
  let subject = input.subject ?? null;
  let body = input.body ?? "";
  let mergedFields = input.mergedFields ?? undefined;
  if (input.templateId) {
    const template = await getTemplate(tenantId, input.templateId, client);
    if (!template) throw new Error("COMMUNICATION_TEMPLATE_NOT_FOUND");
    if (template.channel !== channel) throw new UserError("TEMPLATE_CHANNEL_MISMATCH", "This template is for another channel. Choose one made for this channel.");
    // P2 WP-J / P3 WP-3B: this legacy path renders only the plain `body` with legacy tokens. A template
    // of the new model (blocks / rich text / custom HTML, or one that declares variables bound to record
    // fields) would go out with defaults instead of record values, so it is refused with a stable
    // code. Such templates are sent through the Communications path (comm-send-intent.ts).
    if ((template.editorType ?? "plain") !== "plain" || Number(template.variableCount ?? 0) > 0) {
      if (allowNewModel) return { subject: null, body: "", mergedFields: undefined, newModelTemplateId: String(template.id) };
      throw new Error("TEMPLATE_REQUIRES_COMMUNICATIONS_PATH");
    }
    const refused = await templateSendRefusal(tenantId, [template.approvalStatus], client);
    if (refused) throw new Error(refused);
    // Snippets expand in the template's own text before tokens are filled in (they used to expand
    // afterwards, so a token value such as a lead's name could pull in a snippet).
    const templateSubject = template.subject ? await substituteSnippets(tenantId, template.subject, client) : null;
    const templateBody = await substituteSnippets(tenantId, template.body, client);
    // The caller's own subject stays when the template has none: its fields are the caller's to name.
    mergedFields = mergeFieldLists(mergedTokenFields([templateSubject, templateBody], input.tokens ?? {}), templateSubject || !subject ? [] : mergedFields);
    subject = templateSubject ? renderTemplate(templateSubject, input.tokens, template.tokenDefaults, channel === "EMAIL" ? "header" : "none") : subject;
    // Email goes out as text/plain, so merged values are not HTML-escaped.
    body = renderTemplate(templateBody, input.tokens, template.tokenDefaults, "none");
    body = await applyTemplateGovernance(tenantId, template, body, client);
  } else if (input.expandSnippets) {
    if (subject) subject = await substituteSnippets(tenantId, subject, client);
    body = await substituteSnippets(tenantId, body, client);
  }
  if (!body.trim()) throw new Error("COMMUNICATION_BODY_REQUIRED");
  return { subject, body, mergedFields, newModelTemplateId: null as string | null };
}

// P3 WP-3K hook: the legacy sources that count as marketing (fatigue caps, unsubscribe footer).
const LEGACY_MARKETING_SOURCE_TYPES = new Set(["MARKETING_CAMPAIGN", "MARKETING_CAMPAIGN_TEST", "AUTOMATION"]);
export const REPUTATION_HOLD_REASONS = { PAUSED: "REPUTATION_PAUSED", RESTRICTED: "REPUTATION_RESTRICTED" } as const;

/**
 * Pure: the hold reason for one legacy message, from the workspace's ENFORCED reputation state. The WP-3K
 * state is about EMAIL reputation (the shared SES account), so it holds email only (coordinator ruling,
 * P2 LEDGER WP-N entry): PAUSED holds every email, RESTRICTED holds marketing email; WhatsApp and SMS are
 * never held by it. `channel` defaults to EMAIL for callers that only send email.
 */
export function legacyReputationHoldFor(state: string | null | undefined, sourceType: string | null | undefined, channel: string = "EMAIL"): string | null {
  if (String(channel).toUpperCase() !== "EMAIL") return null;
  if (state === "PAUSED") return REPUTATION_HOLD_REASONS.PAUSED;
  if (state === "RESTRICTED" && LEGACY_MARKETING_SOURCE_TYPES.has(String(sourceType ?? "").toUpperCase())) return REPUTATION_HOLD_REASONS.RESTRICTED;
  return null;
}

/**
 * The workspace's enforced reputation state through WP-3K's exported read (checkSendingAllowance; its
 * `state` is the ENFORCED workspace state: observe mode never sets it), on the caller's own transaction.
 * Email only (legacyReputationHoldFor): WhatsApp and SMS are not read or held.
 */
async function legacyReputationHold(tenantId: string, sourceType: string | null | undefined, client?: Queryable, channel: string = "EMAIL"): Promise<string | null> {
  if (String(channel).toUpperCase() !== "EMAIL") return null;
  const { checkSendingAllowance } = await import("@/lib/server/comm-reputation");
  const reader: Queryable = client ?? ({ query: async (sql: string, params?: unknown[]) => ({ rows: await query(sql, params ?? []) }) } as unknown as Queryable);
  const decision = await checkSendingAllowance(reader, { tenantId, category: "TRANSACTIONAL", count: 1 });
  return legacyReputationHoldFor(decision.state, sourceType, channel);
}

/** A Queryable over the ambient query path, for the rare caller without a transaction. */
function ambientReader(client?: Queryable): Queryable {
  return client ?? ({ query: async (sql: string, params?: unknown[]) => ({ rows: await query(sql, params ?? []) }) } as unknown as Queryable);
}

const LEAD_RECORD_TYPES = new Set(["LEAD", "OPPORTUNITY"]);

/**
 * The recipient-level refusal of one legacy message, at enqueue and again at claim (owner decision 14
 * Dec 2026, do-not-contact flags):
 *   - the legacy suppression list for the channel (address; WhatsApp/SMS STOP replies, legacy email rows):
 *     SUPPRESSED;
 *   - a record that is not a lead or an opportunity keeps the legacy per-record opt-out (OPTED_OUT); for
 *     leads and opportunities those opt-outs became the flags (migration 0197);
 *   - EMAIL: the WP-H suppression list and the Do not Email flag (legacyPreferenceBlock): SUPPRESSED /
 *     DO_NOT_EMAIL;
 *   - SMS / WHATSAPP: the lead's Do not SMS / Do not WhatsApp flag (an opportunity reads its lead; no record:
 *     any lead with this number): DO_NOT_SMS / DO_NOT_WHATSAPP.
 */
async function legacyRecipientBlock(tenantId: string, channel: Channel, recipient: string, message: { entityType?: string | null; entityId?: string | null; sourceType?: string | null }, client?: Queryable): Promise<string | null> {
  if (await isSuppressed(tenantId, channel, recipient, client)) return "SUPPRESSED";
  const recordType = String(message.entityType ?? "").toUpperCase();
  const entity = message.entityType && message.entityId ? { entityType: recordType, entityId: String(message.entityId) } : null;
  if (entity && !LEAD_RECORD_TYPES.has(recordType) && (await isOptedOut(tenantId, channel, message.entityType, message.entityId, client))) return "OPTED_OUT";
  if (channel === "EMAIL") return legacyPreferenceBlock(tenantId, channel, recipient, message.sourceType, entity, client);
  const flag = channel === "SMS" ? "doNotSms" : "doNotWhatsapp";
  if (await phoneChannelBlockedByFlag(ambientReader(client), tenantId, flag, { entity, phone: recipient })) return channel === "SMS" ? "DO_NOT_SMS" : "DO_NOT_WHATSAPP";
  return null;
}

/**
 * Review I-3: what the routed (SES) intent needs from a legacy producer's timing and identity.
 *   - notBefore: the producer's scheduledAt when it is in the future (legacy drip steps at +delay, the
 *     B10 final-failure fallback's delayMinutes). WP-J writes it as the row's nextAttemptAt (the claim
 *     discovery waits for it) and counts the expiry from it. Before this fix those went out at once.
 *   - producerStep: the producer's own step identity (a legacy campaign step order, a fallback's source
 *     message), from which comm-email-routing-send.ts derives a stable idempotency key when the producer
 *     gave none (routedLegacyIdempotencyKey).
 * Why a key and not the caller's transaction: createSendIntent writes the sealed snapshot to storage
 * between its two transactions, so it can't join the caller's. A caller that rolls back after the
 * intent committed (the legacy launch's per-recipient transaction) and retries reaches the same key and
 * gets the already-queued message back (duplicate) instead of a second send. Callers should still not
 * hold a transaction open across this call where avoidable (each routed call borrows a pool connection).
 */
export function routedTiming(input: Pick<OutboxInput, "scheduledAt" | "payload">, now: Date = new Date()): { notBefore?: string; producerStep?: string } {
  const out: { notBefore?: string; producerStep?: string } = {};
  const at = input.scheduledAt ? Date.parse(input.scheduledAt) : Number.NaN;
  if (Number.isFinite(at) && at > now.getTime()) out.notBefore = new Date(at).toISOString();
  const payload = input.payload ?? {};
  const fallbackFrom = typeof payload.fallbackFromOutboxId === "string" ? payload.fallbackFromOutboxId : null;
  const stepOrder = typeof payload.stepOrder === "number" || typeof payload.stepOrder === "string" ? String(payload.stepOrder) : null;
  if (fallbackFrom) out.producerStep = `fallback:${fallbackFrom}`;
  else if (stepOrder) out.producerStep = `step:${stepOrder}`;
  return out;
}

/**
 * P2 WP-N: one legacy email for a workspace routed to SES (state SES / BLOCKED, or picked by the
 * canary). Goes through WP-J's intent path (comm-email-routing-send.ts): no LEGACY row, never the B10
 * connector. A message the legacy path would have recorded as SUPPRESSED (emergency stop, reputation
 * hold, marketing fatigue window/cap, or a recipient-level refusal of the intent) returns a SUPPRESSED
 * result with its reason and, like the legacy path, fires the producer's immediate fallback (not while
 * paused or held). The monthly message counter is not used here (Q11: the credit ledger replaces it).
 */
async function queueRoutedEmail(
  user: TenantUser, tenantId: string, recipient: string, input: OutboxInput, routing: EmailRouting,
  decision: Extract<LegacyEmailRouteDecision, { route: "COMM_SERVICE" }>, hold: string | null, client?: Queryable,
) {
  const suppressedResult = (reason: string) => ({
    id: null, tenantId, channel: "EMAIL" as const, recipient, subject: null, body: "", status: "SUPPRESSED" as const, dispatcher: "COMM_SERVICE" as const,
    routeReason: decision.reason, refusal: reason, duplicate: false,
    sourceType: input.sourceType ?? null, sourceId: input.sourceId ?? null, entityType: input.entityType ?? null, entityId: input.entityId ?? null,
  });
  if (hold) return suppressedResult(hold);
  let result: { status: string; refusal: string | null } & Record<string, unknown>;
  const fatigueReason = input.sourceType === "MARKETING_CAMPAIGN" || input.sourceType === "AUTOMATION"
    ? (await checkExclusionWindow(tenantId, client)) || (await checkFatigueCap(tenantId, "EMAIL", input.entityType, input.entityId, client))
    : null;
  // P3 WP-3N: the journey step's own throttle and quiet hours (input.deliveryControls), which the legacy B10
  // worker applies at claim, are applied here before the intent (the intent's "not before" serves only the
  // producer's own scheduledAt, review I-3): the step
  // is DEFERRED (nothing written, no credits) and the automation engine runs it again at `deferUntil`.
  const deferral = !fatigueReason && input.deliveryControls ? await routedStepDeferral(tenantId, input, client) : null;
  if (fatigueReason) result = suppressedResult(fatigueReason);
  else if (deferral) {
    return { ...suppressedResult(deferral.reason), status: "DEFERRED" as const, deferUntil: deferral.until.toISOString(), deferReason: deferral.reason };
  } else if (input.templateStep && input.templateId) {
    // P3 WP-3N: the approved template version goes to the intent by id (WP-J renders it through WP-3C's
    // delivery pipeline and marks the version used); no legacy rendering.
    const { sendLegacyEmailThroughCommunications } = await import("@/lib/server/comm-email-routing-send");
    result = await sendLegacyEmailThroughCommunications({
      tenantId, user: user as TenantUser & Record<string, unknown>, recipient, subject: null, body: "", templateId: input.templateId,
      sourceType: input.sourceType, sourceId: input.sourceId, entityType: input.entityType, entityId: input.entityId,
      hint: input.emailIntent ?? null, idempotencyKey: input.idempotencyKey ?? null, automationId: input.automationId ?? null, ...routedTiming(input),
    }, routing, decision);
  } else {
    const content = await legacyMessageContent(tenantId, "EMAIL", input, client, true);
    const { sendLegacyEmailThroughCommunications } = await import("@/lib/server/comm-email-routing-send");
    result = await sendLegacyEmailThroughCommunications({
      tenantId, user: user as TenantUser & Record<string, unknown>, recipient, subject: content.subject, body: content.body, mergedFields: content.mergedFields, templateId: content.newModelTemplateId, senderId: input.commSenderId ?? null,
      sourceType: input.sourceType, sourceId: input.sourceId, entityType: input.entityType, entityId: input.entityId,
      hint: input.emailIntent ?? null, idempotencyKey: input.idempotencyKey ?? null, automationId: input.automationId ?? null, ...routedTiming(input),
    }, routing, decision);
  }
  if (result.status === "SUPPRESSED" && input.fallback && input.fallback.immediate !== false) {
    const fallback = input.fallback;
    await bestEffort(client, "communication_fallback", (c) => queueCommunicationForTenant(user, {
      channel: fallback.channel, recipient: fallback.recipient, subject: fallback.subject ?? null, body: fallback.body, mergedFields: fallback.mergedFields,
      sourceType: input.sourceType, sourceId: input.sourceId, entityType: input.entityType, entityId: input.entityId,
      payload: { fallbackReason: result.refusal ?? "SUPPRESSED" },
    }, c));
  }
  return result;
}

/** P3 WP-3N: the step's throttle / quiet hours on the routed path (automation-engagement.ts; same rule as B10). */
async function routedStepDeferral(tenantId: string, input: OutboxInput, client?: Queryable) {
  const { routedStepDeferral: decide } = await import("@/lib/server/automation-engagement");
  return decide(ambientReader(client), { tenantId, controls: input.deliveryControls ?? null, now: new Date(), timeZone: await getTenantTimeZone(tenantId, client), quietExit: nextQuietHoursExit });
}

/** A message that waits for the provider's answer and that a person may send again (send-again.ts checks who). */
const CAN_SEND_AGAIN_SQL = (alias: string) => `coalesce(${alias}.status = 'UNKNOWN_ACCEPTANCE' and ${alias}.dispatcher = 'LEGACY' and ${alias}.body <> '', false)`;

export async function listCommunicationOutboxForTenant(user: TenantUser, limit = 100) {
  const tenantId = requireTenantId(user);
  const rows = await query<any>(
    `select id, "tenantId", channel, recipient, subject, body, payload, status, attempts, "nextAttemptAt",
            "lastAttemptAt", "sentAt", error, "sourceType", "sourceId", "entityType", "entityId", "createdAt", "updatedAt",
            ${CAN_SEND_AGAIN_SQL('"CommunicationOutbox"')} as "canSendAgain",
            ${heldMessageColumn(user as any, '"CommunicationOutbox"')}
     from "CommunicationOutbox"
     where "tenantId" = $1
     order by "createdAt" desc
     limit $2`,
    [tenantId, limit],
  );
  return rows.map((row) => maskMessageForUser(user, row));
}

/**
 * A sent message or its delivery event, without the address and typed contacts this person may not see
 * (23 Dec 2026), and without its words where they show a field hidden from them (`heldBack`, merged-fields.ts).
 */
function maskMessageForUser(user: TenantUser, { heldBack, ...row }: any) {
  const masked = { ...row, recipient: visibleAddress(user as any, row.recipient) };
  if ("payload" in masked) masked.payload = readablePayload(user as any, masked.payload);
  if (heldBack) {
    masked.subject = null;
    masked.body = TEXT_LEFT_OUT;
    masked.textLeftOut = true;
    if (masked.canSendAgain) masked.canSendAgain = false;
    // What a provider or a customer's reply sent back can quote the message.
    if ("providerPayload" in masked) masked.providerPayload = masked.providerPayload?.reason ? { reason: masked.providerPayload.reason } : {};
    if (masked.error) masked.error = String(masked.error).match(/^[A-Z][A-Z0-9_]{3,}/)?.[0] ?? "SEND_FAILED";
  }
  for (const key of ["subject", "body", "payload", "error", "providerPayload"]) if (key in masked) masked[key] = hideContactsInValue(user as any, masked[key]);
  return masked;
}

export async function listCommunicationEventsForTenant(user: TenantUser, input: { entityType?: string | null; entityId?: string | null; limit?: number }) {
  const tenantId = requireTenantId(user);
  const entityType = String(input.entityType ?? "").trim().toUpperCase();
  const entityId = String(input.entityId ?? "").trim();
  if (!entityType || !entityId) throw new UserError("COMMUNICATION_EVENT_ENTITY_REQUIRED", "Choose the record whose messages you want to see.");
  const rows = await query<any>(
    `select e.id, e."tenantId", e."outboxId", e.channel, e."eventType", e."providerMessageId", e."providerPayload",
            e."entityType", e."entityId", e."occurredAt", e."createdAt",
            o.recipient, o.subject, o.body, o.status, o."sourceType", o."sourceId", ${heldMessageColumn(user as any)},
            -- Only on the newest event of a message, so that it has one button.
            ${CAN_SEND_AGAIN_SQL("o")} and e.id = (select last.id from "CommunicationDeliveryEvent" last where last."tenantId" = e."tenantId" and last."entityType" = e."entityType" and last."entityId" = e."entityId"
              and last."outboxId" = o.id and last."eventType" = 'UNKNOWN_ACCEPTANCE' order by last."occurredAt" desc, last.id desc limit 1) as "canSendAgain"
     from "CommunicationDeliveryEvent" e
     left join "CommunicationOutbox" o on o.id = e."outboxId" and o."tenantId" = e."tenantId"
     where e."tenantId" = $1 and upper(e."entityType") = $2 and e."entityId" = $3
     order by e."occurredAt" desc
     limit $4`,
    [tenantId, entityType, entityId, Math.max(1, Math.min(200, Number(input.limit ?? 50)))],
  );
  // An event without a message of ours (heldBack is about the message) shows as it is.
  return rows.map((row) => maskMessageForUser(user, { ...row, heldBack: row.heldBack && !!row.status }));
}

async function getProviderForMessage(message: any) {
  if (message.providerConfigId) {
    return withOpenProviderSecrets(await queryOne<any>(
      `select id, "tenantId", channel, "providerType", name, config, "secretConfig", "webhookToken", "updatedAt"
       from "CommunicationProviderConfig"
       where "tenantId" = $1 and id = $2 and "isActive" = true
       limit 1`,
      [message.tenantId, message.providerConfigId],
    ), message.tenantId);
  }
  return withOpenProviderSecrets(await queryOne<any>(
    `select id, "tenantId", channel, "providerType", name, config, "secretConfig", "webhookToken", "updatedAt"
     from "CommunicationProviderConfig"
     where "tenantId" = $1 and channel = $2 and "isActive" = true
     order by "updatedAt" desc
     limit 1`,
    [message.tenantId, message.channel],
  ), message.tenantId);
}

async function getSenderForMessage(message: any) {
  if (message.senderIdentityId) {
    return queryOne<any>(
      `select id, channel, name, address
       from "SenderIdentity"
       where "tenantId" = $1 and id = $2 and "kind" is null
       limit 1`,
      [message.tenantId, message.senderIdentityId],
    );
  }
  return queryOne<any>(
    `select id, channel, name, address
     from "SenderIdentity"
     where "tenantId" = $1 and channel = $2 and "isDefault" = true and "kind" is null
     order by "updatedAt" desc
     limit 1`,
    [message.tenantId, message.channel],
  );
}

// Marketing email carries a one-click unsubscribe (RFC 8058 header, handled by
// POST /api/public/unsubscribe/<outboxId>, which accepts the form body mail providers send) and a
// visible footer link to the unsubscribe page. Transactional mail (report schedules, case
// replies, one-off sends) is left alone. The endpoint needs a record to opt out, so a message
// with no linked record gets neither.
const UNSUBSCRIBE_SOURCE_TYPES = new Set(["MARKETING_CAMPAIGN", "AUTOMATION"]);

export function marketingUnsubscribe(message: { id: string; channel: string; sourceType?: string | null; entityType?: string | null; entityId?: string | null }) {
  if (message.channel !== "EMAIL") return null;
  if (!UNSUBSCRIBE_SOURCE_TYPES.has(String(message.sourceType ?? "").toUpperCase())) return null;
  const entityType = String(message.entityType ?? "").toUpperCase();
  if (!message.entityId || (entityType !== "LEAD" && entityType !== "OPPORTUNITY")) return null;
  const base = appBaseUrlString();
  const id = encodeURIComponent(String(message.id));
  const pageUrl = `${base}/unsubscribe/${id}`;
  return {
    pageUrl,
    headers: {
      "List-Unsubscribe": `<${base}/api/public/unsubscribe/${id}>`,
      "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
    },
    footer: `\n\n-- \nDon't want these emails? Unsubscribe: ${pageUrl}`,
  };
}

/**
 * One message without the outbox, for text that must not be stored (a sign-in code, src/lib/server/sms/code.ts).
 * The caller has done every check the outbox does. An error of a generic web API can quote the provider's
 * answer, so the caller never logs or shows it.
 */
export async function sendUnqueuedMessage(message: { id: string; tenantId: string; channel: "SMS"; recipient: string; body: string; templateId: string | null }): Promise<{ providerMessageId: string | null }> {
  const { providerMessageId } = await sendMessage({ ...message, unqueued: true });
  return { providerMessageId: providerMessageId ?? null };
}

/**
 * Where Plivo and Twilio report back, sent along with each SMS. None from an address they can't reach. `ref` is
 * ours: a report finds its message also when the answer with the provider's own id never came.
 */
function smsReportAddress(provider: { id: string; tenantId: string; webhookToken?: string | null }, outboxId: string) {
  const url = providerWebhookUrl(provider);
  return url?.startsWith("https://") && !/^https:\/\/(localhost|127\.)/.test(url) ? `${url}?ref=${encodeURIComponent(outboxId)}` : null;
}

/** `starting` runs right before the provider is contacted; what it throws stops the send. */
async function sendMessage(message: any, starting: () => Promise<void> = async () => undefined): Promise<{ providerMessageId: string | null; providerPayload?: any }> {
  const provider = await getProviderForMessage(message);
  if (!provider) throw new Error("COMMUNICATION_PROVIDER_NOT_CONFIGURED");
  if (provider.channel !== message.channel) throw new Error("COMMUNICATION_PROVIDER_CHANNEL_MISMATCH");
  const sender = await getSenderForMessage(message);
  // Added at send time, not stored in the outbox body, so the record's message history shows
  // what the person wrote.
  const unsubscribe = marketingUnsubscribe(message);
  const outgoing = unsubscribe
    ? { ...message, body: `${message.body}${unsubscribe.footer}`, unsubscribeUrl: unsubscribe.pageUrl }
    : message;

  if (provider.providerType === "SMTP") {
    if (message.channel !== "EMAIL") throw new PermanentSendError("SMTP_ONLY_SUPPORTS_EMAIL");
    await starting();
    const sent = await sendSmtpEmail(provider, sender, {
      id: outgoing.id,
      recipient: outgoing.recipient,
      subject: outgoing.subject,
      body: outgoing.body,
      headers: unsubscribe?.headers,
    });
    return { providerMessageId: sent.messageId };
  }

  if (isSmsConnector(provider.providerType)) {
    if (message.channel !== "SMS") throw new PermanentSendError("SMS_PROVIDER_ONLY_SUPPORTS_SMS");
    const sms = {
      provider,
      // MSG91 knows a header, never a number, so a sender chosen for another provider can't go there.
      sender: String((provider.providerType !== "MSG91" && message.senderIdentityId && sender?.address) || provider.config?.senderId || ""),
      recipient: formatPhone(message.recipient, "E164", await getPhoneInputCountry(message.tenantId, message.recipient)),
      body: message.body,
      dlt: provider.providerType === "MSG91" ? await dltForSms(message.tenantId, message, provider.config) : NO_DLT,
      statusCallback: message.unqueued ? null : smsReportAddress(provider, message.id),
    };
    await starting();
    return sendConnectorSms(sms);
  }

  const result = await sendGenericHttp(provider, sender, outgoing, starting);
  // The shapes providers commonly return: messageId / message_id, Twilio's sid, WhatsApp Cloud API's messages[0].id.
  const providerMessageId = result.providerMessageId ?? result.messageId ?? result.message_id ?? result.sid ?? result.messages?.[0]?.id ?? null;
  return { providerMessageId: providerMessageId == null ? null : String(providerMessageId), providerPayload: result };
}

function replacePayloadTokens(value: unknown, message: any, sender: any, escape: TokenEscape = "none"): unknown {
  if (typeof value === "string") {
    const rendered = renderTemplate(value, {
      ...message.phoneTokens,
      ...message.dltTokens,
      recipient: message.recipient,
      subject: message.subject ?? "",
      body: message.body,
      sender: sender?.address ?? "",
      // A stable per-message key, for providers that accept an idempotency key or client
      // reference, so a retried send can't create a second message there.
      outboxId: message.id ?? "",
      unsubscribeUrl: message.unsubscribeUrl ?? "",
    }, {}, escape);
    // A header value never carries line breaks, whether they came from a token or the template.
    return escape === "header" ? escapeToken(rendered, "header") : rendered;
  }
  if (Array.isArray(value)) return value.map((item) => replacePayloadTokens(item, message, sender, escape));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, nested]) => [key, replacePayloadTokens(nested, message, sender, escape)]));
  }
  return value;
}

// The old call had no timeout of its own; this one bounds a stalled provider.
const HTTP_CONNECTOR_TIMEOUT_MS = 30_000;
const HTTP_CONNECTOR_MAX_RESPONSE_BYTES = 1024 * 1024;

async function sendGenericHttp(provider: any, sender: any, message: any, starting: () => Promise<void>) {
  if (message.channel !== "EMAIL") {
    const country = await getPhoneInputCountry(message.tenantId, message.recipient);
    const format = isPhoneFormat(provider.config?.phoneFormat) ? provider.config.phoneFormat : "E164";
    const phoneTokens = withAliases(phoneTokenSet("recipient", message.recipient, { country, defaultFormat: format }), PHONE_TOKEN_ALIASES.messaging);
    message = { ...message, phoneTokens, recipient: phoneTokens.recipient };
  }
  // India's DLT ids, for a request that asks for them. An SMS without a registered template sends an empty one.
  if (message.channel === "SMS") {
    const asked = /\{\{\s*dltTemplateId\b/.test(JSON.stringify([provider.config?.bodyTemplate, provider.config?.headers]));
    const dlt = asked ? await dltForSms(message.tenantId, message, provider.config) : null;
    message = { ...message, dltTokens: { dltEntityId: provider.config?.dltEntityId ?? "", dltTemplateId: dlt?.templateId ?? "" } };
    if (!sender?.address && provider.config?.senderId) sender = { address: String(provider.config.senderId) };
  }
  const endpointUrl = String(provider.config?.endpointUrl ?? "");
  if (!endpointUrl) throw new Error("HTTP_CONNECTOR_ENDPOINT_REQUIRED");
  const headers = replacePayloadTokens(provider.config?.headers ?? {}, message, sender, "header") as Record<string, string>;
  const secretHeaders = provider.secretConfig?.headers && typeof provider.secretConfig.headers === "object" ? provider.secretConfig.headers : {};
  const bodyTemplate = provider.config?.bodyTemplate ?? {
    to: "{{recipient}}",
    from: "{{sender}}",
    body: "{{body}}",
  };
  // A tenant-configured "generic HTTP connector" endpoint: message content goes out and the
  // answer is parsed back, so the destination is checked, the connection pinned to the checked
  // address, and redirects are not followed.
  const request = {
    method: String(provider.config?.method ?? "POST"),
    headers: { "Content-Type": "application/json", ...headers, ...secretHeaders },
    body: JSON.stringify(replacePayloadTokens(bodyTemplate, message, sender)),
  };
  await starting();
  const response = await safeOutboundFetch(endpointUrl, request, { timeoutMs: HTTP_CONNECTOR_TIMEOUT_MS, maxResponseBytes: HTTP_CONNECTOR_MAX_RESPONSE_BYTES }).catch((error) => {
    if (nothingWasSent(error)) throw error;
    throw new UnclearSendError("HTTP_CONNECTOR_UNCONFIRMED: no full answer from the provider");
  });
  const text = response.text;
  // A fault on its side, or "look over there" after a form was sent, doesn't say whether it took the message.
  if ((response.status >= 500 && response.status !== 503) || response.status === 302 || response.status === 303) {
    throw new UnclearSendError(`HTTP_CONNECTOR_UNCONFIRMED: the provider answered with error ${response.status}`);
  }
  if (!response.ok) throw new Error(`HTTP_CONNECTOR_FAILED_${response.status}: ${text.slice(0, 500)}`);
  // It took the message: whatever the answer looks like, this is no failure.
  try {
    return JSON.parse(text || "{}") ?? {};
  } catch {
    return { response: text };
  }
}

// Sent messages are logged as activities (decision 24). Logging must never stop or undo the
// send itself, so inside the caller's transaction it runs under a savepoint and a failure only
// rolls that back. Imported when used: the activities module reaches this one through automations.
async function logMessageActivity(
  client: Queryable | undefined,
  work: (activities: typeof import("@/lib/repositories/activities-postgres"), client?: Queryable) => Promise<unknown>,
) {
  const activities = await import("@/lib/repositories/activities-postgres");
  if (!client) {
    await work(activities).catch((error) => console.error("Message activity failed", redactForLog(error instanceof Error ? error.message : error)));
    return;
  }
  try {
    await client.query("savepoint message_activity");
  } catch {
    // Not inside a transaction: each statement stands alone, nothing to roll back.
    await work(activities, client).catch((error) => console.error("Message activity failed", redactForLog(error instanceof Error ? error.message : error)));
    return;
  }
  try {
    await work(activities, client);
    await client.query("release savepoint message_activity");
  } catch (error) {
    await client.query("rollback to savepoint message_activity");
    console.error("Message activity failed", redactForLog(error instanceof Error ? error.message : error));
  }
}

export async function recordDeliveryEvent(
  tenantId: string,
  outboxId: string | null,
  channel: Channel,
  eventType: string,
  providerPayload: Record<string, unknown>,
  entityType?: string | null,
  entityId?: string | null,
  client?: Queryable,
  deferEffects = false,
) {
  const event = await queryOne<any>(
    `insert into "CommunicationDeliveryEvent"
      (id, "tenantId", "outboxId", channel, "eventType", "providerMessageId", "providerPayload", "entityType", "entityId", "occurredAt", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $10)
     returning id, "tenantId", "outboxId", channel, "eventType", "providerMessageId", "providerPayload", "entityType", "entityId", "occurredAt"`,
    [
      randomUUID(),
      tenantId,
      outboxId,
      channel,
      eventType,
      providerPayload.providerMessageId ?? null,
      providerPayload,
      entityType ?? null,
      entityId ?? null,
      new Date().toISOString(),
    ],
    client,
  );
  if (deferEffects && !event) throw new Error("COMMUNICATION_EVENT_NOT_SAVED");
  // Only messages to a lead or opportunity have an activity; a provider's webhook may not say
  // which record it was, only the provider's message id.
  const eventEntityType = String(event?.entityType ?? "").toUpperCase();
  if (event && (eventEntityType === "LEAD" || eventEntityType === "OPPORTUNITY" || (!outboxId && event.providerMessageId))) {
    await logMessageActivity(client, (activities, tx) => activities.updateMessageActivityForEvent(tenantId, outboxId, event.providerMessageId ?? null, eventType, tx));
  }
  if (!deferEffects) dispatchDeliveryEventEffects(event, channel, eventType, providerPayload);
  return event;
}

// Worker callers invoke this only after the status/event transaction commits. Existing
// best-effort automation/NBA/webhook behavior remains; this is not a durable effect queue.
export function dispatchDeliveryEventEffects(event: any, channel: Channel, eventType: string, providerPayload: Record<string, unknown>) {
  const tenantId = event?.tenantId;
  if (event?.entityType && event.entityId) {
    const systemUser = { id: "system", tenantId, name: "System", email: "system@local" };
    runAutomationsForEvent(
      systemUser,
      `COMMUNICATION_${String(eventType).toUpperCase()}`,
      String(event.entityType).toUpperCase(),
      String(event.entityId),
      {
        communication: event,
        channel,
        eventType,
        providerPayload,
        entityType: event.entityType,
        entityId: event.entityId,
      },
    ).catch(() => undefined);
    // Event-based NBA refresh (gap checklist: "worker job... plus event-based refresh on
    // lead/opportunity/activity/task/communication/scoring changes") -- entityType here is a
    // free-form string (not constrained to LEAD/OPPORTUNITY, unlike the other event sources),
    // so this only fires for the two record types NBA actually recommends against.
    const upperEntityType = String(event.entityType).toUpperCase();
    if (upperEntityType === "LEAD" || upperEntityType === "OPPORTUNITY") {
      refreshNextBestActionsForRecord(systemUser, upperEntityType, String(event.entityId)).catch(() => undefined);
    }
    // Gap checklist Module 16's app event bus, "communication" event domain -- previously
    // undelivered since no automation-trigger-equivalent hook existed for Communication at the
    // time of that pass; confirmed real now (this function's own runAutomationsForEvent call
    // above), so wired the same way ACTIVITY_CREATED/ACTIVITY_UPDATED already were. Unlike
    // Case's own fixed, bounded event vocabulary, `eventType` here is genuinely open-ended
    // (whatever a specific provider's own delivery-status callback reports) -- so only the two
    // values that come directly from the actual send attempt itself (not a provider callback)
    // get a bus event: SENT and FAILED. RETRY_SCHEDULED and any provider-specific callback
    // status stay internal-automation-only, a deliberate, narrower scope than Case's.
    const upperEventType = String(eventType).toUpperCase();
    if (upperEventType === "SENT" || upperEventType === "FAILED") {
      const busEventType = upperEventType === "SENT" ? "COMMUNICATION_SENT" : "COMMUNICATION_FAILED";
      const busPayload = { communication: event, channel, eventType, entityType: event.entityType, entityId: event.entityId };
      enqueueWebhookEvent(tenantId, busEventType, busPayload).catch(() => undefined);
      enqueueAppEvent(tenantId, busEventType, busPayload).catch(() => undefined);
    }
  }
}

// F14 fix (WP10): see the identical constant/reasoning in webhook-outbox.ts's own
// processWebhookOutbox -- comfortably larger than sendMessage's own send timeouts (15s-class),
// bounded enough that a genuine crash doesn't strand a message for long.
// The lease is taken per message, when it is claimed, never from the tick start.
const COMMUNICATION_LEASE_DURATION_MS = 5 * 60 * 1000;

// The CRM worker/secret-protected cron discovers IDs through its existing system reader.
// All content reads and mutations use the exact saved tenant, with no inherited user/role.
// This does not grant a future communications service access to the CRM owner pool.
function runCommunicationWorkerScope<T>(tenantId: string, work: () => Promise<T>) {
  return runWithTenantContext({ tenantId, userId: null, roleId: null, requestId: getTenantContext()?.requestId }, work);
}

async function communicationWorkerTransaction<T>(tenantId: string, work: (tx: Queryable) => Promise<T>) {
  return withTransaction({ id: "", tenantId, roleId: null }, async tx => {
    // Also clear legacy pooled GUCs: withTransaction intentionally preserves its older
    // optional-setting behavior when RLS is off. A worker never borrows a human actor.
    await tx.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', '', true), set_config('app.role_id', '', true)", [tenantId]);
    return work(tx);
  });
}

// Also false while the platform emergency stop is active (P2 WP-A), in the same statement, so the
// claim and the recheck just before dispatch both see it; a released row stays QUEUED (held).
// P3 WP-3K hook: for EMAIL rows, also false while the workspace's ENFORCED reputation state is PAUSED
// (held like the stop: discovery skips them, the claim takes nothing, a claimed row is released before
// dispatch). The reputation is about email, so WhatsApp/SMS rows are not held (coordinator ruling).
const REPUTATION_PAUSED_SQL = (tenantColumn: string) => `exists (select 1 from "CommunicationSendingState" rs
  where rs."tenantId" = ${tenantColumn} and rs.scope = 'TENANT' and rs."scopeKey" = 'TENANT' and rs.state = 'PAUSED')`;

async function activeCommunicationTenant(tenantId: string, client?: Queryable, channel: string = "EMAIL") {
  const reputation = String(channel).toUpperCase() === "EMAIL" ? `and not ${REPUTATION_PAUSED_SQL("t.id")}` : "";
  return queryOne<{ id: string }>(
    `/* communication worker target */ select t.id from "Tenant" t where t.id = $1 and t.status = 'ACTIVE' and not ${EMERGENCY_STOP_ACTIVE_SQL}
       ${reputation} for share of t`,
    [tenantId], client,
  );
}

/** Another worker, or a person, has this message now: it isn't sent here. */
class LeaseLostError extends Error {}

/** What an event of a provider proves about an unclear send. Null: nothing. */
const PROVES_SENT = new Set(["ACCEPTED", "SENT", "DELIVERED", "OPENED", "OPEN", "READ", "CLICKED", "CLICK"]);
const PROVES_FAILED = new Set(["FAILED", "UNDELIVERED", "REJECTED", "DROPPED", "BOUNCED", "BOUNCE", "HARD_BOUNCE", "SOFT_BOUNCE"]);
const provenStatus = (eventType: string) => (PROVES_SENT.has(eventType) ? "SENT" as const : PROVES_FAILED.has(eventType) ? "FAILED" as const : null);
const REPORTED_FAILED = "The provider reported that it wasn't delivered";

/** An unclear message whose delivery report came: sent or failed. The caller holds the row's lock. */
async function settleUnclearMessage(tx: Queryable, tenantId: string, id: string, proof: "SENT" | "FAILED", providerMessageId: string | null, reason: string | null) {
  await tx.query(
    `update "CommunicationOutbox"
     set status = $3, "sentAt" = case when $3 = 'SENT' then coalesce("lastAttemptAt", now()) end, error = $4, "providerMessageId" = coalesce("providerMessageId", $5),
         "leaseExpiresAt" = null, "claimId" = null, "updatedAt" = now()
     where id = $1 and "tenantId" = $2 and dispatcher = 'LEGACY'`,
    [id, tenantId, proof, proof === "FAILED" ? reason ?? REPORTED_FAILED : null, providerMessageId],
  );
}

/**
 * Nobody knows whether this message went out (SVC-01): it waits for the provider's delivery report or for a person's
 * "Send again" (send-again.ts), and is never sent again by itself. `lease`: only while this attempt still has it.
 */
async function leaveUnclear(tx: Queryable, message: any, error: string, lease: string | null) {
  const written = await queryOne<{ attemptedAt: Date }>(
    `update "CommunicationOutbox" set status = 'UNKNOWN_ACCEPTANCE', error = $1, "leaseExpiresAt" = null, "claimId" = null, "updatedAt" = $2
     where id = $3 and "tenantId" = $4 and dispatcher = 'LEGACY' and status = 'SENDING' and ($5::timestamptz is null or "leaseExpiresAt" = $5::timestamptz)
     returning coalesce("lastAttemptAt", "updatedAt") as "attemptedAt"`,
    [error, new Date().toISOString(), message.id, message.tenantId, lease], tx,
  );
  if (!written) return null;
  // The report can be faster than we are.
  const reports = await query<{ eventType: string; providerMessageId: string | null }>(
    `select "eventType", "providerMessageId" from "CommunicationDeliveryEvent" where "tenantId" = $1 and "outboxId" = $2 and "occurredAt" > $3
       and ($4::text is null or "entityId" = $4) order by "occurredAt" desc`,
    [message.tenantId, message.id, written.attemptedAt, message.entityId ?? null], tx,
  );
  const report = reports.find((item) => provenStatus(item.eventType));
  if (report) {
    const status = provenStatus(report.eventType)!;
    await settleUnclearMessage(tx, message.tenantId, message.id, status, report.providerMessageId, null);
    return { status, event: null };
  }
  return { status: "UNKNOWN_ACCEPTANCE" as const, event: await recordDeliveryEvent(message.tenantId, message.id, message.channel, "UNKNOWN_ACCEPTANCE", { error }, message.entityType, message.entityId, tx, true) };
}
const SEND_INTERRUPTED = "SEND_INTERRUPTED: the CRM stopped while it was sending this message";

type ClaimRefusal = { status: "FAILED" | "SUPPRESSED"; reason: string } | { status: "HELD"; reason: string };

/**
 * Checks on a LEGACY row at claim, on the worker's own transaction, before any provider contact:
 *  - P2 WP-N: the workspace's legacy EMAIL connector is BLOCKED (rollback window over): FAILED with
 *    LEGACY_EMAIL_CONNECTOR_BLOCKED, never sent through it (WhatsApp/SMS never checked);
 *  - P2 WP-H (WP-J list for WP-N, audit F05): a suppression recorded since enqueue in the new model, or
 *    the Do not Email flag (owner decision 14 Dec 2026): SUPPRESSED with SUPPRESSED / DO_NOT_EMAIL;
 *  - a number blocked since enqueue (Blocked numbers): SUPPRESSED with SUPPRESSED (27 Dec 2026);
 *  - Do not SMS / Do not WhatsApp set since enqueue: SUPPRESSED with DO_NOT_SMS / DO_NOT_WHATSAPP;
 *  - P3 WP-3K: an ENFORCED RESTRICTED reputation state holds marketing email (back in the queue).
 */
async function legacyClaimRefusal(message: any, tx: Queryable): Promise<ClaimRefusal | null> {
  const entity = message.entityType && message.entityId ? { entityType: String(message.entityType).toUpperCase(), entityId: String(message.entityId) } : null;
  if (message.channel === "EMAIL") {
    const routing = await readEmailRouting(tx, message.tenantId);
    if (legacyEmailConnectorBlocked(routing.state)) return { status: "FAILED", reason: LEGACY_EMAIL_CONNECTOR_BLOCKED };
    const block = await legacyPreferenceBlock(message.tenantId, "EMAIL", String(message.recipient ?? ""), message.sourceType, entity, tx);
    if (block) return { status: "SUPPRESSED", reason: block };
  } else if (message.channel === "SMS" || message.channel === "WHATSAPP") {
    if (await isSuppressed(message.tenantId, message.channel, String(message.recipient ?? ""), tx)) return { status: "SUPPRESSED", reason: "SUPPRESSED" };
    const flag = message.channel === "SMS" ? "doNotSms" : "doNotWhatsapp";
    if (await phoneChannelBlockedByFlag(tx, message.tenantId, flag, { entity, phone: String(message.recipient ?? "") })) {
      return { status: "SUPPRESSED", reason: message.channel === "SMS" ? "DO_NOT_SMS" : "DO_NOT_WHATSAPP" };
    }
  }
  const hold = await legacyReputationHold(message.tenantId, message.sourceType, tx, message.channel);
  if (hold) return { status: "HELD", reason: hold };
  return null;
}

const REPUTATION_HOLD_RETRY_MS = 5 * 60 * 1000;

// Campaigns and journeys that reached their own speed limit: left out for the rest of a drain, so
// their thousands of waiting messages aren't each picked up only to be put back.
export type OutboxHold = { campaigns: Set<string>; throttleKeys: Set<string> };
type OutboxOutcome = { id: string; status: string; reason?: string; nextAttemptAt?: string; error?: string };
const OUTBOX_WORKSPACES_AT_ONCE = 3;

let drainingOutbox = false;
/**
 * The worker's tick: sends what is due until nothing is left or the time is up (it used to be 50 messages a
 * minute for all workspaces together, BE-6). One drain at a time in a worker; a second worker is kept off a
 * message by its lock.
 */
export async function drainCommunicationOutbox({ timeBudgetMs = 40_000, batch = 50 } = {}) {
  if (drainingOutbox) return { processed: 0, busy: true };
  drainingOutbox = true;
  try {
    const stopAt = Date.now() + timeBudgetMs;
    const hold: OutboxHold = { campaigns: new Set(), throttleKeys: new Set() };
    let processed = 0;
    while (true) {
      const pass = await processCommunicationOutbox(batch, new Date(), hold, GROUP_PASS_MS);
      processed += pass.processed.length;
      if ((pass.processed.length < batch && !pass.cut) || Date.now() >= stopAt) return { processed, busy: false };
    }
  } finally {
    drainingOutbox = false;
  }
}

export async function processCommunicationOutbox(limit = 50, now = new Date(), hold?: OutboxHold, groupMs?: number): Promise<{ processed: OutboxOutcome[]; cut?: true }> {
  if (!Number.isFinite(limit) || limit < 1 || !Number.isFinite(now.getTime())) throw new Error("INVALID_COMMUNICATION_BATCH");
  const batchSize = Math.min(100, Math.floor(limit));
  await queuePendingReportEmailDeliveries(now);
  const messages = await queryAsSystem<{ id: string; tenantId: string; channel: string }>(
    `select due.id, due."tenantId", due.channel from (
       select o.id, o."tenantId", o.channel, o."nextAttemptAt",
              -- Workspaces take turns, and in each one messages to one person (reminders, answers, notices)
              -- go before campaigns and journeys: one big campaign never holds up anybody else's message.
              row_number() over (partition by o."tenantId" order by (coalesce(o."sourceType", '') = 'MARKETING_CAMPAIGN' or coalesce(o.payload ? 'deliveryControls', false)), o."nextAttemptAt", o.id) as turn
       from "CommunicationOutbox" o
       join "Tenant" t on t.id = o."tenantId" and t.status = 'ACTIVE'
       -- P1 (migration 0171): rows owned by the Communications service are never touched here.
       where o.dispatcher = 'LEGACY'
         -- P2 WP-A: nothing is claimed while the platform emergency stop is active (rows stay QUEUED).
         and not ${EMERGENCY_STOP_ACTIVE_SQL}
         -- P3 WP-3K: nor EMAIL rows of a workspace whose enforced reputation state is PAUSED (rows stay QUEUED).
         and not (o.channel = 'EMAIL' and ${REPUTATION_PAUSED_SQL('o."tenantId"')})
         and ((o.status = 'QUEUED' and o."nextAttemptAt" <= $1)
           or (o.status = 'SENDING' and o."leaseExpiresAt" is not null and o."leaseExpiresAt" <= $1))
         and not (o."sourceType" is not distinct from 'MARKETING_CAMPAIGN' and o."sourceId" is not null and o."sourceId" = any($3::text[]))
         and (cardinality($4::text[]) = 0 or coalesce(o.payload->'deliveryControls'->>'throttleKey', '') <> all($4::text[]))
     ) due
     order by due.turn, due."nextAttemptAt", due.id
     limit $2`,
    [now.toISOString(), batchSize, [...(hold?.campaigns ?? [])], [...(hold?.throttleKeys ?? [])]],
  );
  const processed: OutboxOutcome[] = [];
  const send = async (candidate: (typeof messages)[number]) => {
    await runCommunicationWorkerScope(candidate.tenantId, async () => {
      // Tenant first, then message: suspension and competing ticks cannot lend a stale
      // discovery snapshot authority. Pass the same client to policy/timezone reads.
      const prepared = await communicationWorkerTransaction(candidate.tenantId, async tx => {
        if (!await activeCommunicationTenant(candidate.tenantId, tx, candidate.channel)) return null;
        const message = await queryOne<any>(
          `/* communication worker message */
           select o.id, o."tenantId", o.channel, o."providerConfigId", o."senderIdentityId", o.recipient, o.subject, o.body, o.payload,
                  o.attempts, o."entityType", o."entityId", o."sourceType", o."sourceId", o."templateId", o.status, o."claimId"
           from "CommunicationOutbox" o where o.id = $1 and o."tenantId" = $2 and o.dispatcher = 'LEGACY'
             and ((o.status = 'QUEUED' and o."nextAttemptAt" <= $3)
               or (o.status = 'SENDING' and o."leaseExpiresAt" is not null and o."leaseExpiresAt" <= $3))
           for update skip locked`,
          [candidate.id, candidate.tenantId, now.toISOString()], tx,
        );
        if (!message) return null;
        // A worker took it and stopped. With a claimId the provider wasn't contacted yet, and it goes out as usual.
        if (message.status === "SENDING" && !message.claimId) {
          const left = await leaveUnclear(tx, message, SEND_INTERRUPTED, null);
          return left && { kind: "unclear" as const, message, ...left };
        }
        const refusal = await legacyClaimRefusal(message, tx);
        if (refusal?.status === "HELD") {
          const written = await query(
            `update "CommunicationOutbox" set status = 'QUEUED', "leaseExpiresAt" = null, "nextAttemptAt" = $1, "updatedAt" = $2
             where id = $3 and "tenantId" = $4 returning id`,
            [new Date(now.getTime() + REPUTATION_HOLD_RETRY_MS).toISOString(), now.toISOString(), message.id, candidate.tenantId], tx,
          );
          if (!written.length) throw new Error("COMMUNICATION_HOLD_NOT_SAVED");
          return { kind: "held" as const, message, reason: refusal.reason };
        }
        if (refusal) {
          const written = await queryOne<{ id: string }>(
            `update "CommunicationOutbox" set status = $1, error = $2, "leaseExpiresAt" = null, "updatedAt" = $3
             where id = $4 and "tenantId" = $5 and dispatcher = 'LEGACY' returning id`,
            [refusal.status, refusal.reason, now.toISOString(), message.id, candidate.tenantId], tx,
          );
          if (!written) throw new Error("COMMUNICATION_REFUSAL_NOT_SAVED");
          const event = await recordDeliveryEvent(message.tenantId, message.id, message.channel, refusal.status, { reason: refusal.reason }, message.entityType, message.entityId, tx, true);
          return { kind: "refused" as const, message, reason: refusal.reason, status: refusal.status, event };
        }
        const deferral = await marketingDeliveryDeferral(message, now, tx);
        if (deferral) {
          // Recovered expired leases must become QUEUED, otherwise the next tick would
          // rediscover SENDING by its old lease and ignore the deferred nextAttemptAt.
          const written = await query(
            `update "CommunicationOutbox" set status = 'QUEUED', "leaseExpiresAt" = null, "nextAttemptAt" = $1, "updatedAt" = $2
             where id = $3 and "tenantId" = $4 returning id`,
            [deferral.nextAttemptAt, now.toISOString(), message.id, candidate.tenantId], tx,
          );
          if (!written.length) throw new Error("COMMUNICATION_DEFERRAL_NOT_SAVED");
          return { kind: "deferred" as const, message, deferral };
        }
        const claimedAt = new Date();
        const claimTime = claimedAt.toISOString();
        const leaseExpiresAt = new Date(claimedAt.getTime() + COMMUNICATION_LEASE_DURATION_MS).toISOString();
        const claimed = await queryOne<{ id: string }>(
          `update "CommunicationOutbox"
           set status = 'SENDING', attempts = attempts + 1, "lastAttemptAt" = $1, "leaseExpiresAt" = $2, "updatedAt" = $1, "claimId" = $6
           where id = $3 and "tenantId" = $4
             and ((status = 'QUEUED' and "nextAttemptAt" <= $5)
               or (status = 'SENDING' and "leaseExpiresAt" is not null and "leaseExpiresAt" <= $5)) returning id`,
          [claimTime, leaseExpiresAt, message.id, candidate.tenantId, now.toISOString(), randomUUID()], tx,
        );
        return claimed ? { kind: "claimed" as const, message, leaseExpiresAt, claimTime } : null;
      });
      if (!prepared) return;
      const { message } = prepared;
      if (prepared.kind === "deferred") {
        if (hold && prepared.deferral.reason === "THROTTLE") {
          if (message.sourceType === "MARKETING_CAMPAIGN" && message.sourceId) hold.campaigns.add(String(message.sourceId));
          else if (message.payload?.deliveryControls?.throttleKey) hold.throttleKeys.add(String(message.payload.deliveryControls.throttleKey));
        }
        processed.push({ id: message.id, status: "DEFERRED", ...prepared.deferral });
        return;
      }
      if (prepared.kind === "held") {
        processed.push({ id: message.id, status: "HELD", reason: prepared.reason });
        return;
      }
      if (prepared.kind === "refused") {
        dispatchDeliveryEventEffects(prepared.event, message.channel, prepared.status, { reason: prepared.reason });
        processed.push({ id: message.id, status: prepared.status, reason: prepared.reason });
        return;
      }
      if (prepared.kind === "unclear") {
        if (prepared.event) dispatchDeliveryEventEffects(prepared.event, message.channel, prepared.status, { error: SEND_INTERRUPTED });
        processed.push({ id: message.id, status: prepared.status });
        return;
      }
      const { leaseExpiresAt, claimTime } = prepared;
      // No SQL transaction/checked-out connection spans a provider call. Recheck active
      // state just before dispatch; already in-flight network work cannot be recalled.
      let result: Record<string, any> | undefined;
      let sendError: unknown;
      let sent = false;
      try {
        if (!await activeCommunicationTenant(candidate.tenantId, undefined, candidate.channel)) {
          const released = await queryOne<{ id: string }>(
            `update "CommunicationOutbox" set status = 'QUEUED', attempts = greatest(0, attempts - 1), "leaseExpiresAt" = null, "claimId" = null, "updatedAt" = $1
             where id = $2 and "tenantId" = $3 and status = 'SENDING' and "leaseExpiresAt" = $4::timestamptz returning id`,
            [new Date().toISOString(), message.id, candidate.tenantId, leaseExpiresAt],
          );
          processed.push({ id: message.id, status: released ? "PAUSED" : "LEASE_LOST" });
          return;
        }
        result = await sendMessage(message, async () => {
          // From here on nobody can say that nothing went out. Kept before the provider is contacted, so a worker that
          // stops now leaves a message that isn't sent twice; the same write makes sure the message is still ours.
          const started = await execute(
            `/* communication worker starts */ update "CommunicationOutbox" set "claimId" = null
             where id = $1 and "tenantId" = $2 and status = 'SENDING' and "leaseExpiresAt" = $3::timestamptz`,
            [message.id, candidate.tenantId, leaseExpiresAt],
          );
          if (started === 0) throw new LeaseLostError("COMMUNICATION_LEASE_LOST");
        });
        sent = true;
      } catch (error) { sendError = error; }
      if (sendError instanceof LeaseLostError) { processed.push({ id: message.id, status: "LEASE_LOST" }); return; }
      // Local persistence failures must not be reinterpreted as provider refusals.
      // Status and delivery event commit together, fenced by this attempt's lease.
      if (sent) {
        const event = await communicationWorkerTransaction(candidate.tenantId, async tx => {
          const sentAt = new Date().toISOString();
          const written = await queryOne<{ id: string }>(
            `update "CommunicationOutbox"
             set status = 'SENT', "sentAt" = $1, "updatedAt" = $1, "leaseExpiresAt" = null, error = null, "providerMessageId" = $4
             -- Or the answer came after the lease ended, and the message was left as unclear meanwhile.
             where id = $2 and (status = 'SENDING' and "leaseExpiresAt" = $3::timestamptz or status = 'UNKNOWN_ACCEPTANCE' and "lastAttemptAt" = $6::timestamptz) and "tenantId" = $5 returning id`,
            [sentAt, message.id, leaseExpiresAt, result?.providerMessageId ? String(result.providerMessageId).slice(0, 200) : null, candidate.tenantId, claimTime], tx,
          );
          if (!written) return null;
          return recordDeliveryEvent(message.tenantId, message.id, message.channel, "SENT", result ?? {}, message.entityType, message.entityId, tx, true);
        });
        if (!event) { processed.push({ id: message.id, status: "LEASE_LOST" }); return; }
        dispatchDeliveryEventEffects(event, message.channel, "SENT", result ?? {});
        processed.push({ id: message.id, status: "SENT" });
        return;
      }
      const attempts = Number(message.attempts ?? 0) + 1;
      if (isUnclearSendError(sendError)) {
        const error = (sendError as Error).message;
        const left = await communicationWorkerTransaction(candidate.tenantId, (tx) => leaveUnclear(tx, message, error, leaseExpiresAt));
        if (!left) { processed.push({ id: message.id, status: "LEASE_LOST" }); return; }
        if (left.event) dispatchDeliveryEventEffects(left.event, message.channel, left.status, { error });
        processed.push({ id: message.id, status: left.status, error });
        return;
      }
      const failed = isPermanentSendError(sendError) || attempts >= 5;
      const errorText = sendError instanceof Error ? sendError.message : "Communication send failed";
      const nextAttemptAt = new Date(now.getTime() + Math.min(60, 2 ** attempts) * 60000).toISOString();
      const eventType = failed ? "FAILED" : "RETRY_SCHEDULED";
      const payload = { error: errorText, attempts };
      const event = await communicationWorkerTransaction(candidate.tenantId, async tx => {
        const written = await queryOne<{ id: string }>(
          `update "CommunicationOutbox"
           set status = $1, error = $2, "nextAttemptAt" = $3, "leaseExpiresAt" = null, "claimId" = null, "updatedAt" = $4
           where id = $5 and status = 'SENDING' and "leaseExpiresAt" = $6::timestamptz and "tenantId" = $7 returning id`,
          [failed ? "FAILED" : "QUEUED", errorText, nextAttemptAt, new Date().toISOString(), message.id, leaseExpiresAt, candidate.tenantId], tx,
        );
        if (!written) return null;
        return recordDeliveryEvent(message.tenantId, message.id, message.channel, eventType, payload, message.entityType, message.entityId, tx, true);
      });
      if (!event) { processed.push({ id: message.id, status: "LEASE_LOST" }); return; }
      dispatchDeliveryEventEffects(event, message.channel, eventType, payload);
      processed.push({ id: message.id, status: failed ? "FAILED" : "QUEUED", error: errorText });
      // Preserve the existing best-effort final-failure fallback, without chaining it.
      const fallback = failed ? message.payload?.fallback : null;
      if (fallback?.channel && fallback?.recipient && fallback?.body) {
        const delayMs = Math.max(0, Number(fallback.delayMinutes ?? 0)) * 60000;
        await queueCommunicationForTenant(systemActor(message.tenantId), {
          channel: fallback.channel, recipient: fallback.recipient, subject: fallback.subject ?? null, body: fallback.body, mergedFields: fallback.mergedFields,
          sourceType: message.sourceType, sourceId: message.sourceId, entityType: message.entityType, entityId: message.entityId,
          scheduledAt: new Date(now.getTime() + delayMs).toISOString(),
          payload: { fallbackFromOutboxId: message.id, fallbackReason: "SEND_FAILED" },
        }).catch(() => undefined);
      }
    });
  };
  const cut = await inGroups(messages, (message) => message.tenantId, OUTBOX_WORKSPACES_AT_ONCE, send, groupMs);
  return cut ? { processed, cut } : { processed };
}

async function marketingDeliveryDeferral(message: any, now: Date, client?: Queryable) {
  // Campaign-scoped controls are looked up from the MarketingCampaign row itself (the
  // original, pre-Module-8 path). Journey/automation sends (sourceType 'AUTOMATION') have no
  // single canonical config row to look up by sourceId, so the send_email automation node
  // resolves and embeds `payload.deliveryControls` directly on the outbox row instead --
  // generalizing this function to read either source, keyed by whichever `throttleKey` is in
  // play (falling back to sourceId for the campaign path, to preserve existing behavior).
  let controls: DeliveryControls | null = null;
  let throttleScope: { column: "sourceId" | "throttleKey"; value: string } | null = null;

  if (message.sourceType === "MARKETING_CAMPAIGN" && message.sourceId) {
    controls = await getMarketingDeliveryControls(message.tenantId, message.sourceId, client);
    throttleScope = controls ? { column: "sourceId", value: message.sourceId } : null;
  } else if (message.payload?.deliveryControls) {
    const embedded = message.payload.deliveryControls as { throttlePerMinute?: number | null; quietHours?: Record<string, unknown> | null; throttleKey?: string | null };
    if (embedded.throttlePerMinute || embedded.quietHours) {
      controls = { throttlePerMinute: Number(embedded.throttlePerMinute || 60), quietHours: embedded.quietHours || {} };
      throttleScope = embedded.throttleKey ? { column: "throttleKey", value: embedded.throttleKey } : null;
    }
  }
  if (!controls) return null;

  // F16 fix (WP10): quiet hours are the TENANT's own business hours ("21:00"-"09:00" means
  // 9pm-9am in whatever timezone this tenant is configured for), not the server process's --
  // resolved once per check rather than cached, so a mid-day timezone config change takes effect
  // on the very next send attempt. Only looked up when quiet hours is actually enabled for this
  // campaign, so the common case (no quiet-hours policy configured) doesn't pay for an extra
  // query it has no use for.
  if (controls.quietHours?.enabled !== false) {
    const timeZone = await getTenantTimeZone(message.tenantId, client);
    const quietUntil = nextQuietHoursExit(now, controls.quietHours, timeZone);
    if (quietUntil) return { reason: "QUIET_HOURS", nextAttemptAt: quietUntil.toISOString() };
  }
  if (!throttleScope) return null;

  const throttlePerMinute = Math.max(1, Number(controls.throttlePerMinute || 60));
  const sentInWindow = await queryOne<{ count: number }>(
    throttleScope.column === "sourceId"
      ? `select count(*)::int as count
         from "CommunicationOutbox"
         where "tenantId" = $1
           and "sourceType" = 'MARKETING_CAMPAIGN'
           and "sourceId" = $2
           and "lastAttemptAt" >= $3`
      : `select count(*)::int as count
         from "CommunicationOutbox"
         where "tenantId" = $1
           and payload->'deliveryControls'->>'throttleKey' = $2
           and "lastAttemptAt" >= $3`,
    [message.tenantId, throttleScope.value, new Date(now.getTime() - 60000).toISOString()],
    client,
  );
  if ((sentInWindow?.count ?? 0) >= throttlePerMinute) {
    return { reason: "THROTTLE", nextAttemptAt: new Date(now.getTime() + 60000).toISOString() };
  }
  return null;
}

async function getMarketingDeliveryControls(tenantId: string, campaignId: string, client?: Queryable): Promise<DeliveryControls | null> {
  return queryOne<DeliveryControls>(
    `select "throttlePerMinute", "quietHours"
     from "MarketingCampaign"
     where "tenantId" = $1 and id = $2
     limit 1`,
    [tenantId, campaignId],
    client,
  );
}

// F16 fix (WP10): "start"/"end" are the tenant's own local wall-clock business hours, so both
// the "is `now` currently inside the window" check and the computed exit instant must be done
// against THIS TENANT's timezone -- previously `now.getHours()`/`now.setHours()` read and wrote
// the server PROCESS's local time, so the exact same tenant configuration meant something
// different depending on what timezone the Node process happened to be running in (and would
// silently misfire entirely for a tenant not in that one timezone). `zonedWallClockParts` gives
// the tenant-local wall-clock reading of `now`; `zonedWallClockToUTC` converts a tenant-local
// wall-clock deadline back into a concrete, storable UTC instant.
export function nextQuietHoursExit(now: Date, quietHours: Record<string, unknown>, timeZone: string) {
  if (quietHours?.enabled === false) return null;
  const start = parseTimeOfDay(quietHours?.start, "21:00");
  const end = parseTimeOfDay(quietHours?.end, "09:00");
  const nowParts = zonedWallClockParts(now, timeZone);
  const minutesNow = nowParts.hour * 60 + nowParts.minute;
  const startMinutes = start.hours * 60 + start.minutes;
  const endMinutes = end.hours * 60 + end.minutes;
  const crossesMidnight = startMinutes > endMinutes;
  const inQuietHours = crossesMidnight
    ? minutesNow >= startMinutes || minutesNow < endMinutes
    : minutesNow >= startMinutes && minutesNow < endMinutes;
  if (!inQuietHours) return null;
  const dayOffset = crossesMidnight && minutesNow >= startMinutes ? 1 : 0;
  const exitDate = new Date(Date.UTC(nowParts.year, nowParts.month - 1, nowParts.day + dayOffset));
  return zonedWallClockToUTC(exitDate.getUTCFullYear(), exitDate.getUTCMonth() + 1, exitDate.getUTCDate(), end.hours, end.minutes, timeZone);
}

function parseTimeOfDay(value: unknown, fallback: string) {
  const [hoursRaw, minutesRaw] = String(value || fallback).split(":");
  const hours = Math.max(0, Math.min(23, Number(hoursRaw || 0)));
  const minutes = Math.max(0, Math.min(59, Number(minutesRaw || 0)));
  return { hours, minutes };
}

async function queuePendingReportEmailDeliveries(now: Date) {
  const candidates = await queryAsSystem<{ id: string; tenantId: string }>(
    `select d.id, d."tenantId" from "ReportEmailDelivery" d
     join "Tenant" t on t.id = d."tenantId" and t.status = 'ACTIVE'
     where d.status = 'PENDING' order by d."createdAt" asc, d.id asc limit 50`,
  );
  for (const candidate of candidates) {
    await runCommunicationWorkerScope(candidate.tenantId, () => communicationWorkerTransaction(candidate.tenantId, async tx => {
      if (!await activeCommunicationTenant(candidate.tenantId, tx)) return;
      const delivery = await queryOne<any>(
        `/* communication worker report */ select id, "tenantId", "reportKey", recipients, subject, body, format
         from "ReportEmailDelivery" where id = $1 and "tenantId" = $2 and status = 'PENDING' for update skip locked`,
        [candidate.id, candidate.tenantId], tx,
      );
      if (!delivery) return;
      const body = typeof delivery.body === "string" ? delivery.body : JSON.stringify(delivery.body, null, 2);
      // P2 WP-N: a workspace routed to SES gets each recipient through the intent path instead of a
      // LEGACY row (canary: per recipient). Idempotency key per delivery and recipient, so a retried
      // tick never queues twice. A refusal that isn't about the recipient fails the delivery with its
      // code when nothing was queued; it is never retried through the legacy connector.
      const routing = await readEmailRouting(tx, candidate.tenantId);
      let routedQueued = 0;
      let routedError: string | null = null;
      for (const [index, recipient] of (delivery.recipients ?? []).entries()) {
        const address = normalizeAddress("EMAIL", recipient);
        const decision = decideLegacyEmailRoute(routing, { tenantId: candidate.tenantId, recipient: address, userId: null, source: "REPORT_EMAIL_DELIVERY" });
        if (decision.route === "COMM_SERVICE") {
          const { sendLegacyEmailThroughCommunications } = await import("@/lib/server/comm-email-routing-send");
          try {
            const routed = await sendLegacyEmailThroughCommunications({
              tenantId: candidate.tenantId, user: systemActor(candidate.tenantId), recipient: address, subject: delivery.subject, body,
              sourceType: "REPORT_EMAIL_DELIVERY", sourceId: delivery.id, idempotencyKey: `rep.${delivery.id}.${index}`,
            }, routing, decision);
            if (routed.status === "QUEUED") routedQueued += 1;
          } catch (error) {
            routedError = (error as { code?: unknown })?.code ? String((error as { code: string }).code).slice(0, 80) : "ROUTED_SEND_FAILED";
          }
          continue;
        }
        const inserted = await query(
          `insert into "CommunicationOutbox"
            (id, "tenantId", channel, recipient, subject, body, payload, status, "nextAttemptAt",
             "sourceType", "sourceId", "createdAt", "updatedAt", dispatcher)
           values ($1, $2, 'EMAIL', $3, $4, $5, $6, 'QUEUED', $7, 'REPORT_EMAIL_DELIVERY', $8, $7, $7, 'LEGACY') returning id`,
          [randomUUID(), candidate.tenantId, normalizeAddress("EMAIL", recipient), delivery.subject, body, { reportKey: delivery.reportKey, format: delivery.format }, now.toISOString(), delivery.id], tx,
        );
        if (!inserted.length) throw new Error("REPORT_EMAIL_RECIPIENT_NOT_SAVED");
        routedQueued += 1;
      }
      // Historical SENT here means enqueued, not accepted by an email provider.
      const failed = !!routedError && routedQueued === 0;
      const saved = await queryOne<{ id: string }>(
        routedError
          ? `update "ReportEmailDelivery" set status = $1, "sentAt" = $2, error = $5 where id = $3 and "tenantId" = $4 and status = 'PENDING' returning id`
          : `update "ReportEmailDelivery" set status = $1, "sentAt" = $2 where id = $3 and "tenantId" = $4 and status = 'PENDING' returning id`,
        [failed ? "FAILED" : "SENT", failed ? null : now.toISOString(), delivery.id, candidate.tenantId, ...(routedError ? [routedError] : [])], tx,
      );
      if (!saved) throw new Error("REPORT_EMAIL_QUEUE_NOT_SAVED");
    }));
  }
}

// ------------------------------------------------------------------------------------------
// Provider delivery webhooks. One random token per connector, in the URL path (most SMS /
// WhatsApp providers can't set custom headers), compared in constant time. The workspace is the
// connector's; the record is found from the provider's message id via our own outbox row --
// tenantId/entityType/entityId in the request are ignored, so a webhook can't target another
// workspace or pick which record's automations run.
// ------------------------------------------------------------------------------------------

const WEBHOOK_EVENT_TYPE = /^[A-Z][A-Z0-9_]{0,39}$/;

export function normalizeWebhookEventType(value: unknown): string {
  const text = String(value ?? "").trim().toUpperCase().replace(/[\s-]+/g, "_");
  return WEBHOOK_EVENT_TYPE.test(text) ? text : "PROVIDER_EVENT";
}

function tokensMatch(expected: string, supplied: string) {
  const a = Buffer.from(String(expected), "utf8");
  const b = Buffer.from(String(supplied), "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

// Events after which the address must never be messaged again on that channel. A bounce counts
// only when the provider says it is permanent; a soft bounce is retried by the provider.
const SUPPRESSING_EVENTS = new Set(["STOP", "STOPPED", "UNSUBSCRIBE", "UNSUBSCRIBED", "OPTED_OUT", "OPT_OUT", "COMPLAINED", "COMPLAINT", "SPAM_COMPLAINT", "SPAM_REPORT", "HARD_BOUNCE", "HARD_BOUNCED"]);
const INBOUND_EVENTS = new Set(["INBOUND", "REPLY", "REPLIED", "RECEIVED", "MESSAGE_RECEIVED", "INBOUND_MESSAGE", "PROVIDER_EVENT"]);
const STOP_WORDS = new Set(["STOP", "STOPALL", "UNSUBSCRIBE", "CANCEL", "END", "QUIT"]);

function providerEventSuppresses(eventType: string, body: Record<string, unknown>) {
  if (SUPPRESSING_EVENTS.has(eventType)) return true;
  if (eventType === "BOUNCED" || eventType === "BOUNCE") {
    return /^(hard|permanent)$/i.test(String(body.bounceType ?? body.bounce_type ?? body.type ?? "").trim());
  }
  if (INBOUND_EVENTS.has(eventType)) {
    return STOP_WORDS.has(String(body.Body ?? body.body ?? body.text ?? body.message ?? "").trim().toUpperCase());
  }
  return false;
}

// The address the event is about: our own outbox row's recipient when we can match it, else what
// the provider names (the sender for a STOP reply, the recipient for a bounce or complaint).
function providerEventAddress(eventType: string, body: Record<string, unknown>, outboxRecipient: string | null) {
  if (outboxRecipient) return outboxRecipient;
  const inbound = STOP_WORDS.has(eventType) || eventType.startsWith("STOP") || INBOUND_EVENTS.has(eventType);
  const keys = inbound ? ["From", "from", "phone", "email", "recipient"] : ["recipient", "email", "to", "To", "phone"];
  for (const key of keys) if (typeof body[key] === "string" && String(body[key]).trim()) return String(body[key]);
  return null;
}

async function suppressForProviderEvent(tenantId: string, channel: Channel, reason: string, rawAddress: string | null) {
  if (!rawAddress) return;
  let address: string;
  try {
    address = channel === "EMAIL" ? normalizeAddress(channel, rawAddress) : formatPhone(rawAddress, "E164", await getPhoneInputCountry(tenantId, rawAddress));
  } catch {
    return;
  }
  if (!address) return;
  await executeAsSystem(
    `insert into "CommunicationSuppression" (id, "tenantId", channel, address, reason, "createdAt")
     values ($1, $2, $3, $4, $5, $6)
     on conflict ("tenantId", channel, address) do nothing`,
    [randomUUID(), tenantId, channel, address, reason.slice(0, 80), new Date().toISOString()],
  );
  // P2 WP-H: mirror into the tenant suppression list (0181), which the new send path reads.
  if (channel === "EMAIL") await mirrorLegacySuppression({ tenantId, address, legacyReason: reason.slice(0, 80), source: "LEGACY_PROVIDER_EVENT" });
}

export type ProviderWebhookResult =
  /** `connector`: from MSG91, Plivo or Twilio; one of them reads an answer with text in it as a reply to send. */
  | { ok: true; eventId: string | null; duplicate: boolean; connector?: true }
  | { ok: false; reason: "NOT_FOUND" | "INVALID_TOKEN" | "INACTIVE" | "INVALID_SIGNATURE" };

/** `signed`: what a provider's signature is checked against. `search` is the request's own, with its "?". */
export async function recordProviderWebhookForConfig(input: { providerConfigId: string; token: string; payload: Record<string, unknown>; signed?: { form: URLSearchParams; search: string; headers: Headers } }): Promise<ProviderWebhookResult> {
  // Pre-tenant lookup: the connector id is what tells us the workspace.
  const config = await queryOneAsSystem<{ id: string; tenantId: string; channel: Channel; isActive: boolean; webhookToken: string | null; providerType?: string; secretConfig?: unknown }>(
    `select id, "tenantId", channel, "isActive", "webhookToken", "providerType", "secretConfig" from "CommunicationProviderConfig" where id = $1 limit 1`,
    [String(input.providerConfigId ?? "")],
  );
  if (!config) return { ok: false, reason: "NOT_FOUND" };
  let storedToken: string | null = null;
  try {
    storedToken = readStoredSecret(config.webhookToken, providerTokenContext(config.tenantId, config.id));
  } catch {
    storedToken = null; // recorded as DECRYPT_FAILED by the crypto module; the delivery is refused
  }
  if (!storedToken || !tokensMatch(storedToken, String(input.token ?? ""))) return { ok: false, reason: "INVALID_TOKEN" };
  if (!config.isActive) return { ok: false, reason: "INACTIVE" };

  let body = input.payload ?? {};
  // Our own id of the message, for a send whose answer never came: in the address we gave with an SMS, or passed back.
  const ref = String(new URLSearchParams(input.signed?.search ?? "").get("ref") ?? body.outboxId ?? body.clientReference ?? body.client_reference ?? "");
  const adapter = smsAdapter(config.providerType);
  if (adapter?.verify) {
    let genuine = false;
    try {
      const secrets = withOpenProviderSecrets(config, config.tenantId)?.secretConfig ?? {};
      // Our own address as we gave it to the provider, not the one a proxy passed on.
      const url = `${providerWebhookBase(config.id)}${storedToken}${input.signed?.search ?? ""}`;
      genuine = !!input.signed && (await adapter.verify({ url, form: input.signed.form, headers: input.signed.headers, secrets }));
    } catch {
      genuine = false;
    }
    if (!genuine) return { ok: false, reason: "INVALID_SIGNATURE" };
  }
  if (adapter) {
    const report = adapter.report(body);
    if (!report) return { ok: true, eventId: null, duplicate: false, connector: true };
    // Only what we use: the rest of the report repeats the number and prices.
    body = { ...report.detail, ...(report.from ? { From: report.from } : {}), providerMessageId: report.providerMessageId, eventType: report.eventType };
  }
  const connector = adapter ? { connector: true as const } : {};
  const rawMessageId = body.providerMessageId ?? body.messageId ?? body.message_id ?? body.MessageSid ?? null;
  const providerMessageId = rawMessageId == null || rawMessageId === "" ? null : String(rawMessageId).slice(0, 200);
  const eventType = normalizeWebhookEventType(body.eventType ?? body.status ?? body.event ?? body.MessageStatus);

  return runWithTenantContext({ tenantId: config.tenantId, userId: null, roleId: null }, async () => {
    if (providerMessageId) {
      const seen = await queryOneAsSystem<{ id: string }>(
        `select id from "CommunicationDeliveryEvent" where "tenantId" = $1 and "providerMessageId" = $2 and "eventType" = $3 limit 1`,
        [config.tenantId, providerMessageId, eventType],
      );
      if (seen) return { ok: true as const, eventId: seen.id, duplicate: true, ...connector };
    }
    const proof = provenStatus(eventType);
    type Reported = { id: string; entityType: string | null; entityId: string | null; recipient: string | null; status?: string; dispatcher?: string };
    let outbox = providerMessageId
      ? await queryOneAsSystem<Reported>(
          `select id, "entityType", "entityId", recipient, status, dispatcher from "CommunicationOutbox" where "tenantId" = $1 and "providerMessageId" = $2 limit 1`,
          [config.tenantId, providerMessageId],
        )
      : null;
    if (!outbox && proof && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(ref)) {
      const own = await queryOneAsSystem<Reported & { providerMessageId: string | null }>(
        `select id, "entityType", "entityId", recipient, status, dispatcher, "providerMessageId" from "CommunicationOutbox"
         where "tenantId" = $1 and id = $2 and channel = $3 and dispatcher = 'LEGACY' and ("providerConfigId" is null or "providerConfigId" = $4) limit 1`,
        [config.tenantId, ref, config.channel, config.id],
      );
      // After "Send again" a failure of the first copy says nothing about the second one.
      const otherCopy = own && (own.status === "QUEUED" || (own.providerMessageId && providerMessageId && own.providerMessageId !== providerMessageId));
      if (own && !(proof === "FAILED" && otherCopy)) outbox = own;
    }
    if (providerEventSuppresses(eventType, body)) {
      await suppressForProviderEvent(config.tenantId, config.channel, `PROVIDER_${eventType}`, providerEventAddress(eventType, body, outbox?.recipient ?? null));
    }
    const payload = { ...body, providerMessageId };
    // An unclear send, or one on its way out: the report and the message's status change together (leaveUnclear looks for the report).
    if (outbox && proof && outbox.dispatcher === "LEGACY" && ["UNKNOWN_ACCEPTANCE", "SENDING", "QUEUED"].includes(outbox.status ?? "")) {
      const { id, entityType, entityId } = outbox;
      const event = await communicationWorkerTransaction(config.tenantId, async (tx) => {
        const row = await queryOne<{ status: string; attempted: boolean }>(
          `select status, "lastAttemptAt" is not null as attempted from "CommunicationOutbox" where id = $1 and "tenantId" = $2 for update`, [id, config.tenantId], tx,
        );
        // Waiting to go out again, and the first copy turns out to have arrived: it isn't sent a second time.
        if (row?.status === "UNKNOWN_ACCEPTANCE" || (row?.status === "QUEUED" && row.attempted && proof === "SENT")) {
          await settleUnclearMessage(tx, config.tenantId, id, proof, providerMessageId, adapter && typeof body.reason === "string" ? body.reason : null);
        }
        return recordDeliveryEvent(config.tenantId, id, config.channel, eventType, payload, entityType, entityId, tx, true);
      });
      dispatchDeliveryEventEffects(event, config.channel, eventType, payload);
      return { ok: true as const, eventId: event?.id ?? null, duplicate: false, ...connector };
    }
    const event = await recordDeliveryEvent(
      config.tenantId,
      outbox?.id ?? null,
      config.channel,
      eventType,
      payload,
      outbox?.entityType ?? null,
      outbox?.entityId ?? null,
    );
    return { ok: true as const, eventId: event?.id ?? null, duplicate: false, ...connector };
  });
}

export async function rotateCommunicationProviderWebhookTokenForTenant(user: TenantUser, providerId: string) {
  const tenantId = requireTenantId(user);
  const row = await queryOne<any>(
    `update "CommunicationProviderConfig"
     set "webhookToken" = $4, "updatedBy" = $3, "updatedAt" = now()
     where "tenantId" = $1 and id = $2
     returning id, "tenantId", channel, "providerType", name, config, "secretConfig", "isActive", "webhookToken", "createdAt", "updatedAt"`,
    [tenantId, providerId, user.id, newWebhookToken(tenantId, providerId)],
  );
  if (!row) throw new Error("COMMUNICATION_PROVIDER_NOT_FOUND");
  await createAuditLog(user as any, "UPDATE", "COMMUNICATION_PROVIDER", row.id, null, null, { webhookTokenRotated: true }).catch(() => undefined);
  const webhookUrl = providerWebhookUrl(row);
  if (!webhookUrl) throw new Error("COMMUNICATION_PROVIDER_WEBHOOK_UNREADABLE");
  // The new URL is shown once (REVEAL, reason rotate); never without its audit row.
  try {
    await recordProviderWebhookReveal(user, tenantId, row.id, "rotate");
  } catch (error) {
    throw new Error("COMMUNICATION_PROVIDER_WEBHOOK_REVEAL_AUDIT_FAILED", { cause: error });
  }
  return { ...toAdminProvider(row), webhookUrl };
}

// The audited reveal of one connector's full delivery-webhook URL (for Copy). Access and the rate
// limit are checked by the route; the REVEAL rows are written before the URL is returned.
export async function revealCommunicationProviderWebhookUrlForTenant(user: TenantUser, providerId: string): Promise<{ id: string; webhookUrl: string }> {
  const tenantId = requireTenantId(user);
  const row = await queryOne<{ id: string; tenantId: string; webhookToken: string | null }>(
    `select id, "tenantId", "webhookToken" from "CommunicationProviderConfig" where "tenantId" = $1 and id = $2 limit 1`,
    [tenantId, providerId],
  );
  if (!row) throw new Error("COMMUNICATION_PROVIDER_NOT_FOUND");
  if (!row.webhookToken) throw new Error("COMMUNICATION_PROVIDER_WEBHOOK_NOT_SET");
  const webhookUrl = providerWebhookUrl(row);
  if (!webhookUrl) throw new Error("COMMUNICATION_PROVIDER_WEBHOOK_UNREADABLE");
  await recordProviderWebhookReveal(user, tenantId, row.id, "reveal");
  return { id: row.id, webhookUrl };
}
