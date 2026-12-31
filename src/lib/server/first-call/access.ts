import type { TenantUser } from "@/lib/server/crm";
import { assertTenantModule } from "@/lib/server/module-entitlements";
import { reportingLineSql, usesHierarchy } from "@/lib/server/record-scope";
import { inTeamsSql } from "@/lib/server/team-lists";
import { FirstCallError } from "./store";

// Who sees which first calls, and who may give them to somebody or stop them. An admin: all. A manager: those of the
// people below them. The lead of a team: those of the team. Everybody else: the ones they own, took or are asked for.

export type Staff = TenantUser & { tenantId: string; isTenantAdmin?: boolean; isPlatformAdmin?: boolean; isImpersonating?: boolean };

export const isFirstCallAdmin = (user: Staff) => !!(user.isTenantAdmin || user.isPlatformAdmin);
const isPartner = (user: Staff) => !!(user.role as { permissions?: { isPartnerRole?: boolean } } | null | undefined)?.permissions?.isPartnerRole;

export async function assertStaff(user: Staff): Promise<string> {
  if (!user.tenantId) throw new FirstCallError("Open a workspace first.", 403);
  await assertTenantModule(user, "TELEPHONY");
  if (isPartner(user)) throw new FirstCallError("First calls are for the workspace's own staff.", 403);
  return user.tenantId;
}

// In all of these `$1` is the workspace, `$2` the person, and `f` the first call.
export const OWNER_SQL = `(case when f."ownerOf" = 'OPPORTUNITY' and f."opportunityId" is not null then (select o."ownerId" from "Opportunity" o where o."tenantId" = $1 and o.id = f."opportunityId") else (select l."ownerId" from "Lead" l where l."tenantId" = $1 and l.id = f."leadId") end)`;
const LED = `array(select t.id::text from "Team" t where t."tenantId" = $1 and t."leadId"::text = $2)`;
const below = (user: Staff) => `(select u.id from "User" u where u."tenantId" = $1 and (${usesHierarchy(user as never) ? `u.id in ${reportingLineSql(2, 1)} or ` : ""}${inTeamsSql("u", "$1", LED)}))`;

/** True for a first call this person may give to somebody or stop. */
export const managesSql = (user: Staff) => (isFirstCallAdmin(user) ? "$2::text is not null" : `(${OWNER_SQL} in ${below(user)} or f."takenBy" in ${below(user)}
  or (f.settings->'people'->>'from' = 'TEAM' and f.settings->'people'->>'teamId' = any(${LED}))
  or exists (select 1 from "FirstCallOffer" x where x."firstCallId" = f.id and x."userId" in ${below(user)}))`);
const isOwnSql = `(${OWNER_SQL} = $2 or f."takenBy" = $2 or exists (select 1 from "FirstCallOffer" x where x."firstCallId" = f.id and x."userId" = $2 and x.status in ('OPEN', 'TAKEN')))`;
export const seesSql = (user: Staff) => (isFirstCallAdmin(user) ? "$2::text is not null" : `(${isOwnSql} or ${managesSql(user)})`);

/** The people whose first calls this person looks after, as a condition on the "User" row `u`. */
export const looksAfterSql = (user: Staff) => (isFirstCallAdmin(user) ? "$2::text is not null" : `(u.id = $2 or u.id in ${below(user)})`);
