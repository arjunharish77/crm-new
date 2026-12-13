import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Phase A, A9-2: text checks on the migration (the smoke script checks it against a real database).
const sql = readFileSync("migrations/0149_phone_e164_parts.sql", "utf8");

describe("migration 0149", () => {
  it("adds both parts to Lead and User", () => {
    for (const table of ["Lead", "User"]) {
      expect(sql).toMatch(new RegExp(`alter table "${table}"[^;]*add column if not exists "phoneCountryCode" text[^;]*add column if not exists "phoneNational" text`, "s"));
    }
  });
  it("adds consistency checks without a long full-table lock", () => {
    expect(sql).toMatch(/add constraint "Lead_phone_parts_consistent" check[\s\S]*not valid/);
    expect(sql).toMatch(/validate constraint "Lead_phone_parts_consistent"/);
    expect(sql).toMatch(/validate constraint "User_phone_parts_consistent"/);
  });
  it("versions the normalisation backups", () => {
    expect(sql).toMatch(/add column if not exists version text not null default '0148-phone-v1'/);
    expect(sql).toMatch(/primary key \("tableName", "recordId", "columnName", version\)/);
  });
  it("never rewrites phone values (the data task does that)", () => {
    expect(sql).not.toMatch(/update "(Lead|User)"/);
  });
  it("allows the Users (and audit-log) export module", () => {
    expect(sql).toMatch(/drop constraint if exists "ExportRequest_moduleName_check"/);
    expect(sql).toMatch(/"ExportRequest_moduleName_check" check \("moduleName" in \([^)]*'AUDIT_LOGS'[^)]*'USERS'[^)]*\)\)/);
  });
  it("rejects half-filled parts (is-not-null guards on the second branch)", () => {
    const guard = /"phoneCountryCode" is not null and "phoneNational" is not null and phone is not null and phone = '\+'/g;
    expect(sql.match(guard)?.length).toBe(2);
  });
});
