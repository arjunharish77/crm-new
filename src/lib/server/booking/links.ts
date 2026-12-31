import { randomBytes, randomUUID } from "node:crypto";
import { bookingPath } from "@/lib/booking/settings";
import { execute, queryOne } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { currentLead } from "@/lib/server/portals/people";
import { publicAppOrigin } from "@/lib/server/public-app-url";
import { teamIdsOfUser } from "@/lib/server/team-lists";
import { hashOf } from "./codes";
import { activePages, pageOfPerson, pageOfTeams, type PageRow } from "./pages";

/** Which page a lead gets: the one asked for, the owner's own, the team's, or the one of a team the owner is in. */
async function pageFor(tenantId: string, input: { ownerId?: string | null; teamId?: string | null; pageId?: string | null }): Promise<PageRow | null> {
  if (input.pageId) return (await activePages(tenantId)).find((page) => page.id === input.pageId) ?? null;
  const own = input.ownerId ? await pageOfPerson(tenantId, input.ownerId) : null;
  if (own) return own;
  const team = input.teamId ? await pageOfTeams(tenantId, [input.teamId]) : null;
  return team ?? (input.ownerId ? pageOfTeams(tenantId, [...(await teamIdsOfUser(tenantId, input.ownerId))].sort()) : null);
}

/**
 * A link with which a lead the CRM knows books a time without proving who they are: with `ownerId`'s own page when they
 * have one that is on, else the page of the team, else null. Good for 14 days.
 */
export async function makeBookingLink(tenantId: string, input: { leadId: string; opportunityId?: string | null; ownerId?: string | null; teamId?: string | null; pageId?: string | null; sentBy?: string | null }): Promise<string | null> {
  return runInWorkspace(tenantId, async () => {
    if (!(await isModuleEnabledForTenant(tenantId, "TELEPHONY"))) return null;
    const lead = await currentLead(tenantId, input.leadId), page = lead ? await pageFor(tenantId, input) : null;
    if (!lead || !page) return null;
    const opportunity = input.opportunityId ? await queryOne<{ id: string }>(`select id from "Opportunity" where "tenantId" = $1 and id = $2 and "leadId" = $3 and "deletedAt" is null`, [tenantId, input.opportunityId, lead.id]) : null;
    const token = randomBytes(32).toString("base64url");
    await execute(`insert into "BookingLink" (id, "tenantId", "pageId", "leadId", "opportunityId", "tokenHash", "sentBy", "expiresAt") values ($1, $2, $3, $4, $5, $6, $7, now() + interval '14 days')`, [randomUUID(), tenantId, page.id, lead.id, opportunity?.id ?? null, hashOf(token), input.sentBy ?? null]);
    return `${publicAppOrigin()}${bookingPath(page.slug)}?k=${token}`;
  });
}
