import { isEncryptedSecret, readStoredSecret, sealSecret } from "@/lib/server/secret-encryption";

// Secrets in IntegrationSetting(type 'TELEPHONY').config -- webhookSecret, previousWebhookSecret,
// the click-to-call and disposition header values, and the connector API key -- are stored encrypted. Header key names stay readable
// (the settings editor needs [{ key, value }]); only values are sealed. Readers also accept the
// plain text written before encryption existed, until the at-rest backfill has run. The Plivo
// token in the same row is encrypted separately (plivoAuthTokenEncrypted).

export type ClickToCallHeader = { key: string; value: string };

const isPlain = (value: unknown): value is string => typeof value === "string" && value !== "" && !isEncryptedSecret(value);

function headerRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object") : [];
}

export function openStoredSecretOrNull(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    return readStoredSecret(value);
  } catch {
    return null; // wrong key or damaged value: treat as "not set" rather than failing the caller
  }
}

// Seals the value of every row in a `[{ key, value }]` header list (click-to-call or disposition).
export function sealClickToCallHeaders(value: unknown): ClickToCallHeader[] {
  return headerRows(value).map((row) => {
    const plain = String(row.value ?? "");
    return { key: String(row.key ?? ""), value: plain ? sealSecret(plain) : "" };
  });
}

export function openClickToCallHeaders(value: unknown): ClickToCallHeader[] {
  return headerRows(value).map((row) => ({ key: String(row.key ?? ""), value: openStoredSecretOrNull(row.value) ?? "" }));
}

export function openConnectorApiKey(config: Record<string, unknown> | null | undefined): string {
  return openStoredSecretOrNull(config?.connectorApiKeyEncrypted) ?? "";
}

export function hasPlaintextTelephonySecrets(config: Record<string, unknown> | null | undefined): boolean {
  if (!config) return false;
  return isPlain(config.webhookSecret) || isPlain(config.previousWebhookSecret) || isPlain(config.connectorApiKeyEncrypted)
    || headerRows(config.clickToCallHeaders).some((row) => isPlain(row.value))
    || headerRows(config.callDispositionHeaders).some((row) => isPlain(row.value));
}

export function sealTelephonySecrets(config: Record<string, unknown>): Record<string, unknown> {
  return {
    ...config,
    ...(isPlain(config.webhookSecret) ? { webhookSecret: sealSecret(config.webhookSecret) } : {}),
    ...(isPlain(config.previousWebhookSecret) ? { previousWebhookSecret: sealSecret(config.previousWebhookSecret) } : {}),
    ...(isPlain(config.connectorApiKeyEncrypted) ? { connectorApiKeyEncrypted: sealSecret(config.connectorApiKeyEncrypted) } : {}),
    ...(Array.isArray(config.clickToCallHeaders) ? { clickToCallHeaders: sealClickToCallHeaders(config.clickToCallHeaders) } : {}),
    ...(Array.isArray(config.callDispositionHeaders) ? { callDispositionHeaders: sealClickToCallHeaders(config.callDispositionHeaders) } : {}),
  };
}

// Admin settings screen only: the current secret in clear (it is pasted into the provider's
// dashboard), header values in clear for editing, and only whether a previous secret is still
// in its grace window. The API key never leaves the server: only whether one is saved.
export function telephonyConfigForAdmin(config: Record<string, unknown>): Record<string, unknown> {
  const { connectorApiKeyEncrypted, ...rest } = config;
  return {
    ...rest,
    hasConnectorApiKey: !!connectorApiKeyEncrypted,
    webhookSecret: openStoredSecretOrNull(config.webhookSecret),
    previousWebhookSecret: config.previousWebhookSecret ? "set" : null,
    clickToCallHeaders: openClickToCallHeaders(config.clickToCallHeaders),
    callDispositionHeaders: openClickToCallHeaders(config.callDispositionHeaders),
  };
}
