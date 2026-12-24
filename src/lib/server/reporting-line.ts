import { queryOne } from "@/lib/db/query";
import { reportingLineSql, usesHierarchy } from "@/lib/server/record-scope";

type Viewer = Parameters<typeof usesHierarchy>[0];

/** Whether `personId` reports to this person, directly or through others (the hierarchy, record-scope.ts). */
export async function reportsTo(user: Viewer, personId: string | null | undefined): Promise<boolean> {
  if (!personId || personId === user.id || !usesHierarchy(user)) return false;
  return !!(await queryOne(`select id from "User" where "tenantId" = $1 and id = $3 and id in ${reportingLineSql(2, 1)} limit 1`, [user.tenantId, user.id, personId]));
}
