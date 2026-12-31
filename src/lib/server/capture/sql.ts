/** A person who can own leads: active, and not a partner. `u` is "User", `r` its "Role" (left joined). */
export const ACTIVE_USER_IN_WORKSPACE = `u.status = 'ACTIVE' and u."deletedAt" is null and coalesce(r.permissions->>'isPartnerRole', 'false') <> 'true'`;
