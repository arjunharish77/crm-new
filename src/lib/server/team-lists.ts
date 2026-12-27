import { query, type Queryable } from "@/lib/db/query";

// A team's people come from two lists (owner decision, 27 Dec 2026): those whose main team it is
// ("User"."teamId", set on the user's account) and those added on the team's page ("TeamMember"). Being
// in a team for work (call campaigns, shared views, forms, hand-overs) goes by both. Which RECORDS a
// person may see goes by the main team only (record-scope.ts), so don't use this there.

/** True for people in one of the teams. Fixed SQL only: the "User" row's alias, and the parameters holding the workspace and the team ids (text[]). */
export const inTeamsSql = (user: string, tenant: string, teamIds: string) =>
  `(${user}."teamId"::text = any(${teamIds}::text[]) or exists (select 1 from "TeamMember" tm where tm."userId" = ${user}.id and tm."tenantId"::text = ${tenant} and tm."teamId"::text = any(${teamIds}::text[])))`;

/** True when the row is shared with one of this person's teams. Fixed SQL only: the row's team column, and the parameter holding the person's id. */
export const sharedWithTeamOfSql = (teamColumn: string, userId: string) =>
  `exists (select 1 from "User" u where u.id::text = ${userId} and ${inTeamsSql("u", 'u."tenantId"::text', `array[${teamColumn}::text]`)})`;

/** Every team this person is in. */
export async function teamIdsOfUser(tenantId: string, userId: string, client?: Queryable): Promise<Set<string>> {
  const rows = await query<{ teamId: string }>(
    `select "teamId"::text as "teamId" from "User" where "tenantId"::text = $1 and id::text = $2 and "teamId" is not null
     union
     select "teamId"::text from "TeamMember" where "tenantId"::text = $1 and "userId"::text = $2`,
    [tenantId, userId],
    client,
  );
  return new Set(rows.map((row) => String(row.teamId)));
}
