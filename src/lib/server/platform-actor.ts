import { queryOneAsSystem, type Queryable } from "@/lib/db/query";

/** Internal authority recheck, not authentication. Pass only a server-resolved actor. */
export async function requireSavedPlatformAdmin(actor: { id: string }, client?: Queryable) {
  if (!actor?.id) throw new Error("FORBIDDEN");
  // Platform membership is global; never grant the tenant runtime role access to it.
  // Re-read the saved account even when its tenant matches the target or RLS is off.
  const saved = await queryOneAsSystem<{ id: string; tenantId: string | null; roleId: string | null }>(
    `select u.id, u."tenantId", u."roleId" from "User" u
     join "PlatformAdmin" p on p."userId" = u.id
     where u.id = $1 and p."isActive" = true and u."deletedAt" is null
       and coalesce(u.status, 'ACTIVE') = 'ACTIVE' limit 1`,
    [actor.id],
    ...(client ? [client] as const : []),
  );
  if (!saved) throw new Error("FORBIDDEN");
  return saved;
}
