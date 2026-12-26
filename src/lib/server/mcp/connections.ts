import { randomUUID } from "crypto";
import { query, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { findAppForClientId, redirectAllowed } from "@/lib/mcp/app-rules";
import { createAuditLog } from "@/lib/server/crm";
import { getActingUserById } from "@/lib/server/acting-user";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { listMcpApps } from "@/lib/server/mcp/apps";
import { isMcpAddress, mcpAddress } from "@/lib/server/mcp/address";
import { McpRefusedError } from "@/lib/server/mcp/refused";
import { createUserNotification } from "@/lib/server/notifications";
import { fingerprintOf, newMcpSecret, verifierMatches } from "@/lib/server/mcp/secrets";

export const CODE_SECONDS = 60;
export const ACCESS_SECONDS = 60 * 60;
export const CONNECTION_DAYS = 90; // P3
const MAX_OPEN_PER_APP = 10;

export type McpCloseReason = "BY_PERSON" | "BY_ADMIN" | "ACCESS_OFF" | "PERSON_INACTIVE" | "SIGNED_OUT" | "PASS_REUSED" | "CODE_REUSED" | "BY_APP" | "REPLACED";

export type SignInRequest = { appId: string; appName: string; clientId: string; redirectUri: string; challenge: string; resource: string; state: string | null };
export type SignInProblem = { error: "invalid_request" | "unsupported_response_type" | "invalid_target"; description: string };

/**
 * Checks what an app sent to the Allow screen. `unknown`: the app or its return address isn't on the
 * approved list, so the person is told here and never sent anywhere. `problem`: the app is known, and gets
 * the error at its own return address.
 */
export async function readSignInRequest(params: { get(name: string): string | null }): Promise<
  | { kind: "ok"; request: SignInRequest }
  | { kind: "unknown"; clientId: string | null }
  | { kind: "problem"; redirectUri: string; state: string | null; problem: SignInProblem }
> {
  const clientId = params.get("client_id");
  const redirectUri = params.get("redirect_uri");
  const app = findAppForClientId(await listMcpApps({ activeOnly: true }), clientId);
  if (!app || !clientId || !redirectAllowed(app, redirectUri)) return { kind: "unknown", clientId: clientId ? clientId.slice(0, 200) : null };
  const state = params.get("state");
  const fail = (error: SignInProblem["error"], description: string) => ({ kind: "problem" as const, redirectUri, state: state && state.length <= 2_000 ? state : null, problem: { error, description } });
  if (state && state.length > 2_000) return fail("invalid_request", "state is too long");
  if (params.get("response_type") !== "code") return fail("unsupported_response_type", "Only response_type=code is supported");
  const challenge = params.get("code_challenge");
  if (params.get("code_challenge_method") !== "S256" || !challenge || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) return fail("invalid_request", "PKCE with S256 is required");
  if (!isMcpAddress(params.get("resource"))) return fail("invalid_target", "resource must be the address of this server");
  return { kind: "ok", request: { appId: app.id, appName: app.name, clientId, redirectUri, challenge, resource: mcpAddress(), state } };
}

type Person = { id: string; tenantId: string; roleId?: string | null; sessionId?: string | null };

/**
 * First in every transaction here that writes a code, a connection or an audit row. A password change locks the
 * person's row and then ends their codes and connections; taking these in any other order lets the two block each
 * other, and the database might then undo the password change.
 */
async function holdPerson(tx: Queryable, userId: string) {
  await tx.query(`select 1 from "User" where id = $1 for key share`, [userId]);
}

/** The person pressed Allow. The code goes to the app's own return address and works once, for a minute. */
export async function createSignInCode(person: Person, request: SignInRequest) {
  const code = newMcpSecret("code");
  await withTransaction(person, async (tx) => {
    await holdPerson(tx, person.id);
    // Looked at again under a lock: a password change may have ended this sign-in since the request began.
    const signedIn = (await tx.query(
      `select 1 from "UserSession" where id = $1 and "userId" = $2 and "revokedAt" is null and "expiresAt" > now() for share`, [person.sessionId ?? null, person.id],
    )).rows.length > 0;
    if (!signedIn) throw new Error("UNAUTHORIZED");
    await tx.query(
      `insert into "McpSignInCode" ("codeHash", "tenantId", "userId", "appId", "redirectUri", "challenge", "resource", "expiresAt", "sessionId")
       values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(secs => $8), $9)`,
      [code.hash, person.tenantId, person.id, request.appId, request.redirectUri, request.challenge, request.resource, CODE_SECONDS, person.sessionId],
    );
  });
  return code.value;
}

export type McpPasses = { accessToken: string; renewToken: string; expiresIn: number };
/** Why no pass was given. The app only hears "invalid_grant", or for PAUSED to try again later. */
export type PassRefusal = { refused: "UNKNOWN" | "EXPIRED" | "REUSED" | "MISMATCH" | "PERSON" | "PAUSED" };
type PersonCheck = (tenantId: string, userId: string, appId: string) => Promise<void>;

/** Only a refusal is a refusal. A database that didn't answer must not look like one: the app would throw its pass away. */
async function personRefused(check: Promise<void>): Promise<PassRefusal | null> {
  try {
    await check;
    return null;
  } catch (error) {
    if (!(error instanceof McpRefusedError)) throw error;
    return { refused: error.reason === "STOPPED" ? "PAUSED" : "PERSON" };
  }
}

async function issuePasses(tx: Queryable, tenantId: string, connectionId: string): Promise<McpPasses> {
  const access = newMcpSecret("access");
  const renew = newMcpSecret("renew");
  await tx.query(
    `insert into "McpPass" ("hash", "tenantId", "connectionId", "kind", "expiresAt")
     select v.hash, c."tenantId", c.id, v.kind, least(c."expiresAt", now() + v.lasts)
       from "McpConnection" c, (values ($3, 'ACCESS', make_interval(secs => $5)), ($4, 'RENEW', interval '1 year')) as v(hash, kind, lasts)
      where c.id = $2 and c."tenantId" = $1`,
    [tenantId, connectionId, access.hash, renew.hash, ACCESS_SECONDS],
  );
  return { accessToken: access.value, renewToken: renew.value, expiresIn: ACCESS_SECONDS };
}

async function clientIs(clientId: unknown, appId: string) {
  return findAppForClientId(await listMcpApps({ activeOnly: true }), clientId)?.id === appId;
}

/** First passes for a sign-in code. `mayUse` throws when the person may not (or no longer) use this app. */
export async function exchangeSignInCode(input: { code: unknown; verifier: unknown; redirectUri: unknown; clientId: unknown; resource: unknown }, mayUse: PersonCheck): Promise<McpPasses | PassRefusal> {
  const hash = fingerprintOf("code", input.code);
  // The code tells which workspace it belongs to; from then on everything runs inside that workspace.
  const found = hash && await queryOneAsSystem<{ tenantId: string; userId: string; appId: string }>(`select "tenantId", "userId", "appId" from "McpSignInCode" where "codeHash" = $1`, [hash]);
  if (!found) return { refused: "UNKNOWN" };
  const { tenantId, userId, appId } = found;
  // Used up first, whatever follows: a code never gets a second try.
  const used = await withTransaction({ id: userId, tenantId }, async (tx) => {
    await holdPerson(tx, userId);
    const code = (await tx.query(
      `update "McpSignInCode" set "usedAt" = now() where "codeHash" = $1 and "usedAt" is null returning "redirectUri", "challenge", "resource", "expiresAt" > now() as "fresh"`, [hash],
    )).rows[0];
    if (code) return code;
    // Seen before: whoever holds it, the connection it opened can't be trusted any more.
    const opened = (await tx.query(`select "connectionId" from "McpSignInCode" where "codeHash" = $1`, [hash])).rows[0]?.connectionId;
    if (opened) await closeIn(tx, tenantId, opened, "CODE_REUSED");
    return null;
  });
  if (!used) return { refused: "REUSED" };
  if (!used.fresh) return { refused: "EXPIRED" };
  if (used.redirectUri !== input.redirectUri || !verifierMatches(input.verifier, used.challenge) || !(await clientIs(input.clientId, appId))
    || used.resource !== mcpAddress() || (input.resource != null && !isMcpAddress(input.resource))) return { refused: "MISMATCH" };
  const no = await personRefused(mayUse(tenantId, userId, appId));
  if (no) return no;
  const person = await getActingUserById(userId);
  const context = { id: userId, tenantId, roleId: person?.roleId ?? null };
  const answer = await withTransaction<McpPasses | PassRefusal>(context, async (tx) => {
    await holdPerson(tx, userId);
    // Ending the person's sign-ins removes their codes (close-on-sign-out.ts). Held here, so that a password
    // change either comes first and leaves nothing to exchange, or waits and then closes this connection.
    const held = (await tx.query(`select "sessionId" from "McpSignInCode" where "codeHash" = $1 for update`, [hash])).rows[0];
    if (!held) return { refused: "PERSON" };
    const id = randomUUID();
    await tx.query(
      `insert into "McpConnection" (id, "tenantId", "userId", "appId", "resource", "expiresAt", "sessionId") values ($1, $2, $3, $4, $5, now() + make_interval(days => $6), $7)`,
      [id, tenantId, userId, appId, used.resource, CONNECTION_DAYS, held.sessionId],
    );
    await tx.query(`update "McpSignInCode" set "connectionId" = $2 where "codeHash" = $1`, [hash, id]);
    await tx.query(
      `update "McpConnection" set "revokedAt" = now(), "revokedReason" = 'REPLACED'
        where "tenantId" = $1 and id in (
          select id from "McpConnection" where "tenantId" = $1 and "userId" = $2 and "appId" = $3 and "revokedAt" is null and "expiresAt" > now()
           order by "createdAt" desc, id offset $4)`,
      [tenantId, userId, appId, MAX_OPEN_PER_APP],
    );
    await createAuditLog({ id: userId, tenantId } as any, "CONNECT", "MCP_CONNECTION", id, null, { appId }, null, tx as any);
    return issuePasses(tx, tenantId, id);
  });
  if ("accessToken" in answer) await tellPerson(context, appId);
  return answer;
}

/** So that someone notices an app they didn't connect. */
async function tellPerson(context: Person, appId: string) {
  await runWithTenantContext({ tenantId: context.tenantId, userId: context.id, roleId: context.roleId ?? null }, async () => {
    const app = (await listMcpApps({ activeOnly: true })).find((entry) => entry.id === appId)?.name ?? "An AI app";
    await createUserNotification({
      tenantId: context.tenantId, userId: context.id, category: "SECURITY", title: `${app} was connected to your account`,
      message: "It can use the CRM as you. If this wasn't you, disconnect it under My account › AI apps and change your password.",
      data: { event: "MCP_CONNECTED", href: "/dashboard/account/ai-apps?section=connections" },
    });
  }).catch((error) => logEvent("warn", "MCP connection notice failed", errorDetail(error)));
}

/** New passes for a renewal pass, which then stops working. Shown a second time, it closes the connection. */
export async function renewPasses(input: { pass: unknown; clientId: unknown; resource: unknown }, mayUse: PersonCheck): Promise<McpPasses | PassRefusal> {
  const hash = fingerprintOf("renew", input.pass);
  const found = hash && await queryOneAsSystem<{ tenantId: string; connectionId: string; userId: string; appId: string }>(
    `select p."tenantId", p."connectionId", c."userId", c."appId" from "McpPass" p
       join "McpConnection" c on c.id = p."connectionId" and c."tenantId" = p."tenantId" where p."hash" = $1 and p."kind" = 'RENEW'`, [hash]);
  if (!found) return { refused: "UNKNOWN" };
  const { tenantId, connectionId, userId, appId } = found;
  if (!(await clientIs(input.clientId, appId)) || (input.resource != null && !isMcpAddress(input.resource))) return { refused: "MISMATCH" };
  const context = { id: userId, tenantId };
  const spent = await withTransaction(context, async (tx) => !!(await tx.query(`select 1 from "McpPass" where "hash" = $1 and "usedAt" is not null`, [hash])).rows.length);
  if (!spent) {
    // Not used up: after the emergency stop the same pass works again without a new sign-in.
    const no = await personRefused(mayUse(tenantId, userId, appId));
    if (no) return no;
  }
  return withTransaction<McpPasses | PassRefusal>(context, async (tx) => {
    await holdPerson(tx, userId);
    // Then the connection, so a renewal and a disconnect can't pass each other.
    const open = (await tx.query(`select "revokedAt" is null and "expiresAt" > now() as "open" from "McpConnection" where id = $1 and "tenantId" = $2 for update`, [connectionId, tenantId])).rows[0]?.open;
    const first = (await tx.query(`update "McpPass" set "usedAt" = now() where "hash" = $1 and "usedAt" is null returning "hash"`, [hash])).rows.length > 0;
    if (!first) {
      await closeIn(tx, tenantId, connectionId, "PASS_REUSED");
      return { refused: "REUSED" };
    }
    if (!open) return { refused: "EXPIRED" };
    return issuePasses(tx, tenantId, connectionId);
  });
}

/** The caller holds the person (holdPerson) already. */
async function closeIn(tx: Queryable, tenantId: string, connectionId: string, reason: McpCloseReason) {
  const closed = (await tx.query<{ userId: string; appId: string }>(
    `update "McpConnection" set "revokedAt" = now(), "revokedReason" = $3 where id = $1 and "tenantId" = $2 and "revokedAt" is null returning "userId", "appId"`,
    [connectionId, tenantId, reason],
  )).rows[0];
  if (closed) await createAuditLog({ id: closed.userId, tenantId } as any, "DISCONNECT", "MCP_CONNECTION", connectionId, null, { appId: closed.appId, reason }, null, tx as any);
  return !!closed;
}

export async function closeMcpConnection(tenantId: string, connectionId: string, reason: McpCloseReason) {
  return withTransaction({ id: "", tenantId }, async (tx) => {
    const owner = (await tx.query<{ userId: string }>(`select "userId" from "McpConnection" where id = $1 and "tenantId" = $2`, [connectionId, tenantId])).rows[0];
    if (!owner) return false;
    await holdPerson(tx, owner.userId);
    return closeIn(tx, tenantId, connectionId, reason);
  });
}

/** Disconnect pressed by the person (their own only) or by a workspace admin (anyone's in the workspace). */
export async function disconnectMcp(actor: Person, connectionId: string, as: "PERSON" | "ADMIN") {
  return withTransaction(actor, async (tx) => {
    await holdPerson(tx, actor.id);
    const closed = (await tx.query<{ userId: string; appId: string }>(
      `update "McpConnection" set "revokedAt" = now(), "revokedReason" = $3
        where id = $1 and "tenantId" = $2 and "revokedAt" is null and ($4::text is null or "userId" = $4) returning "userId", "appId"`,
      [connectionId, actor.tenantId, as === "ADMIN" ? "BY_ADMIN" : "BY_PERSON", as === "ADMIN" ? null : actor.id],
    )).rows[0];
    if (!closed) throw new Error("MCP_CONNECTION_NOT_FOUND");
    await createAuditLog(actor as any, "DISCONNECT", "MCP_CONNECTION", connectionId, null, { ...closed, reason: as === "ADMIN" ? "BY_ADMIN" : "BY_PERSON" }, null, tx as any);
  });
}

/** An app gives up its own pass (RFC 7009). It never learns whether the pass existed. */
export async function revokeByPass(value: unknown) {
  const hash = fingerprintOf("renew", value) ?? fingerprintOf("access", value);
  const found = hash && await queryOneAsSystem<{ tenantId: string; connectionId: string }>(`select "tenantId", "connectionId" from "McpPass" where "hash" = $1`, [hash]);
  if (found) await closeMcpConnection(found.tenantId, found.connectionId, "BY_APP");
}

export async function touchMcpConnection(tenantId: string, connectionId: string, lastUsedAt: string | Date | null) {
  if (lastUsedAt && Date.now() - new Date(lastUsedAt).getTime() < 60_000) return;
  await withTransaction({ id: "", tenantId }, (tx) => tx.query(`update "McpConnection" set "lastUsedAt" = now() where id = $1 and "tenantId" = $2`, [connectionId, tenantId]));
}

/** Open connections: one person's, or the whole workspace's for an admin. */
export async function listMcpConnections(tenantId: string, userId?: string) {
  return runWithTenantContext({ tenantId, userId: userId ?? null, roleId: null }, () => query<{ id: string; userId: string; userName: string | null; appId: string; appName: string; createdAt: string; lastUsedAt: string | null; expiresAt: string }>(
    `select c.id, c."userId", u.name as "userName", c."appId", a."name" as "appName", c."createdAt", c."lastUsedAt", c."expiresAt"
       from "McpConnection" c join "McpApp" a on a.id = c."appId" join "User" u on u.id = c."userId" and u."tenantId" = c."tenantId"
      where c."tenantId" = $1 and ($2::text is null or c."userId" = $2) and c."revokedAt" is null and c."expiresAt" > now()
      order by coalesce(c."lastUsedAt", c."createdAt") desc, c.id limit 500`,
    [tenantId, userId ?? null],
  ));
}
