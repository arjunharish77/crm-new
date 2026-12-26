import { executeAsSystem, type Queryable } from "@/lib/db/query";

/**
 * A person's sign-ins were ended (password changed or reset, two-factor reset, account removed, "sign out
 * everywhere else"): the AI apps they signed in to end with them, or a stranger who had connected one
 * would keep it for 90 days. Called from sessions.ts, partly before a workspace is known. Kept apart from
 * connections.ts so that sessions.ts doesn't pull in the rest of the CRM.
 */
export async function closeMcpConnectionsOfUser(userId: string, client?: Queryable) {
  await close(userId, null, client);
}

/**
 * One device was signed out by its person or an admin: what was connected from it ends. Not on a normal sign-out.
 * Says whether anything was still open, so that signing out a device a second time finishes what failed the first time.
 */
export async function closeMcpConnectionsOfSession(userId: string, sessionId: string, client?: Queryable, tenantId?: string) {
  return close(userId, sessionId, client, tenantId);
}

async function close(userId: string, sessionId: string | null, client?: Queryable, tenantId?: string) {
  const which = `"userId" = $1 and ($2::text is null or "sessionId" = $2) and ($3::text is null or "tenantId" = $3)`;
  const values = [userId, sessionId, tenantId ?? null];
  // The codes first: a code that is being exchanged right now makes this wait, and the update then sees its connection.
  const codes = await executeAsSystem(`delete from "McpSignInCode" where ${which}`, values, client);
  const connections = await executeAsSystem(`update "McpConnection" set "revokedAt" = now(), "revokedReason" = 'SIGNED_OUT' where ${which} and "revokedAt" is null`, values, client);
  return codes + connections > 0;
}
