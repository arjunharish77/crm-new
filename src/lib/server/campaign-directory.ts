import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { CAMPAIGN_STATUS_GROUPS, type CampaignChannel, type CampaignDirectory, type CampaignEngine, type CampaignSourceState, type CampaignStatusGroup, type DirectoryCampaign } from "@/lib/campaign-directory";
import { campaignRoleRightsFor } from "@/lib/communication-campaigns/state-machine";
import type { CommunicationActor } from "@/lib/communication-gates/registry";
import { evaluateCommunicationAction, loadTenantCommunicationGateSnapshot } from "@/lib/server/comm-gates";
import { CampaignServiceError } from "@/lib/server/communication-campaigns";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";

// The merged Campaigns list (owner decision Q3, 23 Dec 2026). Read-only. The two kinds of campaign are
// read on their own, each under the rule of its own API, so a person sees only what they could open and
// one failing part doesn't hide the other:
//   email    (engine COMM_V1): the email campaigns key and Manage or Approve, plus the Marketing module
//            (the same checks as listCampaigns).
//   messages (engine LEGACY): workspace admins with the Marketing module (/api/marketing/campaigns).

export type DirectoryUser = {
  id: string;
  tenantId?: string | null;
  roleId?: string | null;
  isTenantAdmin?: boolean;
  isPlatformAdmin?: boolean;
  isPartner?: boolean;
  role?: unknown;
  permissionTemplates?: unknown;
};

export type DirectoryQuery = { search: string; channel: CampaignChannel | null; group: CampaignStatusGroup | null; page: number; pageSize: number };

const MAX_PAGE_SIZE = 100;
const MAX_ROWS = 5000;

export function parseDirectoryQuery(params: URLSearchParams): DirectoryQuery {
  const channel = params.get("channel");
  const group = params.get("status");
  const pageSize = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(Number(params.get("pageSize"))) || 25));
  const page = Math.min(Math.floor(MAX_ROWS / pageSize), Math.max(1, Math.trunc(Number(params.get("page"))) || 1));
  return {
    search: (params.get("q") ?? "").trim().slice(0, 200),
    channel: channel === "EMAIL" || channel === "WHATSAPP" || channel === "SMS" ? channel : null,
    group: CAMPAIGN_STATUS_GROUPS.find((item) => item.value === group)?.value ?? null,
    page,
    pageSize,
  };
}

async function canReadEmail(tx: TransactionClient, user: DirectoryUser, tenantId: string): Promise<boolean> {
  if (user.isPartner) return false;
  const actor: CommunicationActor = { kind: "USER", isTenantAdmin: user.isTenantAdmin === true, isPartner: false, rights: campaignRoleRightsFor(user as Parameters<typeof campaignRoleRightsFor>[0]) };
  const snapshot = await loadTenantCommunicationGateSnapshot(tx, tenantId);
  const now = new Date();
  const allowed = evaluateCommunicationAction("communication.campaign.manage", snapshot, actor, { now }).allowed
    || evaluateCommunicationAction("communication.campaign.approve", snapshot, actor, { now }).allowed;
  return allowed && await isModuleEnabledForTenant(tenantId, "MARKETING", tx);
}

async function canReadMessages(tx: TransactionClient, user: DirectoryUser, tenantId: string): Promise<boolean> {
  if (user.isPartner || (!user.isTenantAdmin && !user.isPlatformAdmin)) return false;
  return user.isPlatformAdmin === true || await isModuleEnabledForTenant(tenantId, "MARKETING", tx);
}

// Figures are read only for the rows on the page. A message campaign has one recipient row per person and
// step, which stays QUEUED; whether the message went out is on its outbox row.
const FIGURES: Record<CampaignEngine, string> = {
  COMM_V1: `left join lateral (
      select max((r.counts->>'eligible')::numeric)::int as audience,
             sum((r.counts->>'dispatched')::numeric)::int as sent,
             max(r."startedAt") as "sentAt"
        from "MarketingCampaignRun" r where r."tenantId" = c."tenantId" and r."campaignId" = c.id
    ) f on true`,
  LEGACY: `left join lateral (
      select nullif(count(distinct (r."entityType", r."entityId")), 0)::int as audience,
             nullif(count(*) filter (where o.status = 'SENT' or w.status in ('ACCEPTED', 'SENT', 'DELIVERED', 'READ')), 0)::int as sent,
             (c."launchState"->>'startedAt') as "sentAt"
        from "MarketingCampaignRecipient" r
        left join "CommunicationOutbox" o on o."tenantId" = r."tenantId" and o.id = r."outboxId"
        -- A campaign through the workspace's own WhatsApp account (W11): its message is a chat message.
        left join public."WhatsAppMessage" w on w."tenantId" = r."tenantId" and w.id = r.metadata ->> 'whatsappMessageId'
       where r."tenantId" = c."tenantId" and r."campaignId" = c.id
    ) f on true`,
};

const iso = (value: unknown): string | null => {
  if (!value) return null;
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
};

type SourcePart = { state: CampaignSourceState; rows: DirectoryCampaign[]; counts: Record<string, number> };

async function readSource(user: DirectoryUser, tenantId: string, engine: CampaignEngine, query: DirectoryQuery): Promise<SourcePart> {
  try {
    return await withTransaction({ id: user.id, tenantId, roleId: user.roleId ?? null }, async (tx) => {
      const allowed = engine === "COMM_V1" ? await canReadEmail(tx, user, tenantId) : await canReadMessages(tx, user, tenantId);
      if (!allowed) return { state: "off", rows: [], counts: {} } as SourcePart;
      const term = query.search ? `%${query.search.replace(/[\\%_]/g, (char) => `\\${char}`)}%` : null;
      const where = `c."tenantId" = $1 and c.engine = $2 and ($3::text is null or c.channel::text = $3) and ($4::text is null or c.name ilike $4 or c.subject ilike $4)`;
      const counts = (await tx.query<{ status: string; n: number }>(
        `select c.status::text as status, count(*)::int as n from "MarketingCampaign" c where ${where} group by c.status`,
        [tenantId, engine, query.channel, term],
      )).rows;
      const statuses = CAMPAIGN_STATUS_GROUPS.find((item) => item.value === query.group)?.statuses ?? null;
      const rows = (await tx.query<Record<string, any>>(
        `with c as (
           select c.id, c."tenantId", c.name, c.channel, c.status, c.subject, c."audienceType", c."launchState", c.recurrence is not null as repeats, c."scheduledAt", c."nextOccurrenceAt", c."updatedAt"
             from "MarketingCampaign" c
            where ${where} and ($5::text[] is null or c.status::text = any($5))
            order by c."updatedAt" desc, c.id collate "C" desc limit $6
         )
         select c.id, c.name, c.channel, c.status, c.subject, c."audienceType", c.repeats, c."scheduledAt", c."nextOccurrenceAt", c."updatedAt", f.audience, f.sent, f."sentAt"
           from c ${FIGURES[engine]}
          order by c."updatedAt" desc, c.id collate "C" desc`,
        [tenantId, engine, query.channel, term, statuses, query.page * query.pageSize],
      )).rows;
      return {
        state: "ok",
        counts: Object.fromEntries(counts.map((row) => [row.status, Number(row.n)])),
        rows: rows.map((row): DirectoryCampaign => ({
          id: row.id,
          name: row.name,
          engine,
          channel: row.channel,
          status: row.status,
          subject: row.subject ?? null,
          audienceType: row.audienceType ?? null,
          audience: row.audience === null || row.audience === undefined ? null : Number(row.audience),
          sent: row.sent === null || row.sent === undefined ? null : Number(row.sent),
          sentAt: iso(row.sentAt),
          plannedAt: iso(row.nextOccurrenceAt) ?? iso(row.scheduledAt),
          repeats: row.repeats === true,
          updatedAt: iso(row.updatedAt) ?? "",
        })),
      } as SourcePart;
    });
  } catch (error) {
    // The other kind can still be listed; the page says this one couldn't be loaded.
    console.error("campaign directory: a source failed", { engine, error: error instanceof Error ? error.name : "unknown" });
    return { state: "failed", rows: [], counts: {} };
  }
}

const newestFirst = (a: DirectoryCampaign, b: DirectoryCampaign) =>
  a.updatedAt === b.updatedAt ? (a.id < b.id ? 1 : a.id > b.id ? -1 : 0) : a.updatedAt < b.updatedAt ? 1 : -1;

export async function listCampaignDirectory(user: DirectoryUser, query: DirectoryQuery): Promise<CampaignDirectory> {
  if (!user.tenantId) throw new CampaignServiceError("TENANT_CONTEXT_REQUIRED");
  const tenantId = user.tenantId;
  const [email, messages] = await Promise.all([readSource(user, tenantId, "COMM_V1", query), readSource(user, tenantId, "LEGACY", query)]);
  if (email.state === "off" && messages.state === "off") throw new Error("FORBIDDEN");
  if (email.state !== "ok" && messages.state !== "ok") throw new Error("CAMPAIGN_DIRECTORY_UNAVAILABLE");

  const statusCounts: Record<string, number> = {};
  for (const part of [email, messages]) for (const [status, n] of Object.entries(part.counts)) statusCounts[status] = (statusCounts[status] ?? 0) + n;
  const group = CAMPAIGN_STATUS_GROUPS.find((item) => item.value === query.group);
  const total = Object.entries(statusCounts).reduce((sum, [status, n]) => (!group || group.statuses.includes(status) ? sum + n : sum), 0);
  const start = (query.page - 1) * query.pageSize;
  return {
    campaigns: [...email.rows, ...messages.rows].sort(newestFirst).slice(start, start + query.pageSize),
    total,
    statusCounts,
    sources: { email: email.state, messages: messages.state },
  };
}
