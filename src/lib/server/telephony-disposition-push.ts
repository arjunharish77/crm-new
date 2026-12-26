import { randomUUID } from "crypto";
import { execute, query, queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { customFieldsByRecord } from "@/lib/repositories/custom-field-values-postgres";
import { formatPhone, isPhoneFormat } from "@/lib/phone";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { telephonyProviderKind, telephonyRequestType } from "@/lib/telephony-config";
import {
  TELEPHONY_TOKEN_SAMPLE,
  buildProviderRequest,
  buildTelephonyTokens,
  maskSecretTokens,
  type BuiltProviderRequest,
  type ProviderRequestTemplate,
} from "@/lib/server/telephony-request";
import { secretTelephonyUrls } from "@/lib/server/telephony-call-update-token";
import { resolveAgentForUser } from "@/lib/server/telephony-agents";
import { callerIdForUser } from "@/lib/server/telephony-routing";
import { sendTelephonyRequest } from "@/lib/server/telephony-transport";
import { openClickToCallHeaders, openConnectorApiKey, telephonyHeaderContext } from "@/lib/server/telephony-secrets";
import { UnsafeDestinationError } from "@/lib/server/outbound-request-guard";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";
import { toldRecently } from "@/lib/server/told-recently";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";

export const TELEPHONY_DISPOSITION_EVENT = "TELEPHONY_DISPOSITION";

const MAX_ATTEMPTS = 5;
const RETRY_MINUTES = [1, 5, 30, 120];
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 2048;
const DEFAULT_BODY_TEMPLATE = '{"callId":"{{call.providerId}}","disposition":"{{disposition.name}}","notes":"{{disposition.notes}}","reference":"{{call.id}}"}';

type SettingRow = { id?: string; config: Record<string, unknown> | null; isActive: boolean; webhookToken?: string | null };

// The workspace pushes outcomes only for a set-up custom connector with the push switched on.
function pushesOutcomes(row: SettingRow | null | undefined): row is SettingRow & { config: Record<string, unknown> } {
  const config = row?.config;
  return !!row && !!config && row.isActive === true && telephonyProviderKind(config.provider) === "custom"
    && config.callDispositionEnabled === true && String(config.callDispositionUrl ?? "").trim() !== "";
}

const callPushes = (call: { provider?: string | null } | null | undefined) => !!call && String(call.provider ?? "").toLowerCase() !== "plivo";

async function patchCallPush(tenantId: string, callLogId: string, patch: Record<string, unknown>, client?: Queryable) {
  await execute(
    `update "TelephonyCallLog" set metadata = coalesce(metadata, '{}'::jsonb) || jsonb_build_object('dispositionPush', coalesce(metadata->'dispositionPush', '{}'::jsonb) || $1::jsonb)
     where id::text = $2 and "tenantId" = $3`,
    [JSON.stringify(patch), callLogId, tenantId],
    client,
  );
}

// Queues the outcome for the dialler. Only ids are stored: the address, headers and body are built
// from the settings when it is sent, so no secret is copied into the outbox. A failed insert is
// logged and shown on the call ("Outcome not sent", reason ENQUEUE_FAILED) instead of being lost;
// it then returns null, or re-throws when the caller passed its own transaction.
export async function enqueueDispositionPush(tenantId: string, input: { dispositionId: string; callLogId: string }, client?: Queryable): Promise<string | null> {
  const setting = await queryOne<SettingRow>(
    `select config, "isActive" from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`,
    [tenantId],
    client,
  );
  if (!pushesOutcomes(setting)) return null;
  const call = await queryOne<{ provider: string | null }>(`select provider from "TelephonyCallLog" where id::text = $1 and "tenantId" = $2`, [input.callLogId, tenantId], client);
  if (!callPushes(call)) return null;
  const id = randomUUID();
  const now = new Date().toISOString();
  try {
    await execute(
      `insert into "WebhookOutbox" (id, "tenantId", "subscriptionId", "eventType", "eventVersion", payload, status, "retryCount", "nextRetryAt", "createdAt", "updatedAt", "attemptLog")
       values ($1, $2, null, 'TELEPHONY_DISPOSITION', 1, $3, 'PENDING', 0, $4, $4, $4, '[]'::jsonb)`,
      [id, tenantId, { dispositionId: input.dispositionId, callLogId: input.callLogId }, now],
      client,
    );
  } catch (error) {
    logEvent("error", "TELEPHONY_DISPOSITION_ENQUEUE_FAILED", { tenantId, callLogId: input.callLogId, dispositionId: input.dispositionId, error: errorDetail(error) });
    // Outside the caller's transaction, which may be aborted; best effort, the log line stays.
    await patchCallPush(tenantId, input.callLogId, { status: "FAILED", reason: "ENQUEUE_FAILED", attempts: 0, httpStatus: null, at: now })
      .catch((patchError) => logEvent("error", "TELEPHONY_DISPOSITION_ENQUEUE_MARK_FAILED", { tenantId, callLogId: input.callLogId, error: errorDetail(patchError) }));
    if (client) throw error;
    return null;
  }
  await patchCallPush(tenantId, input.callLogId, { status: "QUEUED", attempts: 0, httpStatus: null, reason: null, at: now }, client);
  return id;
}

const iso = (value: unknown) => {
  if (!value) return "";
  const date = new Date(value as string);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
};
const str = (value: unknown) => (value === null || value === undefined ? "" : String(value));

function templateFromConfig(config: Record<string, unknown>, tenantId: string): ProviderRequestTemplate {
  return {
    url: str(config.callDispositionUrl),
    method: str(config.callDispositionMethod ?? "POST").toUpperCase() === "GET" ? "GET" : "POST",
    requestType: telephonyRequestType(config.callDispositionRequestType),
    headers: openClickToCallHeaders(config.callDispositionHeaders, telephonyHeaderContext("callDispositionHeaders", tenantId)),
    bodyTemplate: str(config.callDispositionTemplate).trim() ? str(config.callDispositionTemplate) : DEFAULT_BODY_TEMPLATE,
  };
}

// The request for one outcome, rebuilt from the current settings. A dry run uses sample values and
// reads nothing, so the Test tab can preview the template before anything is logged.
export async function buildDispositionRequest(
  tenantId: string,
  config: Record<string, unknown>,
  dispositionId: string,
  options: { dryRun?: boolean } = {},
): Promise<BuiltProviderRequest> {
  const template = templateFromConfig(config, tenantId);
  const apiKey = openConnectorApiKey(config, tenantId);
  const customerFormat = isPhoneFormat(config.phoneFormat) ? config.phoneFormat : "DASHED";
  const agentFormat = isPhoneFormat(config.agentPhoneFormat) ? config.agentPhoneFormat : "E164";
  if (options.dryRun) {
    return maskSecretTokens(buildProviderRequest(template, TELEPHONY_TOKEN_SAMPLE), [apiKey]);
  }

  const disposition = await queryOne<any>(
    `select cd.id, cd."callLogId", cd."leadId", cd."opportunityId", cd."reasonLost", cd."interestLevel", cd."nextAction", cd."callbackAt", cd.notes, cd."createdBy", o.name as "outcomeName"
     from "CallDisposition" cd left join "DispositionOutcome" o on o.id = cd."dispositionOutcomeId"
     where cd.id::text = $1 and cd."tenantId" = $2`,
    [dispositionId, tenantId],
  );
  if (!disposition) throw new Error("DISPOSITION_NOT_FOUND");
  const call = disposition.callLogId
    ? await queryOne<any>(
        `select id, provider, "providerCallId", status, direction, duration, "fromNumber", "toNumber", "leadId", "opportunityId"
         from "TelephonyCallLog" where id::text = $1 and "tenantId" = $2`,
        [String(disposition.callLogId), tenantId],
      )
    : null;
  const leadId = call?.leadId ?? disposition.leadId ?? null;
  const opportunityId = call?.opportunityId ?? disposition.opportunityId ?? null;
  const withCustomFields = async (object: "LEAD" | "OPPORTUNITY", record: any) => {
    if (!record) return null;
    const values = await customFieldsByRecord(tenantId, object, [String(record.id)]).catch(() => null);
    return { ...record, customFields: values?.get(String(record.id))?.customFields ?? {} };
  };
  const leadRow = leadId ? await queryOne<any>(`select * from "Lead" where id::text = $1 and "tenantId" = $2`, [String(leadId), tenantId]) : null;
  const opportunityRow = opportunityId
    ? await queryOne<any>(
        `select o.*, (select s.name from "StageDefinition" s where s.id = o."stageId") as "stageName" from "Opportunity" o where o.id::text = $1 and o."tenantId" = $2`,
        [String(opportunityId), tenantId],
      )
    : null;
  const ownerId = leadRow?.ownerId ?? opportunityRow?.ownerId ?? null;
  const ownerName = ownerId ? (await queryOne<{ name: string | null }>(`select name from "User" where id::text = $1 and "tenantId" = $2`, [String(ownerId), tenantId]))?.name ?? "" : "";

  // The number the lead was on this call, and the workspace's own number: swapped by direction.
  const inbound = String(call?.direction ?? "").toUpperCase() === "INBOUND";
  const country = await getTenantPhoneCountry(tenantId);
  const dialled = formatPhone((inbound ? call?.fromNumber : call?.toNumber) ?? leadRow?.phone ?? "", "E164", country) ?? "";
  const agent = await resolveAgentForUser(tenantId, config, String(disposition.createdBy ?? ""));
  const callerId = str((inbound ? call?.toNumber : call?.fromNumber) ?? "") || (await callerIdForUser(tenantId, config, agent.userId));

  const setting = await queryOne<{ id: string; webhookToken: string | null }>(`select id, "webhookToken" from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`, [tenantId]);
  const callbackUrl = secretTelephonyUrls(setting, tenantId)?.callUpdateUrl ?? "";
  const lead = await withCustomFields("LEAD", leadRow ? { ...leadRow, phone: dialled || leadRow.phone } : { phone: dialled });
  const tokens = await buildTelephonyTokens(
    {
      tenantId,
      lead: lead?.id ? lead : { ...lead, phone: dialled },
      opportunity: await withCustomFields("OPPORTUNITY", opportunityRow),
      agent,
      ownerName,
      callerId,
      callLogId: str(call?.id ?? disposition.callLogId),
      callbackUrl,
      connectorApiKey: apiKey,
      extra: {
        "disposition.id": str(disposition.id),
        "disposition.name": str(disposition.outcomeName),
        "disposition.notes": str(disposition.notes),
        "disposition.nextAction": str(disposition.nextAction),
        "disposition.callbackAt": iso(disposition.callbackAt),
        "disposition.interestLevel": str(disposition.interestLevel),
        "disposition.reasonLost": str(disposition.reasonLost),
        "call.providerId": str(call?.providerCallId),
        "call.status": str(call?.status),
        "call.direction": str(call?.direction),
        "call.duration": str(call?.duration),
      },
    },
    { customerFormat, agentFormat },
  );
  return buildProviderRequest(template, tokens);
}

// An outcome that won't be tried again: the admins hear it once a day, not once per call. The call log
// shows which calls it was ("Outcome not sent").
async function tellAdminsOutcomeNotSent(tenantId: string, callLogId: string, attempts: number, code: string) {
  const admins = await query<{ id: string }>(
    `select u.id from "User" u join "Role" r on r.id = u."roleId"
     where u."tenantId"::text = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [tenantId]);
  const why = code === "UNSAFE_DESTINATION" ? "the address isn't allowed" : code.startsWith("HTTP_") ? `it answered with error ${code.slice(5)}` : "it didn't answer";
  for (const admin of admins) {
    if (await toldRecently({ userId: admin.id, type: "telephony.outcomeNotSent", key: "tenantId", id: tenantId, hours: 24 }).catch(() => false)) continue;
    await createUserNotification({
      tenantId, userId: admin.id, category: "INTEGRATIONS", title: "Call outcomes aren't reaching your phone system",
      message: `A call's outcome couldn't be sent after ${attempts} ${attempts === 1 ? "try" : "tries"}: ${why}. It's saved in the CRM. Check the outcome address in Settings › Phone system; the call log shows the calls marked "Outcome not sent".`,
      data: { type: "telephony.outcomeNotSent", tenantId, callLogId },
    });
  }
}

type DeliveryRow = { id: string; tenantId: string; payload: { dispositionId: string; callLogId: string }; retryCount: number };

// One try of an outcome push, run by the outbox worker. Five tries (1, 5, 30 and 120 minutes
// apart); a refused address fails at once; each try is appended to "attemptLog".
export async function deliverDispositionPush(row: DeliveryRow): Promise<void> {
  const { tenantId } = row;
  const { dispositionId, callLogId } = row.payload;
  await runWithTenantContext({ tenantId, userId: null, roleId: null }, async () => {
    const finish = async (status: "CANCELLED" | "DELIVERED" | "FAILED" | "PENDING", fields: { retryCount?: number; nextRetryAt?: string; httpStatus?: number | null; responseBody?: string | null; error?: string | null; entry?: Record<string, unknown> }) => {
      const now = new Date().toISOString();
      await execute(
        `update "WebhookOutbox" set status = $1, "retryCount" = coalesce($2, "retryCount"), "nextRetryAt" = coalesce($3::timestamptz, "nextRetryAt"), "httpStatus" = $4, "responseBody" = $5, error = $6,
           "attemptLog" = case when $7::jsonb is null then "attemptLog" else coalesce("attemptLog", '[]'::jsonb) || jsonb_build_array($7::jsonb) end,
           "processedAt" = case when $1 = 'PENDING' then "processedAt" else $8::timestamptz end, "leaseExpiresAt" = null, "updatedAt" = $8::timestamptz
         where id = $9`,
        [status, fields.retryCount ?? null, fields.nextRetryAt ?? null, fields.httpStatus ?? null, fields.responseBody ?? null, fields.error ?? null, fields.entry ? JSON.stringify(fields.entry) : null, now, row.id],
      );
    };

    const setting = await queryOneAsSystem<SettingRow>(
      `select id, config, "isActive" from "IntegrationSetting" where type = 'TELEPHONY' and "tenantId" = $1 limit 1`,
      [tenantId],
    );
    const call = await queryOne<{ provider: string | null }>(`select provider from "TelephonyCallLog" where id::text = $1 and "tenantId" = $2`, [callLogId, tenantId]);
    // The settings changed since the outcome was queued: nothing is sent.
    if (!pushesOutcomes(setting) || !callPushes(call)) {
      await finish("CANCELLED", { error: "PUSH_DISABLED" });
      if (callPushes(call)) await patchCallPush(tenantId, callLogId, { status: "CANCELLED", reason: "PUSH_DISABLED", at: new Date().toISOString() }).catch(() => undefined);
      return;
    }
    // The platform switched the Telephony module off since then: cancelled, as call updates are
    // refused and automation webhooks are cancelled when their module is off.
    if (!(await isModuleEnabledForTenant(tenantId, "TELEPHONY"))) {
      await finish("CANCELLED", { error: "MODULE_OFF" });
      await patchCallPush(tenantId, callLogId, { status: "CANCELLED", reason: "MODULE_OFF", at: new Date().toISOString() }).catch(() => undefined);
      return;
    }

    const attempt = row.retryCount + 1;
    const startedAt = Date.now();
    let httpStatus: number | null = null;
    let responseBody: string | null = null;
    let code: string | null = null;
    let unsafe = false;
    try {
      const request = await buildDispositionRequest(tenantId, setting.config, dispositionId);
      const response = await sendTelephonyRequest(request.url, { method: request.method, headers: request.headers, body: request.body }, { timeoutMs: REQUEST_TIMEOUT_MS, maxResponseBytes: MAX_RESPONSE_BYTES });
      httpStatus = response.status;
      responseBody = response.text.slice(0, 500);
      if (!response.ok) code = `HTTP_${response.status}`;
    } catch (error) {
      unsafe = error instanceof UnsafeDestinationError;
      code = unsafe ? "UNSAFE_DESTINATION" : error instanceof Error && error.message === "DISPOSITION_NOT_FOUND" ? "DISPOSITION_NOT_FOUND" : "REQUEST_FAILED";
    }
    const at = new Date().toISOString();
    const entry = { at, status: code ? "FAILED" : "DELIVERED", code: code ?? httpStatus, durationMs: Date.now() - startedAt };

    if (!code) {
      await finish("DELIVERED", { retryCount: attempt, httpStatus, responseBody, entry });
      await patchCallPush(tenantId, callLogId, { status: "SENT", attempts: attempt, httpStatus, at }).catch(() => undefined);
      return;
    }
    if (unsafe || code === "DISPOSITION_NOT_FOUND" || attempt >= MAX_ATTEMPTS) {
      await finish("FAILED", { retryCount: attempt, httpStatus, responseBody, error: code, entry });
      await patchCallPush(tenantId, callLogId, { status: "FAILED", attempts: attempt, httpStatus, at }).catch(() => undefined);
      // An outcome that was deleted meanwhile isn't a fault of the phone system.
      if (code !== "DISPOSITION_NOT_FOUND") await tellAdminsOutcomeNotSent(tenantId, callLogId, attempt, code).catch((error) => logEvent("warn", "TELEPHONY_DISPOSITION_NOTICE_FAILED", { tenantId, error: errorDetail(error) }));
      return;
    }
    const nextRetryAt = new Date(Date.now() + RETRY_MINUTES[attempt - 1] * 60_000).toISOString();
    await finish("PENDING", { retryCount: attempt, nextRetryAt, httpStatus, responseBody, error: code, entry });
    await patchCallPush(tenantId, callLogId, { status: "QUEUED", attempts: attempt, httpStatus, at }).catch(() => undefined);
  });
}
