import { createRequire } from "node:module";
import { mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { describe, expect, it, vi } from "vitest";

// Phase B B2-3 (OPS-5, BE-21): the migration runner's lock timeout, retry and grant model.
const require = createRequire(import.meta.url);
const runner = require("../scripts/db-migrate-local.js") as {
  applyMigration: (client: { query: (sql: string, args?: unknown[]) => Promise<unknown> }, file: string, options?: Record<string, unknown>) => Promise<void>;
  grantAppRolePrivileges: (client: { query: (sql: string, args?: unknown[]) => Promise<unknown> }, upgradeOnly?: boolean) => Promise<void>;
  assertMigrationLoginCanMigrate: (client: { query: (sql: string) => Promise<unknown> }) => Promise<void>;
  APPEND_ONLY_TABLES: string[];
};

function tempMigration(sql = "select 1;") {
  const file = join(mkdtempSync(join(tmpdir(), "mig-")), "9999_probe.sql");
  writeFileSync(file, sql);
  return file;
}
const lockError = () => Object.assign(new Error("canceling statement due to lock timeout"), { code: "55P03" });
const sqlsOf = (query: ReturnType<typeof vi.fn>) => query.mock.calls.map(([sql]) => String(sql));

describe("migration runner: lock timeout and retry (OPS-5, BE-21)", () => {
  it("sets a local lock_timeout right after begin, before the file runs", async () => {
    const query = vi.fn(async (sql: string) => (sql.startsWith('select "checksum"') ? { rowCount: 0, rows: [] } : { rows: [] }));
    await runner.applyMigration({ query }, tempMigration(), { sleep: async () => {} });
    const sqls = sqlsOf(query);
    expect(sqls.indexOf("set local lock_timeout = '5000ms'")).toBe(sqls.indexOf("begin") + 1);
    expect(sqls.indexOf("select 1;")).toBe(sqls.indexOf("begin") + 2);
    expect(sqls.filter((sql) => sql === "commit")).toHaveLength(1);
  });

  it("retries on lock_not_available with 2/4/8 s back-off, then gives up and records FAILED once", async () => {
    let attempts = 0;
    const query = vi.fn(async (sql: string, _args?: unknown[]) => {
      if (sql.startsWith('select "checksum"')) return { rowCount: 0, rows: [] };
      if (sql === "select 1;") { attempts += 1; throw lockError(); }
      return { rows: [] };
    });
    const waits: number[] = [];
    await expect(runner.applyMigration({ query }, tempMigration(), { sleep: async (ms: number) => { waits.push(ms); } })).rejects.toMatchObject({ code: "55P03" });
    expect(attempts).toBe(4); // first try + 3 retries
    expect(waits).toEqual([2000, 4000, 8000]);
    const sqls = sqlsOf(query);
    expect(sqls.filter((sql) => sql === "rollback")).toHaveLength(4);
    const failedRows = query.mock.calls.filter(([sql, args]) => String(sql).includes('"error"') && Array.isArray(args) && args[2] === "FAILED");
    expect(failedRows).toHaveLength(1);
  });

  it("succeeds when the lock frees up during the retries, without a FAILED row", async () => {
    let attempts = 0;
    const query = vi.fn(async (sql: string, _args?: unknown[]) => {
      if (sql.startsWith('select "checksum"')) return { rowCount: 0, rows: [] };
      if (sql === "select 1;" && (attempts += 1) < 3) throw lockError();
      return { rows: [] };
    });
    await runner.applyMigration({ query }, tempMigration(), { sleep: async () => {} });
    expect(attempts).toBe(3);
    expect(query.mock.calls.some(([, args]) => Array.isArray(args) && args[2] === "FAILED")).toBe(false);
    expect(query.mock.calls.some(([, args]) => Array.isArray(args) && args[2] === "APPLIED")).toBe(true);
  });

  it("does not retry other errors", async () => {
    let attempts = 0;
    const query = vi.fn(async (sql: string) => {
      if (sql.startsWith('select "checksum"')) return { rowCount: 0, rows: [] };
      if (sql === "select 1;") { attempts += 1; throw Object.assign(new Error("syntax"), { code: "42601" }); }
      return { rows: [] };
    });
    const sleep = vi.fn(async () => {});
    await expect(runner.applyMigration({ query }, tempMigration(), { sleep })).rejects.toThrow("syntax");
    expect(attempts).toBe(1);
    expect(sleep).not.toHaveBeenCalled();
  });

  it("honours a custom lock timeout and refuses a nonsense one", async () => {
    const query = vi.fn(async (sql: string) => (sql.startsWith('select "checksum"') ? { rowCount: 0, rows: [] } : { rows: [] }));
    await runner.applyMigration({ query }, tempMigration(), { lockTimeoutMs: 250 });
    expect(sqlsOf(query)).toContain("set local lock_timeout = '250ms'");
    await expect(runner.applyMigration({ query }, tempMigration(), { lockTimeoutMs: "5s; drop table x" })).rejects.toThrow("Invalid lockTimeoutMs");
  });

  it("skips an applied file with a matching checksum without opening a transaction", async () => {
    const file = tempMigration("select 2;");
    const { createHash } = await import("node:crypto");
    const hash = createHash("sha256").update("select 2;").digest("hex");
    const query = vi.fn(async () => ({ rowCount: 1, rows: [{ checksum: hash, status: "APPLIED" }] }));
    await runner.applyMigration({ query }, file);
    expect(sqlsOf(query)).not.toContain("begin");
  });
});

describe("migration runner: grant model (B2-3, B2-5)", () => {
  const grantClient = (present: { auth?: boolean; tables?: string[]; login?: string } = {}) =>
    vi.fn(async (sql: string, args?: unknown[]) => {
      if (sql === "select current_user as login") return { rows: [{ login: present.login ?? "crm_owner" }] };
      if (sql.includes("to_regnamespace('auth')")) return { rows: [{ present: Boolean(present.auth) }] };
      if (sql.includes("to_regclass($1)")) return { rows: [{ present: (present.tables ?? []).some((table) => String(args?.[0]).includes(`"${table}"`)) }] };
      return { rows: [] };
    });

  it("grants only USAGE on schema public to the app role in upgrade mode, and never changes the owner or role", async () => {
    const query = grantClient();
    await runner.grantAppRolePrivileges({ query }, true);
    const sqls = sqlsOf(query);
    expect(sqls.some((sql) => /grant all on schema/i.test(sql))).toBe(false);
    expect(sqls.some((sql) => /grant usage on schema public to /i.test(sql))).toBe(true);
    expect(sqls.some((sql) => /alter schema .* owner|alter role|bypassrls/i.test(sql))).toBe(false);
    expect(sqls.some((sql) => /grant select, insert, update, delete on all tables in schema public/i.test(sql))).toBe(true);
  });

  it("keeps the schema owner change and BYPASSRLS on the bootstrap path only", async () => {
    const query = grantClient();
    await runner.grantAppRolePrivileges({ query }, false);
    const sqls = sqlsOf(query);
    expect(sqls.some((sql) => /alter schema public owner to /i.test(sql))).toBe(true);
    expect(sqls.some((sql) => /with bypassrls/i.test(sql))).toBe(true);
    expect(sqls.some((sql) => /grant all on schema/i.test(sql))).toBe(false);
  });

  it("grants USAGE on schema auth when it exists", async () => {
    const query = grantClient({ auth: true });
    await runner.grantAppRolePrivileges({ query }, true);
    expect(sqlsOf(query).some((sql) => /grant usage on schema auth to /i.test(sql))).toBe(true);
  });

  it("takes UPDATE/DELETE/TRUNCATE back on every append-only table that exists, after the blanket grant", async () => {
    expect(runner.APPEND_ONLY_TABLES).toEqual(expect.arrayContaining(["PlatformAuditLog", "SecretAccess"]));
    const query = grantClient({ tables: ["PlatformAuditLog", "SecretAccess"] });
    await runner.grantAppRolePrivileges({ query }, true);
    const sqls = sqlsOf(query);
    const blanket = sqls.findIndex((sql) => /on all tables in schema public/i.test(sql));
    for (const table of ["PlatformAuditLog", "SecretAccess"]) {
      const revoke = sqls.findIndex((sql) => sql.startsWith(`revoke update, delete, truncate on public."${table}" from `));
      expect(revoke).toBeGreaterThan(blanket);
    }
  });

  it("makes the migration ledger read-only for the app login when migrations run as another login", async () => {
    const query = grantClient();
    await runner.grantAppRolePrivileges({ query }, true);
    expect(sqlsOf(query).some((sql) => /^revoke insert, update, delete on public\."SchemaMigration" from /.test(sql))).toBe(true);
  });

  it("keeps the ledger writable when the app login is the migration login (local development)", async () => {
    const appRole = new URL(process.env.DATABASE_URL || "postgresql://crm_app:crm_app@localhost:5432/crm_dev").username || "crm_app";
    const query = grantClient({ login: appRole });
    await runner.grantAppRolePrivileges({ query }, true);
    expect(sqlsOf(query).some((sql) => sql.includes('"SchemaMigration"'))).toBe(false);
  });

  it("skips the SecretAccess revoke while that table doesn't exist", async () => {
    const query = grantClient({ tables: ["PlatformAuditLog"] });
    await runner.grantAppRolePrivileges({ query }, true);
    const sqls = sqlsOf(query);
    expect(sqls.some((sql) => sql.includes('"PlatformAuditLog" from'))).toBe(true);
    expect(sqls.some((sql) => sql.includes('"SecretAccess" from'))).toBe(false);
  });
});

describe("migration runner: separate migration credentials (B2-3)", () => {
  it("refuses a migration login without CREATE on schema public and names .env.db-admin", async () => {
    const query = vi.fn(async () => ({ rows: [{ login: "crm_app", is_super: false, can_create: false, foreign_tables: 276 }] }));
    await expect(runner.assertMigrationLoginCanMigrate({ query })).rejects.toThrow(/crm_app[\s\S]*\.env\.db-admin/);
  });

  it("accepts the schema owner", async () => {
    const query = vi.fn(async () => ({ rows: [{ login: "crm_owner", is_super: false, can_create: true, foreign_tables: 0 }] }));
    await expect(runner.assertMigrationLoginCanMigrate({ query })).resolves.toBeUndefined();
  });

  it("refuses when public tables belong to another role (a --no-owner restore) and points at the repair", async () => {
    const query = vi.fn(async () => ({ rows: [{ login: "crm_owner", is_super: false, can_create: true, foreign_tables: 276 }] }));
    await expect(runner.assertMigrationLoginCanMigrate({ query })).rejects.toThrow(/276 table\(s\)[\s\S]*harden-db-roles\.sh/);
  });

  it("lets a superuser migration login through (production before the release)", async () => {
    const query = vi.fn(async () => ({ rows: [{ login: "crm_app", is_super: true, can_create: true, foreign_tables: 0 }] }));
    await expect(runner.assertMigrationLoginCanMigrate({ query })).resolves.toBeUndefined();
  });
});
