// G5 Q4 (owner decision 2026-12-13, contract §3.6 rule 1): what the phone system settings screen
// may see of the secrets stored in IntegrationSetting(TELEPHONY).config, and how a save keeps a
// value the screen never had.
// - Click-to-call and outcome header values are write-only: the API returns the header name with
//   TELEPHONY_SECRET_KEPT ("********") and `configured: true`; a save that sends that marker back
//   keeps the stored value (resolveKeptHeaders).
// - The webhook signing secret is returned only as { configured, lastChangedAt }. It is shown in
//   clear once by the rotate call, and afterwards only through the audited reveal endpoint
//   (revealTelephonyWebhookSecret), which writes a REVEAL audit row.
// - The connector API key and the Plivo token were already write-only ("has key" flags).
import { queryOne } from "@/lib/db/query";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { recordSecretReveal } from "@/lib/server/secret-access";
import { encryptSecretAtRest, isSealedForCurrentWrite, looksSealedSecret, readStoredSecret, type SecretContext } from "@/lib/server/secret-encryption";
import { openClickToCallHeaders, openStoredSecretOrNull, telephonyHeaderContext, telephonySecretContext } from "@/lib/server/telephony-secrets";
import { TELEPHONY_SECRET_KEPT, type TelephonyHeaderRow } from "@/lib/telephony-config";

type AuditUser = Parameters<typeof createAuditLog>[0];
type AccessUser = Parameters<typeof hasIntegrationsAccess>[0];

// Who may read or change telephony settings, rotate or reveal the signing secret: workspace
// admins, platform admins, or a role with Integrations = Full (same rule as the settings route).
export function hasTelephonyAdminAccess(user: AccessUser): boolean {
  return hasIntegrationsAccess(user);
}

const SERVER_ONLY_FIELDS = ["connectorApiKeyEncrypted", "webhookSecret", "previousWebhookSecret", "webhookSecretChangedAt", "plivoAuthTokenEncrypted", "plivoAuthToken"] as const;

function headerRows(value: unknown): Array<Record<string, unknown>> {
  return Array.isArray(value) ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object") : [];
}

const isoOrNull = (value: unknown) => (typeof value === "string" && value ? value : null);

export type TelephonyHeaderListField = "clickToCallHeaders" | "callDispositionHeaders";
type OpenWhere = { tenantId: string | null; settingId?: string | null };

// The only two places this file opens a stored value, both through telephony-secrets.ts (which owns
// seal/open for this row and its G5 context: purpose + workspace). No workspace, nothing opens.
function openStoredHeaderList(stored: unknown, where: OpenWhere & { field: TelephonyHeaderListField }): string[] {
  if (!where.tenantId) return [];
  return openClickToCallHeaders(stored, telephonyHeaderContext(where.field, where.tenantId, where.settingId)).map((row) => row.value);
}
function openStoredWebhookSecret(stored: string, where: OpenWhere): string | null {
  if (!where.tenantId) return null;
  return openStoredSecretOrNull(stored, telephonySecretContext("telephony.webhook_secret", where.tenantId, where.settingId));
}

// The header list as the browser sees it: every name, and for each stored value only the marker.
export function maskedHeaderRows(value: unknown): Array<{ key: string; value: string; configured: boolean }> {
  return headerRows(value).map((row) => {
    const configured = typeof row.value === "string" && row.value !== "";
    return { key: String(row.key ?? ""), value: configured ? TELEPHONY_SECRET_KEPT : "", configured };
  });
}

// The telephony config for the admin settings screen (GET and the answer to a save). No secret,
// ciphertext or header value is in it.
export function telephonyConfigForBrowser(config: Record<string, unknown> | null | undefined): Record<string, unknown> {
  const source = config ?? {};
  const rest: Record<string, unknown> = { ...source };
  for (const field of SERVER_ONLY_FIELDS) delete rest[field];
  const hasPrevious = typeof source.previousWebhookSecret === "string" && source.previousWebhookSecret !== "";
  return {
    ...rest,
    hasConnectorApiKey: !!source.connectorApiKeyEncrypted,
    webhookSecret: { configured: typeof source.webhookSecret === "string" && source.webhookSecret !== "", lastChangedAt: isoOrNull(source.webhookSecretChangedAt) },
    previousWebhookSecret: { configured: hasPrevious, expiresAt: hasPrevious ? isoOrNull(source.previousWebhookSecretExpiresAt) : null },
    previousWebhookSecretExpiresAt: hasPrevious ? isoOrNull(source.previousWebhookSecretExpiresAt) : null,
    clickToCallHeaders: maskedHeaderRows(source.clickToCallHeaders),
    callDispositionHeaders: maskedHeaderRows(source.callDispositionHeaders),
  };
}

// ---- Review fix M4: a save never writes a stale ciphertext back ----
// A settings save copies the secrets it does not change (signing secrets, Plivo token, connector
// key) from the row it read. If the rewrap job re-sealed that row in between, copying the old
// ciphertext would put the old key's value back. So a carried value that is not sealed for the
// current write (old key, v1 after the switch to v2, or legacy plain text) is opened and sealed
// again; one that can't be opened is kept exactly as it is (never blanked, never double-wrapped).
export function carryStoredSecret(value: unknown, ctx: SecretContext): unknown {
  if (typeof value !== "string" || value === "") return value ?? null;
  if (isSealedForCurrentWrite(value)) return value;
  try {
    const plain = looksSealedSecret(value) ? readStoredSecret(value, ctx) : value;
    return plain ? encryptSecretAtRest(plain, ctx) : value;
  } catch {
    return value;
  }
}

// ---- Review fix 4: kept secrets stay with the destination they were saved for ----
// A kept header value or a kept connector API key was saved to be sent to ONE server. If the request
// URL now points somewhere else (scheme, host or port differ), keeping them would hand them to the
// new server on the next test call, so the admin must type them again.

// scheme://host[:port] of a request URL template. With a merge field or user info in the host the
// raw text is compared instead (nothing can be resolved safely). null: no usable address.
export function requestDestination(template: unknown): string | null {
  const match = /^\s*([a-z][a-z0-9+.-]*):\/\/([^/?#\s]*)/i.exec(String(template ?? ""));
  if (!match) return null;
  const raw = `${match[1]}://${match[2]}`.toLowerCase();
  if (/[{}@]/.test(match[2])) return raw;
  try { return new URL(raw).origin; } catch { return raw; }
}

const CONNECTOR_KEY_TOKEN = /\{\{\s*connector\.apikey\s*(?:\||\}\})/i;
const usesConnectorKey = (texts: unknown[]) => texts.some((text) => CONNECTOR_KEY_TOKEN.test(typeof text === "string" ? text : JSON.stringify(text ?? "")));

export type KeptSecretGuard = { clickToCallHeaders: boolean; callDispositionHeaders: boolean; connectorApiKey: boolean };

// true = the stored value may NOT be kept for this save or preview (its destination changed).
// The connector key is shared by both requests: it is at risk when a request whose destination
// changed uses {{connector.apiKey}} anywhere (URL, body or a header).
export function keptSecretGuard(stored: Record<string, unknown> | null | undefined, next: Record<string, unknown>): KeptSecretGuard {
  const before = stored ?? {};
  const clickChanged = requestDestination(before.clickToCallUrl) !== requestDestination(next.clickToCallUrl);
  const pushChanged = requestDestination(before.callDispositionUrl) !== requestDestination(next.callDispositionUrl);
  return {
    clickToCallHeaders: clickChanged,
    callDispositionHeaders: pushChanged,
    connectorApiKey: (clickChanged && usesConnectorKey([next.clickToCallUrl, next.clickToCallTemplate, next.clickToCallHeaders]))
      || (pushChanged && usesConnectorKey([next.callDispositionUrl, next.callDispositionTemplate, next.callDispositionHeaders])),
  };
}

const hasKeptRow = (rows: unknown, mode: "save" | "preview") => headerRows(rows).some((row) => row.value === TELEPHONY_SECRET_KEPT || (mode === "preview" && (row.value ?? "") === ""));

// What the Test tab preview says when it leaves stored values out for a changed destination.
export function keptSecretPreviewWarnings(saved: Record<string, unknown>, draft: Record<string, unknown>, guard: KeptSecretGuard): string[] {
  const warnings: string[] = [];
  if (guard.clickToCallHeaders && headerRows(saved.clickToCallHeaders).length && hasKeptRow(draft.clickToCallHeaders, "preview")) warnings.push(TELEPHONY_KEPT_SECRET_MESSAGES.TELEPHONY_HEADER_KEPT_DESTINATION_CHANGED);
  if (guard.callDispositionHeaders && headerRows(saved.callDispositionHeaders).length && hasKeptRow(draft.callDispositionHeaders, "preview")) warnings.push(TELEPHONY_KEPT_SECRET_MESSAGES.TELEPHONY_HEADER_KEPT_DESTINATION_CHANGED);
  const typedKey = typeof draft.connectorApiKey === "string" && draft.connectorApiKey.trim() !== "";
  if (guard.connectorApiKey && saved.connectorApiKeyEncrypted && !typedKey) warnings.push(TELEPHONY_KEPT_SECRET_MESSAGES.TELEPHONY_CONNECTOR_KEY_KEPT_DESTINATION_CHANGED);
  return [...new Set(warnings)];
}

export const TELEPHONY_KEPT_SECRET_MESSAGES: Record<string, string> = {
  TELEPHONY_HEADER_KEPT_MISSING: "A saved header value is no longer there (the settings may have been changed elsewhere). Reload the page, then type that header's value again.",
  TELEPHONY_HEADER_KEPT_UNREADABLE: "A saved header value can't be read any more. Press Replace on that header and type its value again.",
  TELEPHONY_HEADER_KEPT_DESTINATION_CHANGED: "The request now goes to a different server, so saved header values can't be kept. Press Replace on each saved header and type its value again.",
  TELEPHONY_CONNECTOR_KEY_KEPT_DESTINATION_CHANGED: "The request now goes to a different server and uses {{connector.apiKey}}, so the saved API key can't be kept. Type the API key again.",
};

// Turns the header rows a client sent into plain { key, value } rows, ready to be sealed.
// - A row whose value is exactly TELEPHONY_SECRET_KEPT takes the stored value of the header named
//   `savedKey` (the name it was loaded with; a renamed row keeps its value) or else `key`. Exact
//   name first, then ignoring case; each stored row is used once, so two same-named headers keep
//   their own values in order.
// - "save" mode refuses rather than lose a value: a kept row with no stored match throws
//   TELEPHONY_HEADER_KEPT_MISSING, and one whose stored value can't be opened (key changed or
//   damaged) throws TELEPHONY_HEADER_KEPT_UNREADABLE, so the admin retypes it.
// - "preview" mode (the Test tab, nothing is stored) also treats a blank value as "keep", as the
//   preview always has, and uses an empty value instead of throwing.
// - destinationChanged (review fix 4): the request URL now points at another server. A kept row is
//   refused on save (TELEPHONY_HEADER_KEPT_DESTINATION_CHANGED) and previews as empty; nothing
//   stored is even opened.
// - Any other value is a newly typed value and is used as it is.
export function resolveKeptHeaders(
  incoming: unknown,
  stored: unknown,
  where: OpenWhere & { field: TelephonyHeaderListField; mode?: "save" | "preview"; destinationChanged?: boolean },
): TelephonyHeaderRow[] {
  const mode = where.mode ?? "save";
  const incomingRows = headerRows(incoming);
  if (where.destinationChanged && hasKeptRow(incomingRows, mode) && headerRows(stored).some((row) => typeof row.value === "string" && row.value !== "")) {
    if (mode === "save") throw new Error("TELEPHONY_HEADER_KEPT_DESTINATION_CHANGED");
    return incomingRows.map((row) => {
      const value = row.value === undefined || row.value === null ? "" : String(row.value);
      return { key: String(row.key ?? ""), value: value === TELEPHONY_SECRET_KEPT ? "" : value };
    });
  }
  const needsStored = hasKeptRow(incomingRows, mode);
  // Opened only when a row is kept, and as one list (index-aligned with the stored rows).
  const opened = needsStored ? openStoredHeaderList(stored, where) : [];
  const storedRows = headerRows(stored).map((row, index) => {
    const raw = typeof row.value === "string" ? row.value : "";
    return { key: String(row.key ?? ""), raw, plain: opened[index] ?? "", used: false };
  });
  const take = (name: string) => {
    const exact = storedRows.find((row) => !row.used && row.key === name);
    const match = exact ?? storedRows.find((row) => !row.used && row.key.toLowerCase() === name.toLowerCase());
    if (match) match.used = true;
    return match;
  };
  return incomingRows.map((row) => {
    const key = String(row.key ?? "");
    const value = row.value === undefined || row.value === null ? "" : String(row.value);
    const kept = value === TELEPHONY_SECRET_KEPT || (mode === "preview" && value === "");
    if (!kept) return { key, value };
    const savedKey = typeof row.savedKey === "string" && row.savedKey ? row.savedKey : key;
    const match = take(savedKey);
    if (!match || !match.raw) {
      if (mode === "preview") return { key, value: "" };
      throw new Error("TELEPHONY_HEADER_KEPT_MISSING");
    }
    // A stored value that opens to nothing can't be read (key changed, damaged value).
    if (!match.plain) {
      if (mode === "preview") return { key, value: "" };
      throw new Error("TELEPHONY_HEADER_KEPT_UNREADABLE");
    }
    return { key, value: match.plain };
  });
}

export type TelephonySecretRevealReason = "reveal" | "rotate";

// One REVEAL row each time a person is shown the signing secret in clear: the audited Reveal
// button, and the one-time display after a rotation (contract §3.5). Field names only, never the
// value. Throws if the audit row can't be written, so a reveal is never unaudited.
export async function recordTelephonySecretReveal(user: AuditUser, input: { settingId: string; field: "webhookSecret"; reason: TelephonySecretRevealReason }) {
  await createAuditLog(user, "REVEAL", "TELEPHONY_WEBHOOK_SECRET", input.settingId, null, null, { type: "TELEPHONY", field: input.field, reason: input.reason });
  // The G5 access log row (SecretAccess REVEAL). auditLog: false because the AuditLog row is written above.
  const actor = user as unknown as { id: string; tenantId: string | null };
  await recordSecretReveal({ actor, purpose: "telephony.webhook_secret", tenantId: actor.tenantId ?? null, rowId: input.settingId, field: input.field, reason: input.reason, auditLog: false });
}

type RevealUser = AuditUser & { id: string; tenantId: string | null; isPlatformAdmin?: boolean };

// The audited Reveal: the current signing secret in clear, for the admin to paste into the
// provider. Access, the module and the rate limit are checked by the route.
export async function revealTelephonyWebhookSecret(user: RevealUser): Promise<{ webhookSecret: string; lastChangedAt: string | null }> {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "TELEPHONY");
  const setting = await queryOne<{ id: string; config: Record<string, unknown> | null }>(
    `select id, config from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`,
    [user.tenantId],
  );
  const stored = setting?.config?.webhookSecret;
  if (!setting || typeof stored !== "string" || !stored) throw new Error("TELEPHONY_WEBHOOK_SECRET_NOT_SET");
  const webhookSecret = openStoredWebhookSecret(stored, { tenantId: user.tenantId, settingId: setting.id });
  if (!webhookSecret) throw new Error("TELEPHONY_WEBHOOK_SECRET_UNREADABLE");
  await recordTelephonySecretReveal(user, { settingId: setting.id, field: "webhookSecret", reason: "reveal" });
  return { webhookSecret, lastChangedAt: isoOrNull(setting.config?.webhookSecretChangedAt) };
}
