// G5 (docs/communications-phase-0/G5_CREDENTIAL_CONTRACT.md §3.1): the one registry of every
// place a secret is stored sealed. The crypto module (purpose check and AAD), the rewrap job, the
// coverage report and the unit tests all read this list. A new secret column needs an entry here
// first: sealing or opening with a purpose that is not listed throws SECRET_PURPOSE_UNREGISTERED.
// Pure data: no database or crypto imports, so any module (and the tests) can load it.

export const SECRET_PURPOSES = [
  "api_key.secret",
  "comm_provider.secret_config",
  "comm_provider.webhook_token",
  "external_integration.secret_config",
  "external_integration.endpoint_url",
  "telephony.plivo_auth_token",
  "telephony.webhook_secret",
  "telephony.connector_api_key",
  "telephony.click_to_call_header",
  "telephony.disposition_header",
  "telephony.call_update_token",
  "inbound_webhook.secret",
  "webhook_subscription.secret",
  "marketplace.app_secret",
  "marketplace.signing_secret",
  "voice_provider.key",
  "ai_provider.secret_config",
  "user.mfa_secret",
  "platform_message.payload",
  "comm_snapshot.content",
  "whatsapp.connection",
  "portal_payment.keys",
  "capture_connection.keys",
  "push.key",
  "push.subscription",
  "key_check",
] as const;

export type SecretPurpose = (typeof SECRET_PURPOSES)[number];

/**
 * Keyring-DERIVED key labels (Communications P2 WP-H). Each names a key derived from the G5 keyring
 * key (HMAC-SHA256(kek, "crm-derived-key.v1.<label>")) for a token the CRM issues; nothing is stored
 * sealed under it, so it has no SECRET_LOCATIONS entry, is never rewrapped, and can't be used to seal
 * or open a stored secret (it is not a SecretPurpose). Rotation: tokens name their key id, so they
 * keep working while that key stays in the keyring file (comm-preference-token.ts).
 * comm_tracking_token (P3 WP-3L): the click-redirect and open-pixel tokens (comm-tracking-token.ts).
 */
export const DERIVED_KEY_PURPOSES = ["comm_preference_token", "comm_tracking_token"] as const;
export type DerivedKeyPurpose = (typeof DERIVED_KEY_PURPOSES)[number];

export function isRegisteredDerivedKeyPurpose(label: unknown): label is DerivedKeyPurpose {
  return typeof label === "string" && (DERIVED_KEY_PURPOSES as readonly string[]).includes(label);
}

/**
 * How the value sits in its column:
 * - scalar: the column holds one sealed string;
 * - json-envelope: a jsonb column holding {"__enc": "<sealed JSON text>"} (or legacy plain JSON);
 * - json-field: named string properties of a jsonb column;
 * - json-array-values: named properties holding [{ key, value }] lists; only `value` is sealed;
 * - json-object-values: every property of a jsonb object is one sealed string;
 * - object-store: the sealed value is a private storage object (S3 app-files / local private folder)
 *   whose key is in the column; the column-based rewrap can't reach it, so the owning module rewraps
 *   it (secret-rewrap.ts OBJECT_STORE_REWRAPPERS). The row's "contentKeyId" names the key in use.
 */
export type SecretShape =
  | { kind: "scalar" }
  | { kind: "json-envelope" }
  | { kind: "json-field"; fields: readonly string[] }
  | { kind: "json-array-values"; fields: readonly string[] }
  | { kind: "json-object-values" }
  | { kind: "object-store"; keyIdColumn: string };

/** never: write-only. once: shown once when the CRM generates it. hint: at most the last 4 characters. audited: an audited reveal (§3.6). */
export type SecretReveal = "never" | "once" | "hint" | "audited";

export type SecretLocation = {
  /** The `<location>` of `credref:<location>:<rowId>`. Several purposes may share a location (same row). */
  location: string;
  purpose: SecretPurpose;
  table: string;
  /** The column(s) holding the value. Current and previous columns share one purpose. */
  columns: readonly string[];
  shape: SecretShape;
  /** Row identity used in the credential reference and the rewrap's compare-and-swap. */
  idColumn: string;
  /** null: platform scope only. With platformWhenNull, a null tenant means platform scope. */
  tenantColumn: string | null;
  platformWhenNull?: boolean;
  /** Extra fixed SQL filter for shared tables (IntegrationSetting). Constant text, never input. */
  where?: string;
  reveal: SecretReveal;
  /** false: not moved by the rewrap job (the key-check canary is per key by design). */
  rewrap?: boolean;
};

const telephony = (purpose: SecretPurpose, shape: SecretShape, reveal: SecretReveal = "never"): SecretLocation => ({
  location: "telephony", purpose, table: "IntegrationSetting", columns: ["config"], shape, idColumn: "id", tenantColumn: "tenantId",
  where: `type = 'TELEPHONY'`, reveal,
});

export const SECRET_LOCATIONS: readonly SecretLocation[] = [
  { location: "api_key", purpose: "api_key.secret", table: "ApiKey", columns: ["secret", "previousSecret"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", reveal: "once" },
  { location: "comm_provider", purpose: "comm_provider.secret_config", table: "CommunicationProviderConfig", columns: ["secretConfig"], shape: { kind: "json-envelope" }, idColumn: "id", tenantColumn: "tenantId", reveal: "never" },
  { location: "comm_provider", purpose: "comm_provider.webhook_token", table: "CommunicationProviderConfig", columns: ["webhookToken"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", reveal: "audited" },
  { location: "external_integration", purpose: "external_integration.secret_config", table: "ExternalIntegration", columns: ["secretConfig"], shape: { kind: "json-envelope" }, idColumn: "id", tenantColumn: "tenantId", reveal: "never" },
  // The push endpoint URL (its query string often carries the target system's API key, e.g.
  // LeadSquared's xapikey). The same text column holds the sealed string; legacy plain URLs are
  // still read and sealed by the next save or the rewrap. Screens only ever see it masked
  // (src/lib/url-masking.ts).
  { location: "external_integration", purpose: "external_integration.endpoint_url", table: "ExternalIntegration", columns: ["endpointUrl"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", reveal: "never" },
  telephony("telephony.plivo_auth_token", { kind: "json-field", fields: ["plivoAuthTokenEncrypted"] }),
  telephony("telephony.webhook_secret", { kind: "json-field", fields: ["webhookSecret", "previousWebhookSecret"] }, "audited"),
  telephony("telephony.connector_api_key", { kind: "json-field", fields: ["connectorApiKeyEncrypted"] }),
  telephony("telephony.click_to_call_header", { kind: "json-array-values", fields: ["clickToCallHeaders"] }),
  telephony("telephony.disposition_header", { kind: "json-array-values", fields: ["callDispositionHeaders"] }),
  // The token in the call-update and routing lookup URLs (its own column, so the settings JSON never
  // carries it). Shown once by "Get a new URL", otherwise only through the audited URL reveal.
  {
    location: "telephony", purpose: "telephony.call_update_token", table: "IntegrationSetting", columns: ["webhookToken"],
    shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", where: `type = 'TELEPHONY'`, reveal: "audited",
  },
  {
    location: "inbound_webhook", purpose: "inbound_webhook.secret", table: "IntegrationSetting", columns: ["config"],
    shape: { kind: "json-field", fields: ["currentSecret", "previousSecret"] }, idColumn: "id", tenantColumn: "tenantId", where: `type = 'INBOUND_WEBHOOK'`, reveal: "audited",
  },
  // A platform subscription (tenantId null) is sealed in platform scope (crm.ts and webhook-outbox.ts
  // pass the row's tenantId, null included), so the rewrap treats a null tenant as platform.
  { location: "webhook_subscription", purpose: "webhook_subscription.secret", table: "WebhookSubscription", columns: ["secret"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", platformWhenNull: true, reveal: "never" },
  { location: "marketplace_app_secret", purpose: "marketplace.app_secret", table: "TenantAppSecret", columns: ["secret", "previousSecret"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", reveal: "once" },
  { location: "marketplace_app_secret", purpose: "marketplace.signing_secret", table: "TenantAppSecret", columns: ["signingSecret", "previousSigningSecret"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", reveal: "once" },
  {
    location: "voice_provider", purpose: "voice_provider.key", table: "VoiceProviderSettings", columns: ["config"],
    shape: { kind: "json-field", fields: ["groqKey", "claudeKey", "googleKey", "azureKey", "sarvamKey"] }, idColumn: "tenantId", tenantColumn: "tenantId", reveal: "hint",
  },
  { location: "ai_provider", purpose: "ai_provider.secret_config", table: "AiProviderSettings", columns: ["secretConfig"], shape: { kind: "json-object-values" }, idColumn: "tenantId", tenantColumn: "tenantId", reveal: "never" },
  // WhatsApp (22 Dec 2026): one bag per connection: access token, app secret, webhook verify token. The
  // verify token is the CRM's own and is shown once when made; the others are write-only.
  { location: "whatsapp_connection", purpose: "whatsapp.connection", table: "WhatsAppConnection", columns: ["secrets"], shape: { kind: "json-envelope" }, idColumn: "id", tenantColumn: "tenantId", reveal: "once" },
  // Portal payments (30 Dec 2026): the keys of a client's own payment gateway account. Write-only.
  { location: "portal_payment_connection", purpose: "portal_payment.keys", table: "PortalPaymentConnection", columns: ["secrets"], shape: { kind: "json-envelope" }, idColumn: "id", tenantColumn: "tenantId", reveal: "never" },
  // Lead sources (31 Dec 2026): a workspace's own Meta app (token, app secret, the word Meta checks the address with) or
  // Google Ads access. Write-only; the verify word is the CRM's own and is shown once when made.
  { location: "capture_connection", purpose: "capture_connection.keys", table: "CaptureConnection", columns: ["secrets"], shape: { kind: "json-envelope" }, idColumn: "id", tenantColumn: "tenantId", reveal: "once" },
  // Alerts on phones and in browsers (31 Dec 2026): the private half of the CRM's own key pair (one for the installation), and
  // the address and keys of each device somebody switched alerts on for. Neither is ever shown.
  { location: "push_key", purpose: "push.key", table: "PushKey", columns: ["privateKey"], shape: { kind: "json-envelope" }, idColumn: "id", tenantColumn: null, reveal: "never" },
  { location: "push_device", purpose: "push.subscription", table: "PushDevice", columns: ["subscription"], shape: { kind: "json-envelope" }, idColumn: "id", tenantColumn: "tenantId", reveal: "never" },
  { location: "user_mfa", purpose: "user.mfa_secret", table: "User", columns: ["mfaSecret"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: "tenantId", platformWhenNull: true, reveal: "never" },
  // Communications P1 WP-5: the rendered auth/system email of a platform intent, sealed until the
  // provider accepts it (then cleared). Platform scope only; never revealed; short-lived (at most the
  // token's own validity), but rewrapped like any other value so a key can still be retired.
  { location: "platform_message_intent", purpose: "platform_message.payload", table: "PlatformMessageIntent", columns: ["sealedPayload"], shape: { kind: "scalar" }, idColumn: "id", tenantColumn: null, reveal: "never" },
  // Communications P2 WP-K (owner decision 13 Dec): the exact sent message, sealed in the CRM with v2
  // before upload (AAD = workspace + message id), stored as a private object. Rewrapped object by
  // object by comm-sent-snapshots.ts (rewrapSentSnapshots), which secret-rewrap.ts calls.
  {
    location: "comm_sent_snapshot", purpose: "comm_snapshot.content", table: "CommunicationSentSnapshot", columns: ["storageKey"],
    shape: { kind: "object-store", keyIdColumn: "contentKeyId" }, idColumn: "id", tenantColumn: "tenantId", reveal: "never",
  },
  { location: "key_check", purpose: "key_check", table: "SecretKeyCheck", columns: ["ciphertext"], shape: { kind: "scalar" }, idColumn: "keyId", tenantColumn: null, reveal: "never", rewrap: false },
];

const PURPOSE_SET: ReadonlySet<string> = new Set(SECRET_PURPOSES);

export function isRegisteredSecretPurpose(purpose: unknown): purpose is SecretPurpose {
  return typeof purpose === "string" && PURPOSE_SET.has(purpose);
}

export function secretLocationsForPurpose(purpose: SecretPurpose): SecretLocation[] {
  return SECRET_LOCATIONS.filter(entry => entry.purpose === purpose);
}

/** The location name for a purpose (every purpose has exactly one location). */
export function secretLocationOf(purpose: SecretPurpose): string {
  const entry = SECRET_LOCATIONS.find(item => item.purpose === purpose);
  if (!entry) throw new Error("SECRET_PURPOSE_UNREGISTERED");
  return entry.location;
}

const REF_ID = /^[A-Za-z0-9._-]{1,160}$/;

/** `credref:<location>:<rowId>` (§3.1). A pointer to the owning row, never a copy of the secret. */
export function credentialRef(purpose: SecretPurpose, rowId: string | null | undefined): string | null {
  if (!rowId || !REF_ID.test(rowId)) return null;
  return `credref:${secretLocationOf(purpose)}:${rowId}`;
}
