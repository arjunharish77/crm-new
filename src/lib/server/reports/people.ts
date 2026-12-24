import { query } from "@/lib/db/query";
import { recordAccessLevel, reportingLineSql, usesHierarchy } from "@/lib/server/record-scope";

// Whose own work (activities, calls, assignments, performance rows) a viewer may count: themselves,
// their team when their role sees team records, and everyone below them in the reporting line
// (owner decision, 23 Dec 2026). Null when they see everyone's. For the places that compare a
// person's id; records themselves are narrowed in SQL by record-scope.ts.
export async function visiblePeople(user: Parameters<typeof recordAccessLevel>[0]): Promise<Set<string> | null> {
  const level = recordAccessLevel(user);
  if (level === "ALL") return null;
  const self = user.recordScopeActorId ?? user.id;
  const others: string[] = [];
  const values: unknown[] = [user.tenantId, self];
  if (level === "TEAM" && user.teamId) {
    values.push(user.teamId);
    others.push(`"teamId"::text = $${values.length}`);
  }
  if (usesHierarchy(user)) others.push(`id in ${reportingLineSql(2, 1)}`);
  if (!user.tenantId || others.length === 0) return new Set([self]);
  // $2 is always used, so it is always bound, with or without the reporting line.
  const people = await query<{ id: string }>(`select id from "User" where "tenantId" = $1 and (id = $2 or ${others.join(" or ")})`, values);
  return new Set([self, ...people.map((person) => person.id)]);
}
