import { execute, queryOne, type Queryable } from "@/lib/db/query";
import { getLeadForTenant } from "@/lib/repositories/leads-postgres";
import { getOpportunityForTenant } from "@/lib/repositories/opportunities-postgres";
import type { TenantUser } from "@/lib/server/crm";
import { canOpenLinked } from "@/lib/server/open-links";
import { checkTelephonyComplianceForCall } from "@/lib/server/telephony-webhook";

// Taking the next person of a call campaign, for "Get next call" (call-campaigns.ts) and for a run (campaign-dialler.ts).
// Those two ask first whether the module is on and whether this agent may take the campaign's calls.

type ClaimedMember = {
  id: string; leadId: string | null; opportunityId: string | null; attempts: number;
  prevStatus: string | null; prevAssignedTo: string | null; prevLastAttemptAt: Date | string | null; prevNextEligibleAt: Date | string | null;
};
/** How a campaign call was before somebody took it, to put it back. */
export type CampaignClaim = Pick<ClaimedMember, "id" | "attempts" | "prevStatus" | "prevAssignedTo" | "prevLastAttemptAt" | "prevNextEligibleAt">;
/** `why` there is nobody. MORE: the first ones may not be called; ask again for those behind them. */
export type CampaignClaimResult = { next: { member: any; record: any } | null; why: "NONE" | "QUIET_HOURS" | "MORE" | null; blocked: Array<{ name: string | null; reason: string }> };

/** The person's lead or opportunity as this agent may see it; null when it is closed to them. */
export async function campaignMemberRecord(user: TenantUser, member: { leadId: string | null; opportunityId: string | null }): Promise<any> {
  // A role without the module gets the member, not the record (27 Dec 2026).
  const mayOpen = await canOpenLinked(user as any, member.leadId ? "LEAD" : "OPPORTUNITY", member.leadId ?? member.opportunityId);
  return !mayOpen ? null : member.leadId ? await getLeadForTenant(user, member.leadId) : await getOpportunityForTenant(user, member.opportunityId!);
}

/** Puts a call that wasn't made back, unless something else happened to it since. */
export async function releaseCampaignClaim(tenantId: string, claim: CampaignClaim, client?: Queryable) {
  await execute(
    `update "CallCampaignMember"
     set status = $1, attempts = attempts - 1, "assignedTo" = $2, "lastAttemptAt" = $3, "nextEligibleAt" = $4, "updatedAt" = $5
     where id = $6 and "tenantId" = $7 and status = 'QUEUED' and attempts = $8`,
    [claim.prevStatus ?? "PENDING", claim.prevAssignedTo ?? null, claim.prevLastAttemptAt ?? null, claim.prevNextEligibleAt ?? null, new Date().toISOString(), claim.id, tenantId, claim.attempts],
    client,
  );
}

export async function markCampaignMember(tenantId: string, memberId: string, status: "DO_NOT_CALL" | "COMPLETED", client?: Queryable) {
  await execute(`update "CallCampaignMember" set status = '${status}', "updatedAt" = $1 where id = $2 and "tenantId" = $3`, [new Date().toISOString(), memberId, tenantId], ...(client ? [client] : []));
}

/** Takes the next call of a running campaign for this agent, who may take its calls (the caller has asked). */
export async function claimCampaignCall(user: TenantUser, tenantId: string, campaign: { id: string; retryPolicy?: { maxAttempts?: number; retryDelayMinutes?: number } | null }): Promise<CampaignClaimResult> {
  const campaignId = campaign.id;
  const blocked: CampaignClaimResult["blocked"] = [];
  const maxAttempts = Number(campaign.retryPolicy?.maxAttempts ?? 3);
  const retryDelayMinutes = Number(campaign.retryPolicy?.retryDelayMinutes ?? 60);

  for (let attempt = 0; attempt < 5; attempt++) {
    const claimed = await queryOne<any>(
      `with candidate as (
         select id, status as "prevStatus", "assignedTo" as "prevAssignedTo", "lastAttemptAt" as "prevLastAttemptAt", "nextEligibleAt" as "prevNextEligibleAt"
         from "CallCampaignMember"
         where "tenantId" = $1 and "campaignId" = $2
           and (status = 'PENDING' or (status = 'QUEUED' and "nextEligibleAt" <= $3))
           -- Somebody is asked to make their first call, or makes it: not two calls at once.
           and not exists (select 1 from "FirstCall" f where f."tenantId" = $1 and f."endedAt" is null and f.status <> 'WAITING'
                           and (f."leadId" = "CallCampaignMember"."leadId" or f."opportunityId" = "CallCampaignMember"."opportunityId"))
         order by attempts asc, "createdAt" asc
         limit 1
         for update skip locked
       )
       update "CallCampaignMember" m
       set status = 'QUEUED', attempts = m.attempts + 1, "assignedTo" = $4, "lastAttemptAt" = $3,
           "nextEligibleAt" = $3::timestamptz + ($5 || ' minutes')::interval, "updatedAt" = $3
       from candidate c
       where m.id = c.id
       returning m.*, c."prevStatus", c."prevAssignedTo", c."prevLastAttemptAt", c."prevNextEligibleAt"`,
      [tenantId, campaignId, new Date().toISOString(), user.id, retryDelayMinutes],
    );
    if (!claimed) return { next: null, why: "NONE", blocked };

    if (claimed.attempts > maxAttempts) {
      await execute(`update "CallCampaignMember" set status = 'EXHAUSTED', "updatedAt" = $1 where id = $2`, [new Date().toISOString(), claimed.id]);
      continue;
    }

    const record = await campaignMemberRecord(user, claimed);
    const phone = record?.phone;
    if (phone) {
      const compliance = await checkTelephonyComplianceForCall(tenantId, phone, {
        entityType: claimed.leadId ? "LEAD" : "OPPORTUNITY",
        entityId: claimed.leadId ?? claimed.opportunityId,
      });
      if (!compliance.allowed && compliance.reason === "QUIET_HOURS") {
        // Not the member's fault and not permanent: undo the claim and report nothing to call now.
        await releaseCampaignClaim(tenantId, claimed);
        return { next: null, why: "QUIET_HOURS", blocked };
      }
      if (!compliance.allowed) {
        await markCampaignMember(tenantId, claimed.id, "DO_NOT_CALL");
        blocked.push({ name: record.name ?? record.title ?? null, reason: compliance.reason });
        continue;
      }
    }

    return { next: { member: claimed, record }, why: null, blocked };
  }
  return { next: null, why: "MORE", blocked };
}
