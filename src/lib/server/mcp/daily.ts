import { executeAsSystem, jsonbParam, queryAsSystem, queryOneAsSystem } from "@/lib/db/query";
import { runWithTenantContext } from "@/lib/db/tenant-context";
import { AGENT_WARN_DAYS } from "@/lib/mcp/agents";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { createUserNotification } from "@/lib/server/notifications";
import { closeUnreadContact, endOldHeldContact, giveToAdmins } from "@/lib/server/mcp/held-contact";
import { closeForgottenImports } from "@/lib/server/mcp/imports";
import { parseCidr } from "@/lib/server/workspace-networks";

// What MCP needs done by itself (worker job "mcp.upkeep"): old rows go, requests nobody decided are closed,
// people hear of an agent that is about to end, and the addresses ChatGPT publishes are read again.

const BATCH = 5_000;

// A renewal pass that was used stays until its connection ends: showing it a second time is how a stolen
// one is noticed. Uses that changed something stay in the log like the CRM's own history.
export const MCP_CLEAN_UP: ReadonlyArray<{ table: string; where: string }> = [
  { table: "McpSignInCode", where: `"expiresAt" < now() - interval '1 day'` },
  { table: "McpPass", where: `"expiresAt" < now() - interval '1 day'` },
  { table: "McpConnection", where: `coalesce("revokedAt", "expiresAt") < now() - interval '1 year'` },
  // Their content can hold a whole message.
  { table: "McpActionRequest", where: `"state" in ('DONE', 'FAILED', 'REJECTED', 'EXPIRED') and coalesce("decidedAt", "expiresAt") < now() - interval '90 days'` },
  { table: "McpActivity", where: `"level" = 'READ' and "createdAt" < now() - interval '1 year'` },
  { table: "McpUsageDay", where: `"day" < (now() - interval '1 year')::date` },
];

export async function closeOldRequests() {
  const expired = await executeAsSystem(`update "McpActionRequest" set "state" = 'EXPIRED' where "state" = 'WAITING' and "expiresAt" <= now()`, []);
  // The server stopped while one was running. What it did can't be known here, so the words say to look.
  const stuck = await executeAsSystem(
    `update "McpActionRequest" set "state" = 'FAILED', "result" = $1::jsonb where "state" = 'RUNNING' and "decidedAt" < now() - interval '1 hour'`,
    [jsonbParam({ message: "The CRM stopped while doing this. Part of it may have been done: check the records before you ask again." })]);
  return { expired, stuck };
}

/** Once for each end date: the person who looks after the agent. */
export async function remindAboutAgents() {
  const due = await queryAsSystem<{ id: string; tenantId: string; name: string; responsibleUserId: string; until: string; day: string }>(
    `select g.id, g."tenantId", g."name", g."responsibleUserId", to_char(g."expiresAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS') as until, to_char(g."expiresAt" at time zone 'Asia/Kolkata', 'FMDD Mon YYYY') as day
       from "McpAgent" g
      where g."isActive" and g."expiresAt" > now() and g."expiresAt" <= now() + make_interval(days => $1)
        and not exists (select 1 from "Notification" n where n."tenantId" = g."tenantId" and n."userId" = g."responsibleUserId" and n.data ->> 'event' = 'MCP_AGENT_ENDING'
                         and n.data ->> 'agentId' = g.id and n.data ->> 'until' = to_char(g."expiresAt" at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS'))
      limit 200`, [AGENT_WARN_DAYS]);
  for (const agent of due) {
    await runWithTenantContext({ tenantId: agent.tenantId, userId: agent.responsibleUserId, roleId: null }, () => createUserNotification({
      tenantId: agent.tenantId, userId: agent.responsibleUserId, category: "INTEGRATIONS", title: "An AI agent is about to end",
      message: `${agent.name} works until ${agent.day}. If it is still needed, a workspace admin can renew it in Settings › AI apps and agents.`,
      data: { event: "MCP_AGENT_ENDING", agentId: agent.id, until: agent.until, href: "/dashboard/settings/integrations/ai-apps?section=agents" },
    }));
  }
  return due.length;
}

const MAX_LIST_BYTES = 1024 * 1024;
const MAX_RANGES = 5_000;

/** The ranges in a published list, or null when it isn't one we understand: then the old list stays. */
export function readRanges(body: unknown): string[] | null {
  const list = body && typeof body === "object" ? body as { prefixes?: unknown; client_ip_ranges?: unknown } : {};
  const entries = Array.isArray(list.prefixes) ? list.prefixes.map((entry: any) => entry?.ipv4Prefix ?? entry?.ipv6Prefix) : Array.isArray(list.client_ip_ranges) ? list.client_ip_ranges : [];
  if (!entries.length || entries.length > MAX_RANGES) return null;
  const ranges = entries.map((entry) => {
    const range = parseCidr(entry);
    // A range this wide is a mistake in the list (or worse), and would let in half the internet.
    return range && range.prefix >= (range.family === "ipv4" ? 12 : 29) ? range.text : null;
  });
  return ranges.every((range): range is string => !!range) ? [...new Set(ranges)] : null;
}

async function readList(address: string, fetcher: typeof fetch) {
  const response = await fetcher(address, { redirect: "error", signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  if (text.length > MAX_LIST_BYTES) throw new Error("LIST_TOO_LONG");
  const ranges = readRanges(JSON.parse(text));
  if (!ranges) throw new Error("LIST_NOT_UNDERSTOOD");
  return ranges;
}

/** P1: only read when a workspace with approved networks lets AI apps in. The addresses are fixed in the database. */
export async function refreshAppAddresses(fetcher: typeof fetch = fetch) {
  const needed = await queryOneAsSystem(
    `select 1 as yes from "McpWorkspaceSettings" s join "TenantModuleEntitlement" e on e."tenantId" = s."tenantId" and e."moduleKey" = 'MCP' and e.status in ('ENABLED', 'TRIAL') where s."allowAiNetworks" limit 1`);
  if (!needed) return 0;
  const apps = await queryAsSystem<{ id: string; addressRangeUrls: unknown }>(`select id, "addressRangeUrls" from "McpApp" where "isActive" and jsonb_array_length("addressRangeUrls") > 0`);
  let read = 0;
  for (const app of apps) {
    const urls = (Array.isArray(app.addressRangeUrls) ? app.addressRangeUrls : []).filter((url): url is string => typeof url === "string" && url.startsWith("https://"));
    try {
      const ranges = [...new Set((await Promise.all(urls.map((url) => readList(url, fetcher)))).flat())];
      if (!ranges.length) continue;
      await executeAsSystem(`update "McpApp" set "addressRanges" = $2::jsonb, "addressRangesReadAt" = now(), "updatedAt" = now() where id = $1`, [app.id, jsonbParam(ranges)]);
      read++;
    } catch (error) {
      // The list from last time stays: an app is never let in from more places because of a failed read.
      logEvent("warn", "MCP app addresses not read", { app: app.id, ...errorDetail(error) });
    }
  }
  return read;
}

export async function runMcpUpkeep() {
  // First: contact that the person it was asked of can't decide any more goes to the admins instead of running out.
  const contactToAdmins = await giveToAdmins();
  const contactUnread = await closeUnreadContact();
  const requests = await closeOldRequests();
  const contactEnded = await endOldHeldContact();
  const removed: Record<string, number> = {};
  for (const { table, where } of MCP_CLEAN_UP) removed[table] = await executeAsSystem(`delete from "${table}" where ctid = any(array(select ctid from "${table}" where ${where} limit $1))`, [BATCH]);
  return { ...requests, contactToAdmins, contactUnread, contactEnded, importsClosed: await closeForgottenImports(), removed, reminded: await remindAboutAgents(), listsRead: await refreshAppAddresses() };
}
