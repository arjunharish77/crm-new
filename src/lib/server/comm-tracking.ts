import { createHash, randomUUID } from "crypto";
import type { Queryable } from "@/lib/db/query";
import { logEvent } from "@/lib/server/logger";
import { syncMessageTimeline } from "@/lib/server/comm-timeline";
import { analyticsTenantScope, cohortHour } from "@/lib/server/comm-analytics-scope";
import { decodeClickToken, decodeOpenToken } from "@/lib/server/comm-tracking-token";
import { templateHtmlForDelivery } from "@/lib/communication-html/template-pipeline";
import { catalogueEntriesFromTemplate, destinationMatchesCatalogue, type CatalogueEntry } from "@/lib/communication-analytics/link-catalogue";
import { CLICK_DEDUPE_SECONDS, OPEN_DEDUPE_SECONDS, classifyTrackingRequest, dedupeWindow, linkBurst, LINK_BURST_SECONDS, type AutomationReason } from "@/lib/communication-analytics/automation";
import { ATTRIBUTION_MODEL } from "@/lib/communication-analytics/metrics";

// Communications P3 WP-3L (P3_PLAN §6.12; LEDGER P3-01 Q7, Q15): what the CRM's own tracking endpoints do.
//
// recordClick (GET /t/c/<token>):
//   1. Open the token (AES-GCM, tenant + message + link + destination). Anything else: NOT_FOUND.
//   2. In the token's workspace (row security when ENFORCE_TENANT_RLS=true): the message must exist, be a
//      COMM_SERVICE email and be MARKETING. Never a redirect for auth/system/transactional/business mail.
//   3. The link catalogue of the message's campaign variant (or template) is built if missing (append-only,
//      deterministic, the send path's own link policy) and the token's link must be catalogued as TRACKED
//      with the same scheme, host, port and path as the destination. Otherwise: NOT_FOUND, no redirect.
//   4. Bot heuristics. HEAD is answered with the redirect and records nothing.
//   5. Idempotent recording: a repeat from the same client within 10 seconds is one event (a unique dedupe
//      key per window, plus a look at the previous window's key). A burst of several links within seconds
//      flags the whole burst as automated.
//   6. In the same transaction: a PROVIDER CLICK row in the message's timeline (CommunicationMessageEvent,
//      read by WP-3I's A/B results and resend audience), the cohort bucket is marked dirty, and a human-like click on a message
//      linked to a lead (or an opportunity's lead) writes one COMMUNICATION_CLICK attribution touch
//      (MarketingAttributionTouch, keyed by the event id). Flagged clicks write none; a click flagged
//      later by a burst has its touch removed.
//   7. The redirect target is exactly the destination inside the token.
// recordOpen (GET /t/o/<token>): the same message checks; one event (and one timeline OPEN row) per message, client and minute;
// opens are estimates (image proxies counted, not flagged). The pixel is always answered.
//
// Logs carry fixed codes only: never the token, a URL, an address or an id from the token.

export type TrackingRequestMeta = {
  method: string;
  userAgent: string | null;
  ip: string | null;
  purpose?: string | null;
  secPurpose?: string | null;
  xMoz?: string | null;
};

export type ClickOutcome =
  | { outcome: "REDIRECT"; destination: string; recorded: boolean; suspectedAutomated: boolean }
  | { outcome: "NOT_FOUND" }
  | { outcome: "UNAVAILABLE" };
export type OpenOutcome = { outcome: "RECORDED" | "DUPLICATE" | "IGNORED" | "UNAVAILABLE" };

type MessageFacts = {
  id: string; dispatcher: string; channel: string; category: string | null; templateId: string | null;
  campaignRunId: string | null; campaignVariantKey: string | null; acceptedAt: Date | null; createdAt: Date;
  entityType: string | null; entityId: string | null; versionId: string | null; campaignId: string | null; campaignName: string | null;
  entryPoint: string | null;
  /** 22 Dec 2026: what a non-campaign email tracks, and whether its links are catalogued per email. */
  openTracking: boolean | null; clickTracking: boolean | null; linkCatalogue: string | null;
};

async function loadMessage(tx: Queryable, tenantId: string, messageId: string): Promise<MessageFacts | null> {
  const row = (await tx.query<MessageFacts>(
    `select o.id, o.dispatcher, o.channel, o.category, o."entryPoint", o."templateId",
            (o.payload->>'openTracking')::boolean as "openTracking", (o.payload->>'clickTracking')::boolean as "clickTracking", o.payload->>'linkCatalogue' as "linkCatalogue", o."campaignRunId", o."campaignVariantKey", o."acceptedAt", o."createdAt",
            o."entityType", o."entityId", r."versionId", r."campaignId", c.name as "campaignName"
       from "CommunicationOutbox" o
       left join "MarketingCampaignRun" r on r."tenantId" = o."tenantId" and r.id = o."campaignRunId"
       left join "MarketingCampaign" c on c."tenantId" = r."tenantId" and c.id = r."campaignId"
      where o."tenantId" = $1 and o.id = $2`,
    [tenantId, messageId])).rows[0];
  // Marketing mail (campaigns, and marketing mail sent before 22 Dec 2026), and (22 Dec 2026) every
  // workspace email that recorded tracking at send. Platform sign-in/system mail never carries a token.
  if (!row || row.dispatcher !== "COMM_SERVICE" || row.channel !== "EMAIL") return null;
  if (row.category !== "MARKETING" && !row.openTracking && !row.clickTracking) return null;
  return row;
}

type CatalogueScope = { scopeKind: "CAMPAIGN_VARIANT" | "TEMPLATE" | "MESSAGE"; scopeId: string; variantKey: string; templateId: string; purpose: string; tracking?: boolean; utm?: Record<string, unknown> };

/** Where a message's links are catalogued: its campaign version + variant, or its template outside a campaign. */
async function catalogueScopeFor(tx: Queryable, tenantId: string, message: MessageFacts): Promise<CatalogueScope | null> {
  // 0208: a non-campaign email's links were catalogued from its own HTML at send (never rebuilt here).
  if (message.linkCatalogue === "MESSAGE") {
    return { scopeKind: "MESSAGE", scopeId: message.id, variantKey: "-", templateId: message.templateId ?? "", purpose: message.category ?? "" };
  }
  if (message.campaignRunId && message.versionId) {
    const variantKey = message.campaignVariantKey ?? "A";
    const row = (await tx.query<{ templateId: string | null; content: Record<string, any> }>(
      `select va."templateId", v.content
         from "MarketingCampaignVersion" v
         left join "MarketingCampaignVariant" va on va."tenantId" = v."tenantId" and va."versionId" = v.id and va."variantKey" = $3
        where v."tenantId" = $1 and v.id = $2`,
      [tenantId, message.versionId, variantKey])).rows[0];
    if (!row) return null;
    const contentVariant = Array.isArray(row.content?.variants) ? row.content.variants.find((v: any) => v?.key === variantKey) : null;
    const templateId = row.templateId ?? contentVariant?.templateId ?? message.templateId;
    if (!templateId) return null;
    return {
      scopeKind: "CAMPAIGN_VARIANT", scopeId: message.versionId, variantKey, templateId,
      purpose: String(row.content?.category ?? "MARKETING"),
      tracking: String(row.content?.trackingMode ?? "ON") !== "OFF",
      utm: row.content?.utmDefaults && typeof row.content.utmDefaults === "object" ? row.content.utmDefaults : {},
    };
  }
  if (!message.templateId) return null;
  return { scopeKind: "TEMPLATE", scopeId: message.templateId, variantKey: "-", templateId: message.templateId, purpose: message.category ?? "MARKETING" };
}

export type CatalogueRow = CatalogueEntry & { id: string; scopeKind: string; scopeId: string; variantKey: string };

/** Builds (append-only, idempotent) and returns the catalogue of one scope. Empty when the template has no HTML. */
export async function ensureLinkCatalogue(tx: Queryable, tenantId: string, scope: CatalogueScope): Promise<CatalogueRow[]> {
  const existing = await readCatalogue(tx, tenantId, scope);
  if (existing.length) return existing;
  // Exactly the inputs the send path uses (comm-send-intent.ts loadContent), so link keys line up.
  const template = (await tx.query<{ editorType: string | null; htmlBody: string | null; textBody: string | null }>(
    `select "editorType", "htmlBody", "textBody" from "CommunicationTemplate" where "tenantId" = $1 and id = $2`,
    [tenantId, scope.templateId])).rows[0];
  const html = template ? templateHtmlForDelivery({ editorType: template.editorType ?? "plain", htmlBody: template.htmlBody, textBody: template.textBody }) : null;
  if (!html) return [];
  const entries = catalogueEntriesFromTemplate(html, { purpose: scope.purpose, tracking: scope.tracking, utm: scope.utm ?? null });
  for (const entry of entries) {
    await tx.query(
      `insert into "CommunicationLinkCatalogue"
         (id, "tenantId", "scopeKind", "scopeId", "variantKey", "templateId", "linkKey", kind, label, "sanitizedUrl", "redirectBase", tracked, decision)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       on conflict ("tenantId", "scopeKind", "scopeId", "variantKey", "linkKey") do nothing`,
      [`lc_${randomUUID().replace(/-/g, "")}`, tenantId, scope.scopeKind, scope.scopeId, scope.variantKey, scope.templateId, entry.linkKey, entry.kind,
        entry.label, entry.sanitizedUrl, entry.redirectBase, entry.tracked, entry.decision]);
  }
  return readCatalogue(tx, tenantId, scope);
}

async function readCatalogue(tx: Queryable, tenantId: string, scope: Pick<CatalogueScope, "scopeKind" | "scopeId" | "variantKey">): Promise<CatalogueRow[]> {
  return (await tx.query<CatalogueRow>(
    `select id, "scopeKind", "scopeId", "variantKey", "linkKey", kind, label, "sanitizedUrl", "redirectBase", tracked, decision
       from "CommunicationLinkCatalogue" where "tenantId" = $1 and "scopeKind" = $2 and "scopeId" = $3 and "variantKey" = $4
      order by "linkKey"`,
    [tenantId, scope.scopeKind, scope.scopeId, scope.variantKey])).rows;
}

function clientKey(meta: TrackingRequestMeta) {
  // Used only inside the dedupe hash; the IP address and user agent are never stored.
  return createHash("sha256").update(`${meta.ip ?? ""}|${(meta.userAgent ?? "").slice(0, 512)}`).digest("hex").slice(0, 32);
}

function dedupeKey(parts: string[]) {
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

/**
 * Idempotent recording: the event's key is (message, kind, link, client, window). The unique index makes a
 * repeat in the same window a no-op; a repeat just across a window boundary is caught by looking for the
 * previous window's key within the window length (so two clicks seconds apart never count twice).
 */
async function seenJustBefore(tx: Queryable, tenantId: string, previousKey: string, now: Date, seconds: number) {
  const row = (await tx.query<{ id: string }>(
    `select id from "CommunicationTrackingEvent" where "tenantId" = $1 and "dedupeKey" = $2 and "occurredAt" >= $3::timestamptz - make_interval(secs => $4) limit 1`,
    [tenantId, previousKey, now.toISOString(), seconds])).rows[0];
  return !!row;
}

/**
 * The message's timeline row (P2 WP-L CommunicationMessageEvent): one PROVIDER OPEN/CLICK row per tracking
 * event, keyed by the event id in "inboxId" (unique, so a replay adds nothing). The CRM's tracking endpoint is
 * the "provider" of opens and clicks (SES tracking is off). WP-3I's A/B results and resend audience read
 * these rows. Automated-looking events are written too (they stay in totals; resends count suspected
 * automated opens as opens, the conservative choice).
 */
async function writeTimelineEvent(tx: Queryable, tenantId: string, messageId: string, eventId: string, kind: "OPEN" | "CLICK", now: Date) {
  await tx.query(
    `insert into "CommunicationMessageEvent" (id, "tenantId", "outboxId", source, "eventType", "occurredAt", "inboxId", "isSimulator")
     values ($1, $2, $3, 'PROVIDER', $4, $5, $6, false)
     on conflict do nothing`,
    [`cme_${eventId.slice(3)}`, tenantId, messageId, kind, now.toISOString(), eventId]);
}

/**
 * 22 Dec 2026: an open or click also refreshes the email's activity on the record ("Latest activity",
 * the timeline order) and tells open timelines to refetch. Before, only the next provider event did, so
 * Latest activity stayed "Delivered" after a real open and click. Automatic-looking events never become
 * the latest activity (refreshActivity skips them). Runs in a savepoint: a failure here never loses the
 * tracking event or the click's redirect.
 */
async function refreshMessageActivity(tx: Queryable, tenantId: string, messageId: string) {
  await tx.query("savepoint comm_tracking_activity");
  try {
    await syncMessageTimeline(tx, { tenantId, outboxId: messageId });
    await tx.query("release savepoint comm_tracking_activity");
  } catch (error) {
    await tx.query("rollback to savepoint comm_tracking_activity");
    logFailure("comm_tracking.activity_refresh_failed", error);
  }
}

async function markDirty(tx: Queryable, tenantId: string, queuedAt: Date) {
  await tx.query(
    `insert into "CommunicationRollupDirty" ("tenantId", "bucketStart", "markedAt") values ($1, $2, clock_timestamp())
     on conflict ("tenantId", "bucketStart") do update set "markedAt" = excluded."markedAt"`,
    [tenantId, cohortHour(new Date(queuedAt)).toISOString()]);
}

async function attributionLeadFor(tx: Queryable, tenantId: string, message: MessageFacts): Promise<string | null> {
  if (message.entityType === "LEAD" && message.entityId) return message.entityId;
  if (message.entityType === "OPPORTUNITY" && message.entityId) {
    const row = (await tx.query<{ leadId: string | null }>(`select "leadId" from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, message.entityId])).rows[0];
    return row?.leadId ?? null;
  }
  return null;
}

function secondsSince(message: MessageFacts, now: Date) {
  const base = message.acceptedAt ?? message.createdAt;
  return base ? Math.floor((now.getTime() - new Date(base).getTime()) / 1000) : null;
}

function logFailure(msg: string, error: unknown) {
  const pgCode = (error as { code?: unknown; cause?: { error?: { code?: unknown } } })?.cause?.error?.code ?? (error as { code?: unknown })?.code;
  logEvent("error", msg, { errorClass: error instanceof Error ? error.name : typeof error, sqlState: typeof pgCode === "string" ? pgCode : null });
}

export async function recordClick(token: string, meta: TrackingRequestMeta, now: Date = new Date()): Promise<ClickOutcome> {
  const decoded = decodeClickToken(token, { now });
  if (decoded.status !== "valid") return { outcome: "NOT_FOUND" };
  const { tenantId, messageId, linkKey, destination } = decoded.payload;
  try {
    return await analyticsTenantScope(tenantId, async (tx) => {
      const message = await loadMessage(tx, tenantId, messageId);
      if (!message) return { outcome: "NOT_FOUND" } as const;
      const scope = await catalogueScopeFor(tx, tenantId, message);
      const catalogue = !scope ? [] : scope.scopeKind === "MESSAGE" ? await readCatalogue(tx, tenantId, scope) : await ensureLinkCatalogue(tx, tenantId, scope);
      const entry = catalogue.find((row) => row.linkKey === linkKey);
      if (!entry || !destinationMatchesCatalogue(destination, entry)) {
        logEvent("warn", "comm_tracking.click_not_catalogued", { reason: entry ? "DESTINATION_MISMATCH" : "LINK_NOT_CATALOGUED" });
        return { outcome: "NOT_FOUND" } as const;
      }
      const verdict = classifyTrackingRequest({ kind: "CLICK", method: meta.method, userAgent: meta.userAgent, purpose: meta.purpose, secPurpose: meta.secPurpose, xMoz: meta.xMoz, secondsSinceSend: secondsSince(message, now) });
      if (String(meta.method).toUpperCase() === "HEAD") return { outcome: "REDIRECT", destination, recorded: false, suspectedAutomated: true } as const;
      const eventId = `te_${randomUUID().replace(/-/g, "")}`;
      const client = clientKey(meta);
      const slot = dedupeWindow("CLICK", now);
      const key = dedupeKey([tenantId, messageId, "CLICK", linkKey, client, String(slot)]);
      if (await seenJustBefore(tx, tenantId, dedupeKey([tenantId, messageId, "CLICK", linkKey, client, String(slot - 1)]), now, CLICK_DEDUPE_SECONDS)) {
        return { outcome: "REDIRECT", destination, recorded: false, suspectedAutomated: verdict.suspectedAutomated } as const;
      }
      const inserted = (await tx.query<{ id: string }>(
        `insert into "CommunicationTrackingEvent" (id, "tenantId", "messageId", kind, "linkKey", "occurredAt", "dedupeKey", "suspectedAutomated", "automationReasons", "clientClass", "secondsSinceSend")
         values ($1, $2, $3, 'CLICK', $4, $5, $6, $7, $8::text[], $9, $10)
         on conflict ("tenantId", "dedupeKey") do nothing returning id`,
        [eventId, tenantId, messageId, linkKey, now.toISOString(), key, verdict.suspectedAutomated, verdict.reasons, verdict.clientClass, secondsSince(message, now)])).rows[0];
      if (!inserted) return { outcome: "REDIRECT", destination, recorded: false, suspectedAutomated: verdict.suspectedAutomated } as const;
      await writeTimelineEvent(tx, tenantId, messageId, eventId, "CLICK", now);
      let automated = verdict.suspectedAutomated;
      // LINK_BURST: several different links of this message within a few seconds.
      const nearby = (await tx.query<{ id: string; linkKey: string; occurredAt: Date }>(
        `select id, "linkKey", "occurredAt" from "CommunicationTrackingEvent"
          where "tenantId" = $1 and "messageId" = $2 and kind = 'CLICK' and id <> $3
            and "occurredAt" between $4::timestamptz - make_interval(secs => $5) and $4::timestamptz + make_interval(secs => $5)`,
        [tenantId, messageId, eventId, now.toISOString(), LINK_BURST_SECONDS])).rows;
      const burst = linkBurst(nearby.map((row) => ({ ...row, occurredAt: new Date(row.occurredAt) })), { linkKey, occurredAt: now });
      if (burst.burst) {
        automated = true;
        const ids = [eventId, ...burst.memberIds];
        await tx.query(
          `update "CommunicationTrackingEvent"
              set "suspectedAutomated" = true,
                  "automationReasons" = case when 'LINK_BURST' = any("automationReasons") then "automationReasons" else array_append("automationReasons", 'LINK_BURST') end
            where "tenantId" = $1 and id = any($2::text[])`,
          [tenantId, ids]);
        await tx.query(`delete from "MarketingAttributionTouch" where "tenantId" = $1 and "trackingEventId" = any($2::text[])`, [tenantId, ids]);
      }
      await refreshMessageActivity(tx, tenantId, messageId);
      await markDirty(tx, tenantId, message.createdAt);
      if (!automated && message.campaignId) {
        const leadId = await attributionLeadFor(tx, tenantId, message);
        if (leadId) {
          await tx.query(
            `insert into "MarketingAttributionTouch"
               (id, "tenantId", "recordType", "recordId", source, medium, campaign, channel, "touchType", metadata, "occurredAt", "messageId", "campaignId", "runId", "trackingEventId")
             values ($1, $2, 'LEAD', $3, 'crm_email', 'email', $4, 'COMMUNICATION_CLICK', 'TOUCH', $5::jsonb, $6, $7, $8, $9, $10)
             on conflict do nothing`,
            [`ctc_${eventId.slice(3)}`, tenantId, leadId, message.campaignName ? message.campaignName.slice(0, 200) : null,
              JSON.stringify({ messageId, campaignId: message.campaignId, runId: message.campaignRunId, variantKey: message.campaignVariantKey ?? "A", linkKey, model: ATTRIBUTION_MODEL.id }),
              now.toISOString(), messageId, message.campaignId, message.campaignRunId, eventId]);
        }
      }
      return { outcome: "REDIRECT", destination, recorded: true, suspectedAutomated: automated } as const;
    });
  } catch (error) {
    logFailure("comm_tracking.click_failed", error);
    return { outcome: "UNAVAILABLE" };
  }
}

export async function recordOpen(token: string, meta: TrackingRequestMeta, now: Date = new Date()): Promise<OpenOutcome> {
  const decoded = decodeOpenToken(token, { now });
  if (decoded.status !== "valid") return { outcome: "IGNORED" };
  if (String(meta.method).toUpperCase() === "HEAD") return { outcome: "IGNORED" };
  const { tenantId, messageId } = decoded.payload;
  try {
    return await analyticsTenantScope(tenantId, async (tx) => {
      const message = await loadMessage(tx, tenantId, messageId);
      if (!message) return { outcome: "IGNORED" } as const;
      const verdict = classifyTrackingRequest({ kind: "OPEN", method: meta.method, userAgent: meta.userAgent, purpose: meta.purpose, secPurpose: meta.secPurpose, xMoz: meta.xMoz, secondsSinceSend: secondsSince(message, now) });
      const client = clientKey(meta);
      const slot = dedupeWindow("OPEN", now);
      const key = dedupeKey([tenantId, messageId, "OPEN", client, String(slot)]);
      if (await seenJustBefore(tx, tenantId, dedupeKey([tenantId, messageId, "OPEN", client, String(slot - 1)]), now, OPEN_DEDUPE_SECONDS)) return { outcome: "DUPLICATE" } as const;
      const inserted = (await tx.query<{ id: string }>(
        `insert into "CommunicationTrackingEvent" (id, "tenantId", "messageId", kind, "linkKey", "occurredAt", "dedupeKey", "suspectedAutomated", "automationReasons", "clientClass", "secondsSinceSend")
         values ($1, $2, $3, 'OPEN', null, $4, $5, $6, $7::text[], $8, $9)
         on conflict ("tenantId", "dedupeKey") do nothing returning id`,
        [`te_${randomUUID().replace(/-/g, "")}`, tenantId, messageId, now.toISOString(), key, verdict.suspectedAutomated, verdict.reasons as AutomationReason[], verdict.clientClass, secondsSince(message, now)])).rows[0];
      if (!inserted) return { outcome: "DUPLICATE" } as const;
      await writeTimelineEvent(tx, tenantId, messageId, inserted.id, "OPEN", now);
      await refreshMessageActivity(tx, tenantId, messageId);
      await markDirty(tx, tenantId, message.createdAt);
      return { outcome: "RECORDED" } as const;
    });
  } catch (error) {
    logFailure("comm_tracking.open_failed", error);
    return { outcome: "UNAVAILABLE" };
  }
}
