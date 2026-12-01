import { NextResponse } from "next/server";
import { z } from "zod";
import { getAdminSession } from "@/lib/admin-auth";
import { CRM_AUTO_PUSH_TRIGGERS, getCrmSyncConfig } from "@/lib/crm-sync";
import { query } from "@/lib/db";

const configSchema = z.object({
  isEnabled: z.boolean(),
  autoPushTrigger: z.enum(CRM_AUTO_PUSH_TRIGGERS),
  manualPushEnabled: z.boolean(),
  apiBaseUrl: z.string().trim().optional().default(""),
  endpointPath: z.string().trim().optional().default(""),
  httpMethod: z.enum(["POST", "PUT", "PATCH"]).default("POST"),
  authType: z.enum(["NONE", "API_KEY", "BEARER"]).default("NONE"),
  headersTemplate: z.record(z.string(), z.string()).default({}),
  successStatusCodes: z.array(z.number().int().min(100).max(599)).default([200, 201]),
  timeoutMs: z.number().int().min(1000).max(60000).default(15000),
  pushOnlyAfterEmailOtp: z.boolean(),
  pushOnlyAfterConsent: z.boolean(),
});

export async function GET() {
  // F26 fix (WP16): this config includes the CRM push destination's auth headers/API key -- must
  // not be readable by an anonymous or stale-session request. See getAdminSession's own comment
  // in src/lib/admin-auth.ts for why proxy.ts's cookie-only check isn't sufficient by itself.
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "CMS admin login required" }, { status: 401 });
  }

  return NextResponse.json(await getCrmSyncConfig());
}

export async function PATCH(request: Request) {
  const session = await getAdminSession();
  if (!session) {
    return NextResponse.json({ error: "CMS admin login required" }, { status: 401 });
  }

  const body = await request.json().catch(() => null);
  const parsed = configSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: "Invalid CRM sync settings" }, { status: 400 });
  }

  const value = parsed.data;
  const existing = await getCrmSyncConfig();
  await query(
    `update crm_sync_config
     set is_enabled = $1,
         auto_push_trigger = $2,
         auto_push_enabled = ($2 <> 'OFF'),
         manual_push_enabled = $3,
         api_base_url = $4,
         endpoint_path = $5,
         http_method = $6,
         auth_type = $7,
         headers_template = $8,
         success_status_codes = $9,
         timeout_ms = $10,
         push_only_after_email_otp = $11,
         push_only_after_consent = $12,
         updated_at = now()
     where id = $13`,
    [
      value.isEnabled,
      value.autoPushTrigger,
      value.manualPushEnabled,
      value.apiBaseUrl || null,
      value.endpointPath || null,
      value.httpMethod,
      value.authType,
      value.headersTemplate,
      value.successStatusCodes,
      value.timeoutMs,
      value.pushOnlyAfterEmailOtp,
      value.pushOnlyAfterConsent,
      existing.id,
    ],
  );

  return NextResponse.json(await getCrmSyncConfig());
}
