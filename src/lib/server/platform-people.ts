import { queryAsSystem } from "@/lib/db/query";
import { escapeLike } from "@/lib/query-filters";
import { lockedAmong } from "@/lib/server/sign-in-locks";
import { invitationStatusOf } from "@/lib/server/user-onboarding";
import type { PersonFound } from "@/lib/platform-people";

// Super Admin › People: which workspace somebody is in, and why they can't get in (PA-9). Only for
// requirePlatformAdmin callers; reads across workspaces and changes nothing. No password, secret, phone
// number or preference leaves the database.

export const PEOPLE_LIMIT = 50;

export async function findPeople(term: string): Promise<{ people: PersonFound[]; more: boolean }> {
  const rows = await queryAsSystem<any>(
    `select u.id, u.name, u.email, u.status, u."deletedAt", u."mfaEnabled", u."mustChangePassword", u."tenantId",
            exists (select 1 from "PlatformAdmin" pa where pa."userId" = u.id and pa."isActive" = true) as "platformAdmin",
            t.name as "workspaceName", t.status as "workspaceStatus", r.name as "roleName",
            s."lastSignInAt", i."expiresAt" as "inviteExpiresAt", i."usedAt" as "inviteUsedAt", i."invalidatedReason" as "inviteEndedBy"
     from "User" u
     left join "Tenant" t on t.id = u."tenantId"
     left join "Role" r on r.id = u."roleId"
     left join lateral (select max(x."createdAt") as "lastSignInAt" from "UserSession" x where x."userId" = u.id and x."isImpersonation" = false) s on true
     left join lateral (
       select p."expiresAt", p."usedAt", p."invalidatedReason" from "PasswordResetToken" p
       where p."userId" = u.id and p.purpose = 'INVITE' order by p."createdAt" desc, p.id desc limit 1
     ) i on true
     where u.email ilike $1 or u.name ilike $1
     order by (lower(u.email) = $2) desc, u."deletedAt" is not null, u.name, u.id
     limit $3`,
    [`%${escapeLike(term)}%`, term.toLowerCase(), PEOPLE_LIMIT + 1],
  );
  const shown = rows.slice(0, PEOPLE_LIMIT);
  const locks = new Map((await lockedAmong(shown).catch(() => [])).map((lock) => [lock.userId, lock.until]));
  return {
    more: rows.length > PEOPLE_LIMIT,
    people: shown.map((row) => ({
      id: row.id, name: row.name, email: row.email, role: row.roleName ?? null,
      workspace: row.tenantId ? { id: row.tenantId, name: row.workspaceName ?? "", suspended: row.workspaceStatus === "SUSPENDED" } : null,
      active: row.status === "ACTIVE" && !row.deletedAt, deleted: !!row.deletedAt,
      platformAdmin: row.platformAdmin === true, twoStep: row.mfaEnabled === true, mustChangePassword: row.mustChangePassword === true,
      lastSignInAt: row.lastSignInAt ? new Date(row.lastSignInAt).toISOString() : null,
      lockedUntil: locks.get(row.id) ?? null,
      invitation: row.inviteExpiresAt ? invitationStatusOf({ expiresAt: row.inviteExpiresAt, usedAt: row.inviteUsedAt, invalidatedReason: row.inviteEndedBy }) : null,
    })),
  };
}
