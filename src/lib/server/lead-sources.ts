import { query } from "@/lib/db/query";
import { buildLeadWhere } from "@/lib/repositories/leads-postgres";
import { fieldPermissionMap } from "@/lib/server/field-permissions";

const MOST_SOURCES = 500;

/**
 * The different sources of the leads this person can see, the most used first. Spellings that differ
 * only in capitals or spaces count once, under the most common one. Nothing when their permissions
 * hide the Source field.
 */
export async function listLeadSourcesForTenant(user: Parameters<typeof buildLeadWhere>[0]): Promise<string[]> {
  if (fieldPermissionMap(user as any, "leads").source === "hidden") return [];
  const where = buildLeadWhere(user, null);
  const rows = await query<{ label: string }>(
    `select mode() within group (order by btrim(source)) as label
       from "Lead" ${where.sql} and btrim(source) <> ''
      group by lower(btrim(source))
      order by count(*) desc, lower(btrim(source))
      limit ${MOST_SOURCES}`,
    where.values,
  );
  return rows.map((row) => row.label);
}
