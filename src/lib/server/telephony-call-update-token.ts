import { randomBytes } from "crypto";
import { queryOne } from "@/lib/db/query";
import { appBaseUrlString } from "@/lib/app-url";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { recordSecretReveal } from "@/lib/server/secret-access";
import { sealSecret } from "@/lib/server/secret-encryption";
import { openStoredSecretOrNull, telephonySecretContext } from "@/lib/server/telephony-secrets";
import { TELEPHONY_SECRET_KEPT } from "@/lib/telephony-config";
import type { TenantUser } from "@/lib/server/crm";

// Each workspace has its own secret URL for provider call updates; the token in the path is the
// credential. Since G5 review fix 7 the token is stored sealed (purpose telephony.call_update_token,
// IntegrationSetting."webhookToken"); a token written before that is plain text and still works
// until the rewrap job seals it. The browser only ever gets the URLs with the token masked; the real
// URLs go to the dialler ({{callbackUrl}}) and, after an audited reveal or a rotation, to an admin.
export function callUpdateUrl(settingId: string, token: string): string {
  return `${appBaseUrlString()}/api/integrations/telephony/webhook/u/${settingId}/${token}`;
}

// The inbound routing lookup uses the same secret token, so "Get a new URL" changes both.
export function routingLookupUrl(settingId: string, token: string): string {
  return `${appBaseUrlString()}/api/integrations/telephony/routing/u/${settingId}/${token}`;
}

/** What samples show in place of the token. */
export const CALL_UPDATE_TOKEN_PLACEHOLDER = "YOUR_TOKEN";

const newToken = () => randomBytes(32).toString("hex");

export function callUpdateTokenContext(tenantId: string, settingId?: string | null) {
  return telephonySecretContext("telephony.call_update_token", tenantId, settingId);
}

/** The plain token from the stored value (sealed, or legacy plain text), or null. */
export function openCallUpdateToken(stored: unknown, tenantId: string | null | undefined, settingId?: string | null): string | null {
  if (typeof stored !== "string" || !stored || !tenantId) return null;
  return openStoredSecretOrNull(stored, callUpdateTokenContext(tenantId, settingId));
}

type TokenRow = { id?: string | null; webhookToken?: string | null };

/** Server-side only (the dialler gets these): the real URLs, or null when there is no usable token. */
export function secretTelephonyUrls(setting: TokenRow | null | undefined, tenantId: string | null | undefined): { callUpdateUrl: string; routingLookupUrl: string; token: string } | null {
  if (!setting?.id) return null;
  const token = openCallUpdateToken(setting.webhookToken, tenantId, setting.id);
  return token ? { callUpdateUrl: callUpdateUrl(setting.id, token), routingLookupUrl: routingLookupUrl(setting.id, token), token } : null;
}

/** What the settings screen gets: the URLs with the token masked, and whether a token exists. */
export function maskedTelephonyUrls(setting: TokenRow | null | undefined): { callUpdateUrl: string | null; routingLookupUrl: string | null; callUpdateToken: { configured: boolean } } {
  const configured = !!(setting?.id && setting.webhookToken);
  return {
    callUpdateUrl: configured ? callUpdateUrl(setting!.id!, TELEPHONY_SECRET_KEPT) : null,
    routingLookupUrl: configured ? routingLookupUrl(setting!.id!, TELEPHONY_SECRET_KEPT) : null,
    callUpdateToken: { configured },
  };
}

/** Gives a setting its first token (sealed). Returns the stored value, which is never shown. */
export async function ensureCallUpdateToken(settingId: string, tenantId: string): Promise<string> {
  const row = await queryOne<{ webhookToken: string | null }>(
    `update "IntegrationSetting" set "webhookToken" = coalesce("webhookToken", $1)
     where id = $2 and "tenantId" = $3 and type = 'TELEPHONY'
     returning "webhookToken"`,
    [sealSecret(newToken(), callUpdateTokenContext(tenantId, settingId)), settingId, tenantId],
  );
  if (!row?.webhookToken) throw new Error("TELEPHONY_NOT_CONFIGURED");
  return row.webhookToken;
}

type RevealActor = TenantUser & { isPlatformAdmin?: boolean };

// "Get a new URL": a new sealed token. The plain URLs are returned once, for the admin to paste into
// the dialler; the route writes the REVEAL row (reason rotate) before answering.
export async function rotateCallUpdateTokenForTenant(user: RevealActor): Promise<{ settingId: string; callUpdateUrl: string; routingLookupUrl: string }> {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "TELEPHONY");
  const setting = await queryOne<{ id: string }>(`select id from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`, [user.tenantId]);
  if (!setting) throw new Error("TELEPHONY_NOT_CONFIGURED");
  const token = newToken();
  const row = await queryOne<{ id: string }>(
    `update "IntegrationSetting" set "webhookToken" = $1, "updatedAt" = now()
     where id = $2 and type = 'TELEPHONY' and "tenantId" = $3
     returning id`,
    [sealSecret(token, callUpdateTokenContext(user.tenantId, setting.id)), setting.id, user.tenantId],
  );
  if (!row) throw new Error("TELEPHONY_NOT_CONFIGURED");
  await createAuditLog(user, "UPDATE", "TELEPHONY_CALL_UPDATE_TOKEN", row.id, null, null, { action: "rotate" });
  return { settingId: row.id, callUpdateUrl: callUpdateUrl(row.id, token), routingLookupUrl: routingLookupUrl(row.id, token) };
}

// One REVEAL row (SecretAccess + tenant AuditLog, field names only) each time a person is shown the
// URLs in clear. Throws if it can't be written, so the URLs are never shown unaudited.
export async function recordCallUpdateUrlReveal(user: RevealActor, settingId: string, reason: "reveal" | "rotate") {
  await recordSecretReveal({ actor: user, purpose: "telephony.call_update_token", tenantId: user.tenantId ?? null, rowId: settingId, field: "webhookToken", reason });
}

// The audited reveal of the call-update and routing lookup URLs. Access and the rate limit are
// checked by the route.
export async function revealCallUpdateUrlsForTenant(user: RevealActor): Promise<{ callUpdateUrl: string; routingLookupUrl: string }> {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "TELEPHONY");
  const setting = await queryOne<{ id: string; webhookToken: string | null }>(
    `select id, "webhookToken" from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`,
    [user.tenantId],
  );
  if (!setting?.webhookToken) throw new Error("TELEPHONY_CALL_UPDATE_TOKEN_NOT_SET");
  const urls = secretTelephonyUrls(setting, user.tenantId);
  if (!urls) throw new Error("TELEPHONY_CALL_UPDATE_TOKEN_UNREADABLE");
  await recordCallUpdateUrlReveal(user, setting.id, "reveal");
  return { callUpdateUrl: urls.callUpdateUrl, routingLookupUrl: urls.routingLookupUrl };
}
