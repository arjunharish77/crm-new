import { queryAsSystem } from "@/lib/db/query";
import { reportWarning } from "@/lib/server/error-reporting";
import { logEvent } from "@/lib/server/logger";

// Every night: does a record of one workspace point at a record of another? The screens and the API check every link
// before they save it; the database doesn't, as its foreign keys leave the workspace out. There should be none, so
// whatever this finds is a fault to look into. It changes nothing. Recurring job "workspaceLinks.check" (scripts/worker.ts).

export type WorkspaceLink = { from: string; column: string; to: string };

// Read from the database's own foreign keys, so a new table is looked at without being named here.
export const LINKS_SQL = `
  select f.relname as "from", a.attname as "column", t.relname as "to"
  from pg_constraint k
    join pg_class f on f.oid = k.conrelid
    join pg_class t on t.oid = k.confrelid
    join pg_attribute a on a.attrelid = k.conrelid and a.attnum = k.conkey[1] and a.attname <> 'tenantId'
    join pg_attribute i on i.attrelid = k.confrelid and i.attnum = k.confkey[1] and i.attname = 'id'
  where k.contype = 'f' and k.connamespace = 'public'::regnamespace and array_length(k.conkey, 1) = 1
    and exists (select 1 from pg_attribute x where x.attrelid = k.conrelid and x.attname = 'tenantId' and not x.attisdropped)
    and exists (select 1 from pg_attribute x where x.attrelid = k.confrelid and x.attname = 'tenantId' and not x.attisdropped)
  order by 1, 2`;

// The call log keeps these as uuid, which a foreign key to a text column can't join.
export const CALL_LINKS: WorkspaceLink[] = [
  { from: "TelephonyCallLog", column: "leadId", to: "Lead" },
  { from: "TelephonyCallLog", column: "opportunityId", to: "Opportunity" },
  { from: "TelephonyCallLog", column: "activityId", to: "Activity" },
];

const name = (value: string) => `"${value.replaceAll('"', '""')}"`;

/** How many rows of one table point across, and into how many workspaces. What the platform's own admins did isn't counted. */
export const acrossSql = ({ from, column, to }: WorkspaceLink) => `
  select count(*)::int as rows, (array_agg(distinct a."tenantId"))[1:5] as workspaces
  from ${name(from)} a join ${name(to)} b on b.id::text = a.${name(column)}::text
  where a."tenantId" <> b."tenantId"${to === "User" ? ` and not exists (select 1 from "PlatformAdmin" p where p."userId" = b.id)` : ""}`;

export async function checkWorkspaceLinks() {
  const links = [...(await queryAsSystem<WorkspaceLink>(LINKS_SQL)), ...CALL_LINKS];
  const across: Array<WorkspaceLink & { rows: number }> = [];
  // One after the other: it is a check in the night, not a race.
  for (const link of links) {
    const [found] = await queryAsSystem<{ rows: number; workspaces: string[] | null }>(acrossSql(link));
    if (!found?.rows) continue;
    across.push({ ...link, rows: found.rows });
    const detail = { link: `${link.from}.${link.column}`, to: link.to, rows: found.rows, workspaces: found.workspaces ?? [] };
    logEvent("error", "RECORD_POINTS_AT_ANOTHER_WORKSPACE", detail);
    reportWarning("A record points at a record of another workspace", `workspace-link:${detail.link}`, { link: detail.link, to: link.to, rows: found.rows });
  }
  return { links: links.length, across };
}
