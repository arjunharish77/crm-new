import { query } from "@/lib/db/query";
import { canUseModule } from "@/lib/module-access";
import type { McpCaller } from "@/lib/server/mcp/access";
import { applyRecordScopeClause, applyTaskScopeClause } from "@/lib/server/record-scope";

// The CRM's activity, task and opportunity lists show the name of the linked lead or opportunity, also when the person
// can't open that record (they were given a task on a colleague's lead, for example). An AI app gets only
// the names of records the account can open.

type Row = Record<string, any>;

async function openIds(user: McpCaller["user"], type: "LEAD" | "OPPORTUNITY", ids: string[]): Promise<Set<string>> {
  if (!ids.length || !canUseModule(user as any, type === "LEAD" ? "leads" : "opportunities", "read")) return new Set();
  const values: unknown[] = [user.tenantId, ids];
  const clauses = ['"tenantId" = $1', "id = any($2::text[])"];
  applyRecordScopeClause(clauses, values, user as any, type, 1);
  return new Set((await query<{ id: string }>(`select id from "${type === "LEAD" ? "Lead" : "Opportunity"}" where ${clauses.join(" and ")}`, values)).map((row) => row.id));
}

/** The rows without the linked leads and opportunities this account can't open. */
export async function withOpenLinks<T extends Row>(user: McpCaller["user"], rows: readonly T[]): Promise<T[]> {
  const idsOf = (key: string) => [...new Set(rows.map((row) => row[key]?.id).filter((id): id is string => typeof id === "string"))];
  const [leads, opportunities] = await Promise.all([openIds(user, "LEAD", idsOf("lead")), openIds(user, "OPPORTUNITY", idsOf("opportunity"))]);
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
