import { query } from "@/lib/db/query";
import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { fieldPermissionMap } from "@/lib/server/field-permissions";
import { sourceKeySql } from "@/lib/source-match";

const MOST_SOURCES = 500;
const KEY = sourceKeySql("source");
type Viewer = Parameters<typeof buildLeadWhere>[0];

// The list of lead sources makes itself from the leads, so a new one is in it as soon as its first lead is (owner,
// 1 Jan 2027). What an admin decided about a source is in "LeadSourceName" (lib/server/source-names.ts).

/** Each source of the leads this person can see, by what makes two spellings one, with its most used spelling. */
export async function leadSourceSpellings(user: Viewer): Promise<Map<string, string>> {
  if (fieldPermissionMap(user as any, "leads").source === "hidden") return new Map();
  const where = buildLeadWhere(user, null);
  const rows = await query<{ key: string; label: string }>(
    `select ${KEY} as key, mode() within group (order by btrim(source)) as label from "Lead" ${where.sql} and btrim(source) <> '' group by 1`, where.values);
  return new Map(rows.map((row) => [row.key, row.label]));
}

/**
 * The sources to choose from: those of the leads this person can see, the most used first, then the ones an admin added
 * that have no lead here yet. Without the ones that are hidden or joined to another. Nothing when their permissions hide
 * the Source field.
 */
export const listLeadSourcesForTenant = async (user: Viewer): Promise<string[]> => (await countLeadSources(user)).map((row) => row.source);

/** The same, each with the number of those leads that have it. */
export async function countLeadSources(user: Viewer): Promise<Array<{ source: string; count: number }>> {
  if (fieldPermissionMap(user as any, "leads").source === "hidden") return [];
  const where = buildLeadWhere(user, null), tenant = `$${where.values.length + 1}`;
  return query<{ source: string; count: number }>(
    `with used as (select ${KEY} as key, mode() within group (order by btrim(source)) as label, count(*) as leads from "Lead" ${where.sql} and btrim(source) <> '' group by 1)
     select coalesce(used.label, btrim(named.name)) as source, coalesce(used.leads, 0)::int as count
       from used full join (select * from "LeadSourceName" where "tenantId" = ${tenant}) named on named.key = used.key
      where coalesce(named.state, 'SHOWN') = 'SHOWN'
      order by coalesce(used.leads, 0) desc, coalesce(used.key, named.key)
      limit ${MOST_SOURCES}`,
    [...where.values, user.tenantId ?? null],
  );
}
