import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

// Communications P1 WP-12A: static review of migration 0176 (restricted tenant role may insert,
// read and cancel only its own workspace's AUTH_INVITE intents). The behaviour is proven on real
// PostgreSQL 16 by scripts/comm-platform-producer-check.ts (both ENFORCE_TENANT_RLS modes) and the
// non-superuser-owner apply by scripts/comm-p1-migration-roles-smoke.ts.
const sql = readFileSync(join(__dirname, "..", "migrations/0176_platform_intent_tenant_invite_policies.sql"), "utf8");
const code = sql.split("\n").map((line) => line.replace(/--.*$/, "")).join("\n");
const policy = (name: string) => code.match(new RegExp(`create policy ${name} on public\\."PlatformMessageIntent"[\\s\\S]*?;`))?.[0] ?? "";
const TENANT = `"subjectTenantId" = nullif(current_setting('app.tenant_id', true), '')`;

describe("migration 0176 house rules", () => {
  it("sets lock and statement timeouts first", () => {
    expect(code.trimStart()).toMatch(/^set local lock_timeout = '5s';\s*set local statement_timeout = '60s';/);
  });

  it("creates no role, login, password, grant, function, definer, table, column or DELETE/ALL policy", () => {
    for (const pattern of [/\bcreate\s+role\b/i, /\balter\s+role\b/i, /\bpassword\b/i, /\blogin\b/i, /\bgrant\b/i, /\brevoke\b/i, /\bfunction\b/i, /security\s+definer/i,
      /\bcreate\s+table\b/i, /\balter\s+table\b/i, /\bdrop\s+(table|column|index|schema)\b/i, /\bfor\s+(delete|all)\b/i, /force row level security/i]) {
      expect(code).not.toMatch(pattern);
    }
  });

  it("is idempotent: exactly three policies on PlatformMessageIntent, each dropped if it exists first", () => {
    const created = [...code.matchAll(/create policy (\w+) on public\."PlatformMessageIntent" for (select|insert|update)/g)].map((m) => `${m[1]}:${m[2]}`);
    expect(created).toEqual(["platform_intent_tenant_invite_select:select", "platform_intent_tenant_invite_insert:insert", "platform_intent_tenant_invite_cancel:update"]);
    for (const name of ["platform_intent_tenant_invite_select", "platform_intent_tenant_invite_insert", "platform_intent_tenant_invite_cancel"]) {
      expect(code).toContain(`drop policy if exists ${name} on public."PlatformMessageIntent";`);
    }
    expect([...code.matchAll(/create policy/g)]).toHaveLength(3);
  });

  it("every policy is limited to AUTH_INVITE rows of the current tenant (never null-tenant, reset or notice rows)", () => {
    for (const name of ["platform_intent_tenant_invite_select", "platform_intent_tenant_invite_insert", "platform_intent_tenant_invite_cancel"]) {
      const body = policy(name);
      expect(body).toContain("purpose = 'AUTH_INVITE'");
      expect(body).toContain(TENANT);
    }
  });

  it("insert: fresh state only, bound to a live INVITE token of the same user and to the user's own address", () => {
    const body = policy("platform_intent_tenant_invite_insert");
    expect(body).toMatch(/with check \(/);
    expect(body).toContain("status in ('QUEUED', 'SUPPRESSED')");
    for (const fresh of ["attempts = 0", `"claimId" is null`, `"claimGeneration" = 0`, `"leaseExpiresAt" is null`, `"payloadConsumedAt" is null`, `"providerMessageId" is null`, `"acceptedAt" is null`, `"latestEventAt" is null`, `"deliveryState" = 'NONE'`, `"needsManualDecision" = false`]) {
      expect(body).toContain(fresh);
    }
    expect(body).toMatch(/from public\."PasswordResetToken" t[\s\S]*"idempotencyKey" = 'invite:' \|\| t\.id[\s\S]*t\.purpose = 'INVITE'[\s\S]*t\."userId" = "subjectUserId"[\s\S]*t\."tenantId" = "subjectTenantId"[\s\S]*t\."usedAt" is null[\s\S]*t\."expiresAt" >= "expiresAt"/);
    expect(body).toMatch(/from public\."User" u[\s\S]*u\.id = "subjectUserId"[\s\S]*u\."tenantId" = "subjectTenantId"[\s\S]*lower\(btrim\(u\.email\)\) = recipient/);
  });

  it("update: only a QUEUED row, and only into CANCELLED with the sealed payload cleared", () => {
    const body = policy("platform_intent_tenant_invite_cancel");
    expect(body).toMatch(/using \([\s\S]*status = 'QUEUED'[\s\S]*\)\s*with check \([\s\S]*status = 'CANCELLED'[\s\S]*"sealedPayload" is null/);
  });
});
