import { readFileSync, readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

// Review P2-P3 M-5 (and G-W2): the append-only table list lives in five places. This test fails when any
// of them diverges from scripts/db-migrate-local.js APPEND_ONLY_TABLES, or when a migration (or the base
// schema) installs an unconditional "no update / no delete" trigger on a public table that the list lacks.

const ROOT = join(__dirname, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
const require = createRequire(import.meta.url);
const { APPEND_ONLY_TABLES } = require(join(ROOT, "scripts/db-migrate-local.js")) as { APPEND_ONLY_TABLES: string[] };

/**
 * Guards that look like append-only triggers but deliberately allow some changes (so the app login keeps
 * UPDATE/DELETE): each with the reason.
 */
const NOT_APPEND_ONLY: Record<string, string> = {
  CommunicationSuppressionEntry: "lift-only: a suppression is revoked by a recorded UPDATE (0181 comm_suppression_entry_guard)",
  CommunicationPriceVersion: "an unused price version may be deleted (0182 comm_credit_price_guard)",
  CommunicationSentSnapshot: "forward-only state; retention deletes a row once its object is gone (0185 comm_sent_snapshot_guard)",
};

/** Public tables with a BEFORE UPDATE OR DELETE row trigger, from every migration and the base schema. */
function tablesWithNoChangeTriggers(): Set<string> {
  const found = new Set<string>();
  const sources = [
    ...readdirSync(join(ROOT, "migrations")).filter(file => file.endsWith(".sql")).map(file => read(join("migrations", file))),
    read("db-bootstrap/base-schema.sql"),
  ];
  for (const sql of sources) {
    // create trigger x before update or delete on [public.]"Table"   (also BEFORE DELETE OR UPDATE ON)
    for (const match of sql.matchAll(/create\s+trigger\s+\S+\s+before\s+(?:update\s+or\s+delete|delete\s+or\s+update)\s+on\s+(?:public\.)?"([A-Za-z0-9_]+)"/gi)) found.add(match[1]);
    // foreach t in array array['A', 'B'] loop ... before update or delete on public.%I ... end loop
    for (const match of sql.matchAll(/foreach\s+t\s+in\s+array\s+array\[([^\]]+)\]\s+loop([\s\S]*?)end\s+loop/gi)) {
      if (!/before\s+update\s+or\s+delete\s+on\s+public\.%I/i.test(match[2])) continue;
      for (const name of match[1].matchAll(/'([A-Za-z0-9_]+)'/g)) found.add(name[1]);
    }
  }
  for (const name of Object.keys(NOT_APPEND_ONLY)) found.delete(name);
  return found;
}

const quoted = (text: string, pattern: RegExp) => {
  const match = pattern.exec(text);
  if (!match) throw new Error(`list not found: ${pattern}`);
  return [...match[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)].map(m => m[1]);
};

describe("append-only table lists (review M-5)", () => {
  it("APPEND_ONLY_TABLES equals the tables the migrations make append-only", () => {
    expect([...APPEND_ONLY_TABLES].sort()).toEqual([...tablesWithNoChangeTriggers()].sort());
    expect(APPEND_ONLY_TABLES).toContain("CommunicationDomainCheck");
    expect(new Set(APPEND_ONLY_TABLES).size).toBe(APPEND_ONLY_TABLES.length);
  });

  it("deploy/vps/sql/harden-db-roles.sql revokes changes on exactly that list", () => {
    const list = quoted(read("deploy/vps/sql/harden-db-roles.sql"), /-- step with APPEND_ONLY_TABLES[^\n]*\n\s*foreach t in array array\[([^\]]+)\]/);
    expect(list.sort()).toEqual([...APPEND_ONLY_TABLES].sort());
  });

  it("deploy/vps/sql/check-db-roles.sql checks exactly that list", () => {
    const list = quoted(read("deploy/vps/sql/check-db-roles.sql"), /append_only\(name\) as \(values ([^\n]+?)\),\n/);
    expect(list.sort()).toEqual([...APPEND_ONLY_TABLES].sort());
  });

  it("scripts/db-restricted-login-smoke.ts expects exactly that list", () => {
    const list = quoted(read("scripts/db-restricted-login-smoke.ts"), /const appendOnly = new Set\(\[([^\]]+)\]\)/);
    expect(list.sort()).toEqual([...APPEND_ONLY_TABLES].sort());
  });

  it("scripts/db-setup-tenant-role-local.js is driven from APPEND_ONLY_TABLES (G-W2)", () => {
    const source = read("scripts/db-setup-tenant-role-local.js");
    expect(source).toMatch(/const \{ APPEND_ONLY_TABLES \} = require\("\.\/db-migrate-local"\)/);
    expect(source).toMatch(/for \(const table of APPEND_ONLY_TABLES\)/);
    expect(source).not.toMatch(/for \(const table of \[/);
  });
});
