import { randomBytes } from "crypto";
import { queryOne } from "@/lib/db/query";
import { appBaseUrlString } from "@/lib/app-url";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import type { TenantUser } from "@/lib/server/crm";

// Each workspace has its own secret URL for provider call updates; the token in the path is the credential.
export function callUpdateUrl(settingId: string, token: string): string {
  return `${appBaseUrlString()}/api/integrations/telephony/webhook/u/${settingId}/${token}`;
}

// The inbound routing lookup uses the same secret token, so "Get a new URL" changes both.
export function routingLookupUrl(settingId: string, token: string): string {
  return `${appBaseUrlString()}/api/integrations/telephony/routing/u/${settingId}/${token}`;
}

const newToken = () => randomBytes(32).toString("hex");

export async function ensureCallUpdateToken(settingId: string, tenantId: string): Promise<string> {
  const row = await queryOne<{ webhookToken: string | null }>(
    `update "IntegrationSetting" set "webhookToken" = coalesce("webhookToken", $1)
     where id = $2 and "tenantId" = $3 and type = 'TELEPHONY'
     returning "webhookToken"`,
    [newToken(), settingId, tenantId],
  );
  if (!row?.webhookToken) throw new Error("TELEPHONY_NOT_CONFIGURED");
  return row.webhookToken;
}

export async function rotateCallUpdateTokenForTenant(user: TenantUser): Promise<{ callUpdateUrl: string; routingLookupUrl: string }> {
  if (!user.tenantId) throw new Error("TENANT_REQUIRED");
  await assertTenantModule(user, "TELEPHONY");
  const row = await queryOne<{ id: string; webhookToken: string }>(
    `update "IntegrationSetting" set "webhookToken" = $1, "updatedAt" = now()
     where type = 'TELEPHONY' and "tenantId" = $2
     returning id, "webhookToken"`,
    [newToken(), user.tenantId],
  );
  if (!row) throw new Error("TELEPHONY_NOT_CONFIGURED");
  await createAuditLog(user, "UPDATE", "TELEPHONY_CALL_UPDATE_TOKEN", row.id, null, null, { action: "rotate" });
  return { callUpdateUrl: callUpdateUrl(row.id, row.webhookToken), routingLookupUrl: routingLookupUrl(row.id, row.webhookToken) };
}
