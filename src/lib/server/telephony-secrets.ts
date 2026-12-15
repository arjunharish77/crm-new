import { looksSealedSecret, readStoredSecret, sealSecret, type SecretContext } from "@/lib/server/secret-encryption";
import { credentialRef, type SecretPurpose } from "@/lib/server/secret-locations";

// Secrets in IntegrationSetting(type 'TELEPHONY').config -- webhookSecret, previousWebhookSecret,
// the click-to-call and disposition header values, and the connector API key -- are stored encrypted. Header key names stay readable
// (the settings editor needs [{ key, value }]); only values are sealed. Readers also accept the
// plain text written before encryption existed, until the at-rest backfill has run. The Plivo
// token in the same row is encrypted separately (plivoAuthTokenEncrypted).

export type ClickToCallHeader = { key: string; value: string };

// G5: each telephony secret is sealed for its workspace and its own purpose (AAD), so a value
// copied into another workspace's row or another field fails to open. settingId is the
// IntegrationSetting row, used only for the access log's credential reference.
export type TelephonyHeaderField = "clickToCallHeaders" | "callDispositionHeaders";
const HEADER_PURPOSE: Record<TelephonyHeaderField, SecretPurpose> = {
  clickToCallHeaders: "telephony.click_to_call_header",
  callDispositionHeaders: "telephony.disposition_header",
};
export function telephonySecretContext(purpose: SecretPurpose, tenantId: string | null, settingId?: string | null): SecretContext {
  return { purpose, tenantId, ref: credentialRef(purpose, settingId) };
}
export function telephonyHeaderContext(field: TelephonyHeaderField, tenantId: string | null, settingId?: string | null): SecretContext {
  return telephonySecretContext(HEADER_PURPOSE[field], tenantId, settingId);
}

// Any v<n>: value counts as sealed (G5 review M1), so a malformed one is never sealed again as plain text.
const isPlain = (value: unknown): value is string => typeof value === "string" && value !== "" && !looksSealedSecret(value);

function headerRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object") : [];
}

// A value that can't be opened (wrong or retired key, tampered or moved value) is treated as
// unavailable by the caller, but it is never silent: the crypto module records DECRYPT_FAILED and
// raises a platform alert (G5 §3.2 "fail closed").
export function openStoredSecretOrNull(value: unknown, ctx: SecretContext): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return readStoredSecret(value, ctx);
  } catch {
    return null;
  }
}

// Seals the value of every row in a `[{ key, value }]` header list (click-to-call or disposition).
export function sealClickToCallHeaders(value: unknown, ctx: SecretContext): ClickToCallHeader[] {
  return headerRows(value).map((row) => {
    const plain = String(row.value ?? "");
    return { key: String(row.key ?? ""), value: plain ? sealSecret(plain, ctx) : "" };
  });
}

export function openClickToCallHeaders(value: unknown, ctx: SecretContext): ClickToCallHeader[] {
  return headerRows(value).map((row) => ({ key: String(row.key ?? ""), value: openStoredSecretOrNull(row.value, ctx) ?? "" }));
}

export function openConnectorApiKey(config: Record<string, unknown> | null | undefined, tenantId: string, settingId?: string | null): string {
  return openStoredSecretOrNull(config?.connectorApiKeyEncrypted, telephonySecretContext("telephony.connector_api_key", tenantId, settingId)) ?? "";
}

export function hasPlaintextTelephonySecrets(config: Record<string, unknown> | null | undefined): boolean {
  if (!config) return false;
  return isPlain(config.webhookSecret) || isPlain(config.previousWebhookSecret) || isPlain(config.connectorApiKeyEncrypted)
    || headerRows(config.clickToCallHeaders).some((row) => isPlain(row.value))
    || headerRows(config.callDispositionHeaders).some((row) => isPlain(row.value));
}

// Stored header lists: only plain (legacy) values are sealed; already-sealed ones are kept as
// stored. sealClickToCallHeaders, for typed input, seals every value literally (G5 review item 1).
function sealPlainHeaderValues(value: unknown, ctx: SecretContext): ClickToCallHeader[] {
  return headerRows(value).map((row) => {
    const stored = String(row.value ?? "");
    return { key: String(row.key ?? ""), value: isPlain(stored) ? sealSecret(stored, ctx) : stored };
  });
}

export function sealTelephonySecrets(config: Record<string, unknown>, tenantId: string, settingId?: string | null): Record<string, unknown> {
  const webhook = telephonySecretContext("telephony.webhook_secret", tenantId, settingId);
  return {
    ...config,
    ...(isPlain(config.webhookSecret) ? { webhookSecret: sealSecret(config.webhookSecret, webhook) } : {}),
    ...(isPlain(config.previousWebhookSecret) ? { previousWebhookSecret: sealSecret(config.previousWebhookSecret, webhook) } : {}),
    ...(isPlain(config.connectorApiKeyEncrypted) ? { connectorApiKeyEncrypted: sealSecret(config.connectorApiKeyEncrypted, telephonySecretContext("telephony.connector_api_key", tenantId, settingId)) } : {}),
    ...(Array.isArray(config.clickToCallHeaders) ? { clickToCallHeaders: sealPlainHeaderValues(config.clickToCallHeaders, telephonyHeaderContext("clickToCallHeaders", tenantId, settingId)) } : {}),
    ...(Array.isArray(config.callDispositionHeaders) ? { callDispositionHeaders: sealPlainHeaderValues(config.callDispositionHeaders, telephonyHeaderContext("callDispositionHeaders", tenantId, settingId)) } : {}),
  };
}

// The admin settings screen's view of this config (no secret, no header value) is built by
// telephonyConfigForBrowser in telephony-secret-view.ts (G5 Q4); telephonyConfigForAdmin, which
// returned the signing secret and header values in clear, was removed.
