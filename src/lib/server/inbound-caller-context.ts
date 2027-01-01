import { phoneKey } from "@/lib/phone";
import { getPhoneInputCountry } from "@/lib/server/phone";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { query } from "@/lib/db/query";
import { requireTenantId } from "@/lib/server/tenant-guard";
import { applyRecordScopeClause } from "@/lib/server/record-scope";
import { canUseModule } from "@/lib/module-access";
import { isLeadPhoneHiddenFor, maskFieldsForUser, stripCallNumberLines } from "@/lib/server/field-permissions";
import { maskLinkedActivity } from "@/lib/server/record-privacy";
import { contactLeadNames } from "@/lib/server/open-links";
import { withReadableNotes } from "@/lib/server/merged-fields";
import { LEAD_PHONE_DIGITS_SQL } from "@/lib/server/telephony-lead-match";
import { liveLead } from "@/lib/server/live-lead";

type TenantUser = {
  id: string;
  tenantId: string | null;
};

export type InboundCallerContext = {
  phoneNumber: string;
  /** The caller's number is left out (empty phoneNumber) for a viewer who may not see phone numbers. */
  numberHidden?: boolean;
  leadMatches: any[];
  opportunityMatches: any[];
  partnerMatches: any[];
  recentActivities: any[];
  recentCalls: any[];
};

// Built for the in-app inbound-call popup, deliberately NOT a replacement for the existing
// getAgentPopupContextForTenant (crm.ts) / GET /api/integrations/telephony/agent-popup --
// that route is a real, already-shipped contract an external provider's own popup UI may
// already poll (exact single-lead match, `{lead, opportunities, recentCalls}` shape); changing
// its matching logic or response shape risks breaking an integration this app doesn't control.
// This is a new, richer, additive lookup instead.
export async function getInboundCallerContextForTenant(user: TenantUser, phoneNumber: string): Promise<InboundCallerContext> {
  await assertTenantModule(user, "TELEPHONY");
  const tenantId = requireTenantId(user);
  const normalized = phoneKey(phoneNumber, await getPhoneInputCountry(tenantId, phoneNumber))?.replace(/\D/g, "");

  if (!normalized) {
    return { phoneNumber, leadMatches: [], opportunityMatches: [], partnerMatches: [], recentActivities: [], recentCalls: [] };
  }

  // "Duplicate match resolution": returns every matching Lead (not just the first), so the
  // popup can show all candidates and let the agent pick the right one, rather than silently
  // guessing.
  const leadMatches = await query<any>(
    // Written exactly as the index "Lead_dup_phone_idx" (migration 0117) is, so each incoming call
    // reads the index instead of every lead of the workspace. Another spelling of it here would not match the index.
    `select id, name, email, phone, company, status, source, "ownerId"
     from "Lead"
     where "tenantId" = $1 and ${liveLead()}
       and ${LEAD_PHONE_DIGITS_SQL} = $2
     order by "updatedAt" desc
     limit 5`,
    [tenantId, normalized],
  );

  const leadIds = leadMatches.map((lead) => lead.id);
  const opportunityMatches = leadIds.length
    ? await query<any>(
        `select op.id, op.title, op.amount, op."leadId", op."ownerId", sd.name as "stageName", coalesce(sd."isClosed", false) as "isClosed"
         from "Opportunity" op
         left join "StageDefinition" sd on sd.id = op."stageId"
         where op."tenantId" = $1 and op."deletedAt" is null and op."leadId" = any($2::text[])
         order by op."updatedAt" desc
         limit 10`,
        [tenantId, leadIds],
      )
    : [];

  // "Partner context": Opportunity/Lead have no phone-bearing Partner link, so this matches
  // through User.phone (PartnerProfile.userId -> User) -- the only real path from a phone
  // number to a partner in this data model (confirmed by audit).
  const partnerMatches = await query<any>(
    `select pp.id, pp."legalBusinessName", pp.status, u.id as "userId", u.name as "userName", u.phone
     from "PartnerProfile" pp
     join "User" u on u.id = pp."userId"
     where pp."tenantId" = $1 and regexp_replace(coalesce(u.phone, ''), '\\D', '', 'g') = $2
     limit 3`,
    [tenantId, normalized],
  );

  const opportunityIds = opportunityMatches.map((opportunity) => opportunity.id);
  const recentActivities = leadIds.length || opportunityIds.length
    ? await query<any>(
        `select id, "leadId", "opportunityId", "typeId", outcome, notes, "createdAt"
         from "Activity"
         where "tenantId" = $1 and "deletedAt" is null
           and ("leadId" = any($2::text[]) or "opportunityId" = any($3::text[]))
         order by "createdAt" desc
         limit 10`,
        [tenantId, leadIds, opportunityIds],
      )
    : [];

  const recentCalls = await query<any>(
    `select id, direction, status, duration, "leadId", "opportunityId", "startedAt"
     from "TelephonyCallLog"
     where "tenantId" = $1
       and (
         regexp_replace(coalesce("fromNumber", ''), '\\D', '', 'g') = $2
         or regexp_replace(coalesce("toNumber", ''), '\\D', '', 'g') = $2
       )
     order by "startedAt" desc
     limit 10`,
    [tenantId, normalized],
  );

  return { phoneNumber, leadMatches, opportunityMatches, partnerMatches, recentActivities, recentCalls };
}

type PopupViewer = Parameters<typeof applyRecordScopeClause>[2] & { isTenantAdmin?: boolean; isPlatformAdmin?: boolean };

// TR-I2: the popup goes to several people (mapped agent, team, lead owner, queue team or admins).
// Each recipient gets only what they could open themselves: leads through the normal lead read
// (record scope + field masking), opportunities through the same record scope + field masking,
// activities and calls only for records they can see, partner profiles only for workspace admins.
// The full context above is never sent to anyone as-is.
export async function scopeInboundCallerContext(viewer: PopupViewer, context: InboundCallerContext): Promise<InboundCallerContext> {
  await assertTenantModule(viewer, "TELEPHONY");
  const { getLeadForTenant } = await import("@/lib/repositories/leads-postgres");
  const tenantId = requireTenantId(viewer);
  const leadMatches: any[] = [];
  // Whose records, and also the role's level for each module (27 Dec 2026).
  for (const lead of canUseModule(viewer, "leads", "read") ? context.leadMatches : []) {
    const visible: any = await getLeadForTenant(viewer as any, lead.id).catch(() => null);
    if (visible) leadMatches.push({ id: visible.id, name: visible.name, email: visible.email ?? null, phone: visible.phone ?? null, company: visible.company ?? null, status: visible.status ?? null, source: visible.source ?? null, ownerId: visible.ownerId ?? null });
  }
  let opportunityMatches: any[] = [];
  if (context.opportunityMatches.length && canUseModule(viewer, "opportunities", "read")) {
    const clauses = ['"tenantId" = $1', 'id = any($2::text[])'];
    const values: unknown[] = [tenantId, context.opportunityMatches.map((opportunity) => opportunity.id)];
    applyRecordScopeClause(clauses, values, viewer, "OPPORTUNITY", 1);
    const visibleIds = new Set((await query<{ id: string }>(`select id from "Opportunity" where ${clauses.join(" and ")}`, values)).map((row) => row.id));
    const visible = context.opportunityMatches.filter((opportunity) => visibleIds.has(opportunity.id));
    // The caller's name is the opportunity's own, also for someone who can't open the lead.
    const names = await contactLeadNames(viewer as any, visible.map((opportunity) => opportunity.leadId));
    opportunityMatches = visible.map((opportunity) => ({ ...maskFieldsForUser(viewer as any, "opportunities", { ...opportunity }), ...(names.has(opportunity.leadId) ? { leadName: names.get(opportunity.leadId) } : {}) }));
  }
  const leadIds = new Set(leadMatches.map((lead) => lead.id));
  const opportunityIds = new Set(opportunityMatches.map((opportunity) => opportunity.id));
  const visibleRecord = (row: { leadId?: string | null; opportunityId?: string | null }) =>
    (!!row.leadId && leadIds.has(row.leadId)) || (!!row.opportunityId && opportunityIds.has(row.opportunityId));
  // Hidden phone numbers (16 Dec 2026): the popup then names the caller only by their record.
  const numberHidden = isLeadPhoneHiddenFor(viewer as any);
  const recentActivities = await withReadableNotes({ ...(viewer as any), tenantId }, canUseModule(viewer, "activities", "read") ? context.recentActivities.filter(visibleRecord) : []);
  return {
    phoneNumber: numberHidden ? "" : context.phoneNumber,
    ...(numberHidden ? { numberHidden: true } : {}),
    leadMatches,
    opportunityMatches,
    partnerMatches: (viewer.isTenantAdmin || viewer.isPlatformAdmin) && !numberHidden ? context.partnerMatches : [],
    recentActivities: recentActivities.map((activity) => maskLinkedActivity(viewer as any, { ...activity, notes: numberHidden ? stripCallNumberLines(activity.notes) : activity.notes })),
    // A call with no record says only "this number called"; one linked to a hidden record is dropped.
    recentCalls: context.recentCalls.filter((call) => (!call.leadId && !call.opportunityId) || visibleRecord(call)),
  };
}
