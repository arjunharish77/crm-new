/**
 * Local-only real-database check of the MCP base (26 Dec 2026, docs/crm/modules/mcp.md): signing in from an
 * AI app, passes, who may use it, the network rule, limits and the log. Two temporary tenants, removed
 * afterwards. Run: tsx scripts/mcp-sign-in-smoke.ts
 */
import { createRequire } from "module";
import { createHash, randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { getActingUserById } from "../src/lib/server/acting-user";
import { assertPersonMayUseMcp, resolveMcpPerson } from "../src/lib/server/mcp/access";
import { logMcpActivity } from "../src/lib/server/mcp/activity";
import { mcpAddress } from "../src/lib/server/mcp/address";
import { createSignInCode, disconnectMcp, exchangeSignInCode, listMcpConnections, readSignInRequest, renewPasses, revokeByPass } from "../src/lib/server/mcp/connections";
import { countMcpRequest, takeMcpChange, takeMcpRecords } from "../src/lib/server/mcp/limits";
import { setMcpUserAccess, updateMcpWorkspaceSettings } from "../src/lib/server/mcp/settings";
import { answerToken } from "../src/lib/server/mcp/oauth-http";
import { revokeAllSessionsForUser, revokeSession, revokeSessionAsAdmin } from "../src/lib/server/sessions";
import { forgetWorkspaceNetworkPolicy } from "../src/lib/server/workspace-networks";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");
const CLAUDE = "https://claude.ai/oauth/some-client";
const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const CLAUDE_IP = "160.79.104.10";

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refused = async (run: () => Promise<unknown>, reason: string, label: string) => {
    await assert.rejects(run, (error: any) => (error?.reason ?? error?.message) === reason, `${label} (wanted ${reason})`);
    checks++;
  };
  const tenantId = randomUUID();
  const otherTenantId = randomUUID();
  const tenants = [tenantId, otherTenantId];
  try {
    for (const id of tenants) {
      await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'MCP smoke', now())`, [id]);
      await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, 'MCP', 'ENABLED')`, [randomUUID(), id]);
    }
    const makeUser = async (label: string, permissions: Record<string, unknown>, tenant = tenantId) => {
      const id = randomUUID();
      const roleId = randomUUID();
      await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, $3, $4, now())`, [roleId, tenant, `MCP ${label} ${roleId.slice(0, 6)}`, JSON.stringify(permissions)]);
      await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, $2, $3, $4, 'x', $5, now())`, [id, tenant, `mcp.${label}.${id.slice(0, 6)}@smoke.invalid`, `Smoke ${label}`, roleId]);
      return { id, tenantId: tenant, roleId };
    };
    const adminRole = { recordAccess: "ALL", modules: { admin: "full" } };
    const admin = await makeUser("admin", adminRole);
    const rep = await makeUser("rep", { recordAccess: "OWN" });
    const partner = await makeUser("partner", { recordAccess: "OWN", isPartnerRole: true });
    const otherAdmin = await makeUser("other-admin", adminRole, otherTenantId);
    const as = <T>(person: { id: string; tenantId: string; roleId: string }, run: () => Promise<T>) => runWithTenantContext({ tenantId: person.tenantId, userId: person.id, roleId: person.roleId }, run);

    // Workspace settings and access per person.
    const settings = (input: Record<string, unknown>, who = admin) => as(who, () => updateMcpWorkspaceSettings(who, input));
    const access = (userIds: string[], level: string, who = admin) => as(who, () => setMcpUserAccess(who, { userIds, level }));
    await assert.rejects(() => settings({ allowedAppIds: ["claude"] }), /notice/); checks++;
    await assert.rejects(() => access([rep.id], "READ"), /notice/); checks++;
    await settings({ acceptNotice: true, allowedAppIds: ["claude"] });
    await assert.rejects(() => settings({ allowedAppIds: ["unknown-app"] }), /approved list/); checks++;
    await assert.rejects(() => settings({ limits: { PERSON: { recordsPerDay: 1_000_000 } } }), /highest limit/); checks++;
    check((await access([rep.id, partner.id, otherAdmin.id], "READ")).changed === 1, "access is given to staff of this workspace only: not to a partner, not to someone of another workspace");
    check((await q(`select count(*)::int as n from "McpUserAccess" where "tenantId" = any($1)`, [tenants])).rows[0].n === 1, "one access row");

    // Signing in.
    const verifier = randomBytes(32).toString("base64url");
    const params = (change: Record<string, string | null> = {}) => {
      const all: Record<string, string | null> = { client_id: CLAUDE, redirect_uri: CALLBACK, response_type: "code", code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256", resource: mcpAddress(), state: "s1", ...change };
      return { get: (name: string) => all[name] ?? null };
    };
    check((await readSignInRequest(params({ client_id: "https://evil.test/client.json" }))).kind === "unknown", "an app that isn't on the list");
    check((await readSignInRequest(params({ redirect_uri: "https://evil.test/" }))).kind === "unknown", "a known app with another return address is never sent there");
    for (const [change, error] of [[{ code_challenge_method: "plain" }, "invalid_request"], [{ code_challenge: null }, "invalid_request"], [{ resource: "https://other.test/mcp" }, "invalid_target"], [{ resource: null }, "invalid_target"], [{ response_type: "token" }, "unsupported_response_type"]] as const) {
      const read = await readSignInRequest(params(change as any));
      check(read.kind === "problem" && read.problem.error === error, `${JSON.stringify(change)} gives ${error}`);
    }
    const mayUse = async (tenant: string, user: string, app: string) => { await assertPersonMayUseMcp(await getActingUserById(user), tenant, app, { at: "PASS" }); };
    const device = async (person = rep) => { const id = randomUUID(); await q(`insert into "UserSession" (id, "tenantId", "userId", "expiresAt") values ($1, $2, $3, now() + interval '1 day')`, [id, person.tenantId, person.id]); return id; };
    const newCode = async (person: typeof rep & { sessionId?: string } = rep) => {
      const read = await readSignInRequest(params());
      assert.ok(read.kind === "ok");
      return createSignInCode({ ...person, sessionId: person.sessionId ?? await device(person) }, read.request);
    };
    const exchange = (code: string, change: Record<string, unknown> = {}) => exchangeSignInCode({ code, verifier, redirectUri: CALLBACK, clientId: CLAUDE, resource: mcpAddress(), ...change }, mayUse);
    const connect = async (person = rep) => {
      const passes = await exchange(await newCode(person));
      assert.ok("accessToken" in passes, JSON.stringify(passes));
      return passes;
    };
    const call = (passes: { accessToken: string }, ip: string | null = CLAUDE_IP) => resolveMcpPerson(passes.accessToken, ip);
    const isRefused = (answer: object, why: string) => "refused" in answer && (answer as any).refused === why;

    for (const [change, label] of [[{ verifier: "x".repeat(43) }, "a wrong verifier"], [{ redirectUri: "https://claude.ai/other" }, "another return address"], [{ clientId: "https://chatgpt.com/oauth/client.json" }, "another app"], [{ resource: "https://other.test/mcp" }, "another address"]] as const) {
      const code = await newCode();
      check(isRefused(await exchange(code, change), "MISMATCH"), `${label} is refused`);
      check(isRefused(await exchange(code), "REUSED"), `${label}: the code is used up, the right values don't work afterwards`);
    }
    const expired = await newCode();
    await q(`update "McpSignInCode" set "expiresAt" = now() - interval '1 second' where "tenantId" = $1 and "usedAt" is null`, [tenantId]);
    check(isRefused(await exchange(expired), "EXPIRED"), "a code lasts a minute");
    check(isRefused(await exchange("ucc_" + randomBytes(32).toString("base64url")), "UNKNOWN"), "a made-up code");

    const code = await newCode();
    const both = await Promise.all([exchange(code), exchange(code), exchange(code)]);
    check(both.filter((answer) => "accessToken" in answer).length <= 1, "a code sent three times at once opens at most one connection");
    const first = await connect();
    const caller = await call(first);
    check(caller.user.id === rep.id && caller.tenantId === tenantId && caller.canChange === false && caller.showContacts === false, "the pass is this person, reading only, contacts hidden");
    check(caller.user.changeSource.kind === "AI_APP" && caller.user.changeSource.label === "Claude", "changes would be marked as made with Claude");
    const stored = (await q(`select row_to_json(p)::text as p from "McpPass" p where "tenantId" = $1 union all select row_to_json(c)::text from "McpSignInCode" c where "tenantId" = $1`, [tenantId])).rows.map((row: any) => row.p).join("");
    check(![first.accessToken, first.renewToken, code].some((secret) => stored.includes(secret) || stored.includes(secret.slice(4))), "the database holds no code or pass");
    await refused(() => resolveMcpPerson(first.renewToken, CLAUDE_IP), "SIGN_IN", "a renewal pass isn't an access pass");
    await refused(() => resolveMcpPerson("uca_" + randomBytes(32).toString("base64url"), CLAUDE_IP), "SIGN_IN", "a made-up pass");

    // Code used again after it opened a connection.
    const stolen = await newCode();
    const opened = await exchange(stolen);
    assert.ok("accessToken" in opened);
    check(isRefused(await exchange(stolen), "REUSED"), "a code works once");
    await refused(() => call(opened), "SIGN_IN", "and trying it again closes the connection it opened");

    // Renewal.
    const renew = (pass: string, clientId = CLAUDE) => renewPasses({ pass, clientId, resource: null }, mayUse);
    check(isRefused(await renew(first.renewToken, "https://chatgpt.com/oauth/client.json"), "MISMATCH"), "another app can't renew it");
    const second = await renew(first.renewToken);
    assert.ok("accessToken" in second);
    check((await call(second)).connectionId === caller.connectionId, "a renewal keeps the same connection");
    check(isRefused(await renew(first.renewToken), "REUSED"), "a renewal pass works once");
    await refused(() => call(second), "SIGN_IN", "using an old renewal pass again closes the connection");
    check(isRefused(await renew(second.renewToken), "EXPIRED"), "and nothing can be renewed from it");
    const raced = await connect();
    const racedAnswers = await Promise.all([renew(raced.renewToken), renew(raced.renewToken)]);
    check(racedAnswers.filter((answer) => "accessToken" in answer).length === 1, "two renewals at once: only one gets passes");
    const old = await connect();
    await q(`update "McpPass" set "expiresAt" = now() - interval '1 second' where "tenantId" = $1 and "kind" = 'ACCESS'`, [tenantId]);
    await refused(() => call(old), "SIGN_IN", "an access pass ends after an hour");
    await q(`update "McpConnection" set "expiresAt" = now() - interval '1 second' where "tenantId" = $1 and "revokedAt" is null`, [tenantId]);
    check(isRefused(await renew(old.renewToken), "EXPIRED"), "90 days after the sign-in it can't be renewed");
    const lasts = (await q(`select max("expiresAt" - "createdAt") = interval '90 days' as ok from "McpConnection" where "tenantId" = $1`, [tenantId])).rows[0].ok;
    check(lasts, "a connection lasts 90 days");

    // Everything is read again on each request.
    const live = await connect();
    const during = async (change: [string, unknown[]], undo: [string, unknown[]], reason: string, label: string) => {
      await q(...change);
      try { await refused(() => call(live), reason, label); } finally { await q(...undo); }
      check(await call(live), `${label}: works again after`);
    };
    await during([`update "McpPlatformSettings" set "stopped" = true`, []], [`update "McpPlatformSettings" set "stopped" = false`, []], "STOPPED", "the emergency switch");
    await during([`update "TenantModuleEntitlement" set status = 'DISABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]], [`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]], "MODULE_OFF", "the module switched off");
    await during([`update "TenantModuleEntitlement" set status = 'TRIAL', "trialEndsAt" = now() - interval '1 minute' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]], [`update "TenantModuleEntitlement" set status = 'ENABLED' where "tenantId" = $1 and "moduleKey" = 'MCP'`, [tenantId]], "MODULE_OFF", "a trial that ended");
    await during([`update "Tenant" set status = 'SUSPENDED' where id = $1`, [tenantId]], [`update "Tenant" set status = 'ACTIVE' where id = $1`, [tenantId]], "SIGN_IN", "a suspended workspace");
    await during([`update "User" set "mustChangePassword" = true where id = $1`, [rep.id]], [`update "User" set "mustChangePassword" = false where id = $1`, [rep.id]], "PASSWORD_CHANGE", "a password that must be changed");
    await during([`update "McpApp" set "isActive" = false where id = 'claude'`, []], [`update "McpApp" set "isActive" = true where id = 'claude'`, []], "APP_NOT_ALLOWED", "the app taken off the platform's list");
    await settings({ allowedAppIds: ["chatgpt"] });
    await refused(() => call(live), "APP_NOT_ALLOWED", "the app unticked by the workspace");
    await settings({ allowedAppIds: ["claude"] });
    const roleBefore = `{"recordAccess":"OWN"}`;
    await during([`update "Role" set permissions = '{"recordAccess":"OWN","isPartnerRole":true}' where id = $1`, [rep.roleId]], [`update "Role" set permissions = $2 where id = $1`, [rep.roleId, roleBefore]], "NOT_FOR_YOU", "someone who became a partner");
    const platformAdminId = randomUUID();
    await during([`insert into "PlatformAdmin" (id, "userId", permissions, "isActive", "updatedAt") values ($1, $2, '{}', true, now())`, [platformAdminId, rep.id]], [`delete from "PlatformAdmin" where id = $1`, [platformAdminId]], "NOT_FOR_YOU", "a Super Admin");

    // Changes need both switches (decision 2).
    check(!(await call(live)).canChange, "read only");
    await access([rep.id], "CHANGE");
    check(!(await call(live)).canChange, "read and change for the person, but not on for the workspace");
    await settings({ changesEnabled: true });
    check((await call(live)).canChange, "on for both");
    await access([rep.id], "READ");
    check(!(await call(live)).canChange, "on for the workspace, but the person only reads");

    // P1: a workspace limited to approved networks.
    await q(`insert into "SecurityPolicy" (id, "tenantId", "enforceIpRestrictions", "allowedIpRanges", "updatedAt") values ($1, $2, true, '["203.0.113.0/24"]', now())`, [randomUUID(), tenantId]);
    forgetWorkspaceNetworkPolicy(tenantId);
    await refused(() => call(live), "NETWORK", "closed until the admin allows AI apps");
    await refused(() => call(live, "203.0.113.5"), "NETWORK", "also from the office's own network: Claude's requests never come from there");
    await settings({ allowAiNetworks: true });
    check(await call(live), "allowed: Claude's own addresses");
    await refused(() => call(live, "198.51.100.7"), "NETWORK", "not from anywhere else");
    await refused(() => call(live, null), "NETWORK", "not without an address");
    await q(`delete from "SecurityPolicy" where "tenantId" = $1`, [tenantId]);
    forgetWorkspaceNetworkPolicy(tenantId);

    // Limits: to the record, also when requests arrive together.
    await settings({ limits: { PERSON: { recordsPerDay: 100, changesPerDay: 5 } } });
    const limited = await call(live);
    const inside = <T>(run: () => Promise<T>) => runWithTenantContext({ tenantId, userId: rep.id, roleId: rep.roleId }, run);
    const reads = await Promise.allSettled(Array.from({ length: 12 }, () => inside(() => takeMcpRecords(limited, 25))));
    check(reads.filter((read) => read.status === "fulfilled").length === 4, "12 answers of 25 at once: exactly 4 fit in 100");
    await refused(() => inside(() => takeMcpRecords(limited, 1)), "DAILY_LIMIT", "then not one more");
    const changes = await Promise.allSettled(Array.from({ length: 9 }, () => inside(() => takeMcpChange(limited))));
    check(changes.filter((change) => change.status === "fulfilled").length === 5, "9 changes at once: exactly 5");
    await inside((changes.find((change) => change.status === "fulfilled") as PromiseFulfilledResult<() => Promise<void>>).value);
    check(await inside(() => takeMcpChange(limited)), "a change that wasn't made is given back");
    check((await q(`select count(*)::int as n from "Notification" where "tenantId" = $1 and "userId" = $2 and title like 'An AI app reached%'`, [tenantId, admin.id])).rows[0].n === 1, "the admin is told once");
    await inside(() => countMcpRequest(limited));
    const rate = await Promise.allSettled(Array.from({ length: 70 }, () => inside(() => countMcpRequest(limited))));
    check(rate.filter((request) => request.status === "rejected" && (request.reason as any).reason === "RATE").length === 11, "60 requests a minute");

    // The log.
    await inside(() => logMcpActivity(limited, { tool: "list_leads", level: "READ", outcome: "OK", asked: { search: "Priya Sharma", status: "NEW" }, choices: ["status"], recordType: "LEAD", recordIds: [rep.id, "someone@example.test"], recordCount: 2 }));
    const line = (await q(`select row_to_json(a)::text as line from "McpActivity" a where "tenantId" = $1`, [tenantId])).rows[0].line;
    check(line.includes("NEW") && line.includes(rep.id) && !line.includes("Priya") && !line.includes("example.test"), "the log keeps ids and choices, never typed text or an address");

    // Another workspace.
    await settings({ acceptNotice: true, allowedAppIds: ["claude"] }, otherAdmin);
    await access([otherAdmin.id], "CHANGE", otherAdmin);
    const theirs = await connect(otherAdmin);
    const theirCaller = await call(theirs);
    check(theirCaller.tenantId === otherTenantId, "their pass is their workspace");
    await refused(() => as(otherAdmin, () => disconnectMcp(otherAdmin, caller.connectionId!, "ADMIN")), "MCP_CONNECTION_NOT_FOUND", "an admin can't close another workspace's connection");
    await refused(() => as(rep, () => disconnectMcp(rep, theirCaller.connectionId!, "PERSON")), "MCP_CONNECTION_NOT_FOUND", "nor can a person");
    const list = await listMcpConnections(tenantId);
    check(list.length > 0 && list.every((row) => row.userId === rep.id), "the list shows this workspace only");

    // Ending it.
    const colleague = await connect(rep);
    await as(rep, () => disconnectMcp(rep, limited.connectionId!, "PERSON"));
    await refused(() => call(live), "SIGN_IN", "disconnected by the person");
    await revokeByPass(colleague.accessToken);
    await refused(() => call(colleague), "SIGN_IN", "given up by the app");
    const offAgain = await connect();
    await access([rep.id], "OFF");
    await access([rep.id], "READ");
    await refused(() => call(offAgain), "SIGN_IN", "switched off and on again: the old connection stays closed");
    const reset = await connect();
    await revokeAllSessionsForUser(rep.id, "PASSWORD_RESET");
    await refused(() => call(reset), "SIGN_IN", "a password reset ends the AI apps too");
    // A code made beforehand must not outlive the sign-ins it came from.
    const kept = await newCode();
    await revokeAllSessionsForUser(rep.id, "PASSWORD_RESET");
    check(isRefused(await exchange(kept), "UNKNOWN"), "a code made before a password reset is gone after it");
    const late = await newCode();
    const cut = await exchangeSignInCode({ code: late, verifier, redirectUri: CALLBACK, clientId: CLAUDE, resource: mcpAddress() }, async (...who) => { await mayUse(...who); await revokeAllSessionsForUser(rep.id, "PASSWORD_RESET"); });
    check(isRefused(cut, "PERSON"), "also when the reset comes in the middle of the exchange");
    // One device signed out: what was connected from it ends, the rest stays; a normal sign-out ends nothing.
    const [good, bad, worse, left] = [await device(), await device(), await device(), await device()];
    const from = async (sessionId: string) => connect({ ...rep, sessionId } as any);
    const [onGood, onBad, onWorse, onLeft] = [await from(good), await from(bad), await from(worse), await from(left)];
    await as(rep, () => revokeSession(rep.id, bad, rep.id));
    await as(admin, () => revokeSessionAsAdmin(tenantId, rep.id, worse, admin.id));
    await as(rep, () => revokeSession(rep.id, left, rep.id, "USER_LOGOUT"));
    await refused(() => call(onBad), "SIGN_IN", "the app connected from a device the person signed out");
    await refused(() => call(onWorse), "SIGN_IN", "or an admin did");
    check(await call(onGood) && await call(onLeft), "the other devices' apps stay, and a normal sign-out ends none");
    // Whoever used the device signed out normally first, leaving the app: the device can still be signed out.
    await as(rep, () => revokeSession(rep.id, left, rep.id));
    await refused(() => call(onLeft), "SIGN_IN", "a device that had signed out normally can still have its app ended");
    await refused(() => as(rep, () => revokeSession(rep.id, left, rep.id)), "SESSION_NOT_FOUND", "with nothing left to end");
    const onBoth = await from(good);
    await refused(() => as(otherAdmin, () => revokeSessionAsAdmin(otherTenantId, rep.id, good, otherAdmin.id)), "SESSION_NOT_FOUND", "an admin of another workspace can't sign the device out");
    check(await call(onBoth), "and its apps stay connected");
    await refused(() => newCode({ ...rep, sessionId: bad }), "UNAUTHORIZED", "a sign-in that was ended can't connect an app any more");
    // A password change that is under way: it holds the person's row, then ends sign-ins, codes and connections.
    // Whatever an app does meanwhile waits for it, never blocks it, and leaves nothing open.
    const duringPasswordChange = async <T>(run: () => Promise<T>) => {
      const client = await pool.connect();
      try {
        await client.query("begin");
        await client.query(`select id from "User" where id = $1 for update`, [rep.id]);
        const running = run().then((value) => ({ value }), (error) => ({ error }));
        await new Promise((resolve) => setTimeout(resolve, 250));
        await revokeAllSessionsForUser(rep.id, "PASSWORD_RESET", client);
        await client.query("commit");
        return await running as { value?: T; error?: any };
      } catch (error) {
        await client.query("rollback");
        throw error;
      } finally { client.release(); }
    };
    const session = await device();
    check((await duringPasswordChange(() => newCode({ ...rep, sessionId: session }))).error?.message === "UNAUTHORIZED", "Allow pressed during a password change gives no code");
    const waiting = await newCode();
    check(isRefused((await duringPasswordChange(() => exchange(waiting))).value!, "REUSED"), "a code exchanged during it opens nothing");
    // The same with the code already used up, so that the second half of the exchange is the part that waits.
    const halfway = await newCode();
    let changing: Promise<{ value?: void; error?: any }> | undefined;
    const slow = await exchangeSignInCode({ code: halfway, verifier, redirectUri: CALLBACK, clientId: CLAUDE, resource: mcpAddress() }, async (...who) => {
      await mayUse(...who);
      changing = duringPasswordChange(async () => undefined);
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    check(isRefused(slow, "PERSON") && !(await changing)?.error, "nor one that was half exchanged");
    const usedTwice = await newCode();
    assert.ok("accessToken" in await exchange(usedTwice));
    check(!(await duringPasswordChange(() => exchange(usedTwice))).error, "a code used twice during it");
    const spentPass = await connect();
    const newer = await renew(spentPass.renewToken);
    assert.ok("accessToken" in newer);
    check(!(await duringPasswordChange(() => renew(spentPass.renewToken))).error, "an old renewal pass used during it");
    const renewing = await connect();
    check(isRefused((await duringPasswordChange(() => renew(renewing.renewToken))).value!, "EXPIRED"), "a renewal during it gives no new pass");
    const pressed = (await call(await connect())).connectionId!;
    check((await duringPasswordChange(() => as(rep, () => disconnectMcp(rep, pressed, "PERSON")))).error?.message === "MCP_CONNECTION_NOT_FOUND", "Disconnect pressed during it");
    const given = await connect();
    check(!(await duringPasswordChange(() => revokeByPass(given.accessToken))).error, "a pass given up during it");
    check((await q(`select count(*)::int as n from "McpConnection" where "userId" = $1 and "revokedAt" is null`, [rep.id])).rows[0].n === 0, "after all of these nothing is connected");
    const stays = await from(await device());
    check((await q(`select count(*)::int as n from "Notification" where "userId" = $1 and data ->> 'event' = 'MCP_CONNECTED'`, [rep.id])).rows[0].n > 3, "the person is told of each app that is connected");
    // The emergency stop must not make apps throw their pass away.
    await q(`update "McpPlatformSettings" set "stopped" = true`);
    const token = (body: BodyInit, headers: Record<string, string> = {}) => answerToken(new Request(`${new URL(mcpAddress()).origin}/oauth/token`, { method: "POST", headers: { host: new URL(mcpAddress()).host, "content-type": "application/x-www-form-urlencoded", ...headers }, body, duplex: "half" } as RequestInit));
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: stays.renewToken, client_id: CLAUDE }).toString();
    const paused = await token(form);
    check(paused.status === 503 && (await paused.json()).error === "temporarily_unavailable", "while stopped: try again later");
    await q(`update "McpPlatformSettings" set "stopped" = false`);
    check((await token(form)).status === 200, "afterwards the same pass renews");
    await assert.rejects(renewPasses({ pass: (await connect()).renewToken, clientId: CLAUDE, resource: null }, async () => { throw new Error("the database didn't answer"); }), /didn't answer/); checks++;
    let sent = 0;
    const endless = new ReadableStream({ pull(controller) { sent += 4_096; if (sent > 50_000_000) controller.close(); else controller.enqueue(new Uint8Array(4_096).fill(97)); } });
    check((await token(endless)).status === 400 && sent < 100_000, "a body without a stated length is dropped as soon as it is too long");
    const leaver = await connect();
    await q(`update "User" set status = 'INACTIVE' where id = $1`, [rep.id]);
    await refused(() => call(leaver), "SIGN_IN", "a deactivated person");
    check(isRefused(await renew(leaver.renewToken), "PERSON") || isRefused(await renew(leaver.renewToken), "EXPIRED"), "can't renew either");
    await q(`update "User" set status = 'ACTIVE' where id = $1`, [rep.id]);
    await refused(() => call(leaver), "SIGN_IN", "and doesn't get the connection back when switched on again");
    check((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and "entityType" in ('MCP_CONNECTION', 'MCP_SETTINGS', 'MCP_ACCESS')`, [tenantId])).rows[0].n > 10, "connecting, disconnecting and settings are in the audit log");
    console.log(`mcp-sign-in-smoke: ${checks} checks passed`);
  } finally {
    await q(`update "McpPlatformSettings" set "stopped" = false`);
    await q(`update "McpApp" set "isActive" = true where id = 'claude'`);
    await q(`delete from "SecurityPolicy" where "tenantId" = any($1)`, [tenants]);
    for (const table of ["UserSession", "Notification", "AuditLog", "TenantModuleEntitlement"]) await q(`delete from "${table}" where "tenantId" = any($1)`, [tenants]);
    await q(`delete from "PlatformAdmin" where "userId" in (select id from "User" where "tenantId" = any($1))`, [tenants]);
    await q(`delete from "User" where "tenantId" = any($1)`, [tenants]);
    await q(`delete from "Role" where "tenantId" = any($1)`, [tenants]);
    await q(`delete from "Tenant" where id = any($1)`, [tenants]);
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
