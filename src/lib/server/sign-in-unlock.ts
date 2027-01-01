import { queryOne } from "@/lib/db/query";
import { createAuditLog } from "@/lib/server/crm";
import { endSignInLocks } from "@/lib/server/sign-in-locks";

/**
 * "Unlock" on Settings › Users: ends every sign-in lock and wait of somebody in the admin's own workspace (owner's
 * answer 6, January 2027). The Super Admin's is in platform-people-actions.ts. The audit line comes first: an unlock
 * that couldn't be written down doesn't happen.
 */
export async function unlockSignInAsAdmin(admin: { id: string; tenantId: string | null }, userId: string, tenantId: string): Promise<void> {
  const person = await queryOne<{ id: string }>(`select id from "User" where id = $1 and "tenantId" = $2 and "deletedAt" is null`, [userId, tenantId]);
  if (!person) throw new Error("USER_NOT_FOUND");
  await createAuditLog(admin as any, "ACCOUNT_UNLOCKED", "USER", person.id, null, null, { unlockedBy: admin.id });
  await endSignInLocks(person.id);
}
