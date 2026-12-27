import { query, type Queryable } from "@/lib/db/query";
import { listOpportunityAudienceIdsForTenant } from "@/lib/repositories/opportunities-postgres";
import { hideContactsInText, isFieldHidden } from "@/lib/server/record-privacy";
import { loadMergeValues } from "@/lib/server/whatsapp/blanks";

// Opportunities as the audience of a WhatsApp, SMS or older email campaign. An opportunity counts as a record
// with its own name, phone and email (owner decision, 27 Dec 2026): they are its lead's, read live, and nothing here
// asks whether anyone may open that lead. Which opportunities: the ones the person sending can see.
// (The new email campaigns read them in communication-audience-records.ts.)

type User = Parameters<typeof listOpportunityAudienceIdsForTenant>[0];
export type OpportunityAudience = { filters: Parameters<typeof listOpportunityAudienceIdsForTenant>[1] };
type Lead = { id: string } & Record<string, unknown>;
export type CampaignOpportunity = { id: string; title: string | null; typeId: string | null; leadId: string; /** Null when the lead was deleted or merged away: there is no phone or email then. */ lead: Lead | null };

/** These opportunities with their leads, in id order. The caller has already checked who may see them. */
export async function opportunitiesWithLeads(tenantId: string, ids: readonly string[], client?: Queryable): Promise<CampaignOpportunity[]> {
  if (!ids.length) return [];
  const rows = await query<Omit<CampaignOpportunity, "lead">>(
    `select id, title, "opportunityTypeId" as "typeId", "leadId" from "Opportunity" where "tenantId" = $1 and "deletedAt" is null and "mergedIntoId" is null and id = any($2::text[]) order by id`, [tenantId, ids], client);
  const leads = new Map((await query<Lead>(
    `select l.* from "Lead" l where l."tenantId" = $1 and l."deletedAt" is null and l."mergedIntoId" is null and l.id = any($2::text[])`, [tenantId, [...new Set(rows.map((row) => row.leadId))]], client)).map((lead) => [lead.id, lead]));
  return rows.map((row) => ({ ...row, lead: leads.get(row.leadId) ?? null }));
}

/** One page of the audience in id order. `lastId`: the last one read (one deleted a moment ago is read but not listed); null when there are no more. */
export async function opportunityAudiencePage(user: User, audience: OpportunityAudience, afterId: string | null, limit: number): Promise<{ items: CampaignOpportunity[]; lastId: string | null }> {
  const ids = await listOpportunityAudienceIdsForTenant(user, audience.filters, afterId, limit, true);
  return { items: await opportunitiesWithLeads(String(user.tenantId), ids), lastId: ids.length === limit ? ids[ids.length - 1] : null };
}

/**
 * Something read for each opportunity by a function that knows one opportunity a lead (the values of a
 * template's blanks): the second opportunity of a lead goes in a second round. By opportunity id.
 */
export async function readPerOpportunity<L extends { id: string }, T>(items: ReadonlyArray<{ id: string; lead: L }>, read: (leads: L[], opportunities: Map<string, string>) => Promise<Map<string, T>>): Promise<Map<string, T>> {
  const found = new Map<string, T>();
  let left = [...items];
  while (left.length) {
    const round = new Map<string, { id: string; lead: L }>();
    for (const item of left) if (!round.has(item.lead.id)) round.set(item.lead.id, item);
    const values = await read([...round.values()].map((item) => item.lead), new Map([...round].map(([leadId, item]) => [leadId, item.id])));
    for (const [leadId, item] of round) { const value = values.get(leadId); if (value !== undefined) found.set(item.id, value); }
    left = left.filter((item) => round.get(item.lead.id) !== item);
  }
  return found;
}

const TOKENS = ["title", "type", "stage", "amount", "expectedCloseDate", "priority"].map((field) => `opportunity.${field}`);
/** {{opportunity.title}} and the like in an SMS or an older WhatsApp or email campaign: this opportunity's own values. */
export const opportunityTokens = async (client: Queryable, tenantId: string, item: { id: string; leadId: string }): Promise<Record<string, string>> =>
  (await loadMergeValues(client, tenantId, { leads: [{ id: item.leadId }], sources: TOKENS, opportunities: new Map([[item.leadId, item.id]]) })).get(item.leadId) ?? {};

/** The name of a recipient as this person may read it, by the Leads field rule for names; numbers in a name follow the rule for numbers. */
export const shownLeadName = (user: User, name: string | null | undefined): string =>
  isFieldHidden(user as never, "leads", "name") ? "Name hidden" : hideContactsInText(user as never, name) || "Lead without a name";
export const shownOpportunityTitle = (user: User, opportunity: { title: string | null; typeId: string | null }): string =>
  isFieldHidden(user as never, "opportunities", "title", opportunity.typeId ?? undefined) ? "Title hidden" : hideContactsInText(user as never, opportunity.title) || "Opportunity without a title";
