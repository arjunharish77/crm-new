/**
 * Local-only real-database check of Super Admin › Platform settings (27 Dec 2026, docs/crm/modules/help-centre.md):
 *   - only a Super Admin reads or changes them; a workspace admin and a visitor are refused;
 *   - the help centre switch is what /api/public/help and robots.txt answer, at once;
 *   - every change is in the platform audit log, and saving the same value writes nothing.
 * The platform's own row is put back. Run: tsx scripts/platform-settings-smoke.ts
 */
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import * as publicRoute from "../src/app/api/public/help/route";
import * as settingsRoute from "../src/app/api/platform-admin/settings/route";
import robots from "../src/app/robots";
import { runWithTenantContext } from "../src/lib/db/tenant-context";
import { signAuthToken } from "../src/lib/server/auth";
import { createUserSession } from "../src/lib/server/sessions";
import { localPool, mcpFixtures } from "./lib/mcp-smoke";

async function main() {
  // The one thing this check can't do is type a two-factor code; that rule has its own tests.
  process.env.ALLOW_PLATFORM_ADMIN_WITHOUT_MFA = "true";
  const pool = localPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const make = mcpFixtures(q);
  const before = (await q(`select "helpCentreVisible" from "PlatformSettings" where id = 'platform'`)).rows[0];
  const superAdmin = randomUUID();
  const tokenFor = async (userId: string, tenantId: string | null) => {
    const session = await createUserSession({ userId, tenantId, userAgent: "platform-settings-smoke", ipAddress: "127.0.0.1" } as any);
    return signAuthToken({ sub: userId, tenantId, sid: session.id } as any, { expiresIn: "1h" });
  };
  const call = (method: "GET" | "PUT", token: string | null, body?: unknown) =>
    runWithTenantContext({ tenantId: null, userId: null, roleId: null, requestId: null, requestScoped: true } as any, async () => {
      const response = await settingsRoute[method](new Request("http://localhost/api/platform-admin/settings", {
        method, headers: { "content-type": "application/json", "x-forwarded-for": "127.0.0.1", authorization: `Bearer ${token ?? "not-signed-in"}` }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }));
      return { status: response.status, body: await response.json() };
    });
  const shown = async () => (await (await publicRoute.GET()).json()).visible;
  const logged = async () => (await q(`select action from "PlatformAuditLog" where "actorUserId" = $1 order by "occurredAt"`, [superAdmin])).rows.map((row) => row.action).join(",");
  try {
    const workspace = await make.workspace("Platform settings check");
    const workspaceAdmin = await make.admin(workspace);
    await q(`insert into "User" (id, "tenantId", email, name, password, "roleId", "updatedAt") values ($1, null, $2, 'Demo Super Admin', 'x', $3, now())`, [superAdmin, `${superAdmin.slice(0, 8)}@example.com`, workspaceAdmin.roleId]);
    await q(`insert into "PlatformAdmin" (id, "userId", permissions, "updatedAt") values ($1, $2, '{}', now())`, [randomUUID(), superAdmin]);
    await q(`insert into "PlatformSettings" (id, "helpCentreVisible") values ('platform', true) on conflict (id) do update set "helpCentreVisible" = true`);
    const admin = await tokenFor(superAdmin, null), other = await tokenFor(workspaceAdmin.id, workspaceAdmin.tenantId);

    check((await call("GET", null)).status === 401 && (await call("PUT", null, { helpCentreVisible: false })).status === 401, "a visitor is refused");
    check((await call("GET", other)).status === 403 && (await call("PUT", other, { helpCentreVisible: false })).status === 403, "a workspace admin is refused");
    check(await shown() === true, "and nothing changed: the help centre is shown");
    check((await call("GET", admin)).body.helpCentreVisible === true, "a Super Admin reads it");
    for (const wrong of [null, {}, { helpCentreVisible: "no" }, { helpCentreVisible: false, more: 1 }]) check((await call("PUT", admin, wrong)).status === 400, "a wrong change is refused");
    check(/"\/help"/.test(JSON.stringify(await robots())), "search engines may list it");

    const hidden = await call("PUT", admin, { helpCentreVisible: false });
    check(hidden.status === 200 && hidden.body.helpCentreVisible === false, "a Super Admin hides it");
    check(await shown() === false, "the sign-in page and the header are told at once");
    check(!/help/.test(JSON.stringify(await robots())), "search engines are asked not to list it, and no list is offered");
    await call("PUT", admin, { helpCentreVisible: false });
    check(await logged() === "HELP_CENTRE_HIDDEN", "one row in the platform audit log, none for saving the same again");
    await call("PUT", admin, { helpCentreVisible: true });
    check(await shown() === true && await logged() === "HELP_CENTRE_HIDDEN,HELP_CENTRE_SHOWN", "shown again, and logged");
    await q(`delete from "PlatformSettings"`);
    check(await shown() === true && (await call("PUT", admin, { helpCentreVisible: false })).status === 200 && await shown() === false, "a missing row counts as shown, and a change makes it");
    console.log(`platform-settings-smoke: ${checks} checks passed`);
  } finally {
    await q(`insert into "PlatformSettings" (id, "helpCentreVisible") values ('platform', $1) on conflict (id) do update set "helpCentreVisible" = $1, "updatedBy" = null`, [before?.helpCentreVisible ?? true]);
    await q(`delete from "UserSession" where "tenantId" = any($1) or "userId" = $2`, [make.tenants, superAdmin]);
    await q(`delete from "PlatformAdmin" where "userId" = $1`, [superAdmin]);
    await q(`delete from "User" where id = $1`, [superAdmin]);
    await make.cleanUp();
  }
}

main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => process.exit(process.exitCode ?? 0));
