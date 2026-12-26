import { queryOne, queryOneAsSystem } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { effectiveMcpLimits, type McpCallerKind, type McpLimits } from "@/lib/mcp/limits";
import type { McpAppRow } from "@/lib/mcp/app-rules";
import type { ChangeSource } from "@/lib/change-source";
import { MCP_MODULE_KEY } from "@/lib/module-availability";
import { getActingUserById } from "@/lib/server/acting-user";
import { isModuleEnabledForTenant } from "@/lib/server/module-entitlements";
import { getWorkspaceNetworkPolicy, isNetworkAllowedForWorkspace } from "@/lib/server/workspace-networks";
import { isAddressOfApp } from "@/lib/server/mcp/apps";
import { closeMcpConnection, touchMcpConnection } from "@/lib/server/mcp/connections";
import { McpRefusedError } from "@/lib/server/mcp/refused";
import { fingerprintOf } from "@/lib/server/mcp/secrets";
import { readMcpAccess, type McpAccessSnapshot } from "@/lib/server/mcp/settings";

type ActingUser = NonNullable<Awaited<ReturnType<typeof getActingUserById>>> & { platformAdminMfaPending?: boolean };

export type McpCaller = {
  kind: McpCallerKind;
  tenantId: string;
  /** The CRM user every function runs as, with the change marked as made through this app or agent. */
  user: ActingUser & { tenantId: string; changeSource: ChangeSource };
  connectionId: string | null;
  agentId: string | null;
  appId: string | null;
  appName: string;
  canChange: boolean;
  showContacts: boolean;
  limits: McpLimits;
  /** The tools an agent was given. Null: a person, whose own permissions decide. */
  tools: readonly string[] | null;
  /** Who the daily limits count for. */
  who: string;
  /** Who confirms this caller's AI requests (decision 6): the person themselves, or whom the admin picked for an agent. */
  confirmerUserId: string;
};

/** Where the check happens: on the Allow screen, when a pass is handed out, or on a request. */
export type McpCheckStage = { at: "SCREEN" } | { at: "PASS" } | { at: "REQUEST"; ip: string | null };

/** Is the account itself one that may use the CRM now? The same rules as a signed-in request (auth.ts). */
export function accountRefusal(user: ActingUser | null, tenantId: string): "SIGN_IN" | "NOT_FOR_YOU" | "PASSWORD_CHANGE" | null {
  if (!user || user.deletedAt || (user.status && user.status !== "ACTIVE") || user.tenantId !== tenantId || user.tenantStatus === "SUSPENDED") return "SIGN_IN";
  // P4: Super Admins can't connect, with or without two-factor. Decision 1: partners are out for now.
  if (user.isPlatformAdmin || user.platformAdminMfaPending || user.isPartner) return "NOT_FOR_YOU";
  if (user.mustChangePassword) return "PASSWORD_CHANGE";
  return null;
}

/**
 * The one rule for "may this person use the CRM through this app now". The Allow screen, the pass
 * endpoint and every request go through it, so none of them can be looser than the others.
 */
export async function assertPersonMayUseMcp(user: ActingUser | null, tenantId: string, appId: string, stage: McpCheckStage): Promise<McpAccessSnapshot & { app: McpAppRow }> {
  const refusal = accountRefusal(user, tenantId);
  if (refusal || !user) throw new McpRefusedError(refusal ?? "SIGN_IN");
  const access = await readMcpAccess(tenantId, user.id, appId);
  if (access.stopped) throw new McpRefusedError("STOPPED");
  const moduleOn = await runWithTenantContext({ tenantId, userId: user.id, roleId: user.roleId ?? null }, () => isModuleEnabledForTenant(tenantId, MCP_MODULE_KEY));
  if (!moduleOn) throw new McpRefusedError("MODULE_OFF");
  const app = access.app;
  if (!app?.isActive || !access.settings.allowedAppIds.includes(app.id)) throw new McpRefusedError("APP_NOT_ALLOWED");
  if (access.level === "OFF") throw new McpRefusedError("ACCESS_OFF");
  await assertNetwork(user, tenantId, app, access, stage);
  return { ...access, app };
}

// P1. An app on the person's own computer follows the workspace's network rule as it is. A hosted app's
// requests come from its maker's servers: closed unless the admin allows them, and then only from the
// addresses the maker publishes. On the Allow screen the person's own network was checked by the CRM.
async function assertNetwork(user: ActingUser, tenantId: string, app: McpAppRow, access: McpAccessSnapshot, stage: McpCheckStage) {
  if (!(await getWorkspaceNetworkPolicy(tenantId)).enforce) return;
  if (app.loopback) {
    if (stage.at === "REQUEST" && !(await isNetworkAllowedForWorkspace(tenantId, stage.ip, user))) throw new McpRefusedError("NETWORK");
    return;
  }
  if (!access.settings.allowAiNetworks) throw new McpRefusedError("NETWORK");
  if (stage.at === "REQUEST" && !isAddressOfApp(app, stage.ip)) throw new McpRefusedError("NETWORK");
}

/** Who is calling, from the pass in the request. Everything is read again each time. */
export async function resolveMcpPerson(pass: string, ip: string | null): Promise<McpCaller> {
  const hash = fingerprintOf("access", pass);
  // Before the workspace is known: the pass is what tells us.
  const connection = hash && await queryOneAsSystem<{ id: string; tenantId: string; userId: string; appId: string; lastUsedAt: string | Date | null }>(
    `select c.id, c."tenantId", c."userId", c."appId", c."lastUsedAt"
       from "McpPass" p join "McpConnection" c on c.id = p."connectionId" and c."tenantId" = p."tenantId"
      where p."hash" = $1 and p."kind" = 'ACCESS' and p."expiresAt" > now() and c."revokedAt" is null and c."expiresAt" > now()`,
    [hash],
  );
  if (!connection) throw new McpRefusedError("SIGN_IN");
  const { tenantId } = connection;
  const user = await getActingUserById(connection.userId);
  // Someone who left or moved doesn't get the connection back if their account is switched on again.
  if (!user || user.deletedAt || (user.status && user.status !== "ACTIVE") || user.tenantId !== tenantId) {
    await closeMcpConnection(tenantId, connection.id, "PERSON_INACTIVE");
    throw new McpRefusedError("SIGN_IN");
  }
  const caller = await personCaller(user, tenantId, connection, { at: "REQUEST", ip });
  await touchMcpConnection(tenantId, connection.id, connection.lastUsedAt);
  return caller;
}

async function personCaller(user: ActingUser | null, tenantId: string, connection: { id: string; appId: string }, stage: McpCheckStage): Promise<McpCaller> {
  const access = await assertPersonMayUseMcp(user, tenantId, connection.appId, stage);
  if (!user) throw new McpRefusedError("SIGN_IN");
  return {
    kind: "PERSON", tenantId, connectionId: connection.id, agentId: null, appId: access.app.id, appName: access.app.name,
    user: { ...user, tenantId, changeSource: { kind: "AI_APP", id: access.app.id, label: access.app.name } },
    canChange: access.settings.changesEnabled && access.level === "CHANGE",
    showContacts: access.settings.showContacts,
    limits: effectiveMcpLimits("PERSON", { ceilings: access.ceilings, workspace: access.settings.limits, own: access.ownLimits }),
    tools: null,
    who: `user:${user.id}`,
    confirmerUserId: user.id,
  };
}

/**
 * The caller behind an AI request, when it is confirmed. Every switch and right is read again. A connection
 * someone closed takes its waiting requests with it; one that only made room for a newer one doesn't.
 */
export async function personOfConnection(tenantId: string, connectionId: string): Promise<McpCaller> {
  const connection = await queryOne<{ id: string; userId: string; appId: string }>(
    `select id, "userId", "appId" from "McpConnection" where "tenantId" = $1 and id = $2 and ("revokedAt" is null or "revokedReason" = 'REPLACED')`, [tenantId, connectionId]);
  if (!connection) throw new McpRefusedError("SIGN_IN");
  // The person is in the CRM themselves, so their network was checked there.
  return personCaller(await getActingUserById(connection.userId), tenantId, connection, { at: "SCREEN" });
}
