/**
 * Local-only real-database check of the workspace sign-in IP allowlist:
 *   - without a restriction, sign-in works from anywhere;
 *   - invalid ranges and a policy that blocks the saving admin are refused;
 *   - the workspace's first network save keeps its password, session and two-factor rules;
 *   - with restrictions on, sign-in from outside is refused with the clear message, from inside
 *     (IPv4 and IPv6) it works;
 *   - an existing session stops working from outside or from a blocked address, and keeps
 *     working from inside;
 *   - refused requests write one audit row, not one per request;
 *   - a partner user is refused while "apply to partners" is on and signs in when it is off;
 *   - turning restrictions off (the platform-admin recovery path) lets everyone back in.
 * Temporary tenant, removed afterwards.
 * Run: npx tsx scripts/ip-allowlist-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import bcrypt from "bcryptjs";
import { getPool } from "../src/lib/db/pool";
import { getUserFromToken } from "../src/lib/server/auth";
import { POST as login } from "../src/app/api/auth/login/route";
import { getEffectiveSecurityPolicy } from "../src/lib/server/security-policy";
import {
  NetworkPolicyValidationError, resetNetworkRefusalAuditForTests, saveWorkspaceNetworkPolicy, validateNetworkPolicyInput,
} from "../src/lib/server/workspace-networks";
import { NETWORK_NOT_ALLOWED_MESSAGE } from "../src/lib/sign-in-network-message";

const require = createRequire(import.meta.url);
const d = require("./db-utils.js");

const INSIDE = "203.0.113.10";
const OUTSIDE = "198.51.100.20";

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  let checks = 0;
  const check = (value: unknown, label: string) => { assert.ok(value, label); checks++; };
  const refusedWith = (run: () => unknown) => {
    try {
      run();
      return "";
    } catch (error) {
      return error instanceof NetworkPolicyValidationError ? error.errors.join(" ") : String(error);
    }
  };
  const tenantId = randomUUID();
  try {
    await q(`insert into "Tenant" (id, name, "updatedAt") values ($1, 'IP allowlist smoke', now())`, [tenantId]);
    const roleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke rep', '{"recordAccess":"OWN"}', now())`, [roleId, tenantId]);
    const password = "Smoke-Pass-2026!";
    const userId = randomUUID();
    const email = `ip.${userId.slice(0, 8)}@smoke.invalid`;
    await q(
      `insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Smoke', $4, $5, 'ACTIVE', now())`,
      [userId, tenantId, email, await bcrypt.hash(password, 10), roleId],
    );
    const partnerRoleId = randomUUID();
    await q(`insert into "Role" (id, "tenantId", name, permissions, "updatedAt") values ($1, $2, 'Smoke partner', '{"recordAccess":"OWN","isPartnerRole":true}', now())`, [partnerRoleId, tenantId]);
    const partnerEmail = `partner.${userId.slice(0, 8)}@smoke.invalid`;
    await q(
      `insert into "User" (id, "tenantId", email, name, password, "roleId", status, "updatedAt") values ($1, $2, $3, 'Smoke partner', $4, $5, 'ACTIVE', now())`,
      [randomUUID(), tenantId, partnerEmail, await bcrypt.hash(password, 10), partnerRoleId],
    );
    const signInAs = (who: string, ip: string) => login(new Request("http://localhost/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "x-forwarded-for": ip },
      body: JSON.stringify({ email: who, password }),
    }));
    const signIn = (ip: string) => signInAs(email, ip);
    const auditCount = async (sql: string) => Number((await q(`select count(*)::int as n from "AuditLog" where "tenantId" = $1 and ${sql}`, [tenantId])).rows[0].n);

    // No restriction yet.
    const first = await signIn(OUTSIDE);
    const token = first.cookies.get("token")?.value;
    check(first.status === 200 && token, "without a restriction, sign-in works from anywhere");

    // Save rules.
    check(refusedWith(() => validateNetworkPolicyInput({ enforceIpRestrictions: true, allowedIpRanges: ["office"] }, { savingIp: INSIDE, protectSaver: true })).includes('"office"'), "an invalid range is refused by name");
    check(refusedWith(() => validateNetworkPolicyInput({ enforceIpRestrictions: true, allowedIpRanges: ["203.0.113.0/24"] }, { savingIp: OUTSIDE, protectSaver: true })).includes(OUTSIDE), "an admin can't save a policy that blocks their own address");

    const rulesBefore = await getEffectiveSecurityPolicy(tenantId);
    await saveWorkspaceNetworkPolicy(tenantId, validateNetworkPolicyInput(
      { enforceIpRestrictions: true, allowedIpRanges: ["203.0.113.0/24", "2001:db8:abcd::/48"], blockedIpRanges: ["203.0.113.66"] },
      { savingIp: INSIDE, protectSaver: true },
    ));
    const rulesAfter = await getEffectiveSecurityPolicy(tenantId);
    check(
      rulesAfter.minPasswordLength === rulesBefore.minPasswordLength && rulesAfter.sessionTimeoutMinutes === rulesBefore.sessionTimeoutMinutes
        && rulesAfter.maxConcurrentSessions === rulesBefore.maxConcurrentSessions && rulesAfter.mfaEnforcementMode === rulesBefore.mfaEnforcementMode,
      "the workspace's first network save keeps its password, session and two-factor rules",
    );
    const stored = (await q(`select "allowedIpRanges", "blockedIpRanges" from "SecurityPolicy" where "tenantId" = $1`, [tenantId])).rows[0];
    check(
      JSON.stringify(stored.allowedIpRanges) === JSON.stringify(["203.0.113.0/24", "2001:db8:abcd::/48"]) && JSON.stringify(stored.blockedIpRanges) === JSON.stringify(["203.0.113.66/32"]),
      "ranges are stored as jsonb arrays in canonical form",
    );

    // Sign-in.
    const outside = await signIn(OUTSIDE);
    check(outside.status === 403 && (await outside.json()).message === NETWORK_NOT_ALLOWED_MESSAGE && !outside.cookies.get("token"), "sign-in from outside is refused with the clear message");
    check((await signIn(INSIDE)).status === 200, "sign-in from inside works");
    check(await auditCount(`action = 'LOGIN_FAILED' and diff->>'stage' = 'network_not_allowed'`) >= 1, "a refused sign-in is in the audit log");

    // Every request, for a session that already existed.
    check(!(await getUserFromToken(token!, OUTSIDE)), "an existing session stops working from outside");
    check(!!(await getUserFromToken(token!, INSIDE)), "the same session works from inside");
    check(!(await getUserFromToken(token!, "203.0.113.66")), "a blocked address inside an approved range is refused");
    resetNetworkRefusalAuditForTests();
    const refusalsBefore = await auditCount(`action = 'NETWORK_NOT_ALLOWED'`);
    for (let i = 0; i < 5; i++) await getUserFromToken(token!, "198.51.100.77");
    check((await auditCount(`action = 'NETWORK_NOT_ALLOWED'`)) - refusalsBefore === 1, "five refused requests write one audit row");

    check((await signIn("2001:db8:abcd::42")).status === 200, "IPv6 sign-in from inside works");

    // Partner users follow the workspace's switch.
    check((await signInAs(partnerEmail, OUTSIDE)).status === 403, "a partner user is refused from outside while the partner switch is on");
    await saveWorkspaceNetworkPolicy(tenantId, validateNetworkPolicyInput(
      { enforceIpRestrictions: true, ipRestrictionsApplyToPartners: false, allowedIpRanges: ["203.0.113.0/24"], blockedIpRanges: [] },
      { savingIp: INSIDE, protectSaver: true },
    ));
    check((await signInAs(partnerEmail, OUTSIDE)).status === 200, "a partner user signs in from outside when the partner switch is off");

    // Recovery: turned off (as the platform-admin card does), everyone is back in at once.
    await saveWorkspaceNetworkPolicy(tenantId, validateNetworkPolicyInput(
      { enforceIpRestrictions: false, allowedIpRanges: ["203.0.113.0/24"] },
      { savingIp: null, protectSaver: false },
    ));
    check((await signIn(OUTSIDE)).status === 200, "turning restrictions off lets sign-in from anywhere again");

    console.log(`ip-allowlist-smoke: ${checks} checks passed`);
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema = 'public' and column_name = 'tenantId'`)).rows.map((row) => row.table_name as string);
    await q(`delete from "UserSession" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    await q(`delete from "PasswordHistory" where "userId" in (select id from "User" where "tenantId" = $1)`, [tenantId]).catch(() => undefined);
    for (let pass = 0; pass < 6; pass++) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"::text = $1`, [tenantId]).catch(() => undefined);
    await q(`delete from "Tenant" where id = $1`, [tenantId]);
  }
}

main()
  .catch((error) => { console.error(error); process.exitCode = 1; })
  .finally(() => process.exit(process.exitCode ?? 0));
