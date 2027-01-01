import { randomUUID } from "crypto";
import { execute, query, queryOne } from "@/lib/db/query";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { getTenantPhoneCountry } from "@/lib/server/phone";
import { formatPhone, isPhoneFormat } from "@/lib/phone";
import { telephonyProviderKind, telephonyRequestType } from "@/lib/telephony-config";
import { buildProviderRequest, buildTelephonyTokens, maskSecretTokens, readResponseCallId, type BuiltProviderRequest, type ProviderRequestTemplate } from "@/lib/server/telephony-request";
import { secretTelephonyUrls } from "@/lib/server/telephony-call-update-token";
import { resolveAgentForUser } from "@/lib/server/telephony-agents";
import { claimCall, refusedByError, refusedByStatus } from "@/lib/server/telephony-just-called";
import { sendTelephonyRequest } from "@/lib/server/telephony-transport";
import { hasIntegrationsAccess } from "@/lib/server/integrations-access";
import { openClickToCallHeaders, openStoredSecretOrNull, telephonyHeaderContext, telephonySecretContext } from "@/lib/server/telephony-secrets";
import { keptSecretGuard, keptSecretPreviewWarnings, resolveKeptHeaders } from "@/lib/server/telephony-secret-view";
import { sealSecret } from "@/lib/server/secret-encryption";
import { telephonySettingErrorMessage } from "@/lib/server/telephony-setting-errors";
import { getLeadDialNumberForTenant, getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { canUseModule } from "@/lib/module-access";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { isLeadPhoneHiddenFor } from "@/lib/server/field-permissions";
import { getOpportunityDialLeadForTenant, getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import { getTelephonySettingsForTenant, prepareTelephonySettings } from "@/lib/server/telephony-settings";
import { callerIdForUser } from "@/lib/server/telephony-routing";
import type { TenantUser } from "@/lib/server/crm";
import { liveLead } from "@/lib/server/live-lead";

const CLICK_TO_CALL_TIMEOUT_MS = 10_000;
const CLICK_TO_CALL_MAX_RESPONSE_BYTES = 16 * 1024;
const REDACTED = "••••••";
const DRY_RUN_CALL_ID = "(assigned when the call is placed)";
const DEFAULT_BODY_TEMPLATE = '{"phoneNumber":"{{lead.phone}}","leadId":"{{lead.id}}","agentId":"{{agent.userId}}","callId":"{{call.id}}"}';

function templateFromConfig(config: Record<string, any>, tenantId: string | null, settingId?: string | null): ProviderRequestTemplate {
  return {
    url: String(config.clickToCallUrl ?? ""),
    method: String(config.clickToCallMethod ?? "POST").toUpperCase() === "GET" ? "GET" : "POST",
    requestType: telephonyRequestType(config.clickToCallRequestType),
    headers: openClickToCallHeaders(config.clickToCallHeaders, telephonyHeaderContext("clickToCallHeaders", tenantId, settingId)),
    bodyTemplate: String(config.clickToCallTemplate ?? "").trim() ? String(config.clickToCallTemplate) : DEFAULT_BODY_TEMPLATE,
  };
}

type DialledLead = { id: string; number: string | null };

/**
 * The lead or opportunity of a running call campaign this person may take calls for: they call it without being able
 * to open it (a role without Leads, a colleague's lead). Its lead, with the number for the dialler only; null otherwise.
 */
async function campaignLeadToDial(user: TenantUser, record: { leadId: string } | { opportunityId: string }): Promise<DialledLead | null> {
  const [column, id] = "leadId" in record ? (["leadId", record.leadId] as const) : (["opportunityId", record.opportunityId] as const);
  const found = await query<DialledLead & { assignedTeamId: string | null }>(
    `select distinct c."assignedTeamId"::text as "assignedTeamId", l.id, case when l."phoneReviewReason" is null then nullif(btrim(l.phone), '') end as number
     from "CallCampaignMember" m
     join "CallCampaign" c on c."tenantId" = m."tenantId" and c.id = m."campaignId" and c.status = 'ACTIVE' and c."dialledBy" = 'PEOPLE'
     left join "Opportunity" o on o."tenantId" = m."tenantId" and o.id = m."opportunityId" and o."deletedAt" is null
     join "Lead" l on l."tenantId" = m."tenantId" and l.id = coalesce(m."leadId", o."leadId") and ${liveLead("l")}
     where m."tenantId" = $1 and m."${column}" = $2`,
    [user.tenantId, id],
  );
  if (!found.length) return firstCallToDial(user, column, id);
  // Loaded lazily: call-campaigns imports crm.ts, which imports this module.
  const { mayTakeCampaignCalls } = await import("@/lib/server/call-campaigns");
  for (const { assignedTeamId, ...lead } of found) if (await mayTakeCampaignCalls(user, user.tenantId!, assignedTeamId)) return lead;
  return firstCallToDial(user, column, id);
}

/** The student whose first call this person has taken, or whose call their phone is about to ring for: only while it lasts. */
async function firstCallToDial(user: TenantUser, column: "leadId" | "opportunityId", id: string): Promise<DialledLead | null> {
  return queryOne<DialledLead>(
    `select l.id, case when l."phoneReviewReason" is null then nullif(btrim(l.phone), '') end as number
     from "FirstCall" f join "Lead" l on l."tenantId" = f."tenantId" and l.id = f."leadId" and ${liveLead("l")}
     where f."tenantId" = $1 and f."${column}" = $2 and f."endedAt" is null and ((f.status = 'CALLING' and f."takenBy" = $3)
       or (f.status = 'RINGING' and exists (select 1 from "FirstCallOffer" o where o."firstCallId" = f.id and o."userId" = $3 and o.kind = 'RING' and o.status = 'OPEN')))`,
    [user.tenantId, id, user.id],
  );
}

/**
 * Whom a call is for. A record named in the request must be one this person can open, or one they may call without
 * opening it: the lead of an opportunity they can open, a record of a call campaign they take calls for, or the
 * record of a call they are calling back. Anything else is refused, with a typed number too: the call is logged on it.
 */
async function callTarget(user: TenantUser, input: Record<string, unknown>, typedNumber: string) {
  // Hidden phone numbers (16 Dec 2026): without a typed number the call is placed by record -- a
  // call to call back (callLogId), else the lead's stored phone. The browser never sees the number.
  // Loaded lazily: call-log-access imports crm.ts, which imports this module.
  const calledBack = async () => (input.callLogId ? (await import("@/lib/server/call-log-access")).getCallDialTargetForUser(user as any, String(input.callLogId)) : null);
  let callBack = typedNumber ? null : await calledBack();
  const leadId = input.leadId ? String(input.leadId) : callBack?.leadId ?? null;
  let opportunityId = input.opportunityId ? String(input.opportunityId) : callBack?.opportunityId ?? null;
  // The record's own functions apply the record access; the role's level for the module is asked here.
  const lead: any = leadId && canUseModule(user as any, "leads", "read") ? await getLeadForTenant(user, leadId) : null;
  const opportunity: any = opportunityId && canUseModule(user as any, "opportunities", "read") ? await getOpportunityForTenant(user, opportunityId) : null;
  const leadRecord: any = lead ?? (opportunity?.lead && (!leadId || opportunity.lead.id === leadId) ? opportunity.lead : null);
  // A lead they can't open: the server dials it. Its number is the opportunity's own; nothing else is told.
  let closedLead: DialledLead | null = null;
  if (!leadRecord && opportunity) {
    const linked = await getOpportunityDialLeadForTenant(user, opportunity.id);
    if (linked && (!leadId || linked.id === leadId)) closedLead = linked;
  }
  const leadClosed = !!leadId && !leadRecord && !closedLead;
  const opportunityClosed = !!opportunityId && !opportunity;
  if (leadClosed || opportunityClosed) {
    callBack ??= await calledBack();
    const fromCampaign = async (record: { leadId: string } | { opportunityId: string }) => {
      const dialled = await campaignLeadToDial(user, record);
      if (dialled && !leadRecord && (!leadId || dialled.id === leadId)) closedLead ??= dialled;
      return !!dialled;
    };
    const leadAllowed = !leadClosed || callBack?.leadId === leadId || (await fromCampaign({ leadId: leadId! }));
    const opportunityAllowed = !opportunityClosed || callBack?.opportunityId === opportunityId || (await fromCampaign({ opportunityId: opportunityId! }));
    // A lead they can open may still be called: an application, task or activity also names its opportunity, which
    // may be closed to them. The call is then the lead's alone.
    if (!opportunityAllowed && leadRecord) opportunityId = null;
    else if (!leadAllowed || !opportunityAllowed) throw new AccessDeniedError("You can't call this record, because you don't have access to it. Ask an admin if you need it.", "CALL_RECORD_DENIED");
  }
  return { callBack, leadId, opportunityId, opportunity, leadRecord, closedLead };
}

// Everything a call needs before anything is logged or sent: the people, numbers and the request
// builder. The real call and the Test-tab preview share it, so the preview is the request.
async function prepareCall(user: TenantUser, settingRow: { id?: string; webhookToken?: string | null }, config: Record<string, any>, input: Record<string, unknown>) {
  const phoneCountry = await getTenantPhoneCountry(user.tenantId);
  const typedNumber = String(input.phoneNumber ?? input.toNumber ?? "").trim();
  const { callBack, leadId, opportunityId, opportunity, leadRecord, closedLead } = await callTarget(user, input, typedNumber);
  // Calling from an opportunity still has a lead: its id belongs in the log and the request, and its Do not Call counts.
  const effectiveLeadId: string | null = leadRecord?.id ?? closedLead?.id ?? leadId ?? null;
  const storedNumber = typedNumber || callBack?.number || !effectiveLeadId ? null : closedLead ? closedLead.number : await getLeadDialNumberForTenant(user, effectiveLeadId);
  const phoneNumber = formatPhone(typedNumber || callBack?.number || storedNumber || "", "E164", phoneCountry);
  if (!phoneNumber) throw new Error("PHONE_NUMBER_REQUIRED");
  // Never told: a number hidden from them, nor one the server found on a lead they can't open. An opportunity's
  // number is its own field (owner decision, 27 Dec 2026).
  const ofOpportunity = !!opportunity && opportunity.leadId === effectiveLeadId;
  const numberHidden = isLeadPhoneHiddenFor(user as any) || (!typedNumber && !!effectiveLeadId && !ofOpportunity && (!leadRecord || !canUseModule(user as any, "leads", "read")));
  const kind = telephonyProviderKind(config.provider);
  const agent = await resolveAgentForUser(user.tenantId!, config, user.id);
  const customerFormat = isPhoneFormat(config.phoneFormat) ? config.phoneFormat : "DASHED";
  const agentFormat = isPhoneFormat(config.agentPhoneFormat) ? config.agentPhoneFormat : "E164";
  const callerId = await callerIdForUser(user.tenantId!, config, user.id);
  // The real call-update URL goes to the dialler; its token is masked in anything an admin sees.
  const secretUrls = secretTelephonyUrls(settingRow, user.tenantId);
  const callbackUrl = secretUrls?.callUpdateUrl ?? "";
  const callbackToken = secretUrls?.token ?? "";
  const apiKey = openStoredSecretOrNull(config.connectorApiKeyEncrypted, telephonySecretContext("telephony.connector_api_key", user.tenantId, settingRow.id)) ?? "";
  const ownerId = leadRecord?.ownerId ?? opportunity?.ownerId ?? null;
  const ownerName = ownerId
    ? (await queryOne<{ name: string | null }>(`select name from "User" where id = $1 and "tenantId" = $2`, [ownerId, user.tenantId]))?.name ?? ""
    : "";
  const template = templateFromConfig(config, user.tenantId, settingRow.id);
  // The lead carries the DIALLED number, not its stored phone: a rep may dial another number from the lead page.
  const buildRequest = async (callLogId: string): Promise<BuiltProviderRequest> => {
    const tokens = await buildTelephonyTokens(
      { tenantId: user.tenantId!, lead: leadRecord ? { ...leadRecord, phone: phoneNumber } : { ...(closedLead ? { id: closedLead.id } : {}), phone: phoneNumber }, opportunity, agent, ownerName, callerId, callLogId, callbackUrl, connectorApiKey: apiKey },
      { customerFormat, agentFormat },
    );
    return buildProviderRequest(template, tokens);
  };
  return { phoneNumber, numberHidden, leadId, opportunityId, effectiveLeadId, kind, agent, callerId, apiKey, callbackToken, template, buildRequest };
}

const notDialledReason = (error: unknown) => (/^PLIVO_[A-Z_]+$/.test(String(error ?? "")) ? String(error) : "PLIVO_REQUEST_FAILED");

/** `automatic`: the CRM itself starts this call for the person (a first call), by its own rules; not stopped as a second press. */
export async function buildClickToCallPayloadForTenant(user: TenantUser, input: Record<string, unknown>, options: { test?: boolean; automatic?: boolean } = {}) {
  await assertTenantModule(user, "TELEPHONY");
  const settings = await getTelephonySettingsForTenant(user);
  const config = (settings as any)?.config ?? {};
  const { phoneNumber, numberHidden, leadId, opportunityId, effectiveLeadId, kind, agent, callerId, apiKey, callbackToken, template, buildRequest } = await prepareCall(user, settings as any, config, input);
  const dryRun = input.execute === false;
  const testFlag = options.test ? { test: true } : {};
  let request: BuiltProviderRequest | null = null;
  let providerResponse: Record<string, unknown> | null = null;
  let executed = false;
  let success = false;
  let providerCallId: string | null = null;
  let callLogId: string | null = null;

  // Compliance gate: DND suppression, per-record consent opt-out, and tenant-configured
  // quiet hours -- checked immediately before dialing, never after, so a blocked number never
  // reaches the provider at all. Reuses the same CommunicationSuppression/CommunicationConsent
  // tables the EMAIL/WHATSAPP/SMS channels already use (their channel CHECK constraint was
  // widened to accept PHONE for exactly this reuse) rather than a parallel do-not-call list.
  let complianceBlockReason: "TELEPHONY_NOT_ACTIVE" | "SUPPRESSED" | "OPTED_OUT" | "DO_NOT_CALL" | "QUIET_HOURS" | null = null;
  // TR-I1: a switched-off phone connector places no calls -- reps' calls and the Test tab alike --
  // the same rule Plivo already followed and that call updates and the outcome push follow.
  if (!dryRun && (kind === "plivo" || kind === "custom") && !(settings as any)?.isActive) complianceBlockReason = "TELEPHONY_NOT_ACTIVE";
  if (!complianceBlockReason && user.tenantId) {
    const { checkTelephonyComplianceForCall } = await import("@/lib/server/telephony-webhook");
    const compliance = await checkTelephonyComplianceForCall(user.tenantId, phoneNumber, {
      entityType: effectiveLeadId ? "LEAD" : opportunityId ? "OPPORTUNITY" : undefined,
      entityId: effectiveLeadId ?? opportunityId,
    });
    if (!compliance.allowed) complianceBlockReason = compliance.reason;
  }

  // A second press within 10 seconds ends here, before anything is logged or dialled.
  const dials = !complianceBlockReason && !dryRun && (kind === "plivo" || (kind === "custom" && !!template.url));
  const claim = dials && !options.automatic ? await claimCall(user, phoneNumber) : null;
  let notPlaced = true; // nothing can be ringing: they may try again at once

  try {
    if (complianceBlockReason) {
      providerResponse = { blocked: true, reason: complianceBlockReason };
    } else if (kind === "plivo" && !dryRun) {
      executed = true;
      try {
        if (!user.tenantId || !(settings as any)?.isActive) throw new Error("PLIVO_NOT_ACTIVE");
        const tenantId = user.tenantId;
        const plivo = await import("@/lib/server/plivo");
        const { recordTelephonyCallEvent } = await import("@/lib/server/telephony-webhook");
        const countryCode = plivo.plivoCountryCode(config);
        // The caller's own phone (their User-Agent Mapping entry, else their profile phone), else
        // the default agent phone.
        const agentNumber = plivo.plivoAgentPhoneForUser(config, user.id, (user as any).phone) ?? plivo.plivoDefaultAgentTarget(config);
        if (!agentNumber) throw new Error("PLIVO_AGENT_NUMBER_MISSING");
        const customerNumber = plivo.normalizePhone(phoneNumber, countryCode);
        if (!customerNumber) throw new Error("PLIVO_PHONE_INVALID");
        // Logged before Plivo is asked to dial, so the callbacks (which can arrive within a
        // second) always find the call. Plivo's URLs carry this ID, never the phone numbers.
        const callId = randomUUID();
        const log = await recordTelephonyCallEvent(tenantId, {
          provider: "plivo", callId, direction: "OUTBOUND",
          fromNumber: plivo.normalizePhone(callerId, countryCode),
          // TR-M13: a call started from an opportunity is logged with that opportunity's lead.
          toNumber: customerNumber, status: "dialing", leadId: effectiveLeadId, opportunityId, agentId: user.id,
          metadata: { source: "click-to-call", triggeredBy: user.id, agentPhone: agentNumber, callerId: plivo.normalizePhone(callerId, countryCode), ...testFlag },
        }, user);
        callLogId = log?.id ?? null;
        try {
          notPlaced = false;
          const result = await plivo.startPlivoCall(tenantId, config, agentNumber, customerNumber, callId, callerId);
          providerCallId = result.requestUuid;
          if (callLogId) await execute(`update "TelephonyCallLog" set metadata = coalesce(metadata, '{}'::jsonb) || $1::jsonb where id = $2 and "tenantId" = $3`, [{ requestUuid: result.requestUuid }, callLogId, tenantId]);
        } catch (error: any) {
          notPlaced = refusedByError(error);
          await recordTelephonyCallEvent(tenantId, {
            provider: "plivo", callId, status: "failed", endedAt: new Date().toISOString(),
            metadata: { outcomeReason: "PLIVO_REQUEST_FAILED", error: String(error?.message ?? "Plivo call failed").slice(0, 200) },
          }, user).catch(() => undefined);
          throw error;
        }
        providerResponse = { requestUuid: providerCallId };
        success = true;
      } catch (error: any) {
        providerResponse = { error: error?.message ?? "Plivo call failed" };
      }
    } else if (kind === "custom" && template.url && !dryRun) {
      executed = true;
      const { recordTelephonyCallEvent } = await import("@/lib/server/telephony-webhook");
      // The call log is written first so the provider can echo its id and its updates find the row.
      const callId = randomUUID();
      try {
        const log = await recordTelephonyCallEvent(user.tenantId!, {
          provider: "custom", callId, direction: "OUTBOUND", fromNumber: callerId || null, toNumber: phoneNumber, status: "dialing",
          leadId: effectiveLeadId, opportunityId, agentId: user.id,
          metadata: { source: "click-to-call", triggeredBy: user.id, agentPhone: agent.phone || null, agentId: agent.agentId || null, callerId: callerId || null, ...testFlag },
        }, user);
        callLogId = log?.id ?? null;
      } catch {
        providerResponse = { error: "CALL_LOG_FAILED" };
      }
      if (callLogId) {
        try {
          request = await buildRequest(callLogId);
          // The dialler URL goes through the SSRF guard (the answer is shown to the admin, so an
          // internal address would be a read oracle), no redirects, 10 s -- the rep is waiting -- and
          // at most 16 KB of the answer is read.
          notPlaced = false;
          const response = await sendTelephonyRequest(request.url, { method: request.method, headers: request.headers, body: request.body }, { timeoutMs: CLICK_TO_CALL_TIMEOUT_MS, maxResponseBytes: CLICK_TO_CALL_MAX_RESPONSE_BYTES });
          const keyword = String(config.clickToCallResponseKeyword ?? "success").toLowerCase();
          success = response.ok && (!keyword || response.text.toLowerCase().includes(keyword));
          notPlaced = !success && refusedByStatus(response.status);
          providerCallId = success ? readResponseCallId(response.text, String(config.clickToCallResponseCallIdPath ?? "")) : null;
          providerResponse = { status: response.status, ok: response.ok, body: response.text.slice(0, 2000), providerCallId };
        } catch (error: any) {
          providerResponse = { error: error?.message ?? "Provider request failed" };
          if (!notPlaced) notPlaced = refusedByError(error);
        }
        if (providerCallId) await execute(`update "TelephonyCallLog" set "providerCallId" = $1 where id = $2 and "tenantId" = $3`, [providerCallId, callLogId, user.tenantId]);
        if (!success) {
          await recordTelephonyCallEvent(user.tenantId!, {
            provider: "custom", callId, status: "failed", endedAt: new Date().toISOString(),
            metadata: { outcomeReason: "PROVIDER_REQUEST_FAILED", httpStatus: (providerResponse as any)?.status ?? null },
          }, user).catch(() => undefined);
        }
      }
    }
  } finally {
    // Also after a fault here: a call that was placed must not look as if it were still being started.
    if (claim) await (notPlaced ? claim.refused() : claim.placed());
  }

  // The settings test tool previews the exact request without logging or dialling.
  if (dryRun && kind !== "plivo" && template.url) {
    try {
      request = await buildRequest(DRY_RUN_CALL_ID);
    } catch (error: any) {
      providerResponse = { error: error?.message ?? "Request could not be built" };
    }
  }

  // Call-attempt log for calls that never reached a provider (blocked, or no provider set up) so
  // "a rep tried to call this number at this time" stays answerable. Plivo and custom calls
  // log their own row before dialling; a later update for the same call id updates that row.
  if (!dryRun && !callLogId && !(kind === "custom" && executed)) try {
    if (!user.tenantId) throw new Error("TENANT_REQUIRED");
    const { recordTelephonyCallEvent } = await import("@/lib/server/telephony-webhook");
    const log = await recordTelephonyCallEvent(
      user.tenantId,
      {
        provider: config.provider || "click-to-call",
        callId: providerCallId ?? `manual-${randomUUID()}`,
        direction: "OUTBOUND",
        toNumber: phoneNumber,
        status: complianceBlockReason ? "blocked" : executed && success ? "dialing" : executed ? "failed" : "not-attempted",
        leadId: effectiveLeadId,
        opportunityId,
        agentId: user.id,
        // Why it never reached the phone system: a student wasn't called when the caller has no phone number.
        metadata: { source: "click-to-call", triggeredBy: user.id, requestUuid: providerCallId, agentPhone: agent.phone || null, ...(executed && !success ? { outcomeReason: notDialledReason(providerResponse?.error) } : {}), ...testFlag },
      },
      user,
    );
    callLogId = log?.id ?? null;
  } catch {
    // Never let audit-log failure block the actual call attempt from reaching the provider.
  }

  // The dialler URL (it can carry a key), the request (header values are usually API keys) and
  // the provider's raw answer are for people who manage telephony -- the settings test tool.
  // Reps' call buttons read only success, executed, blocked, blockReason and callLogId.
  // Never for someone who may not see phone numbers: the request and the answer carry the number.
  const showProviderDetails = hasIntegrationsAccess(user as any) && !numberHidden;
  // TR-M1: header values are never shown back (they are usually API keys), matching the Test tab's
  // preview and the guide; the API key is also masked wherever else it appears.
  const masked = request ? maskSecretTokens(request, [apiKey, callbackToken]) : null;
  const adminRequest = masked
    ? { ...masked, headers: Object.fromEntries(Object.entries(masked.headers).map(([key, value]) => [key, template.headers.some((header) => header.key === key) ? REDACTED : value])) }
    : null;
  const visibleProviderResponse = !showProviderDetails && providerResponse && "body" in providerResponse
    ? { status: providerResponse.status, ok: providerResponse.ok, providerCallId: providerResponse.providerCallId ?? null }
    : providerResponse;

  return {
    provider: config.provider ?? "",
    clickToCallUrl: kind === "plivo" || !showProviderDetails ? "" : adminRequest?.url ?? "",
    agentPopupUrl: config.agentPopupUrl ?? "",
    executed,
    success,
    blocked: !!complianceBlockReason,
    blockReason: complianceBlockReason,
    providerResponse: visibleProviderResponse,
    callLogId,
    request: kind === "plivo" ? { method: "POST", headers: {}, body: undefined } : showProviderDetails ? adminRequest : null,
    payload: {
      agentId: input.agentId ?? user.id,
      phoneNumber: numberHidden ? null : phoneNumber,
      leadId: effectiveLeadId,
      opportunityId,
      metadata: input.metadata ?? {},
    },
  };
}

// What the Test tab shows for UNSAVED settings: the request the draft would send, never sent. The
// draft is merged over the saved config in memory; a blank API key or header value keeps the saved one.
export async function previewClickToCallRequest(
  user: TenantUser,
  draftConfig: Record<string, unknown>,
  input: { phoneNumber: string; leadId?: string; opportunityId?: string },
): Promise<{ request: BuiltProviderRequest | null; plivo: { from: string; agent: string; customer: string } | null; outcomePush: BuiltProviderRequest | null; warnings: string[] }> {
  await assertTenantModule(user, "TELEPHONY");
  const saved = await getTelephonySettingsForTenant(user) as { id?: string; webhookToken?: string | null; config?: Record<string, any> };
  const savedConfig = saved.config ?? {};
  // Review fix 4: stored header values and the stored API key are left out of the preview for a
  // request whose server changed, exactly as Save would refuse to keep them.
  const guard = keptSecretGuard(savedConfig, { ...savedConfig, ...draftConfig });
  const warnings: string[] = keptSecretPreviewWarnings(savedConfig, draftConfig, guard);
  const effective = mergeDraftOverSaved(savedConfig, draftConfig, user.tenantId ?? null, guard);
  let config: Record<string, any> = effective;
  try {
    // The same checks Save runs; the first problem is reported and the request is still built from the draft.
    config = { ...effective, ...(await prepareTelephonySettings(user, effective, saved)) };
  } catch (error: any) {
    const message = telephonySettingErrorMessage(error);
    if (!warnings.includes(message)) warnings.push(message);
  }
  const call = await prepareCall(user, saved, config, { phoneNumber: input.phoneNumber, leadId: input.leadId, opportunityId: input.opportunityId });
  if (call.kind === "plivo") {
    const plivo = await import("@/lib/server/plivo");
    const countryCode = plivo.plivoCountryCode(config);
    const agentNumber = plivo.plivoAgentPhoneForUser(config, user.id, (user as any).phone) ?? plivo.plivoDefaultAgentTarget(config);
    if (!agentNumber) warnings.push("No agent phone is set for you or as the default, so Plivo has nobody to ring first.");
    return {
      request: null,
      outcomePush: null,
      plivo: { from: plivo.normalizePhone(call.callerId, countryCode) ?? "", agent: agentNumber ?? "", customer: plivo.normalizePhone(call.phoneNumber, countryCode) ?? "" },
      warnings,
    };
  }
  if (call.kind !== "custom") {
    warnings.push("Choose Plivo or Custom (HTTP) connector first.");
    return { request: null, plivo: null, outcomePush: null, warnings };
  }
  if (!call.template.url.trim()) {
    warnings.push("Enter the click-to-call URL to see the request.");
    return { request: null, plivo: null, outcomePush: null, warnings };
  }
  try {
    const built = await call.buildRequest(DRY_RUN_CALL_ID);
    if (built.unresolved.length) warnings.push(`These merge fields have no value: ${built.unresolved.join(", ")}.`);
    const masked = maskSecretTokens(built, [call.apiKey, call.callbackToken]);
    // Header values are usually keys: the preview shows which headers go out, never their values.
    for (const header of call.template.headers) if (header.key && header.key in masked.headers) masked.headers[header.key] = REDACTED;
    let outcomePush: BuiltProviderRequest | null = null;
    if (config.callDispositionEnabled && String(config.callDispositionUrl ?? "").trim()) {
      try {
        const { buildDispositionRequest } = await import("@/lib/server/telephony-disposition-push");
        outcomePush = await buildDispositionRequest(user.tenantId!, config, "sample-outcome", { dryRun: true });
        for (const header of openClickToCallHeaders(config.callDispositionHeaders, telephonyHeaderContext("callDispositionHeaders", user.tenantId, saved.id))) if (header.key && header.key in outcomePush.headers) outcomePush.headers[header.key] = REDACTED;
      } catch (error: any) {
        warnings.push(`The outcome request could not be built: ${String(error?.message ?? "unknown problem").slice(0, 200)}`);
      }
    }
    return { request: masked, plivo: null, outcomePush, warnings };
  } catch (error: any) {
    warnings.push(`The request could not be built: ${String(error?.message ?? "unknown problem").slice(0, 200)}`);
    return { request: null, plivo: null, outcomePush: null, warnings };
  }
}

// Draft over saved, in memory. The draft's header values and API key arrive in clear (or blank,
// meaning "keep the saved one"); the saved ones are opened here so nothing sealed is compared.
function mergeDraftOverSaved(saved: Record<string, any>, draft: Record<string, unknown>, tenantId: string | null, guard: ReturnType<typeof keptSecretGuard>): Record<string, any> {
  const { hasConnectorApiKey: _flag, connectorApiKeyEncrypted: _ciphertext, ...rest } = draft;
  const connectorApiKey = rest.connectorApiKey;
  const merged: Record<string, any> = { ...saved, ...rest };
  merged.connectorApiKeyEncrypted = typeof connectorApiKey === "string" && connectorApiKey.trim()
    ? sealSecret(connectorApiKey.trim(), telephonySecretContext("telephony.connector_api_key", tenantId))
    : guard.connectorApiKey ? null : saved.connectorApiKeyEncrypted ?? null;
  // A kept row (the "********" marker, or blank) takes the saved value of its savedKey/key (G5 Q4),
  // unless that request's server changed (review fix 4).
  for (const field of ["clickToCallHeaders", "callDispositionHeaders"] as const) {
    if (!Array.isArray(rest[field])) { merged[field] = guard[field] ? [] : saved[field]; continue; }
    merged[field] = resolveKeptHeaders(rest[field], saved[field], { field, tenantId, mode: "preview", destinationChanged: guard[field] });
  }
  return merged;
}
