// B17: work that no person started (worker jobs, inbound messages, provider events) runs as the
// "system" actor. It is a label, never a credential: it is only ever constructed in server code,
// never from request input, and it grants nothing by itself; callers keep their own checks.
//
// "system" is not a User row, so it must never be written into a column that references
// "User"(id). Creator/author columns that allow null store null for system work; the few that
// require a user (AuditLog.userId) resolve a real fallback user and record that the system acted.
export const SYSTEM_ACTOR_ID = "system";

export function systemActor(tenantId: string) {
  return { id: SYSTEM_ACTOR_ID, tenantId };
}

export function isSystemActor(user: { id?: string | null } | null | undefined) {
  return !user?.id || user.id === SYSTEM_ACTOR_ID;
}

/** The User id for a nullable creator/author column: the person, or null for system work. */
export function actorUserId(user: { id?: string | null } | null | undefined): string | null {
  return isSystemActor(user) ? null : (user!.id as string);
}
