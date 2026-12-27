import { reportsTo } from "@/lib/server/reporting-line";

/**
 * Who may choose who else sees a lead or an opportunity: its owner, anyone whose role isn't limited to their own
 * records (TEAM/ALL), and a manager of its owner. Not everyone who can read it: a person it was shared with
 * can't share it further.
 */
export async function canManageRecordSharing(user: any, record: { ownerId?: string | null }): Promise<boolean> {
  if (record.ownerId === user.id) return true;
  const permissions = user.role && typeof user.role === "object" ? user.role.permissions : null;
  if (permissions?.recordAccess === "TEAM" || permissions?.recordAccess === "ALL") return true;
  return reportsTo(user, record.ownerId);
}
