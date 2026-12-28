/**
 * Local-only real-database check of the MCP address (26 Dec 2026, docs/crm/modules/mcp.md): an AI app signs
 * someone in and uses the first tools through real requests. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/mcp-tools-smoke.ts
 */
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { GET as serverInfo } from "../src/app/.well-known/oauth-authorization-server/route";
import { GET as resourceInfo } from "../src/app/.well-known/oauth-protected-resource/[[...path]]/route";
import { mcpAddress, mcpIssuer } from "../src/lib/server/mcp/address";
import { answerAllowScreen, readAllowScreen } from "../src/lib/server/mcp/allow-screen";
import { updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { MCP_TOOLS } from "../src/mcp/registry";
import { answerOf, as, CALLBACK, CLAUDE, connect, localPool, mcpFixtures, mcpRequest, rpc, signInQuery, tokenRequest, tool } from "./lib/mcp-smoke";

const PHONE = "+919800012345";
const EMAIL = "asha.mcp@smoke.invalid";

async function main() {
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  try {
    const tenantId = await make.workspace();
    const other = await make.workspace();
    const admin = await make.admin(tenantId);
    const otherAdmin = await make.admin(other);
    const rep = await make.person(tenantId, "rep", { recordAccess: "OWN" });
    const noPhones = await make.person(tenantId, "nophones", { recordAccess: "ALL" });
    const template = randomUUID();
    await make.open(admin, [admin, rep, noPhones]);
    await make.open(otherAdmin, [otherAdmin]);
    const mine = await make.lead(rep, "Asha Smoke", PHONE, EMAIL);
    const theirs = await make.lead(admin, "Bala Smoke", "+919800054321", "bala.mcp@smoke.invalid");
    const elsewhere = await make.lead(otherAdmin, "Chitra Smoke", PHONE, EMAIL);
    await make.task(rep, `Smoke call back on ${PHONE} or ${EMAIL}`, mine);

    // What an app reads before it signs anyone in.
    const resource = await (await resourceInfo(new Request("http://x"), { params: Promise.resolve({ path: ["mcp"] }) })).json();
    const server = await (await serverInfo()).json();
    check(resource.resource === mcpAddress() && resource.authorization_servers[0] === server.issuer && server.issuer === mcpIssuer(), "both descriptions name the same sign-in");
    check(server.code_challenge_methods_supported.join() === "S256" && server.token_endpoint_auth_methods_supported.join() === "none" && server.authorization_response_iss_parameter_supported === true && !("registration_endpoint" in server), "PKCE always, no registration");
    check((await resourceInfo(new Request("http://x"), { params: Promise.resolve({ path: ["other"] }) })).status === 404, "another address isn't described");

    // The door.
    for (const method of ["POST", "GET", "DELETE"]) {
      const closed = await mcpRequest(null, {}, {}, method);
      check(closed.status === 401 && closed.headers.get("www-authenticate")!.includes(`resource_metadata="${mcpIssuer()}/.well-known/oauth-protected-resource/mcp"`), `${method} without a pass gets the sign-in hint`);
    }
    check((await mcpRequest(null, {}, { origin: "https://evil.test" })).status === 403, "a web page of another site");
    check((await mcpRequest(null, {}, { host: "evil.test" })).status === 403, "another host name (DNS rebinding)");
    check((await tokenRequest({ grant_type: "x" }, { origin: "https://evil.test" })).status === 403, "the pass endpoint too");

    // The Allow screen.
    const verifier = randomBytes(32).toString("base64url");
    const ask = await as(rep, () => readAllowScreen(rep, signInQuery(verifier)));
    check(ask.state === "ASK" && ask.app === "Claude" && ask.canChange === false && ask.showContacts === false, "says what will be allowed");
    const unknown = await as(rep, () => answerAllowScreen(rep, signInQuery(verifier, { client_id: "https://evil.test/x.json" }), true));
    check(unknown.state === "UNKNOWN_APP" && !("backTo" in unknown), "an app that isn't approved is sent nowhere");
    check((await as(rep, () => answerAllowScreen(rep, signInQuery(verifier, { redirect_uri: "https://evil.test/" }), true))).state === "UNKNOWN_APP", "nor to an address that isn't the app's");
    const cancelled = await as(rep, () => answerAllowScreen(rep, signInQuery(verifier), false));
    check(cancelled.state === "GO_BACK" && cancelled.backTo.startsWith(CALLBACK) && cancelled.backTo.includes("error=access_denied") && !cancelled.backTo.includes("code="), "Cancel gives no code");
    const visiting = await as(rep, () => answerAllowScreen({ ...rep, isImpersonating: true }, signInQuery(verifier), true));
    check(visiting.state === "REFUSED" && !visiting.backTo.includes("code="), "not while signed in as someone else");
    check((await as(rep, () => answerAllowScreen({ ...rep, tenantId: null }, signInQuery(verifier), true))).state === "REFUSED", "not for a Super Admin");
    const stranger = await make.person(tenantId, "off", { recordAccess: "ALL" });
    const off = await as(stranger, () => answerAllowScreen(stranger, signInQuery(verifier), true));
    check(off.state === "REFUSED" && !off.backTo.includes("code="), "not for someone whose access is off");

    // Passes.
    const claude = await connect(rep);
    check(claude.back.searchParams.get("state") === "s1" && claude.back.searchParams.get("iss") === mcpIssuer(), "the answer carries the app's state and our name");
    check(claude.passes.token_type === "Bearer" && claude.passes.expires_in > 0, "a pass with an end time");
    const again = await tokenRequest({ grant_type: "authorization_code", code: claude.code, code_verifier: verifier, redirect_uri: CALLBACK, client_id: CLAUDE, resource: mcpAddress() });
    check(again.status === 400 && (await again.text()) === `{"error":"invalid_grant"}`, "a used code: no reason given");
    check((await rpc(claude.pass, "tools/list")).status === 401, "and the connection it opened is closed");
    check((await tokenRequest("grant_type=refresh_token&grant_type=authorization_code")).status === 400, "the same input twice");
    check((await tokenRequest({ grant_type: "password" })).status === 400, "another kind of sign-in");
    check((await tokenRequest(JSON.stringify({}), { "content-type": "application/json" })).status === 400, "not a form");
    const { pass, renew } = await connect(rep);
    check((await rpc(renew, "tools/list")).status === 401, "a renewal pass doesn't open the CRM");

    // Tools, on the current version of the standard and on the ones before it.
    const listed = await rpc(pass, "tools/list");
    const names = listed.json.result.tools.map((entry: any) => entry.name);
    check(listed.status === 200 && names.includes("who_am_i") && names.includes("search"), "the tool list");
    check(listed.headers.get("cache-control") === "no-store", "never cached");
    check(listed.json.result.tools.every((entry: any) => entry.inputSchema.additionalProperties === false && typeof entry.annotations.readOnlyHint === "boolean"), "every tool says what it accepts and whether it only reads");
    check(MCP_TOOLS.every((entry) => /^[a-z][a-z0-9_]{1,63}$/.test(entry.name)) && new Set(MCP_TOOLS.map((entry) => entry.name)).size === MCP_TOOLS.length, "tool names are plain and used once");
    const older = await mcpRequest(pass, { jsonrpc: "2.0", id: 7, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "older", version: "1" } } });
    check(older.status === 200 && (await answerOf(older)).result.serverInfo.name === "unnatify-crm", "an app on an older version can start");
    const olderList = await mcpRequest(pass, { jsonrpc: "2.0", id: 8, method: "tools/list", params: {} }, { "mcp-protocol-version": "2025-06-18" });
    check(olderList.status === 200 && (await answerOf(olderList)).result.tools.length === names.length, "and use the same tools");
    check((await mcpRequest(pass, {}, {}, "GET")).status === 405, "nothing to listen to");
    check((await mcpRequest(pass, [{ jsonrpc: "2.0", id: 1, method: "tools/list" }])).status === 400, "several calls in one request");
    check((await mcpRequest(pass, "{")).status === 400, "not JSON");
    check((await mcpRequest(pass, JSON.stringify({ x: "x".repeat(300_000) }))).status === 413, "too large");

    const me = await tool(pass, "who_am_i");
    check(me.ok && me.data.userId === rep.id && me.data.changesAllowed === false && me.data.contactDetails === "hidden" && me.data.sees === "their own records", "who am I");
    check(!me.text.includes("@"), "without the person's email address");

    // Guided prompts: only text, only with the tools behind them.
    const offered = (await rpc(pass, "prompts/list")).json.result.prompts;
    check(offered.map((entry: any) => entry.name).sort().join() === "advise_a_student,coaching_summary,handover_note,lead_summary,leads_without_follow_up,plan_my_day,target_check,team_review", "the prompts whose tools this person has (no email or chat replies, brief, import or automation: changes are off; none for admins)");
    const guided = await rpc(pass, "prompts/get", { name: "lead_summary", arguments: { lead: "Asha\n Smoke" } });
    check(guided.json.result.messages[0].content.text.includes('"Asha Smoke"'), "a prompt with its input");
    for (const wrong of [{ name: "write_follow_up", arguments: { lead: "x" } }, { name: "nothing_like_it" }, { name: "lead_summary" }, { name: "lead_summary", arguments: { lead: "x", tenantId: other } }, { name: "lead_summary", arguments: { lead: "x".repeat(501) } }]) {
      const refused = await rpc(pass, "prompts/get", wrong);
      check(refused.json.error?.message.endsWith("This prompt isn't available, or an input is missing.") && !refused.text.includes(other), `refused: ${wrong.name}`);
    }

    // Search: own records only, this workspace only, contacts hidden.
    const found = await tool(pass, "search", { query: "Smoke" });
    const plain = (row: any) => row.id.split(":")[1];
    const ids = found.data.results.map(plain);
    check(ids.includes(mine) && !ids.includes(theirs) && !ids.includes(elsewhere), "only their own records");
    check(!found.text.includes("98000") && !found.text.includes(EMAIL) && found.text.includes("Smoke call back on"), "the number and address inside a task's title are hidden");
    const idsFor = async (query: string, who = pass) => (await tool(who, "search", { query })).data.results.map(plain);
    for (const query of [PHONE, "98000 12345", EMAIL.toUpperCase()]) check((await idsFor(query)).join() === mine, `the whole ${query.includes("@") ? "address" : "number"} finds the lead, and nothing else`);
    for (const query of ["9800012", "800012345", "980001234", "asha.mcp", "@smoke.invalid", "asha.mcp@smoke", "%98000%12345%", "%asha.mcp%", "91980001234_"]) check(!(await idsFor(query)).includes(mine), `a part (${query}) finds nothing`);
    check((await idsFor("9800054321")).length === 0, "a colleague's lead isn't found by its number");
    const extra = await tool(pass, "search", { query: "Smoke", tenantId: other });
    check(!extra.ok && !extra.text.includes(other), "an input we don't know is refused, not ignored");
    check(!(await tool(pass, "delete_everything")).ok, "a tool that doesn't exist");

    // A person whose own role hides phone numbers can't use the whole-number search to test one.
    await q(`insert into "PermissionTemplate" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'No phones', $3, now())`, [template, tenantId, JSON.stringify({ fieldPermissions: { lead: { phone: "hidden" } } })]);
    await q(`update "User" set "permissionTemplateId" = $2 where id = $1`, [noPhones.id, template]);
    const blind = (await connect(noPhones)).pass;
    check((await idsFor(PHONE, blind)).length === 0 && (await idsFor(EMAIL, blind)).includes(mine), "a hidden number can't be tested; an address they may see works");
    await as(admin, () => updateMcpWorkspaceSettings(admin, { showContacts: true }));
    check(!(await tool(blind, "search", { query: "call back" })).text.includes("98000"), "contacts shown to AI apps: a person whose role hides phones still gets none");
    check((await tool(pass, "search", { query: "call back" })).text.includes(PHONE), "others do");
    check((await idsFor("9800012")).includes(mine), "and the CRM's normal search applies");
    await as(admin, () => updateMcpWorkspaceSettings(admin, { showContacts: false }));

    // Another workspace.
    const outside = (await connect(otherAdmin)).pass;
    check((await idsFor("Smoke", outside)).join() === elsewhere, "an admin of another workspace finds only their own");

    // The log.
    const log = (await q(`select "tool", "outcome", "asked", "recordIds", "recordCount", row_to_json(a)::text as line from "McpActivity" a where "tenantId" = $1`, [tenantId])).rows;
    check(log.some((row: any) => row.tool === "search" && row.outcome === "OK" && row.recordIds.includes(mine)), "each use, with the records");
    check(log.some((row: any) => row.tool === "(unknown tool)" && row.outcome === "REFUSED") && log.some((row: any) => row.outcome === "INVALID"), "refusals too");
    check(log.every((row: any) => !/98000|asha\.mcp|Smoke|delete_everything/i.test(row.line)), "never what was typed or found");
    const usage = (await q(`select "requests", "recordsRead" from "McpUsageDay" where "tenantId" = $1 and "who" = $2`, [tenantId, `user:${rep.id}`])).rows[0];
    check(usage.requests > 10 && usage.recordsRead > 3, "counted against the day's limits");

    // Switched off between two requests.
    await q(`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]);
    const closed = await rpc(pass, "tools/call", { name: "who_am_i", arguments: {} });
    check(closed.status === 403 && !closed.text.includes(rep.id), "the module switched off stops the next request");
    console.log(`mcp-tools-smoke: ${checks} checks passed`);
  } catch (error) {
    console.error(error);
    throw error;
  } finally {
    await make.cleanUp();
    await pool.end();
  }
}

main().then(() => process.exit(0), () => process.exit(1));
