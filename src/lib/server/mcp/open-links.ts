import { query } from "@/lib/db/query";
import type { McpCaller } from "@/lib/server/mcp/access";
import { openRecordIds } from "@/lib/server/open-links";
import { applyTaskScopeClause } from "@/lib/server/record-scope";

// An AI app gets only the names of linked records the account can open. The CRM's task and activity lists do the
// same now (lib/server/open-links.ts); this also covers opportunity rows and single records.

type Row = Record<string, any>;

/** The rows without the linked leads and opportunities this account can't open. */
export async function withOpenLinks<T extends Row>(user: McpCaller["user"], rows: readonly T[]): Promise<T[]> {
  const idsOf = (key: string) => [...new Set(rows.map((row) => row[key]?.id).filter((id): id is string => typeof id === "string"))];
  const [leads, opportunities] = await Promise.all([openRecordIds(user as any, "LEAD", idsOf("lead")), openRecordIds(user as any, "OPPORTUNITY", idsOf("opportunity"))]);
  return rows.map((row) => ({ ...row, lead: row.lead && leads.has(row.lead.id) ? row.lead : null, opportunity: row.opportunity && opportunities.has(row.opportunity.id) ? row.opportunity : null }));
}

/** The rest a task names: of the tasks it waits for, the titles of those this account can open. */
export async function withOpenTaskLinks<T extends Row>(user: McpCaller["user"], task: T): Promise<T> {
  const [row] = await withOpenLinks(user, [task]);
  const blockers = (row.blockedBy ?? []) as Row[];
  if (!blockers.length) return row;
  const values: unknown[] = [user.tenantId, blockers.map((item) => item.taskId)];
  const clauses = ['"tenantId" = $1', "id = any($2::text[])"];
  applyTaskScopeClause(clauses, values, user as any, 1);
  const open = new Set((await query<{ id: string }>(`select id from "Task" where ${clauses.join(" and ")}`, values)).map((item) => item.id));
  return { ...row, blockedBy: blockers.map((item) => (open.has(item.taskId) ? item : { title: "A task this account can't open", status: item.status })) };
}
