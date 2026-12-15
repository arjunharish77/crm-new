import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// P2 WP-H migration 0181, static checks (the native PG16 run is scripts/comm-wph-preferences-native-check.ts).
const sql = readFileSync(path.join(__dirname, "..", "migrations", "0181_communication_recipient_consent.sql"), "utf8");
const code = sql.replace(/--[^\n]*/g, "");
const TABLES = ["CommunicationConsentPurpose", "CommunicationPurposeBasisChange", "CommunicationRecipient", "CommunicationRecipientLink", "CommunicationConsentEvent",
  "CommunicationConsentState", "CommunicationSuppressionEntry", "CommunicationPreferenceSettings", "CommunicationPreferenceMigrationIssue"];

describe("migration 0181", () => {
  it("is additive and guarded: no role, password, grant to a role, drop of a table, or change to a legacy table", () => {
    expect(code).not.toMatch(/\b(create|alter|drop)\s+role\b/i);
    expect(code).not.toMatch(/\bpassword\b/i);
    expect(code).not.toMatch(/\bgrant\s+/i);
    expect(code).not.toMatch(/\bdrop\s+table\b/i);
    expect(code).not.toMatch(/\b(security\s+definer)\b/i);
    for (const legacy of ["CommunicationSuppression", "CommunicationConsent", "MarketingPreference", "CommunicationConsentHistory"]) {
      expect(code).not.toMatch(new RegExp(`(update|delete\\s+from|alter\\s+table|truncate)\\s+(public\\.)?"${legacy}"`, "i"));
    }
    for (const table of TABLES) expect(code).toContain(`create table if not exists public."${table}"`);
    expect(code.match(/create (unique )?index if not exists/g)?.length).toBeGreaterThanOrEqual(8);
  });

  it("sets the lock and statement timeouts", () => {
    expect(code).toMatch(/set local lock_timeout = '5s'/);
    expect(code).toMatch(/set local statement_timeout/);
  });

  it("puts every new table under the tenant policy and revokes PUBLIC", () => {
    for (const table of TABLES) expect(code).toContain(`'${table}'`);
    expect(code).toContain("enable row level security");
    expect(code).toContain(`create policy tenant_scope on public.%I using ("tenantId" = nullif(current_setting(''app.tenant_id'', true), ''''))`);
    expect(code).toContain("revoke all on public.%I from public");
  });

  it("functions are SECURITY INVOKER with a fixed search_path and EXECUTE revoked from PUBLIC", () => {
    const functions = [...code.matchAll(/create or replace function (public\.[a-z0-9_]+)\(/g)].map(m => m[1]);
    expect(functions.length).toBe(5);
    for (const fn of functions) {
      const body = code.slice(code.indexOf(`create or replace function ${fn}(`));
      expect(body.slice(0, 300)).toMatch(/security invoker set search_path = pg_catalog/);
      expect(code).toMatch(new RegExp(`revoke all on function ${fn.replace(".", "\\.")}\\([^)]*\\) from public`));
    }
  });

  it("append-only history refuses update, delete (except cascades) and truncate; suppression is revoke-only", () => {
    expect(code).toContain("before update or delete on public.%I for each row execute function public.comm_preference_append_only()");
    expect(code).toContain("before truncate on public.%I for each statement execute function public.comm_preference_append_only()");
    expect(code).toContain("pg_catalog.pg_trigger_depth() > 1");
    expect(code).toContain("COMM_SUPPRESSION_NO_DELETE");
    expect(code).toContain("COMM_SUPPRESSION_IMMUTABLE");
    expect(code).toMatch(/enable always trigger comm_suppression_entry_guard/);
  });

  it("Q8 is in the schema: marketing on opt-out needs a recorded basis and statement", () => {
    expect(code).toMatch(/"category" <> 'MARKETING' or "consentMode" = 'OPT_IN'\s+or \("lawfulBasis" is not null and "lawfulBasis" <> 'CONSENT' and "lawfulBasisStatement" is not null/);
  });

  it("migrates legacy rows idempotently (legacyRef guards, on conflict do nothing) and keeps the old tables", () => {
    expect(code.match(/on conflict \("tenantId", "legacyRef"\) where "legacyRef" is not null do nothing/g)?.length).toBe(2);
    expect(code).toContain(`'CommunicationSuppression:' || r.id`);
    expect(code).toContain(`'CommunicationConsent:' || c.id`);
    expect(code).toContain(`'MarketingPreference:' || p.id || ':' || ch.channel`);
    expect(code).toContain(`on conflict ("tenantId", "key") do nothing`);
    // The legacy naive timestamps are read as UTC.
    expect(code).toContain(`(c."updatedAt" at time zone 'UTC')`);
    expect(code).toContain(`(s."createdAt" at time zone 'UTC')`);
  });

  it("hashes with SHA-256 hex of the normalized address, as the P1 contracts", () => {
    expect(code).toContain(`encode(sha256(convert_to(n.normalized, 'UTF8')), 'hex')`);
  });

  it("seeds the four starter purposes with the Q8 defaults", () => {
    expect(code).toContain(`('transactional', 'Account and service messages'`);
    expect(code).toMatch(/'business_updates'[^\n]+'BUSINESS', 'OPT_OUT'/);
    expect(code).toMatch(/'newsletter'[^\n]+'MARKETING', 'OPT_IN'/);
    expect(code).toMatch(/'events'[^\n]+'MARKETING', 'OPT_IN'/);
  });
});
