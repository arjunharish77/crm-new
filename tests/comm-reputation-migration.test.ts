import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Communications P3 WP-3K: static checks on migration 0191 and the hardening lists. The disposable
// PostgreSQL 16 run (scripts/comm-reputation-smoke.ts) proves the behaviour; this keeps the file honest.

const root = join(__dirname, "..");
const sql = readFileSync(join(root, "migrations/0191_communication_reputation.sql"), "utf8");
const code = sql.split("\n").map(line => line.replace(/--.*$/, "")).join("\n");
const TENANT_TABLES = ["CommunicationSendingState", "CommunicationSendingStateEvent", "CommunicationReputationMessage", "CommunicationReputationWindow"];

describe("migration 0191", () => {
  it("is idempotent and creates no role, password or login", () => {
    expect(code).not.toMatch(/create role|alter role|password|\blogin\b/i);
    for (const match of sql.matchAll(/create (table|index|unique index) (?!if not exists)/gi)) throw new Error(`not idempotent: ${match[0]}`);
    for (const match of sql.matchAll(/create policy (\w+)/gi)) expect(sql).toContain(`drop policy if exists ${match[1]}`);
    for (const match of sql.matchAll(/create trigger (\w+)/gi)) expect(sql).toContain(`drop trigger if exists ${match[1]}`);
    expect(sql).toMatch(/set local lock_timeout = '5s'/);
  });

  it("forces row security with a tenant SELECT policy only on the tenant tables; settings read-only for all; cursor owner-only", () => {
    expect(sql).toContain(`foreach t in array array['${TENANT_TABLES.join("', '")}']`);
    expect(sql).toMatch(/force row level security/);
    expect(sql).not.toMatch(/for (insert|update|delete|all)/i);
    expect(sql).toMatch(/create policy comm_reputation_settings_read on public."CommunicationReputationSettings" for select using \(true\)/);
    expect(sql).toMatch(/alter table public."CommunicationReputationCursor" enable row level security;/);
  });

  it("seeds the spec §11 thresholds and the Q13 warm-up", () => {
    for (const fragment of ['"bounceWarnPpm" integer not null default 20000', '"bounceRestrictPpm" integer not null default 30000', '"bouncePausePpm" integer not null default 50000',
      '"complaintWarnPpm" integer not null default 300', '"complaintRestrictPpm" integer not null default 500', '"complaintPausePpm" integer not null default 1000',
      '"window7dMinAccepted" integer not null default 200', '"window24hMinAccepted" integer not null default 100', '"warmupBaseCap" integer not null default 500',
      '"warmupHealthyDays" integer not null default 2', '"warmupAccountSharePpm" integer not null default 300000']) expect(sql).toContain(fragment);
  });

  it("only a platform admin restores (database rule) and the history is append-only", () => {
    expect(sql).toMatch(/when "kind" in \('MANUAL_PAUSED', 'MANUAL_RESTRICTED', 'RESTORED', 'WARMUP_CHANGED'\)\s+then "actorType" = 'PLATFORM_ADMIN'/);
    expect(sql).toMatch(/COMM_SENDING_STATE_EVENT_APPEND_ONLY/);
    expect(sql).toMatch(/revoke update, delete, truncate on public."CommunicationSendingStateEvent" from %I/);
    expect(sql).toMatch(/security invoker set search_path = pg_catalog, pg_temp/);
  });

  it("the history table is in every append-only list", () => {
    for (const file of ["scripts/db-migrate-local.js", "deploy/vps/sql/harden-db-roles.sql", "deploy/vps/sql/check-db-roles.sql", "scripts/db-restricted-login-smoke.ts"]) {
      expect(readFileSync(join(root, file), "utf8"), file).toContain("CommunicationSendingStateEvent");
    }
  });
});
