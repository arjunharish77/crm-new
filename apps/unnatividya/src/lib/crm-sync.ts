import type { PoolClient, QueryResultRow } from "pg";
import { query } from "@/lib/db";

export const crmSyncTokens = [
  "{{lead.id}}",
  "{{lead.coursePreference}}",
  "{{lead.preferencesComplete}}",
  "{{lead.name}}",
  "{{lead.email}}",
  "{{lead.phone}}",
  "{{lead.city}}",
  "{{lead.sourcePath}}",
  "{{lead.sourcePageType}}",
  "{{lead.utmSource}}",
  "{{lead.utmMedium}}",
  "{{lead.utmCampaign}}",
  "{{lead.utmTerm}}",
  "{{lead.utmContent}}",
  "{{lead.emailVerified}}",
  "{{lead.phoneVerified}}",
  "{{course.id}}",
  "{{course.name}}",
  "{{course.shortName}}",
  "{{course.level}}",
  "{{course.stream}}",
  "{{course.feeInr}}",
  "{{university.id}}",
  "{{university.name}}",
  "{{university.shortName}}",
] as const;

type LeadContextRow = QueryResultRow & {
  id: string;
  course_preference: string | null;
  preferences_completed_at: string | null;
  name: string;
  email: string;
  phone: string;
  city: string | null;
  source_path: string | null;
  source_page_type: string | null;
  utm_source: string | null;
  utm_medium: string | null;
  utm_campaign: string | null;
  utm_term: string | null;
  utm_content: string | null;
  email_otp_verified: boolean;
  phone_otp_verified: boolean;
  course_id: string | null;
  course_name: string | null;
  course_short_name: string | null;
  course_level: string | null;
  course_stream: string | null;
  course_fee_inr: number | null;
  university_id: string | null;
  university_name: string | null;
  university_short_name: string | null;
};

import { CRM_AUTO_PUSH_TRIGGERS, type CrmAutoPushTrigger } from "@/lib/crm-sync-triggers";
export { CRM_AUTO_PUSH_LABEL, CRM_AUTO_PUSH_TRIGGERS, type CrmAutoPushTrigger } from "@/lib/crm-sync-triggers";

export type CrmSyncConfig = {
  id: string;
  isEnabled: boolean;
  autoPushEnabled: boolean;
  autoPushTrigger: CrmAutoPushTrigger;
  manualPushEnabled: boolean;
  apiBaseUrl: string;
  endpointPath: string;
  httpMethod: "POST" | "PUT" | "PATCH";
  authType: "NONE" | "API_KEY" | "BEARER";
  headersTemplate: Record<string, string>;
  successStatusCodes: number[];
  timeoutMs: number;
  pushOnlyAfterEmailOtp: boolean;
  pushOnlyAfterConsent: boolean;
};

export async function getCrmSyncConfig(): Promise<CrmSyncConfig> {
  const result = await query(
    `select id, is_enabled, auto_push_enabled, manual_push_enabled, api_base_url, endpoint_path,
            http_method, auth_type, headers_template, success_status_codes, timeout_ms,
            push_only_after_email_otp, push_only_after_consent, auto_push_trigger
     from crm_sync_config
     order by created_at
     limit 1`,
  );
  const row = result.rows[0];
  return {
    id: row.id,
    isEnabled: row.is_enabled,
    autoPushEnabled: row.auto_push_enabled,
    autoPushTrigger: (CRM_AUTO_PUSH_TRIGGERS as readonly string[]).includes(row.auto_push_trigger) ? row.auto_push_trigger : "OFF",
    manualPushEnabled: row.manual_push_enabled,
    apiBaseUrl: row.api_base_url || "",
    endpointPath: row.endpoint_path || "",
    httpMethod: row.http_method,
    authType: row.auth_type,
    headersTemplate: row.headers_template || {},
    successStatusCodes: row.success_status_codes || [200, 201],
    timeoutMs: row.timeout_ms || 15000,
    pushOnlyAfterEmailOtp: row.push_only_after_email_otp,
    pushOnlyAfterConsent: row.push_only_after_consent,
  };
}

// F27 fix (WP16): a newly-created lead used to be hardcoded to crm_sync_status = 'DISABLED' no
// matter what the CRM sync config actually said -- so an admin who had genuinely enabled CRM sync
// would still see every incoming lead reported as "disabled" until someone noticed and manually
// pushed it. Derive the honest starting status instead: 'DISABLED' only when sync really is
// disabled, 'PENDING' when it's enabled and the lead is just waiting on this app's existing gates
// (OTP verification / consent, enforced by scripts/crm-sync-worker.js's processAttempt) or on an
// admin's manual push (src/app/api/admin/crm-sync/queue/route.ts) -- neither of which this change
// touches. This does not add a new auto-enqueue trigger; none existed before this fix either, and
// building one is a product feature, not a security fix.
export async function initialCrmSyncStatus(): Promise<"DISABLED" | "PENDING"> {
  const config = await getCrmSyncConfig();
  return config.isEnabled ? "PENDING" : "DISABLED";
}

export async function getActiveMapping() {
  const result = await query(
    `select version, name, request_body_template, available_field_snapshot, helper_config
     from crm_sync_mapping
     where is_active = true
     order by version desc
     limit 1`,
  );
  return result.rows[0] || null;
}

export async function getLeadContext(leadId: string) {
  const result = await query<LeadContextRow>(
    `select l.id, l.name, l.email, l.phone, l.city, l.source_path, l.source_page_type,
            l.utm_source, l.utm_medium, l.utm_campaign, l.utm_term, l.utm_content,
            l.email_otp_verified, l.phone_otp_verified, l.course_preference, l.preferences_completed_at,
            c.id as course_id, c.name as course_name, c.short_name as course_short_name,
            c.level as course_level, c.stream as course_stream, c.fee_inr as course_fee_inr,
            u.id as university_id, u.name as university_name, u.short_name as university_short_name
     from lead_capture l
     left join course c on c.id = l.course_id
     left join university u on u.id = coalesce(l.university_id, c.university_id)
     where l.id = $1
     limit 1`,
    [leadId],
  );
  return result.rows[0] || null;
}

function tokenValues(row: LeadContextRow) {
  return {
    "{{lead.id}}": row.id,
    "{{lead.coursePreference}}": row.course_preference || "",
    "{{lead.preferencesComplete}}": String(Boolean(row.preferences_completed_at)),
    "{{lead.name}}": row.name,
    "{{lead.email}}": row.email,
    "{{lead.phone}}": row.phone,
    "{{lead.city}}": row.city || "",
    "{{lead.sourcePath}}": row.source_path || "",
    "{{lead.sourcePageType}}": row.source_page_type || "",
    "{{lead.utmSource}}": row.utm_source || "",
    "{{lead.utmMedium}}": row.utm_medium || "",
    "{{lead.utmCampaign}}": row.utm_campaign || "",
    "{{lead.utmTerm}}": row.utm_term || "",
    "{{lead.utmContent}}": row.utm_content || "",
    "{{lead.emailVerified}}": String(row.email_otp_verified),
    "{{lead.phoneVerified}}": String(row.phone_otp_verified),
    "{{course.id}}": row.course_id || "",
    "{{course.name}}": row.course_name || row.course_preference || "",
    "{{course.shortName}}": row.course_short_name || "",
    "{{course.level}}": row.course_level || "",
    "{{course.stream}}": row.course_stream || "",
    "{{course.feeInr}}": row.course_fee_inr == null ? "" : String(row.course_fee_inr),
    "{{university.id}}": row.university_id || "",
    "{{university.name}}": row.university_name || "",
    "{{university.shortName}}": row.university_short_name || "",
  } satisfies Record<string, string>;
}

export function renderTemplate(value: unknown, row: LeadContextRow): unknown {
  if (typeof value === "string") {
    const values = tokenValues(row);
    return Object.entries(values).reduce((output, [token, replacement]) => output.split(token).join(replacement), value);
  }
  if (Array.isArray(value)) return value.map((item) => renderTemplate(item, row));
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderTemplate(item, row)]));
  }
  return value;
}

export async function buildCrmPayloadPreview(leadId: string) {
  const lead = await getLeadContext(leadId);
  if (!lead) throw new Error("Lead not found");
  const mapping = await getActiveMapping();
  const template = mapping?.request_body_template || {
    name: "{{lead.name}}",
    email: "{{lead.email}}",
    phone: "{{lead.phone}}",
    courseInterested: "{{course.name}}",
    universityInterested: "{{university.name}}",
    source: "{{lead.sourcePath}}",
  };
  return {
    mappingVersion: mapping?.version || null,
    payload: renderTemplate(template, lead),
  };
}

export async function queueManualCrmPush(leadId: string) {
  const config = await getCrmSyncConfig();
  if (!config.isEnabled || !config.manualPushEnabled) {
    throw new Error("Manual CRM push is disabled in CRM sync settings");
  }

  const preview = await buildCrmPayloadPreview(leadId);
  const created = await query<{ id: string }>(
    `insert into crm_sync_attempt (
       lead_capture_id, trigger_type, status, mapping_version, redacted_request_payload
     )
     values ($1, 'MANUAL', 'QUEUED', $2, $3)
     returning id`,
    [leadId, preview.mappingVersion, preview.payload],
  );
  await query(
    `update lead_capture
     set crm_sync_status = 'QUEUED', last_crm_sync_attempt_at = now(), updated_at = now()
     where id = $1`,
    [leadId],
  );
  return { attemptId: created.rows[0].id, ...preview };
}

// Queues a lead for the CRM worker when the configured moment arrives (Q11). It runs inside the
// caller's transaction, after a savepoint, so a problem here never stops a learner's form; the
// lead then simply waits for a manual push. A lead is queued once: never if it already has a
// queued, in-progress or successful attempt.
export async function queueAutoCrmPush(db: PoolClient, leadId: string, event: "SAVED" | "EMAIL_VERIFIED") {
  await db.query("savepoint crm_auto_push");
  try {
    const config = (await db.query<{ is_enabled: boolean; auto_push_trigger: CrmAutoPushTrigger; push_only_after_consent: boolean }>(
      "select is_enabled, auto_push_trigger, push_only_after_consent from crm_sync_config order by created_at limit 1")).rows[0];
    const due = config?.is_enabled && ((config.auto_push_trigger === "ON_SAVE" && event === "SAVED") || (config.auto_push_trigger === "AFTER_EMAIL_VERIFIED" && event === "EMAIL_VERIFIED"));
    if (!due) { await db.query("release savepoint crm_auto_push"); return false; }
    const lead = (await db.query<{ consent_accepted: boolean }>("select consent_accepted from lead_capture where id=$1", [leadId])).rows[0];
    const open = (await db.query("select 1 from crm_sync_attempt where lead_capture_id=$1 and status in ('QUEUED','PROCESSING','SUCCESS') limit 1", [leadId])).rowCount;
    if (!lead || open || (config.push_only_after_consent && !lead.consent_accepted)) { await db.query("release savepoint crm_auto_push"); return false; }
    const mapping = (await db.query<{ version: number }>("select version from crm_sync_mapping where is_active = true order by version desc limit 1")).rows[0];
    await db.query(`insert into crm_sync_attempt (lead_capture_id, trigger_type, status, mapping_version, redacted_request_payload)
      values ($1, 'AUTO', 'QUEUED', $2, $3)`, [leadId, mapping?.version ?? null, { event }]);
    await db.query("update lead_capture set crm_sync_status='QUEUED', last_crm_sync_attempt_at=now(), updated_at=now() where id=$1", [leadId]);
    await db.query("release savepoint crm_auto_push");
    return true;
  } catch (error) {
    await db.query("rollback to savepoint crm_auto_push");
    console.error(`[crm] Could not queue lead ${leadId} automatically: ${error instanceof Error ? error.message : error}`);
    return false;
  }
}
