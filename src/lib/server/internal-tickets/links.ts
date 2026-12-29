import { query, queryOne } from "@/lib/db/query";
import { getApplication } from "@/lib/repositories/applications-postgres";
import { buildCaseWhere, assertCaseOpenable } from "@/lib/server/case-access";
import { leadNames } from "@/lib/server/internal-tickets/lead-card";
import { TicketError } from "@/lib/server/internal-tickets/errors";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { canOpenLinked, openRecordIds } from "@/lib/server/open-links";
import { hideContactsInText, maskLinkedOpportunity } from "@/lib/server/record-privacy";
import { TICKET_LINK_TYPES, type TicketLink, type TicketLinkType } from "@/lib/internal-tickets/types";
import type { TicketUser } from "@/lib/server/internal-tickets/access";

// The record a ticket is about. Only one the raiser can open can be linked; to everyone else it shows as closed
// unless they can open it themselves.

export type LinkColumns = { linkType: TicketLinkType | null; leadId: string | null; opportunityId: string | null; applicationId: string | null; caseId: string | null; leadShown: boolean };
export const NO_LINK: LinkColumns = { linkType: null, leadId: null, opportunityId: null, applicationId: null, caseId: null, leadShown: false };

const refused = () => new TicketError("You can't link this ticket to a record you can't open.", 403);

export async function resolveLink(user: TicketUser, tenantId: string, type: unknown, id: unknown): Promise<LinkColumns> {
  if (!type && !id) return NO_LINK;
  if (typeof id !== "string" || !id || id.length > 100 || !TICKET_LINK_TYPES.includes(type as TicketLinkType)) throw new TicketError("Choose what the ticket is about again.");
  const reader = user as any;
  // A record that was merged away stands for the one that was kept, and that is the one they must be able to open.
  const kept = async (table: "Lead" | "Opportunity", stored: string | null) => (stored ? (await keptRecords(table, tenantId, [stored])).get(stored) ?? null : null);
  // The lead behind another record: its details are only shown to the handler when the raiser could open that lead.
  const behind = async (stored: string | null): Promise<Pick<LinkColumns, "leadId" | "leadShown">> => { const leadId = await kept("Lead", stored); return { leadId: leadId ?? stored, leadShown: !!leadId && (await canOpenLinked(reader, "LEAD", leadId)) }; };
  if (type === "LEAD") {
    const leadId = await kept("Lead", id);
    if (!leadId || !(await canOpenLinked(reader, "LEAD", leadId))) throw refused();
    return { ...NO_LINK, linkType: "LEAD", leadId, leadShown: true };
  }
  if (type === "OPPORTUNITY") {
    const opportunityId = await kept("Opportunity", id);
    if (!opportunityId || !(await canOpenLinked(reader, "OPPORTUNITY", opportunityId))) throw refused();
    const deal = await queryOne<{ leadId: string | null }>(`select "leadId" from "Opportunity" where "tenantId" = $1 and id = $2`, [tenantId, opportunityId]);
    return { ...NO_LINK, linkType: "OPPORTUNITY", opportunityId, ...(await behind(deal?.leadId ?? null)) };
  }
  if (type === "APPLICATION") {
    if (!(await getApplication(reader, id).catch(() => null))) throw refused();
    const row = await queryOne<{ leadId: string | null; opportunityId: string | null }>(`select "leadId", "opportunityId" from "Application" where "tenantId" = $1 and id = $2`, [tenantId, id]);
    return { ...NO_LINK, linkType: "APPLICATION", applicationId: id, opportunityId: (await kept("Opportunity", row?.opportunityId ?? null)) ?? row?.opportunityId ?? null, ...(await behind(row?.leadId ?? null)) };
  }
  await assertTenantModule(user, "SERVICE_DESK");
  await assertCaseOpenable(reader, id).catch(() => { throw refused(); });
  const row = await queryOne<{ leadId: string | null; opportunityId: string | null }>(`select "relatedLeadId" as "leadId", "relatedOpportunityId" as "opportunityId" from "Case" where "tenantId" = $1 and id = $2`, [tenantId, id]);
  return { ...NO_LINK, linkType: "CASE", caseId: id, opportunityId: (await kept("Opportunity", row?.opportunityId ?? null)) ?? row?.opportunityId ?? null, ...(await behind(row?.leadId ?? null)) };
}

const linkId = (row: LinkColumns) => (row.linkType === "LEAD" ? row.leadId : row.linkType === "OPPORTUNITY" ? row.opportunityId : row.linkType === "APPLICATION" ? row.applicationId : row.linkType === "CASE" ? row.caseId : null);

/** { id: the record it was merged into, or itself }; without the deleted ones. */
async function keptRecords(table: "Lead" | "Opportunity", tenantId: string, ids: string[]): Promise<Map<string, string>> {
  if (!ids.length) return new Map();
  const rows = await query<{ from: string; id: string }>(
    `with recursive chain("from", id, "nextId", step) as (
       select r.id, r.id, r."mergedIntoId", 0 from "${table}" r where r."tenantId" = $1 and r.id = any($2::text[])
       union select chain."from", r.id, r."mergedIntoId", chain.step + 1 from "${table}" r join chain on r.id = chain."nextId" where r."tenantId" = $1 and chain.step < 20
     ) select chain."from", chain.id from chain join "${table}" kept on kept.id = chain.id where chain."nextId" is null and kept."deletedAt" is null`, [tenantId, ids]);
  return new Map(rows.map((row) => [row.from, row.id]));
}

/** Each ticket's link as this person may see it, for a whole page of a list at once. */
export async function describeLinks(user: TicketUser, tenantId: string, rows: readonly LinkColumns[]): Promise<Array<TicketLink | null>> {
  const reader = user as any;
  const ids = (type: TicketLinkType) => [...new Set(rows.filter((row) => row.linkType === type).map(linkId).filter((id): id is string => !!id))];
  const [leads, deals, applications, cases] = [ids("LEAD"), ids("OPPORTUNITY"), ids("APPLICATION"), ids("CASE")];
  const found = new Map<string, string | null>();
  // A record merged into another one: the link goes to the one that was kept.
  const [keptLead, keptDeal] = [await keptRecords("Lead", tenantId, leads), await keptRecords("Opportunity", tenantId, deals)];
  if (leads.length) {
    const open = await openRecordIds(reader, "LEAD", [...keptLead.values()]);
    for (const [id, name] of await leadNames(user, tenantId, [...open])) found.set(`LEAD:${id}`, name);
  }
  if (deals.length) {
    const open = await openRecordIds(reader, "OPPORTUNITY", [...keptDeal.values()]);
    const named = open.size ? await query<any>(`select id, title, "opportunityTypeId" from "Opportunity" where "tenantId" = $1 and id = any($2::text[])`, [tenantId, [...open]]) : [];
    for (const deal of named) found.set(`OPPORTUNITY:${deal.id}`, maskLinkedOpportunity(reader, deal)?.title ?? null);
  }
  for (const id of applications) {
    const application = await getApplication(reader, id).catch(() => null);
    if (application) found.set(`APPLICATION:${id}`, application.applicationNumber);
  }
  if (cases.length) {
    const where = buildCaseWhere(reader);
    const on = await assertTenantModule(user, "SERVICE_DESK").then(() => true, () => false);
    const named = on ? await query<any>(`select id, "caseNumber", subject from "Case" ${where.sql} and id = any($${where.values.length + 1}::text[])`, [...where.values, cases]) : [];
    for (const row of named) found.set(`CASE:${row.id}`, `#${row.caseNumber} ${hideContactsInText(reader, row.subject) ?? ""}`.trim());
  }
  return rows.map((row) => {
    const stored = linkId(row);
    if (!row.linkType || !stored) return null;
    const id = row.linkType === "LEAD" ? keptLead.get(stored) ?? stored : row.linkType === "OPPORTUNITY" ? keptDeal.get(stored) ?? stored : stored;
    const key = `${row.linkType}:${id}`;
    const open = found.has(key);
    // The id of a record somebody can't open is of no use to them.
    return { type: row.linkType, id: open ? id : "", label: found.get(key) ?? null, canOpen: open };
  });
}
