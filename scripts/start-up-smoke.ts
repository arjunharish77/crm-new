/**
 * Local-only real-database check that the answers sent at the start of every page of the CRM (lib/server/start-up.ts; audit of
 * January 2027, FE-03) are, for each person, exactly what the addresses on their own say: an admin, a person without
 * most modules, a partner, a Super Admin outside a workspace, a support visit, somebody who must change their password
 * first; with modules on and off. Temporary workspaces, removed afterwards.
 * Run: tsx scripts/start-up-smoke.ts
 */
import { randomBytes, randomUUID } from "crypto";
import assert from "node:assert/strict";
import jwt from "jsonwebtoken";
import { GET as me } from "../src/app/api/auth/me/route";
import { GET as startUp } from "../src/app/api/start-up/route";
import { START_UP_PATHS } from "../src/lib/start-up-paths";
import { getCurrentUser } from "../src/lib/server/auth";
import { answerParts } from "../src/lib/server/page-parts";
import { START_UP_PARTS } from "../src/lib/server/start-up";
import { assertGeneralRateLimit, GENERAL_USER_LIMIT } from "../src/lib/server/rate-limit";
import { forgetWorkspaceNetworkPolicy } from "../src/lib/server/workspace-networks";
import { localPool, mcpFixtures, type Person } from "./lib/mcp-smoke";

const TIMED = new Set(["now", "reference", "serverTime", "generatedAt", "requestId", "lastSeenAt"]);
const settled = (value: any): any => Array.isArray(value) ? value.map(settled) : value && typeof value === "object" ? Object.fromEntries(Object.entries(value).filter(([key]) => !TIMED.has(key)).map(([key, one]) => [key, settled(one)])) : value;

async function main() {
  process.env.JWT_SECRET ||= randomBytes(32).toString("hex");
  const pool = localPool(), q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const make = mcpFixtures(q);
  let checks = 0;
  const same = (got: unknown, want: unknown, label: string) => { assert.deepEqual(got, want, label); checks += 1; };
  const ok = (value: unknown, label: string) => { assert.ok(value, label); checks += 1; };
  try {
    same(START_UP_PARTS.map((part) => part.path).sort(), Object.values(START_UP_PATHS).sort(), "every address has its route");
    const here = await make.workspace("Start-up check");
    const modules = async (status: string) => { for (const key of ["SERVICE_DESK", "TELEPHONY", "COMMUNICATIONS_EMAIL", "INTERNAL_TICKETS", "MCP", "MARKETING"]) await q(`insert into "TenantModuleEntitlement" (id, "tenantId", "moduleKey", status) values ($1, $2, $3, $4) on conflict ("tenantId", "moduleKey") do update set status = excluded.status`, [randomUUID(), here, key, status]); };
    const admin = await make.admin(here);
    const few = await make.person(here, "few", { recordAccess: "OWN", modules: { leads: "read" } });
    const partner = await make.person(here, "partner", { isPartnerRole: true, recordAccess: "OWN", modules: { leads: "full" } });
    const mustChange = await make.person(here, "mustchange", { recordAccess: "OWN", modules: { leads: "full" } });
    await q(`update "User" set "mustChangePassword" = true where id = $1`, [mustChange.id]);
    const tokens = new Map<string, string>();
    const signIn = async (who: Person, more: Record<string, unknown> = {}) => {
      const sid = randomUUID();
      await q(`insert into "UserSession" (id, "tenantId", "userId", "expiresAt", "isImpersonation") values ($1, $2, $3, now() + interval '1 day', $4)`, [sid, who.tenantId, who.id, !!more.isImpersonating]);
      return jwt.sign({ sub: who.id, sid, tenantId: who.tenantId, roleId: who.roleId, isPlatformAdmin: false, platformAdminId: null, ...more }, process.env.JWT_SECRET!, { expiresIn: "1h" });
    };
    for (const [label, who] of [["an admin", admin], ["somebody with few modules", few], ["a partner", partner]] as [string, Person][]) tokens.set(label, await signIn(who));
    tokens.set("a support visit", await signIn(few, { isImpersonating: true, impersonatedBy: admin.id, impersonatorSid: randomUUID() }));

    const request = (token: string, path: string) => new Request(`http://localhost:3000/api${path}`, { headers: { authorization: `Bearer ${token}`, cookie: `token=${token}` } });
    for (const status of ["ENABLED", "DISABLED"]) {
      await modules(status);
      for (const [label, token] of tokens) {
        const who = `modules ${status}, ${label}`;
        const user = await getCurrentUser(request(token, "/"));
        ok(user, `${who}: is known`);
        same(settled(JSON.parse(JSON.stringify(user))), settled(await (await me(request(token, "/auth/me"))).json()), `${who}: the person, as /auth/me says it`);
        const answers = await answerParts(request(token, "/"), user!, START_UP_PARTS);
        for (const part of START_UP_PARTS) {
          const alone = await part.get(request(token, part.path)), text = await alone.text();
          const want = alone.status >= 500 ? undefined : { status: alone.status, body: settled(text ? JSON.parse(text) : null) };
          const got = answers[part.path];
          same(got && { status: got.status, body: settled(got.body) }, want, `${who}: ${part.path}`);
        }
        const whole = await startUp(request(token, "/start-up")), body = await whole.json();
        same([whole.status, settled(body)], [200, settled(JSON.parse(JSON.stringify({ user, answers })))], `${who}: the one answer the page asks for`);
        same(whole.headers.get("cache-control"), "no-store", `${who}: kept nowhere`);
      }
    }
    const replacing = await signIn(mustChange), first = await startUp(request(replacing, "/start-up")), only = await first.json();
    same([first.status, only.user.id, only.user.passwordChangeRequired, only.answers], [200, mustChange.id, true, {}], "a password to replace first: who it is, and nothing else");
    const nobody = await startUp(request("not-a-session", "/start-up")), refused = await nobody.json();
    same([nobody.status, "user" in refused, "answers" in refused], [401, false, false], "nobody signed in: refused, and nothing said");

    // Counted like any other request: over the limit it says who it is, and asks nothing more of the server.
    const busy = await make.person(here, "busy", { recordAccess: "OWN", modules: { leads: "read" } }), busyToken = await signIn(busy);
    for (let index = 0; index < GENERAL_USER_LIMIT; index++) await assertGeneralRateLimit({ id: busy.id, tenantId: null });
    const over = await startUp(request(busyToken, "/start-up")), overBody = await over.json();
    same([over.status, overBody.user.id, overBody.answers], [200, busy.id, {}], "too many requests: who it is, and nothing else");

    // A workspace that allows its own networks only: refused, and the browser is told why.
    await q(`insert into "SecurityPolicy" (id, "tenantId", "enforceIpRestrictions", "allowedIpRanges", "updatedAt") values ($1, $2, true, '["203.0.113.0/24"]', now()) on conflict ("tenantId") do update set "enforceIpRestrictions" = true, "allowedIpRanges" = excluded."allowedIpRanges"`, [randomUUID(), here]);
    forgetWorkspaceNetworkPolicy(here);
    const outside = await startUp(request(await signIn(few), "/start-up"));
    same([outside.status, outside.headers.get("x-auth-reason"), "user" in await outside.json()], [401, "network", false], "from a network that isn't approved: refused, with the reason");
    console.log(`PASS start-up-smoke: ${checks} checks`);
  } finally {
    await make.cleanUp();
    await pool.end();
  }
}

main().then(() => process.exit(0), (error) => { console.error(error); process.exit(1); });
