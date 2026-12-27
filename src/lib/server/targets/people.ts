import { query, type Queryable } from "@/lib/db/query";
import { teamAt } from "@/lib/server/targets/counting";

export type TargetPerson = { id: string; name: string; email: string; managerId: string | null; teamId: string | null };

/** Everyone a target can be set for, with their team at that moment: active people of the workspace, no partner logins. */
export const targetPeople = (tenantId: string, at: Date = new Date(), client?: Queryable) => query<TargetPerson>(
  `select u.id, coalesce(nullif(btrim(u.name), ''), 'No name') as name, u.email, u."managerId", ${teamAt("$1", "u.id", "$2")} as "teamId"
     from "User" u left join "Role" r on r.id = u."roleId"
    where u."tenantId" = $1 and coalesce(u.status, 'ACTIVE') = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions ->> 'isPartnerRole', 'false') <> 'true'
    order by lower(coalesce(u.name, '')), u.id`,
  [tenantId, at], client);
