import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Owner, 24 Dec 2026 ("A"): when a lead gets a new owner, what the old owner had read stays read.
// The behaviour itself is checked on a real database by scripts/whatsapp-smoke.ts; this keeps the
// rule where every way of changing an owner passes through it.
const migration = readFileSync("migrations/0209_whatsapp_foundation.sql", "utf8");
const rule = migration.slice(migration.indexOf("create or replace function public.whatsapp_read_follows_owner()"), migration.indexOf("-- The module switch:"));

describe("unread follows the lead to its new owner", () => {
  it("runs in the database, on every change of a lead's owner", () => {
    expect(rule).toMatch(/create trigger whatsapp_read_follows_owner after update of "ownerId" on public\."Lead"/);
    expect(rule).toMatch(/when \(new\."ownerId" is not null and new\."ownerId" is distinct from old\."ownerId"\)/);
  });

  it("works for the signed-in person's own database role, inside one workspace", () => {
    expect(rule).toContain("security invoker");
    expect(rule).not.toMatch(/security definer/i);
    expect(rule).toContain(`c."tenantId" = new."tenantId" and c."leadId" = new.id`);
  });

  it("takes the old owner's mark, or anyone's when the lead had no working owner", () => {
    expect(rule).toContain(`r."userId" = old."ownerId"`);
    expect(rule).toMatch(/or not exists \(select 1 from public\."User" u where u\.id = old\."ownerId" and u\."deletedAt" is null and coalesce\(u\.status, 'ACTIVE'\) = 'ACTIVE'\)/);
  });

  it("never moves a newer mark back", () => {
    expect(rule).toMatch(/on conflict \("conversationId", "userId"\) do update\s+set "lastReadAt" = greatest\(/);
  });

  it("uses the same idea of a working owner as the chat list", () => {
    const list = readFileSync("src/lib/server/whatsapp/conversations.ts", "utf8");
    expect(list).toContain(`u."deletedAt" is null and coalesce(u.status, 'ACTIVE') = 'ACTIVE'`);
  });
});

describe("the file download job checks storage without a signed-in person", () => {
  it("passes its workspace transaction to the storage check", () => {
    const files = readFileSync("src/lib/server/whatsapp/files.ts", "utf8");
    expect(files).toContain("inWorkspace(row.tenantId, (tx) => assertStorageAvailable(row.tenantId, found.size ?? 0, tx))");
    const limits = readFileSync("src/lib/server/usage-limits.ts", "utf8");
    expect(limits).toMatch(/export async function assertStorageAvailable\(tenantId: string, addBytes: number, within\?: Queryable\)/);
    expect(limits).toContain("inUsageTransaction(tenantId, within,");
  });
});
