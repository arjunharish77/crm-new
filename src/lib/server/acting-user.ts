import { getCurrentUserById } from "@/lib/repositories/auth-admin-postgres";
import { isPlatformAdminMfaPending } from "@/lib/server/platform-admin-mfa";

/**
 * The person a background job acts as (an export or import they asked for, a campaign they launched,
 * a report schedule they own, a popup or mention shown to them), read again from the database.
 *
 * Same two-factor rule as a request (auth.ts resolveUserFromPayload): a platform admin without
 * two-factor is an ordinary user, so a job never gives them the platform powers that their own
 * requests are refused. Whether the account is still active, and in the right workspace, stays the
 * caller's check: each job has its own answer for an account that was switched off.
 */
export async function getActingUserById(userId: string) {
  const user = await getCurrentUserById(userId);
  if (!user) return user;
  const platformAdminMfaPending = isPlatformAdminMfaPending(user);
  return platformAdminMfaPending ? { ...user, isPlatformAdmin: false, platformAdminMfaPending } : user;
}
