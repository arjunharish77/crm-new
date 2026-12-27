/**
 * Local-only real-database check of Super Admin › People (src/lib/server/platform-people.ts): somebody is found by
 * part of the name or the email in any workspace, the exact address first; the last sign-in leaves out an admin
 * who entered as that person; the latest invitation counts; deleted people come last.
 * Temporary tenants, removed afterwards.
 * Run: tsx scripts/platform-people-smoke.ts
 */
import { createRequire } from "module";
import { randomUUID } from "crypto";
import assert from "node:assert/strict";
import { getPool } from "../src/lib/db/pool";
import { findPeople } from "../src/lib/server/platform-people";

const d = createRequire(import.meta.url)("./db-utils.js");

async function main() {
  for (const url of [d.directDatabaseUrl(), d.appDatabaseUrl()]) assert.ok(["localhost", "127.0.0.1"].includes(new URL(url).hostname), "Local database required");
  const pool = getPool();
  const q = (sql: string, args: unknown[] = []) => pool.query(sql, args);
  const tenants = [randomUUID(), randomUUID()], tag = randomUUID().slice(0, 8);
  let checks = 0;
  const same = (actual: unknown, expected: unknown, what: string) => { assert.deepEqual(actual, expected, what); checks += 1; };
  try {
    const roles = tenants.map(() => randomUUID()), people = Array.from({ length: 4 }, () => randomUUID());
    for (const [index, id] of tenants.entries()) {
      await q('insert into "Tenant" (id,name,status,"updatedAt") values ($1,$2,$3,now())', [id, `Demo ${index + 1} ${tag}`, index ? "SUSPENDED" : "ACTIVE"]);
      await q('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [roles[index], id, "Counsellor", {}]);
    }
    const add = (index: number, tenant: number, name: string, email: string, more: Record<string, unknown> = {}) => q('insert into "User" (id,"tenantId",email,name,password,status,"roleId","deletedAt","mustChangePassword","updatedAt") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now())', [people[index], tenants[tenant], email, name, "x", more.status ?? "ACTIVE", roles[tenant], more.deletedAt ?? null, more.mustChangePassword ?? false]);
    await add(0, 0, `Zoya ${tag}`, `${tag}@example.com`, { mustChangePassword: true });
    await add(1, 1, `Aman ${tag}`, `aman.${tag}@example.com`);
    await add(2, 0, `Aadi ${tag}`, `gone.${tag}@example.com`, { status: "INACTIVE", deletedAt: new Date().toISOString() });
    await add(3, 0, `Off ${tag}`, `off.${tag}@example.com`, { status: "INACTIVE" });
    const session = (user: string, at: string, impersonation: boolean) => q('insert into "UserSession" (id,"tenantId","userId","isImpersonation","createdAt","lastActiveAt","expiresAt") values ($1,$2,$3,$4,$5,$5,now())', [randomUUID(), tenants[0], user, impersonation, at]);
    await session(people[0]!, "2026-12-01T10:00:00Z", false);
    await session(people[0]!, "2026-12-20T10:00:00Z", true);
    const invite = (user: string, tenant: number, created: string, reason: string | null) => q(`insert into "PasswordResetToken" (id,"tenantId","userId","tokenHash","expiresAt",purpose,"createdAt","invalidatedReason","usedAt") values ($1,$2,$3,$4,now() + interval '1 day','INVITE',$5,$6,$7)`, [randomUUID(), tenants[tenant], user, randomUUID(), created, reason, reason ? created : null]);
    await invite(people[1]!, 1, "2026-12-01T10:00:00Z", "SUPERSEDED");
    await invite(people[1]!, 1, "2026-12-02T10:00:00Z", null);

    const all = await findPeople(tag);
    same(all.people.map((person) => person.id), [people[1], people[3], people[0], people[2]], "by part of the name, in every workspace, deleted last");
    same((await findPeople(`${tag}@EXAMPLE.com`)).people[0]!.id, people[0], "the exact address first");
    const [aman, , zoya, gone] = all.people;
    same([aman!.workspace, aman!.invitation, aman!.lastSignInAt], [{ id: tenants[1], name: `Demo 2 ${tag}`, suspended: true }, "PENDING", null], "the workspace and the latest invitation");
    same([zoya!.lastSignInAt, zoya!.mustChangePassword, zoya!.role, zoya!.active], ["2026-12-01T10:00:00.000Z", true, "Counsellor", true], "the last sign-in is the person's own");
    same([gone!.deleted, gone!.active], [true, false], "a deleted person");
    same((await findPeople(`nobody-${tag}`)).people, [], "nobody");
    console.log(JSON.stringify({ status: "passed", checks }));
  } finally {
    const tables = (await q(`select table_name from information_schema.columns where table_schema='public' and column_name='tenantId'`)).rows.map((row) => row.table_name as string);
    for (let pass = 0; pass < 6; pass += 1) for (const table of tables) await q(`delete from "${table.replaceAll('"', '""')}" where "tenantId"=any($1::text[])`, [tenants]).catch(() => undefined);
    await q('delete from "Tenant" where id=any($1::text[])', [tenants]);
    await pool.end();
  }
}
// Imported server modules can keep background handles open; exit explicitly.
main().catch((error) => { console.error(error); process.exitCode = 1; }).finally(() => process.exit(process.exitCode ?? 0));
