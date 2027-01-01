import { execute, type Queryable } from "@/lib/db/query";

/**
 * Waits for its turn to change which row of a list is the default. Call it first in the transaction, then clear the old
 * default and set the new one: two people choosing at the same moment go one after the other, and a choice that fails
 * leaves the old default. The database refuses a second default (migration 0242), so clear before you set.
 */
export async function lockDefaultOf(tx: Queryable, list: "case-status" | "case-priority" | "assignment-rule" | "dashboard-tab", tenantId: string | null, userId = "") {
  await execute("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`default-of:${list}:${tenantId ?? ""}:${userId}`], tx);
}
