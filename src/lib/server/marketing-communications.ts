import { redactForLog } from "@/lib/log-redaction";
import { PhoneValidationError } from "@/lib/phone";
import { assertModuleEnabled, assertTenantModule, isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { stableJson } from "@/lib/communication-campaigns/version";
import { randomUUID } from "crypto";
import { query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { createAuditLog } from "@/lib/server/crm";
import { leadAudienceForList } from "@/lib/repositories/lead-lists-postgres";
import { audienceRefusal, sameAudience } from "@/lib/server/campaign-audience-access";
import { opportunityAudiencePage, opportunityTokens, shownLeadName, shownOpportunityTitle, type OpportunityAudience } from "@/lib/server/campaign-opportunities";
import { countOpportunityAudienceForTenant } from "@/lib/repositories/opportunities-postgres";
import { countLeadAudienceForTenant, getPendingNbaCountMap, listLeadAudiencePageForTenant, type LeadAudienceQuery } from "@/lib/repositories/leads-postgres";
import { getActingUserById } from "@/lib/server/acting-user";
import { toServerQuery } from "@/components/views/smart-view-server-query";
import { mergedTokenFields } from "@/lib/server/merged-fields";
import { assertTemplatesSendableForTenant, expandSnippetsForTenant, queueCommunicationForTenant, renderTemplate } from "@/lib/server/communications";
import { PHONE_TOKEN_ALIASES, withAliases } from "@/lib/phone-token-names";
import { recordPhoneTokens } from "@/lib/server/phone-tokens";
import { maskLinkedLead, visibleAddress } from "@/lib/server/record-privacy";
import { canUseModule } from "@/lib/module-access";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { withTransaction } from "@/lib/db/transaction";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { TENANT_ADMIN_ROLE_SQL } from "@/lib/tenant-admin";
import { createUserNotification } from "@/lib/server/notifications";
import { EMAIL_ROUTING_SQL, emailRoutingFromRow } from "@/lib/server/comm-email-routing-read";
import { campaignEmailEngineFor } from "@/lib/communication-routing/email-routing";
import { campaignPace, campaignRecords, legacyStats, whatsAppCampaignRoute, WhatsAppCampaignError } from "@/lib/whatsapp/campaigns";
import {
  assertWhatsAppCampaignLaunchable, assertWhatsAppRouteForSave, checkWhatsAppCampaignAudience, feedWhatsAppCampaign, sendWhatsAppCampaignTest, whatsAppCampaignResults, whatsAppCampaignStatusChanged,
} from "@/lib/server/marketing-whatsapp";
import { UserError } from "@/lib/user-error";

type TenantUser = {
  id: string;
  tenantId: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  role?: { permissions?: any } | string | null;
};

type Channel = "EMAIL" | "WHATSAPP" | "SMS";
type CampaignStatus = "DRAFT" | "PENDING_APPROVAL" | "APPROVED" | "SCHEDULED" | "RUNNING" | "COMPLETED" | "PAUSED" | "CANCELLED";
type AudienceType = "LEAD_LIST" | "SAVED_VIEW" | "MANUAL";

type CampaignInput = {
  name?: string;
  description?: string | null;
  channel?: Channel;
  campaignType?: "BROADCAST" | "DRIP";
  audienceType?: AudienceType;
  audienceConfig?: Record<string, any>;
  templateId?: string | null;
  providerConfigId?: string | null;
  senderIdentityId?: string | null;
  subject?: string | null;
  body?: string | null;
  tokens?: Record<string, unknown>;
  utmDefaults?: Record<string, unknown>;
  fallbackConfig?: Record<string, unknown>;
  throttlePerMinute?: number;
  quietHours?: Record<string, unknown>;
  scheduledAt?: string | null;
  steps?: CampaignStepInput[];
};

type CampaignStepInput = {
  id?: string;
  stepOrder?: number;
  delayMinutes?: number;
  channel?: Channel;
  templateId?: string | null;
  subject?: string | null;
  body?: string | null;
  fallbackChannel?: Channel | null;
  metadata?: Record<string, unknown>;
};

const CAMPAIGN_COLUMNS = `id, "tenantId", name, description, channel, "campaignType", status, "audienceType", "audienceConfig",
  "templateId", "providerConfigId", "senderIdentityId", subject, body, tokens, "utmDefaults", "fallbackConfig",
  "throttlePerMinute", "quietHours", "scheduledAt", "approvedBy", "approvedAt", "createdBy", "updatedBy", "createdAt", "updatedAt",
  "launchState", engine, "submittedBy", "submittedAt"`;

// Communications P3 WP-3A (P3_PLAN §2.4, P3-E16): one path per campaign. These legacy functions and the
// /api/marketing/campaigns routes serve only LEGACY campaigns; an engine (COMM_V1) campaign is refused
// with CAMPAIGN_ENGINE_MISMATCH and is managed at /api/communications/campaigns.
export function assertLegacyCampaign(campaign: { engine?: string | null } | null | undefined) {
  if (campaign && campaign.engine && campaign.engine !== "LEGACY") throw new Error("CAMPAIGN_ENGINE_MISMATCH");
}

// Once a workspace's COMMUNICATIONS_EMAIL_CAMPAIGNS key is on (missing row = off; an unexpired trial
// counts), legacy EMAIL campaigns can't be created or launched (or resumed) any more: email campaigns
// move to the Communications engine. Launches already running finish on the legacy worker (P3_PLAN
// §6.1). WhatsApp and SMS campaigns are never affected.
// P2 WP-N (P3 LEDGER P3-03): the same once the workspace's email is routed to SES (state SES or BLOCKED):
// the campaign email engine follows the route (COMM_V1). During the canary legacy email campaigns stay.
export async function assertLegacyEmailLaunchAllowed(tenantId: string, channel: unknown) {
  if (String(channel ?? "").toUpperCase() !== "EMAIL") return;
  if (await isModuleEnabledForTenant(tenantId, "COMMUNICATIONS_EMAIL_CAMPAIGNS")) throw new Error("LEGACY_EMAIL_CAMPAIGNS_MOVED");
  const route = emailRoutingFromRow(await queryOne(EMAIL_ROUTING_SQL, [tenantId]));
  if (campaignEmailEngineFor(route.state) === "COMM_V1") throw new Error("LEGACY_EMAIL_CAMPAIGNS_MOVED");
}

function normalizeChannel(channel: unknown): Channel {
  const value = String(channel ?? "EMAIL").toUpperCase();
  if (value === "EMAIL" || value === "WHATSAPP" || value === "SMS") return value;
  throw new Error("INVALID_COMMUNICATION_CHANNEL");
}

function normalizeAudienceType(value: unknown): AudienceType {
  const type = String(value ?? "LEAD_LIST").toUpperCase();
  if (type === "LEAD_LIST" || type === "SAVED_VIEW" || type === "MANUAL") return type;
  return "LEAD_LIST";
}

function recipientFieldForChannel(channel: Channel) {
  return channel === "EMAIL" ? "email" : "phone";
}

function normalizeRecipient(channel: Channel, value: unknown) {
  const text = String(value ?? "").trim();
  if (!text) return null;
  return channel === "EMAIL" ? text.toLowerCase() : text.replace(/\s+/g, "");
}

export async function leadTokens(tenantId: string, lead: any, extra: Record<string, unknown> = {}, client?: Queryable) {
  const phoneTokens = withAliases(await recordPhoneTokens(tenantId, { lead }, { client }), PHONE_TOKEN_ALIASES.templates);
  return {
    leadId: lead.id,
    leadName: lead.name ?? "",
    name: lead.name ?? "",
    email: lead.email ?? "",
    company: lead.company ?? "",
    source: lead.source ?? "",
    status: lead.status ?? "",
    score: lead.score ?? "",
    ...phoneTokens,
    ...extra,
  };
}

async function listCampaignSteps(tenantId: string, campaignIds: string[]) {
  if (campaignIds.length === 0) return new Map<string, any[]>();
  const rows = await query<any>(
    `select id, "tenantId", "campaignId", "stepOrder", "delayMinutes", channel, "templateId", subject, body, "fallbackChannel", metadata, "createdAt", "updatedAt"
     from "MarketingCampaignStep"
     where "tenantId" = $1 and "campaignId" = any($2::text[])
     order by "stepOrder" asc`,
    [tenantId, campaignIds],
  );
  const byCampaign = new Map<string, any[]>();
  for (const row of rows) byCampaign.set(row.campaignId, [...(byCampaign.get(row.campaignId) ?? []), row]);
  return byCampaign;
}

async function campaignStats(tenantId: string, campaignIds: string[]) {
  if (campaignIds.length === 0) return new Map<string, any>();
  const rows = await query<any>(
    `select
       r."campaignId",
       count(*)::int as recipients,
       count(*) filter (where s.status not in ('SENT', 'FAILED', 'SUPPRESSED', 'CANCELLED', 'UNKNOWN_ACCEPTANCE'))::int as queued,
       -- The provider didn't say whether it took them (SVC-01).
       count(*) filter (where s.status = 'UNKNOWN_ACCEPTANCE')::int as unclear,
       count(*) filter (where s.status = 'SENT')::int as sent,
       count(*) filter (where s.status = 'FAILED')::int as failed,
       count(*) filter (where s.status = 'SUPPRESSED')::int as suppressed,
       count(*) filter (where e.types && array['OPENED', 'OPEN'])::int as opened,
       count(*) filter (where e.types && array['CLICKED', 'CLICK'])::int as clicked,
       count(*) filter (where e.types && array['REPLIED', 'REPLY'])::int as replied,
       count(*) filter (where e.types && array['BOUNCED', 'BOUNCE'])::int as bounced,
       count(*) filter (where e.types && array['UNSUBSCRIBED', 'OPTED_OUT'])::int as unsubscribed
     from "MarketingCampaignRecipient" r
     -- The recipient row stays QUEUED once its message is handed over; the message says what happened.
     left join "CommunicationOutbox" o on o."tenantId" = r."tenantId" and o.id = r."outboxId"
     cross join lateral (select coalesce(o.status, r.status)::text as status) s
     -- One row per recipient, however many events their message had.
     left join lateral (
       select array_agg(distinct event."eventType"::text) as types from "CommunicationDeliveryEvent" event
       where event."tenantId" = r."tenantId" and event."outboxId" = r."outboxId"
     ) e on true
     where r."tenantId" = $1 and r."campaignId" = any($2::text[])
     group by r."campaignId"`,
    [tenantId, campaignIds],
  );
  return new Map(rows.map((row) => [row.campaignId, row]));
}

// A campaign through the workspace's own WhatsApp account (W11) has no outbox rows: its figures are read
// from its chat messages, in the same keys, with the fuller set beside them as `whatsapp`.
async function withWhatsAppResults<T extends { id: string; channel?: unknown; fallbackConfig?: unknown; stats: any }>(tenantId: string, campaigns: T[]): Promise<T[]> {
  const ids = campaigns.filter((campaign) => whatsAppCampaignRoute(campaign)).map((campaign) => campaign.id);
  if (!ids.length) return campaigns;
  const results = await whatsAppCampaignResults(tenantId, ids);
  return campaigns.map((campaign) => { const own = results.get(campaign.id); return own ? { ...campaign, stats: legacyStats(own), whatsapp: own } : campaign; });
}

export async function listMarketingCampaignsForTenant(user: TenantUser) {
  await assertTenantModule(user, "MARKETING");
  const tenantId = requireTenantId(user);
  const rows = await query<any>(
    `select ${CAMPAIGN_COLUMNS}
     from "MarketingCampaign"
     where "tenantId" = $1 and engine = 'LEGACY'
     order by "updatedAt" desc`,
    [tenantId],
  );
  const ids = rows.map((row) => row.id);
  const steps = await listCampaignSteps(tenantId, ids);
  const stats = await campaignStats(tenantId, ids);
  return withWhatsAppResults(tenantId, rows.map((row) => ({ ...row, steps: steps.get(row.id) ?? [], stats: stats.get(row.id) ?? defaultStats() })));
}

/**
 * `figures: false`: without the results of a campaign through the WhatsApp account. Those are counted from
 * every recipient's message, so the callers that only need the campaign itself (each round of a launch, a
 * status re-read, the recipients list) leave them out.
 */
export async function getMarketingCampaignForTenant(user: TenantUser, id: string, options: { figures?: boolean } = {}) {
  await assertTenantModule(user, "MARKETING");
  const tenantId = requireTenantId(user);
  const row = await queryOne<any>(
    `select ${CAMPAIGN_COLUMNS}
     from "MarketingCampaign"
     where "tenantId" = $1 and id = $2
     limit 1`,
    [tenantId, id],
  );
  if (!row) return null;
  const steps = await listCampaignSteps(tenantId, [row.id]);
  const stats = await campaignStats(tenantId, [row.id]);
  const campaign = { ...row, steps: steps.get(row.id) ?? [], stats: stats.get(row.id) ?? defaultStats() };
  return options.figures === false ? campaign : (await withWhatsAppResults(tenantId, [campaign]))[0];
}

function defaultStats() {
  return { recipients: 0, queued: 0, unclear: 0, sent: 0, failed: 0, suppressed: 0, opened: 0, clicked: 0, replied: 0, bounced: 0, unsubscribed: 0 };
}

export async function upsertMarketingCampaignForTenant(user: TenantUser, input: CampaignInput & { id?: string }) {
  const tenantId = requireTenantId(user);
  await assertModuleEnabled(tenantId, "MARKETING", { isPlatformAdmin: user.isPlatformAdmin });
  const now = new Date().toISOString();
  const id = input.id || randomUUID();
  const name = String(input.name ?? "").trim();
  if (!name) throw new UserError("CAMPAIGN_NAME_REQUIRED", "Give the campaign a name.");
  const channel = normalizeChannel(input.channel);
  const body = String(input.body ?? "").trim();
  const campaignType = input.campaignType === "DRIP" ? "DRIP" : "BROADCAST";
  // Through the workspace's own WhatsApp account (W11): the approved template is the message.
  const accountRoute = whatsAppCampaignRoute({ channel, fallbackConfig: input.fallbackConfig });
  if (!body && campaignType === "BROADCAST" && !input.templateId && !accountRoute) throw new Error("CAMPAIGN_BODY_OR_TEMPLATE_REQUIRED");

  const before = input.id ? await getMarketingCampaignForTenant(user, input.id) : null;
  // B16: a supplied ID must be this workspace's campaign. It is never a way to create a row with a
  // chosen ID or to reach another workspace's campaign (the upsert below is also tenant-guarded).
  if (input.id && !before) throw new Error("MARKETING_CAMPAIGN_NOT_FOUND");
  assertLegacyCampaign(before);
  if (!before) await assertLegacyEmailLaunchAllowed(tenantId, channel);
  // Once a campaign has started, what it sends can't change (decision 29: what runs only changes
  // through the approval and launch steps).
  if (before && CAMPAIGN_LOCKED_STATUSES.includes(before.status)) throw new Error("CAMPAIGN_LOCKED");
  const steps = campaignType === "DRIP" ? (input.steps ?? []).filter((step) => step.body?.trim() || step.templateId) : [];
  // B16: campaign, steps and any approval reset are saved together; a failure leaves the campaign as it was.
  const row = await withTransaction({ id: user.id, tenantId }, async (tx) => {
    // The status that counts is the one under the row lock (an approval or launch may land after `before` was read).
    let lockedStatus: string | null = null;
    if (before) {
      const locked = await queryOne<{ status: string; engine?: string }>('select status, engine from "MarketingCampaign" where "tenantId" = $1 and id = $2 for update', [tenantId, id], tx);
      if (!locked) throw new Error("MARKETING_CAMPAIGN_NOT_FOUND");
      assertLegacyCampaign(locked);
      if (CAMPAIGN_LOCKED_STATUSES.includes(locked.status)) throw new Error("CAMPAIGN_LOCKED");
      lockedStatus = locked.status;
    }
    await assertCampaignReferences(tenantId, channel, input, steps, tx);
    const account = accountRoute ? await assertWhatsAppRouteForSave(tx, tenantId, input) : null;
    // Only what is newly chosen: a campaign that already goes to a view, or uses a template, can still be edited.
    const audience = { ...(input.audienceConfig ?? {}), type: input.audienceType };
    if (!before || !sameAudience(audience, { ...(before.audienceConfig ?? {}), type: before.audienceType })) {
      const refused = await audienceRefusal({ ...user, tenantId }, audience, [], tx);
      if (refused) throw new Error(refused);
    }
    const kept = new Set([before?.templateId, ...(before?.steps ?? []).map((step: any) => step.templateId)]);
    await assertTemplatesSendableForTenant(tenantId, [input.templateId, ...steps.map((step) => step.templateId)].filter((templateId) => !kept.has(templateId)), tx);
    // The route belongs to a WhatsApp campaign only; on another channel a left-over one is dropped.
    const { whatsapp: _route, ...otherConfig } = (input.fallbackConfig ?? {}) as Record<string, unknown>;
    const saved = await queryOne<any>(
      `insert into "MarketingCampaign"
        (id, "tenantId", name, description, channel, "campaignType", "audienceType", "audienceConfig", "templateId",
         "providerConfigId", "senderIdentityId", subject, body, tokens, "utmDefaults", "fallbackConfig", "throttlePerMinute",
         "quietHours", "scheduledAt", "createdBy", "updatedBy", "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $20, $21, $21)
       on conflict (id) do update set
         name = excluded.name,
         description = excluded.description,
         channel = excluded.channel,
         "campaignType" = excluded."campaignType",
         "audienceType" = excluded."audienceType",
         "audienceConfig" = excluded."audienceConfig",
         "templateId" = excluded."templateId",
         "providerConfigId" = excluded."providerConfigId",
         "senderIdentityId" = excluded."senderIdentityId",
         subject = excluded.subject,
         body = excluded.body,
         tokens = excluded.tokens,
         "utmDefaults" = excluded."utmDefaults",
         "fallbackConfig" = excluded."fallbackConfig",
         "throttlePerMinute" = excluded."throttlePerMinute",
         "quietHours" = excluded."quietHours",
         "scheduledAt" = excluded."scheduledAt",
         "updatedBy" = excluded."updatedBy",
         "updatedAt" = excluded."updatedAt"
       where "MarketingCampaign"."tenantId" = excluded."tenantId" and "MarketingCampaign".engine = 'LEGACY'
       returning ${CAMPAIGN_COLUMNS}`,
      [
        id,
        tenantId,
        name,
        input.description || null,
        channel,
        campaignType,
        normalizeAudienceType(input.audienceType),
        input.audienceConfig ?? {},
        account ? null : input.templateId || null,
        account ? null : input.providerConfigId || null,
        account ? null : input.senderIdentityId || null,
        input.subject || null,
        account ? account.body : body,
        input.tokens ?? {},
        input.utmDefaults ?? {},
        account ? { ...otherConfig, whatsapp: accountRoute } : otherConfig,
        account ? campaignPace(input.throttlePerMinute) : Number(input.throttlePerMinute || 60),
        input.quietHours ?? { enabled: true, start: "21:00", end: "09:00" },
        input.scheduledAt || null,
        user.id,
        now,
      ],
      tx,
    );
    if (!saved) throw new Error("MARKETING_CAMPAIGN_NOT_FOUND");
    const savedSteps = await replaceCampaignSteps(tenantId, saved.id, channel, steps, tx);
    // Changing what an approved (or pending, or scheduled) campaign sends sends it back to Draft:
    // it needs approval again before it can launch. Its name and description don't count.
    if (before && lockedStatus && CAMPAIGN_APPROVAL_STATUSES.includes(lockedStatus) && campaignContentKey(before) !== campaignContentKey({ ...saved, steps: savedSteps })) {
      await query(
        `update "MarketingCampaign" set status = 'DRAFT', "approvedBy" = null, "approvedAt" = null, "updatedAt" = $3 where "tenantId" = $1 and id = $2`,
        [tenantId, saved.id, now],
        tx,
      );
      return { ...saved, approvalReset: true };
    }
    return saved;
  });
  let after = await getMarketingCampaignForTenant(user, row.id);
  if (after && row.approvalReset) after = { ...after, approvalReset: true };
  await createAuditLog(user as any, before ? "UPDATE" : "CREATE", "MARKETING_CAMPAIGN", row.id, before, after, { channel }).catch(() => undefined);
  return after;
}

const CAMPAIGN_LOCKED_STATUSES: string[] = ["RUNNING", "PAUSED", "COMPLETED", "CANCELLED"];
const CAMPAIGN_APPROVAL_STATUSES: string[] = ["PENDING_APPROVAL", "APPROVED", "SCHEDULED"];

// What a campaign sends and to whom, for telling whether a save changed it. The canonicaliser is shared
// with the engine's version hash (src/lib/communication-campaigns/version.ts).
function campaignContentKey(campaign: any) {
  const stable = stableJson;
  const steps = (campaign.steps ?? []).map((step: any) => ({
    stepOrder: step.stepOrder, delayMinutes: step.delayMinutes, channel: step.channel, templateId: step.templateId ?? null,
    subject: step.subject ?? null, body: step.body ?? "", fallbackChannel: step.fallbackChannel ?? null,
  }));
  return stable({
    channel: campaign.channel, campaignType: campaign.campaignType, audienceType: campaign.audienceType, audienceConfig: campaign.audienceConfig ?? {},
    templateId: campaign.templateId ?? null, providerConfigId: campaign.providerConfigId ?? null, senderIdentityId: campaign.senderIdentityId ?? null,
    subject: campaign.subject ?? null, body: campaign.body ?? "", tokens: campaign.tokens ?? {}, utmDefaults: campaign.utmDefaults ?? {},
    fallbackConfig: campaign.fallbackConfig ?? {}, throttlePerMinute: campaign.throttlePerMinute, quietHours: campaign.quietHours ?? null,
    scheduledAt: campaign.scheduledAt ? new Date(campaign.scheduledAt).toISOString() : null, steps,
  });
}

// Step IDs are always new: steps are replaced as a set and nothing refers to a step by ID.
async function replaceCampaignSteps(tenantId: string, campaignId: string, defaultChannel: Channel, steps: CampaignStepInput[], client: Queryable) {
  await query(`delete from "MarketingCampaignStep" where "tenantId" = $1 and "campaignId" = $2`, [tenantId, campaignId], client);
  const now = new Date().toISOString();
  const saved: any[] = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    const row = await queryOne<any>(
      `insert into "MarketingCampaignStep"
        (id, "tenantId", "campaignId", "stepOrder", "delayMinutes", channel, "templateId", subject, body, "fallbackChannel", metadata, "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $12)
       returning "stepOrder", "delayMinutes", channel, "templateId", subject, body, "fallbackChannel"`,
      [
        randomUUID(),
        tenantId,
        campaignId,
        Number(step.stepOrder || index + 1),
        Math.max(0, Number(step.delayMinutes || 0)),
        normalizeChannel(step.channel || defaultChannel),
        step.templateId || null,
        step.subject || null,
        String(step.body || ""),
        step.fallbackChannel ? normalizeChannel(step.fallbackChannel) : null,
        step.metadata ?? {},
        now,
      ],
      client,
    );
    if (row) saved.push(row);
  }
  return saved;
}

// B16: what a campaign sends with must be this workspace's, on the channel it is used for. IDs
// are global keys, so a foreign or wrong-channel ID would otherwise be stored and silently
// replaced by the default at send time.
async function assertCampaignReferences(tenantId: string, channel: Channel, input: CampaignInput, steps: CampaignStepInput[], client: Queryable) {
  if (input.providerConfigId && !(await queryOne('select id from "CommunicationProviderConfig" where "tenantId" = $1 and id = $2 and channel = $3', [tenantId, input.providerConfigId, channel], client))) {
    throw new Error("COMMUNICATION_PROVIDER_NOT_FOUND");
  }
  // P2 WP-J (WP-G finding): Communications (SES) senders ("kind" set) never go out through the legacy path.
  if (input.senderIdentityId && !(await queryOne('select id from "SenderIdentity" where "tenantId" = $1 and id = $2 and channel = $3 and "kind" is null', [tenantId, input.senderIdentityId, channel], client))) {
    throw new Error("SENDER_IDENTITY_NOT_FOUND");
  }
  const templates: Array<[string, Channel]> = [];
  if (input.templateId) templates.push([input.templateId, channel]);
  for (const step of steps) if (step.templateId) templates.push([step.templateId, normalizeChannel(step.channel || channel)]);
  for (const [templateId, templateChannel] of templates) {
    if (!(await queryOne('select id from "CommunicationTemplate" where "tenantId" = $1 and id = $2 and channel = $3', [tenantId, templateId, templateChannel], client))) {
      throw new Error("COMMUNICATION_TEMPLATE_NOT_FOUND");
    }
  }
}

// Gap checklist Module 10's "approval inbox" item, "campaign approvals" sub-item -- real bug
// found and fixed while wiring this into the unified inbox: updateMarketingCampaignStatusForTenant
// previously accepted ANY status with no transition validation at all, so a campaign could jump
// straight from DRAFT to RUNNING, silently bypassing PENDING_APPROVAL/APPROVED entirely --
// "approval" was a label a status COULD pass through, never a gate anything actually enforced.
// Mirrors the same ALLOWED_TRANSITIONS guard payouts.ts's own transitionPayoutStatus already uses.
// Owner decision 14 Dec 2026 (P3 WP-3A, matching P3-Q4 for the engine): no approval unless asked. A
// draft goes straight to APPROVED when its author doesn't request a review; a requested review
// (PENDING_APPROVAL) can't be approved or rejected by the campaign's author or the person who asked.
const CAMPAIGN_ALLOWED_TRANSITIONS: Record<CampaignStatus, CampaignStatus[]> = {
  DRAFT: ["PENDING_APPROVAL", "APPROVED", "CANCELLED"],
  PENDING_APPROVAL: ["APPROVED", "DRAFT", "CANCELLED"],
  APPROVED: ["SCHEDULED", "RUNNING", "DRAFT", "CANCELLED"],
  SCHEDULED: ["RUNNING", "CANCELLED"],
  RUNNING: ["PAUSED", "COMPLETED", "CANCELLED"],
  PAUSED: ["RUNNING", "CANCELLED"],
  COMPLETED: [],
  CANCELLED: [],
};

// Final-gate R2: launch-only options. `launchState` is written in the same status-guarded UPDATE that moves
// the campaign to RUNNING, and `expect` pins the status and launch the caller saw, so a launch can never
// reset a launch another request (or the worker) started between its read and its write.
type CampaignStatusUpdateOptions = { launchState?: LaunchState; expect?: { status: string; launchStartedAt: string | null } };

export async function updateMarketingCampaignStatusForTenant(user: TenantUser, id: string, status: CampaignStatus, options: CampaignStatusUpdateOptions = {}) {
  const tenantId = requireTenantId(user);
  await assertModuleEnabled(tenantId, "MARKETING", { isPlatformAdmin: user.isPlatformAdmin });
  const before = await getMarketingCampaignForTenant(user, id);
  if (!before) throw new Error("MARKETING_CAMPAIGN_NOT_FOUND");
  assertLegacyCampaign(before);
  const expected = options.expect;
  if (expected && (before.status !== expected.status || launchStartedAt(before) !== expected.launchStartedAt)) throw new Error("CAMPAIGN_STATUS_CHANGED");
  // A same-status "transition" is always allowed as a no-op -- launchMarketingCampaignForTenant
  // (below) can legitimately re-invoke this with "RUNNING" while a drip campaign's status is
  // already RUNNING, which isn't a real state change to validate against the transition map.
  if (status !== before.status && !CAMPAIGN_ALLOWED_TRANSITIONS[before.status as CampaignStatus]?.includes(status)) {
    throw new Error(`INVALID_CAMPAIGN_TRANSITION: ${before.status} -> ${status}`);
  }
  // P3 WP-3A, finding P3-F2 / owner decision P3-Q3: no self-approval. Once a review was requested, the
  // campaign's author and the person who asked may not decide it: not approve it (also refused by the
  // database, migration 0186) and not reject it (the approval inbox's reject is PENDING_APPROVAL ->
  // CANCELLED). They can still withdraw it to DRAFT. Legacy campaigns have no frozen versions, so the
  // author and the submitter are the whole "version author" set here.
  if (before.status === "PENDING_APPROVAL" && (status === "APPROVED" || status === "CANCELLED") && [before.createdBy, before.submittedBy].filter(Boolean).includes(user.id)) {
    throw new Error("CAMPAIGN_SELF_APPROVAL");
  }
  if (status === "RUNNING" && before.status !== "RUNNING") await assertLegacyEmailLaunchAllowed(tenantId, before.channel);
  // Resume: refused with the reason, rather than paused again at once.
  if (status === "RUNNING" && before.status === "PAUSED") await assertTemplatesSendableForTenant(tenantId, [before.templateId, ...(before.steps ?? []).map((step: any) => step.templateId)]);
  const now = new Date().toISOString();
  const updates: string[] = ['status = $3', '"updatedBy" = $4', '"updatedAt" = $5'];
  const values: unknown[] = [tenantId, id, status, user.id, now];
  if (status === "APPROVED") {
    updates.push('"approvedBy" = $4', '"approvedAt" = $5');
  }
  if (status === "PENDING_APPROVAL") {
    updates.push('"submittedBy" = $4', '"submittedAt" = $5', `"approvalBasis" = 'REQUESTED'`);
  }
  // Approved without a review (the default): recorded as such, like the engine's NO_POLICY.
  if (status === "APPROVED" && before.status === "DRAFT") updates.push(`"approvalBasis" = 'NO_POLICY'`);
  if (status === "DRAFT") updates.push(`"approvalBasis" = null`);
  // Resuming (PAUSED -> RUNNING) clears the suspension markers, so the campaign screen stops
  // showing "kept paused" and a later suspension starts clean.
  if (before.status === "PAUSED" && status === "RUNNING") {
    // The person who launched it has left: the one who resumes it carries the launch on, with their own access.
    const startedBy = (before.launchState as Partial<LaunchState> | null)?.startedBy;
    const takesOver = !!startedBy && !(await activeLauncher(tenantId, startedBy));
    if (takesOver) values.push(user.id);
    updates.push(`"launchState" = nullif((coalesce("launchState", '{}'::jsonb) - 'pausedBySuspension' - 'statusBeforeSuspension' - 'keptPausedAfterSuspension' - 'suspendedDays' - 'launcherLeft' - 'hold' - 'waiting')${takesOver ? ` || jsonb_build_object('startedBy', $${values.length}::text)` : ""}, '{}'::jsonb)`);
  }
  if (options.launchState) {
    values.push(options.launchState);
    updates.push(`"launchState" = $${values.length}`);
  }
  // Status-guarded: a concurrent change (another approver, a launch) makes this a no-op, not a lost update.
  values.push(before.status);
  const guards = [`status = $${values.length}`];
  if (expected) {
    values.push(expected.launchStartedAt ?? "");
    guards.push(`coalesce("launchState"->>'startedAt', '') = $${values.length}`);
  }
  const row = await queryOne<any>(
    `update "MarketingCampaign"
     set ${updates.join(", ")}
     where "tenantId" = $1 and id = $2 and engine = 'LEGACY' and ${guards.join(" and ")}
     returning ${CAMPAIGN_COLUMNS}`,
    values,
  );
  if (!row) throw new Error("CAMPAIGN_STATUS_CHANGED");
  // Through the WhatsApp account: a pause holds what is still queued, Resume lets it go, a stop closes it.
  await whatsAppCampaignStatusChanged(user, before, status);
  const after = row ? await getMarketingCampaignForTenant(user, row.id) : null;
  await createAuditLog(user as any, "UPDATE", "MARKETING_CAMPAIGN", id, before, after, { status }).catch(() => undefined);
  return after;
}

export async function previewMarketingCampaignAudienceForTenant(user: TenantUser, input: Pick<CampaignInput, "audienceType" | "audienceConfig" | "channel" | "fallbackConfig" | "throttlePerMinute" | "quietHours">) {
  await assertTenantModule(user, "MARKETING");
  const channel = normalizeChannel(input.channel);
  // Choosing what to send to, so this person's own role counts (at launch: audienceRefusal).
  if (campaignRecords(input) === "OPPORTUNITIES" && !canUseModule(user, "opportunities")) throw new Error("AUDIENCE_OPPORTUNITIES_NOT_OPEN");
  const records = await resolveAudience(user, normalizeAudienceType(input.audienceType), input.audienceConfig ?? {}, channel, 100);
  // Through the workspace's own WhatsApp account (W11): who gets the template and who is left out, with reasons.
  const accountRoute = whatsAppCampaignRoute({ channel, fallbackConfig: input.fallbackConfig });
  const audience = accountRoute ? await campaignAudience(user, normalizeAudienceType(input.audienceType), input.audienceConfig ?? {}, channel) : null;
  const whatsapp = accountRoute
    ? await checkWhatsAppCampaignAudience(user, { id: "", name: null, channel, fallbackConfig: input.fallbackConfig, throttlePerMinute: input.throttlePerMinute, quietHours: input.quietHours ?? null }, whatsAppAudience(audience))
    : null;

  // "Recommendation surfaces... marketing campaign audience builder" (gap checklist: "NBA
  // recommendation surfaces") -- this screen has no persistent per-record detail view the way
  // Lead/Opportunity detail pages do (confirmed directly: audience preview is a flat,
  // potentially-large recipient sample, not a record workspace), so a per-row expand/collapse
  // is the real surface here: each LEAD-backed sample row gets its own bulk-computed
  // pendingNbaCount (the same lookup the Leads list page's count-chip column already relies
  // on) to render a real NbaCountChip inline, and the frontend expands a row into the exact
  // same NextBestActionPanel every other surface uses, scoped to that recipient's real
  // recordId -- not a bespoke summary-only substitute. The tenant-wide aggregate
  // (recipientsWithPendingNba/sampledLeadCount) stays too, for an at-a-glance read before
  // expanding anything.
  // An opportunity has its student's name and address as its own; nothing else of the lead is shown (the person may not be able to open it).
  const sample = records.items.slice(0, 10).map((item: any) => item.opportunity
    ? { entityType: item.entityType, entityId: item.entityId, recipient: visibleAddress(user as any, item.recipient), record: { name: shownLeadName(user as any, item.record?.name), title: shownOpportunityTitle(user as any, item.opportunity) } }
    : { ...item, recipient: visibleAddress(user as any, item.recipient), record: maskLinkedLead(user as any, item.record) });
  const leadIds = records.items.filter((item: any) => item.entityType === "LEAD").map((item: any) => String(item.entityId));
  const pendingNbaMap = leadIds.length ? await getPendingNbaCountMap(user.tenantId, leadIds) : new Map<string, number>();
  const recipientsWithPendingNba = leadIds.filter((id: string) => (pendingNbaMap.get(id) ?? 0) > 0).length;
  const sampleWithNba = sample.map((item: any) =>
    item.entityType === "LEAD" ? { ...item, pendingNbaCount: pendingNbaMap.get(String(item.entityId)) ?? 0 } : item,
  );

  return { count: records.total, records: campaignRecords(input), sample: sampleWithNba, recipientsWithPendingNba, sampledLeadCount: leadIds.length, ...(whatsapp ? { whatsapp } : {}) };
}

/**
 * A test send. `recipient`: a typed-in address or number (the older routes). `leadId`: one of the person's own
 * leads, for a campaign through the workspace's WhatsApp account (owner's answer 13): a message needs a lead's
 * chat there, so a typed-in number is still refused. `opportunityId`: the same for a campaign to opportunities.
 */
export async function sendMarketingCampaignTestForTenant(user: TenantUser, id: string, recipient: string, leadId?: string | null, requestKey?: string | null, opportunityId?: string | null) {
  const tenantId = requireTenantId(user);
  await assertModuleEnabled(tenantId, "MARKETING", { isPlatformAdmin: user.isPlatformAdmin });
  const campaign = await getMarketingCampaignForTenant(user, id);
  if (!campaign) throw new Error("MARKETING_CAMPAIGN_NOT_FOUND");
  assertLegacyCampaign(campaign);
  if (whatsAppCampaignRoute(campaign)) {
    if (opportunityId) return sendWhatsAppCampaignTest(user, campaign, { opportunityId }, requestKey ?? null);
    if (!leadId) throw new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_NO_TEST", campaignRecords(campaign));
    return sendWhatsAppCampaignTest(user, campaign, leadId, requestKey ?? null);
  }
  if (!recipient) throw new Error("TEST_RECIPIENT_REQUIRED");
  await assertLegacyEmailLaunchAllowed(tenantId, campaign.channel);
  await assertTemplatesSendableForTenant(tenantId, [campaign.templateId]);
  const queued = await queueCommunicationForTenant(user, {
    channel: campaign.channel,
    recipient,
    subject: renderTemplate(await expandSnippetsForTenant(tenantId, campaign.subject ?? ""), { test: true }),
    body: renderTemplate(await expandSnippetsForTenant(tenantId, campaign.body ?? ""), { test: true, name: "Test Recipient", phone: "+919876543210" }),
    templateId: campaign.templateId,
    providerConfigId: campaign.providerConfigId,
    senderIdentityId: campaign.senderIdentityId,
    sourceType: "MARKETING_CAMPAIGN_TEST",
    sourceId: campaign.id,
    // Filled with example values only.
    mergedFields: [],
    payload: { campaignId: campaign.id, test: true },
  });
  return queued;
}

// Launching queues every recipient in the audience (§8 #24: it used to stop at 500, 1,000 or
// 5,000 and still mark the campaign Completed). The audience is read in batches in lead-id order:
// what fits in this request is queued now, and the worker carries on from where it stopped
// (processDueCampaignLaunches) until the campaign is Completed. Someone already queued for this
// campaign is never queued twice, so a retried or continued run can't double-send.
const LAUNCH_BATCH = 200;
const LAUNCH_LEASE_MS = 2 * 60_000;
// This many recipients in a row failing for their own reasons points at the campaign, not them.
const LAUNCH_FAILURE_STREAK = 5;

// Database errors carry a five-character SQLSTATE `code` and network errors an errno name; those,
// and timeouts, are about the system rather than the recipient, so the launch retries them.
function isSystemError(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  // SQLSTATE classes 22 (data exception) and 23 (integrity violation) come from this recipient's
  // values and repeat every retry, so they are recipient errors, not system ones.
  if (typeof code === "string" && /^2[23][0-9A-Z]{3}$/.test(code)) return false;
  if (typeof code === "string" && /^([0-9A-Z]{5}|E[A-Z]+)$/.test(code)) return true;
  return /timeout|timed out|connection terminated|too many clients/i.test(error instanceof Error ? error.message : String(error));
}

// The recipient's own transaction was rolled back; keep a FAILED row per step (in its own
// statement) so later runs skip them instead of retrying forever.
async function recordFailedRecipient(
  tenantId: string,
  campaignId: string,
  item: { entityType: string; entityId: string; recipient: string; leadId?: string },
  steps: Array<{ stepOrder?: number | null; delayMinutes?: number | null }>,
  error: unknown,
  now: Date,
) {
  const message = (error instanceof Error ? error.message : String(error)).slice(0, 500);
  for (const step of steps) {
    const stepOrder = Math.max(1, Number(step.stepOrder ?? 1));
    await query(
      `insert into "MarketingCampaignRecipient"
        (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "stepOrder", metadata, "createdAt", "updatedAt")
       values ($1, $2, $3, $4, $5, $6, 'FAILED', $7, $8, $9, $9)
       on conflict ("campaignId", "entityType", "entityId", "stepOrder") where "runId" is null do nothing`,
      [randomUUID(), tenantId, campaignId, item.entityType, item.entityId, item.recipient, stepOrder,
        { stepOrder, error: message, failedAt: now.toISOString(), ...(item.leadId ? { leadId: item.leadId } : {}) }, now.toISOString()],
    );
  }
}

type LaunchState = {
  startedBy: string;
  startedAt: string;
  total: number;
  queued: number;
  afterId: string | null;
  done: boolean;
  leaseUntil?: string | null;
  completedAt?: string | null;
};

export async function launchMarketingCampaignForTenant(user: TenantUser, id: string) {
  const tenantId = requireTenantId(user);
  await assertModuleEnabled(tenantId, "MARKETING", { isPlatformAdmin: user.isPlatformAdmin });
  const campaign = await getMarketingCampaignForTenant(user, id);
  if (!campaign) throw new Error("MARKETING_CAMPAIGN_NOT_FOUND");
  assertLegacyCampaign(campaign);
  if (!["APPROVED", "SCHEDULED", "RUNNING"].includes(campaign.status)) {
    throw new Error("CAMPAIGN_MUST_BE_APPROVED_BEFORE_LAUNCH");
  }
  await assertLegacyEmailLaunchAllowed(tenantId, campaign.channel);
  await assertTemplatesSendableForTenant(tenantId, [campaign.templateId, ...(campaign.steps ?? []).map((step: any) => step.templateId)]);
  // Not for one already running: launching it again only carries it on.
  if (campaign.status !== "RUNNING") {
    const refused = await audienceRefusal({ ...user, tenantId }, { ...(campaign.audienceConfig ?? {}), type: campaign.audienceType }, [campaign.createdBy, campaign.updatedBy, campaign.submittedBy]);
    if (refused) throw new Error(refused);
  }
  await assertWhatsAppCampaignLaunchable(user, campaign);
  // The audience first: if it can't be worked out, the campaign isn't marked running.
  const audience = await campaignAudience(user, campaign.audienceType, campaign.audienceConfig ?? {}, campaign.channel);
  const total = await countCampaignAudience(user, audience);
  const current = campaign.launchState as LaunchState | null;
  let alreadyLaunched = false;
  // A launch that is still going carries on; otherwise this starts one. The status change and the new launch
  // state are one guarded write (final-gate R2): if another request or the worker started a launch since this
  // request read the campaign, nothing is reset and this request joins that launch instead of failing.
  if (campaign.status !== "RUNNING" || !current || current.done) {
    const state: LaunchState = { startedBy: user.id, startedAt: new Date().toISOString(), total, queued: 0, afterId: null, done: false, leaseUntil: null };
    try {
      await updateMarketingCampaignStatusForTenant(user, id, "RUNNING", { launchState: state, expect: { status: campaign.status, launchStartedAt: launchStartedAt(campaign) } });
    } catch (error) {
      if (!(error instanceof Error && error.message === "CAMPAIGN_STATUS_CHANGED")) throw error;
      const latest = await getMarketingCampaignForTenant(user, id, { figures: false });
      const joined = Boolean(latest && ["RUNNING", "COMPLETED"].includes(latest.status) && latest.launchState && launchStartedAt(latest) !== launchStartedAt(campaign));
      if (!joined) throw error; // paused, cancelled or edited meanwhile: a real conflict
      alreadyLaunched = true;
    }
  }
  const run = await continueCampaignLaunch(user, id, { timeBudgetMs: 20_000 });
  let inProgress = !run.done;
  if (inProgress) {
    // Another runner of the same launch may hold the lease, or may have finished it already.
    const latest = await getMarketingCampaignForTenant(user, id, { figures: false });
    inProgress = latest?.status === "RUNNING" && !(latest.launchState as LaunchState | null)?.done;
  }
  const stats = await campaignStats(tenantId, [id]);
  return { queued: run.queued, totalAudience: total, inProgress, ...(alreadyLaunched ? { alreadyLaunched: true } : {}), stats: stats.get(id) ?? defaultStats() };
}

function launchStartedAt(campaign: { launchState?: unknown }): string | null {
  const state = campaign.launchState as Partial<LaunchState> | null | undefined;
  return typeof state?.startedAt === "string" ? state.startedAt : null;
}

// Queues the next batches of a running launch, for up to `timeBudgetMs`. Only one run at a time
// (a lease on the campaign row); stops if the campaign is paused or cancelled meanwhile.
async function continueCampaignLaunch(user: TenantUser, id: string, options: { timeBudgetMs: number }) {
  const tenantId = requireTenantId(user);
  const startedAt = Date.now();
  const lease = async () => queryOne<{ launchState: LaunchState }>(
    `update "MarketingCampaign"
     set "launchState" = jsonb_set("launchState", '{leaseUntil}', to_jsonb($3::text))
     where "tenantId" = $1 and id = $2 and status = 'RUNNING' and "launchState" is not null
       and ("launchState"->>'done') = 'false'
       and (coalesce("launchState"->>'leaseUntil', '') = '' or ("launchState"->>'leaseUntil')::timestamptz < now())
     returning "launchState"`,
    [tenantId, id, new Date(Date.now() + LAUNCH_LEASE_MS).toISOString()],
  );
  const claimed = await lease();
  if (!claimed) return { queued: 0, done: false };
  let state = claimed.launchState;

  const campaign = await getMarketingCampaignForTenant(user, id, { figures: false });
  if (!campaign) return { queued: 0, done: false };
  const audience = await campaignAudience(user, campaign.audienceType, campaign.audienceConfig ?? {}, campaign.channel);
  // Snippets expand once in the campaign's own text, before each recipient's values are filled in.
  const campaignSubject = await expandSnippetsForTenant(tenantId, campaign.subject ?? "");
  const campaignBody = await expandSnippetsForTenant(tenantId, campaign.body ?? "");
  const stepText = new Map<unknown, { subject: string | null; body: string | null }>();
  for (const step of campaign.steps ?? []) {
    stepText.set(step, {
      subject: step.subject == null ? null : await expandSnippetsForTenant(tenantId, step.subject),
      body: step.body ? await expandSnippetsForTenant(tenantId, step.body) : null,
    });
  }

  // Messages this launch queues (and the activities logged for them) say "Campaign: <name>".
  const sender = { ...user, changeSource: { kind: "CAMPAIGN" as const, id: campaign.id, label: campaign.name ?? null } };
  let queuedThisRun = 0;
  let done = false;
  const failureStreak: Array<{ entityType: string; entityId: string }> = [];
  // Through the workspace's own WhatsApp account (W11): each lead gets a message in its chat, a minute's
  // worth a round (marketing-whatsapp.ts). The lease, the error note and the completion below are shared.
  const accountRoute = !!whatsAppCampaignRoute(campaign);
  try {
    if (accountRoute) {
      const fed = await feedWhatsAppCampaign(user, campaign, state, whatsAppAudience(audience), options);
      // Paused, stopped or held meanwhile: nothing more to write.
      if (fed.stopped) return { queued: fed.queued, done: false };
      state = fed.state;
      queuedThisRun = fed.queued;
      done = fed.done;
    }
    while (!accountRoute) {
      const batch = await campaignAudienceBatch(user, audience, campaign.channel, state.afterId, LAUNCH_BATCH);
      if (!batch.items.length && !batch.lastId) {
        done = true;
        break;
      }
      // Already queued for this campaign (an earlier, interrupted run): skip.
      const already = new Set((await query<{ entityId: string }>(
        `select distinct "entityId" from "MarketingCampaignRecipient" where "tenantId" = $1 and "campaignId" = $2 and "entityId" = any($3::text[])`,
        [tenantId, id, batch.items.map((item: any) => String(item.entityId))],
      )).map((row) => row.entityId));
      const students = await studentsReached(tenantId, id, batch.items);
      const now = new Date();
      let queued = 0;
      for (const item of batch.items) {
        if (already.has(String(item.entityId)) || (item.opportunity && !students.next(item))) continue;
        // An opportunity's message can also use its own values, those of this very opportunity.
        const own = item.opportunity ? await withTransaction({ id: user.id, tenantId }, (tx) => opportunityTokens(tx, tenantId, { id: item.entityId, leadId: item.leadId })) : {};
        const tokens = await leadTokens(tenantId, item.record, { ...own, ...(campaign.tokens ?? {}) });
        const steps = campaign.campaignType === "DRIP" && campaign.steps?.length
          ? campaign.steps
          : [{ stepOrder: 1, delayMinutes: 0, channel: campaign.channel, templateId: campaign.templateId, subject: null, body: null }];
        // One transaction per recipient: their recipient rows and messages are written together,
        // each message with its final send time. A restart therefore can't leave a message without
        // its recipient row (which queued the person again) or a later drip step due "now", and a
        // failure here rolls back only this person. The unique (campaign, record, step) key turns
        // a repeat into a no-op.
        try {
          queued += await withTransaction({ id: user.id, tenantId }, async (tx) => {
            let queuedForRecipient = 0;
            for (const step of steps) {
              const stepOrder = Math.max(1, Number(step.stepOrder ?? 1));
              const delayMinutes = Math.max(0, Number(step.delayMinutes ?? 0));
              const slot = await queryOne<{ id: string }>(
                `insert into "MarketingCampaignRecipient"
                  (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, "stepOrder", metadata, "createdAt", "updatedAt")
                 values ($1, $2, $3, $4, $5, $6, 'PENDING', $7, $8, $9, $9)
                 on conflict ("campaignId", "entityType", "entityId", "stepOrder") where "runId" is null do nothing
                 returning id`,
                [
                  randomUUID(), tenantId, campaign.id, item.entityType, item.entityId, item.recipient, stepOrder,
                  { queuedAt: now.toISOString(), stepOrder, delayMinutes, ...(item.leadId ? { leadId: item.leadId } : {}) }, now.toISOString(),
                ],
                tx,
              );
              if (!slot) continue; // queued by an earlier or concurrent run
              const stepChannel = normalizeChannel(step.channel || campaign.channel);
              const subjectText = stepText.get(step)?.subject ?? campaignSubject;
              const bodyText = stepText.get(step)?.body || campaignBody;
              const templateId = step.templateId || campaign.templateId;
              const outbox = await queueCommunicationForTenant(sender, {
                channel: stepChannel,
                recipient: item.recipient,
                subject: renderTemplate(subjectText, tokens, {}, stepChannel === "EMAIL" ? "header" : "none"),
                body: renderTemplate(bodyText, tokens, {}, "none"), // email goes out as text/plain
                tokens,
                // With a template only the campaign's subject can still be used, when the template has none.
                mergedFields: mergedTokenFields([subjectText, templateId ? null : bodyText], tokens),
                templateId,
                // A step on another channel than the campaign's uses that channel's defaults.
                providerConfigId: stepChannel === normalizeChannel(campaign.channel) ? campaign.providerConfigId : null,
                senderIdentityId: stepChannel === normalizeChannel(campaign.channel) ? campaign.senderIdentityId : null,
                sourceType: "MARKETING_CAMPAIGN",
                sourceId: campaign.id,
                entityType: item.entityType,
                entityId: item.entityId,
                payload: { campaignId: campaign.id, stepOrder, utmDefaults: campaign.utmDefaults ?? {} },
                scheduledAt: new Date(now.getTime() + delayMinutes * 60_000).toISOString(),
              }, tx);
              await query(
                `update "MarketingCampaignRecipient" set status = $1, "outboxId" = $2, "updatedAt" = $3 where id = $4`,
                [outbox.status === "SUPPRESSED" ? "SUPPRESSED" : "QUEUED", outbox.id, now.toISOString(), slot.id],
                tx,
              );
              queuedForRecipient += 1;
            }
            return queuedForRecipient;
          });
        } catch (error) {
          // A system error (database connection, deadlock, timeout) stops the run and is retried
          // as it is. Anything else is about this person: mark them FAILED and carry on.
          if (isSystemError(error)) throw error;
          // The template was rejected, or needs approval now: nobody's own problem, so nobody is marked failed.
          const refusal = templateRefusal(error);
          if (refusal) {
            await pauseRunningCampaign({ id, tenantId }, {
              state: { hold: { reason: refusal, at: new Date().toISOString() }, leaseUntil: null, lastError: refusal }, event: "CAMPAIGN_TEMPLATE_REFUSED",
              why: refusal === "TEMPLATE_REJECTED" ? "because its template was rejected. Open it to see what to do." : "because its template isn't approved. Once it is approved, resume the campaign to send the rest.",
            });
            return { queued: queuedThisRun + queued, done: false };
          }
          await recordFailedRecipient(tenantId, campaign.id, item, steps, error, now);
          // An unparseable phone is this person's own, repeatable problem: skipped, and it says
          // nothing about the campaign, so it must not count toward the failing streak.
          if (error instanceof PhoneValidationError) continue;
          failureStreak.push({ entityType: item.entityType, entityId: String(item.entityId) });
          if (failureStreak.length >= LAUNCH_FAILURE_STREAK) {
            // The cause is probably the campaign (template, sender, content): undo the streak's
            // FAILED rows so fixing it and relaunching retries those people.
            await query(
              `delete from "MarketingCampaignRecipient"
               where "tenantId" = $1 and "campaignId" = $2 and status = 'FAILED'
                 and ("entityType", "entityId") in (select * from unnest($3::text[], $4::text[]))`,
              [tenantId, campaign.id, failureStreak.map((r) => r.entityType), failureStreak.map((r) => r.entityId)],
            );
            throw new Error(`CAMPAIGN_RECIPIENTS_FAILING: ${error instanceof Error ? error.message : String(error)}`);
          }
          continue;
        }
        failureStreak.length = 0;
      }
      queuedThisRun += queued;
      state = { ...state, queued: state.queued + queued, afterId: batch.lastId, leaseUntil: new Date(Date.now() + LAUNCH_LEASE_MS).toISOString() };
      const saved = await queryOne<{ id: string }>(
        `update "MarketingCampaign" set "launchState" = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2 and status = 'RUNNING' returning id`,
        [tenantId, id, state],
      );
      // Paused or cancelled meanwhile: stop here.
      if (!saved) return { queued: queuedThisRun, done: false };
      if (!batch.lastId) {
        done = true;
        break;
      }
      if (Date.now() - startedAt > options.timeBudgetMs) break;
    }
  } catch (error) {
    // Kept for the campaign page; the lease runs out and the worker tries again.
    await query(
      `update "MarketingCampaign" set "launchState" = "launchState" || $3::jsonb where "tenantId" = $1 and id = $2`,
      [tenantId, id, { lastError: error instanceof Error ? error.message : String(error), lastErrorAt: new Date().toISOString() }],
    ).catch(() => undefined);
    throw error;
  }

  if (done) {
    // Only while it is still running: a pause that landed during this round must not leave a paused campaign
    // marked done (after Resume it would stay "running" for ever and never be picked up again).
    const marked = await queryOne<{ id: string }>(`update "MarketingCampaign" set "launchState" = $3 where "tenantId" = $1 and id = $2 and status = 'RUNNING' returning id`, [tenantId, id, { ...state, done: true, leaseUntil: null, completedAt: new Date().toISOString() }]);
    if (!marked) return { queued: queuedThisRun, done: false };
    try {
      await updateMarketingCampaignStatusForTenant(user, id, "COMPLETED");
    } catch (error) {
      // Final-gate R2: another runner of this same launch (a request racing the worker) completed it first.
      // That is the outcome this run wanted: a no-op, not a failure. Anything else is still an error.
      if (!(error instanceof Error && error.message === "CAMPAIGN_STATUS_CHANGED")) throw error;
      const latest = await getMarketingCampaignForTenant(user, id, { figures: false });
      if (latest?.status !== "COMPLETED") throw error;
    }
  } else {
    await query(`update "MarketingCampaign" set "launchState" = jsonb_set("launchState", '{leaseUntil}', 'null'::jsonb) where "tenantId" = $1 and id = $2`, [tenantId, id]);
  }
  return { queued: queuedThisRun, done };
}

const templateRefusal = (error: unknown) => {
  const code = error instanceof Error ? error.message : "";
  return code === "TEMPLATE_REJECTED" || code === "TEMPLATE_NOT_APPROVED" ? code : null;
};

/**
 * The person whose access the launch uses has left. It used to be skipped on every run: five such
 * campaigns stopped every launch in the CRM, and nobody was told (BE-16). It is paused, and the admins
 * hear about it; whoever resumes it takes the launch over (updateMarketingCampaignStatusForTenant).
 */
const pauseCampaignWithoutLauncher = (row: { id: string; tenantId: string }) => pauseRunningCampaign(row, {
  state: { lastError: "CAMPAIGN_LAUNCHER_LEFT", launcherLeft: true }, event: "CAMPAIGN_LAUNCHER_LEFT",
  why: "because the person who launched it no longer has an account. Resume it to send the rest.",
});

/** A campaign that can't go on is paused, and the admins are told why. */
async function pauseRunningCampaign(row: { id: string; tenantId: string }, stop: { state: Record<string, unknown>; event: string; why: string }) {
  await runWithTenantContext({ tenantId: row.tenantId, userId: null, roleId: null }, async () => {
    const paused = await queryOne<{ name: string | null }>(
      `update "MarketingCampaign" set status = 'PAUSED', "launchState" = "launchState" || $3::jsonb, "updatedAt" = now()
       where "tenantId" = $1 and id = $2 and status = 'RUNNING' returning name`,
      [row.tenantId, row.id, { ...stop.state, lastErrorAt: new Date().toISOString() }]);
    if (!paused) return;
    const admins = await query<{ id: string }>(
      `select u.id from "User" u join "Role" r on r.id = u."roleId"
       where u."tenantId" = $1 and u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and ${TENANT_ADMIN_ROLE_SQL}`, [row.tenantId]);
    for (const admin of admins) {
      await createUserNotification({
        tenantId: row.tenantId, userId: admin.id, category: "MARKETING", title: "A campaign was paused",
        message: `"${paused.name ?? "A campaign"}" was paused before everyone got it, ${stop.why}`,
        data: { event: stop.event, campaignId: row.id },
      }).catch(() => undefined);
    }
  });
}

// The person who launched a campaign, or null once their account is off, removed or no longer in this workspace.
async function activeLauncher(tenantId: string, userId: string) {
  const person = await getActingUserById(userId) as (Awaited<ReturnType<typeof getActingUserById>> & { status?: string | null; deletedAt?: unknown }) | null;
  return person && person.tenantId === tenantId && !person.deletedAt && (person.status ?? "ACTIVE") === "ACTIVE" ? person : null;
}

// Worker: carries on launches that didn't finish in their request, as the person who launched.
export async function processDueCampaignLaunches(limit = 5, timeBudgetMs = 45_000) {
  const due = await queryAsSystem<{ id: string; tenantId: string; startedBy: string; channel: string; fallbackConfig: unknown }>(
    `select c.id, c."tenantId", c."launchState"->>'startedBy' as "startedBy", c.channel, c."fallbackConfig"
     from "MarketingCampaign" c
     join "Tenant" t on t.id = c."tenantId" and t.status = 'ACTIVE'
     where c.status = 'RUNNING' and c.engine = 'LEGACY' and (c."launchState"->>'done') = 'false'
       and (coalesce(c."launchState"->>'leaseUntil', '') = '' or (c."launchState"->>'leaseUntil')::timestamptz < now())
     order by c."updatedAt" asc
     limit $1`,
    [limit],
  );
  let processed = 0;
  for (const row of due) {
    const launcher = await activeLauncher(row.tenantId, row.startedBy);
    if (!launcher) {
      await pauseCampaignWithoutLauncher(row).catch((error) => console.error("Couldn't pause a campaign whose launcher left", { campaignId: row.id, error: redactForLog(error instanceof Error ? error.message : String(error)) }));
      continue;
    }
    // A campaign through the WhatsApp account runs inside its workspace, like every other WhatsApp job.
    const run = () => continueCampaignLaunch(launcher as TenantUser, row.id, { timeBudgetMs });
    await (whatsAppCampaignRoute(row) ? runWithTenantContext({ tenantId: row.tenantId, userId: launcher.id, roleId: (launcher as { roleId?: string | null }).roleId ?? null }, run) : run()).catch((error) => {
      console.error("Campaign launch batch failed", { campaignId: row.id, error: redactForLog(error instanceof Error ? error.message : String(error)) });
    });
    processed += 1;
  }
  return { processed };
}

type CampaignAudience =
  | { kind: "manual"; items: Array<{ entityType: string; entityId: string; recipient: string; record: Record<string, unknown> }> }
  | { kind: "leads"; query: LeadAudienceQuery }
  | ({ kind: "opportunities" } & OpportunityAudience)
  | { kind: "none" };

/** The audience of a campaign through the WhatsApp account: leads or opportunities, or nobody. */
const whatsAppAudience = (audience: CampaignAudience | null) => (audience?.kind === "leads" || audience?.kind === "opportunities" ? audience : null);

/**
 * Opportunities: one message for each student, so of two opportunities of one lead, or of two leads with one
 * address, the first gets it (owner decision, 27 Dec 2026). `next`: false when this campaign has already gone
 * to that lead or address, in this batch or an earlier one.
 */
async function studentsReached(tenantId: string, campaignId: string, items: Array<{ entityId: string; recipient: string; leadId?: string; opportunity?: unknown }>) {
  const opportunities = items.filter((item) => item.opportunity);
  const rows = opportunities.length ? await query<{ leadId: string | null; recipient: string }>(
    `select distinct metadata ->> 'leadId' as "leadId", recipient from "MarketingCampaignRecipient" where "tenantId" = $1 and "campaignId" = $2 and (metadata ->> 'leadId' = any($3::text[]) or recipient = any($4::text[]))`,
    [tenantId, campaignId, opportunities.map((item) => item.leadId), opportunities.map((item) => item.recipient)]) : [];
  const reached = new Set(rows.flatMap((row) => [`lead:${row.leadId}`, `to:${row.recipient}`]));
  return {
    next(item: { recipient: string; leadId?: string }) {
      const keys = [`lead:${item.leadId}`, `to:${item.recipient}`];
      if (keys.some((key) => reached.has(key))) return false;
      for (const key of keys) reached.add(key);
      return true;
    },
  };
}

// Who a campaign goes to. Manual recipients are listed in the campaign; a lead list or saved view
// is read in batches (campaignAudienceBatch), all of it.
async function campaignAudience(user: TenantUser, audienceType: AudienceType, audienceConfig: Record<string, any>, channel: Channel): Promise<CampaignAudience> {
  if (audienceType === "MANUAL") {
    const recipients = Array.isArray(audienceConfig.recipients) ? audienceConfig.recipients : [];
    const items = recipients
      .map((recipient, index) => normalizeRecipient(channel, recipient) ? ({
        entityType: "MANUAL",
        entityId: `manual-${index + 1}`,
        recipient: normalizeRecipient(channel, recipient)!,
        record: { name: "Manual Recipient" },
      }) : null)
      .filter(Boolean) as any[];
    return { kind: "manual", items };
  }

  if (audienceType === "LEAD_LIST" && audienceConfig.leadListId) {
    const listQuery = await leadAudienceForList(user, String(audienceConfig.leadListId));
    return listQuery ? { kind: "leads", query: listQuery } : { kind: "none" };
  }

  if (audienceType === "SAVED_VIEW" && audienceConfig.savedViewId) {
    const view = await queryOne<any>(
      `select config
       from "CustomReport"
       where "tenantId" = $1 and id = $2 and "chartType" = 'SAVED_VIEW' and "deletedAt" is null
       limit 1`,
      [requireTenantId(user), String(audienceConfig.savedViewId)],
    );
    // A view that's gone or archived used to fall through to "no filters", i.e. every lead.
    if (!view) throw new Error("AUDIENCE_VIEW_NOT_FOUND");
    const tabs = Array.isArray(view?.config?.tabs) ? view.config.tabs : [];
    // The view's opportunities tab, when the campaign says so: an opportunity has its own phone and email
    // (owner decision, 27 Dec 2026), so whether its lead can be opened plays no part.
    if (audienceConfig.module === "OPPORTUNITIES") {
      const tab = tabs.find((item: any) => String(item.module).toUpperCase() === "OPPORTUNITIES");
      if (!tab) return { kind: "none" };
      const asked = toServerQuery("OPPORTUNITIES", tab.filters);
      if (!asked.ok) throw Object.assign(new Error("AUDIENCE_FILTER_UNSUPPORTED"), { field: asked.field });
      return { kind: "opportunities", filters: asked.group ? [asked.group] as any : null };
    }
    // Otherwise only the view's leads tab; another module's filters don't apply to leads.
    const leadTab = tabs.find((tab: any) => String(tab.module).toUpperCase() === "LEADS");
    if (!leadTab) return { kind: "none" };
    // The view's filters exactly as the Smart View applies them, and strict: a condition the
    // server can't apply stops the send instead of being skipped (which would message more
    // people than the view shows).
    const translated = toServerQuery("LEADS", leadTab.filters);
    if (!translated.ok) throw Object.assign(new Error("AUDIENCE_FILTER_UNSUPPORTED"), { field: translated.field });
    return { kind: "leads", query: { filters: translated.group ? [translated.group] as any : null, strictFilters: true } };
  }

  return { kind: "none" };
}

async function countCampaignAudience(user: TenantUser, audience: CampaignAudience) {
  if (audience.kind === "manual") return audience.items.length;
  if (audience.kind === "leads") return countLeadAudienceForTenant(user, audience.query);
  if (audience.kind === "opportunities") return countOpportunityAudienceForTenant(user as never, audience.filters);
  return 0;
}

// The next batch after `afterId` (leads or opportunities in id order; manual recipients all at once). `lastId` is
// null once there is nothing after this batch. Leads with no address for the channel are skipped.
async function campaignAudienceBatch(user: TenantUser, audience: CampaignAudience, channel: Channel, afterId: string | null, limit: number) {
  if (audience.kind === "manual") return { items: afterId ? [] : audience.items, lastId: null as string | null };
  if (audience.kind === "opportunities") {
    const page = await opportunityAudiencePage(user as never, audience, afterId, limit);
    // `record`: the lead, for the message's own values. It is never shown.
    const items = page.items.flatMap(({ id, title, typeId, leadId, lead }) => {
      const recipient = normalizeRecipient(channel, lead?.[recipientFieldForChannel(channel)]);
      return recipient ? [{ entityType: "OPPORTUNITY", entityId: id, leadId, recipient, record: lead, opportunity: { title, typeId } }] : [];
    });
    return { items: items as any[], lastId: page.lastId };
  }
  if (audience.kind !== "leads") return { items: [] as any[], lastId: null as string | null };
  const leads = await listLeadAudiencePageForTenant(user, audience.query, afterId, limit);
  const items = leadsToRecipients(leads, channel, leads.length, leads.length).items;
  return { items, lastId: leads.length === limit ? String(leads[leads.length - 1].id) : null };
}

// The audience size and a sample (the audience preview).
async function resolveAudience(user: TenantUser, audienceType: AudienceType, audienceConfig: Record<string, any>, channel: Channel, limit: number) {
  const audience = await campaignAudience(user, audienceType, audienceConfig, channel);
  const total = await countCampaignAudience(user, audience);
  const batch = await campaignAudienceBatch(user, audience, channel, null, limit);
  return { total, items: batch.items.slice(0, limit) };
}

function leadsToRecipients(leads: any[], channel: Channel, limit: number, total: number) {
  const field = recipientFieldForChannel(channel);
  const items = leads
    .map((lead) => {
      const recipient = normalizeRecipient(channel, lead[field]);
      if (!recipient) return null;
      return { entityType: "LEAD", entityId: lead.id, recipient, record: lead };
    })
    .filter(Boolean) as any[];
  return { total, items: items.slice(0, limit) };
}
