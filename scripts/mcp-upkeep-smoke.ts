/**
 * Local-only real-database check of the MCP upkeep job (26 Dec 2026, docs/crm/modules/mcp.md): what is
 * removed, what is kept, the reminder before an agent ends, and the published addresses. Nothing is read
 * from the internet. Temporary workspaces, removed afterwards; the platform's own rows are put back.
 * Run: tsx scripts/mcp-upkeep-smoke.ts
 */
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { closeOldRequests, MCP_CLEAN_UP, refreshAppAddresses, remindAboutAgents, runMcpUpkeep } from "../src/lib/server/mcp/daily";
import { localPool, mcpFixtures } from "./lib/mcp-smoke";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const before = (await q(`select "addressRanges", "addressRangesReadAt", "updatedAt" from "McpApp" where id = 'chatgpt'`)).rows[0];
  const others = (await q(`select "tenantId" from "McpWorkspaceSettings" where "allowAiNetworks"`)).rows.length;
  const hash = () => randomBytes(32).toString("hex");
  try {
    const tenantId = await make.workspace("MCP smoke upkeep");
    const admin = await make.admin(tenantId);
    await make.open(admin, [admin], "READ");
    const count = async (table: string) => Number((await q(`select count(*)::int as n from "${table}" where "tenantId" = $1`, [tenantId])).rows[0].n);

    const code = (ago: string) => q(`insert into "McpSignInCode" ("codeHash", "tenantId", "userId", "appId", "redirectUri", "challenge", "resource", "expiresAt") values ($1, $2, $3, 'claude', 'x', $4, 'x', now() - $5::interval)`, [hash(), tenantId, admin.id, "A".repeat(43), ago]);
    await code("2 days"); await code("1 minute");
    const connection = async (sql: string) => { const id = randomUUID(); await q(`insert into "McpConnection" (id, "tenantId", "userId", "appId", "resource", "expiresAt", "revokedAt") values ($1, $2, $3, 'claude', 'x', ${sql})`, [id, tenantId, admin.id]); return id; };
    const open = await connection(`now() + interval '30 days', null`);
    await connection(`now() - interval '2 years', null`);
    await connection(`now() + interval '1 day', now() - interval '3 days'`);
    const pass = (kind: string, expires: string, used = "null") => q(`insert into "McpPass" ("hash", "tenantId", "connectionId", "kind", "expiresAt", "usedAt") values ($1, $2, $3, $4, now() + $5::interval, ${used})`, [hash(), tenantId, open, kind, expires]);
    await pass("ACCESS", "-2 days"); await pass("ACCESS", "1 hour"); await pass("RENEW", "20 days", "now() - interval '40 days'");
    const request = async (state: string, expires: string, decided: string | null) => {
      const id = randomUUID();
      await q(`insert into "McpActionRequest" (id, "tenantId", "connectionId", "userId", "confirmerUserId", "tool", "payload", "payloadHash", "state", "expiresAt", "decidedAt") values ($1, $2, $3, $4, $4, 'send_email', '{}', $5, $6, now() + $7::interval, now() - $8::interval)`, [id, tenantId, open, admin.id, hash(), state, expires, decided]);
      return id;
    };
    const waiting = await request("WAITING", "1 hour", null), late = await request("WAITING", "-1 hour", null), running = await request("RUNNING", "1 hour", "5 minutes"), stuck = await request("RUNNING", "1 hour", "3 hours");
    const oldDone = await request("DONE", "-100 days", "100 days"), newDone = await request("DONE", "-10 days", "10 days");
    const log = (level: string, ago: string) => q(`insert into "McpActivity" (id, "tenantId", "tool", "level", "outcome", "createdAt") values ($1, $2, 'x', $3, 'OK', now() - $4::interval)`, [randomUUID(), tenantId, level, ago]);
    await log("READ", "2 years"); await log("READ", "10 months"); await log("EVERYDAY", "2 years"); await log("SENSITIVE", "2 years");
    await q(`insert into "McpUsageDay" ("tenantId", "who", "day") values ($1, 'user:x', current_date - 800), ($1, 'user:x', current_date)`, [tenantId]);

    await closeOldRequests();
    for (const { table, where } of MCP_CLEAN_UP) await q(`delete from "${table}" where "tenantId" = $1 and ${where}`, [tenantId]);
    const states = new Map((await q(`select id, "state", "result" from "McpActionRequest" where "tenantId" = $1`, [tenantId])).rows.map((row) => [row.id, row]));
    check(states.get(waiting)?.state === "WAITING" && states.get(running)?.state === "RUNNING", "a waiting request and one that runs now stay");
    check(states.get(late)?.state === "EXPIRED", "one past its 24 hours expires");
    check(states.get(stuck)?.state === "FAILED" && /check the records/.test(states.get(stuck).result.message), "one the server never finished says so");
    check(!states.has(oldDone) && states.has(newDone), "a decided request is kept 90 days");
    check(await count("McpSignInCode") === 1 && await count("McpPass") === 2, "old codes and ended passes go; a used renewal pass stays");
    check(await count("McpConnection") === 2, "a connection stays a year after it ended");
    check(await count("McpActivity") === 3, "read entries stay a year; changes stay");
    check(await count("McpUsageDay") === 1, "old daily counts go");

    const agent = (name: string, ends: string, active = true) => q(`insert into "McpAgent" (id, "tenantId", "name", "keyHash", "responsibleUserId", "recordAccess", "expiresAt", "isActive") values ($1, $2, $3, $4, $5, 'ALL', now() + $6::interval, $7)`, [randomUUID(), tenantId, name, hash(), admin.id, ends, active]);
    await agent("Soon", "5 days"); await agent("Later", "30 days"); await agent("Off", "3 days", false); await agent("Ended", "-1 day");
    const told = async () => (await q(`select title, message from "Notification" where "tenantId" = $1 and data ->> 'event' = 'MCP_AGENT_ENDING'`, [tenantId])).rows;
    await remindAboutAgents(); await remindAboutAgents();
    const first = await told();
    check(first.length === 1 && first[0].message.startsWith("Soon works until"), "one reminder, once, for the agent that ends soon");
    await q(`update "McpAgent" set "expiresAt" = now() + interval '2 days' where "tenantId" = $1 and "name" = 'Later'`, [tenantId]);
    await remindAboutAgents();
    check((await told()).length === 2, "and one for the next");

    const asked: string[] = [];
    const lists = (bodies: Record<string, unknown>) => (async (address: string, init: RequestInit) => {
      asked.push(address);
      assert.equal(init.redirect, "error");
      const body = Object.entries(bodies).find(([name]) => address.endsWith(name))?.[1];
      return body ? Response.json(body) : new Response("no", { status: 503 });
    }) as unknown as typeof fetch;
    const good = { "connectors.json": { prefixes: [{ ipv4Prefix: "100.31.168.162/32" }] }, "oauth.json": { client_ip_ranges: ["12.105.90.64/27"] } };
    const stored = async () => (await q(`select "addressRanges" from "McpApp" where id = 'chatgpt'`)).rows[0].addressRanges;
    if (!others) { await refreshAppAddresses(lists(good)); check(!asked.length, "nothing is read while no workspace needs it"); }
    await q(`update "McpWorkspaceSettings" set "allowAiNetworks" = true where "tenantId" = $1`, [tenantId]);
    await refreshAppAddresses(lists(good));
    check(JSON.stringify(await stored()) === JSON.stringify(["100.31.168.162/32", "12.105.90.64/27"]), "both lists are kept together");
    await refreshAppAddresses(lists({ ...good, "oauth.json": { client_ip_ranges: ["0.0.0.0/0"] } }));
    await refreshAppAddresses(lists({ "connectors.json": good["connectors.json"] }));
    check((await stored()).length === 2, "a list that is broken, too wide or not there changes nothing");
    await q(`update "McpWorkspaceSettings" set "allowAiNetworks" = false where "tenantId" = $1`, [tenantId]);
    if (!others) check(Array.isArray(Object.keys((await runMcpUpkeep()).removed)), "the whole job runs");
    console.log(`MCP upkeep smoke passed: ${checks} checks`);
  } finally {
    await q(`update "McpApp" set "addressRanges" = $1::jsonb, "addressRangesReadAt" = $2, "updatedAt" = $3 where id = 'chatgpt'`, [JSON.stringify(before.addressRanges), before.addressRangesReadAt, before.updatedAt]);
    await make.cleanUp();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
