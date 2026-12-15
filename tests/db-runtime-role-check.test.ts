import { randomBytes } from "node:crypto";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { assertRestrictedRuntimeRole, RUNTIME_ROLE_CHECK_SQL } from "@/lib/db/runtime-role";

// WP-3P finding F6 (docs/communications-p3/reports/WP-3P-FIXES-REPORT.md): why the runtime-role safety check is NOT
// cached per pooled connection or per process (B06). PostgreSQL applies role and privilege changes to sessions that
// are already open, so the check must see each change on the next transaction of the SAME connection. The native
// part (skipped unless RUNTIME_ROLE_TEST_ADMIN_URL names a superuser of a DISPOSABLE loopback cluster) makes the
// role unsafe in each of the eight ways on one open connection and shows the very next check refuses it.

describe("WP-3P F6: runtime-role check (unit)", () => {
  const safe = { superuser: false, bypass: false, createRole: false, createDatabase: false, ownsTables: false, ownsSchema: false, privilegedMembership: false, callableDefiner: false };

  it("asks the database on every call: no result is cached on a connection", async () => {
    const client = { query: vi.fn(async () => ({ rows: [safe] })) };
    for (let i = 0; i < 3; i += 1) await assertRestrictedRuntimeRole(client as never);
    expect(client.query).toHaveBeenCalledTimes(3);
    // A plain text query each time (no named prepared statement another statement on the connection could replace).
    for (const call of client.query.mock.calls as unknown as Array<[unknown]>) expect(call[0]).toBe(RUNTIME_ROLE_CHECK_SQL);
  });

  it("a change between two transactions on the same connection is refused at once", async () => {
    let unsafe = false;
    const client = { query: vi.fn(async () => ({ rows: [{ ...safe, privilegedMembership: unsafe }] })) } as never;
    await assertRestrictedRuntimeRole(client);
    unsafe = true;
    await expect(assertRestrictedRuntimeRole(client)).rejects.toThrow("TENANT_RUNTIME_ROLE_UNSAFE");
  });

  it("every catalog and function is schema-qualified (temporary objects cannot shadow them)", () => {
    const relations = [...RUNTIME_ROLE_CHECK_SQL.matchAll(/\b(?:from|join)\s+([a-z_."]+)/gi)].map(m => m[1]);
    for (const name of relations) expect(["m", "pub"].includes(name) || name.startsWith("pg_catalog.")).toBe(true);
    for (const fn of ["pg_has_role", "has_function_privilege"]) {
      expect(RUNTIME_ROLE_CHECK_SQL).not.toMatch(new RegExp(`(?<!pg_catalog\\.)\\b${fn}\\(`));
    }
  });
});

const ADMIN_URL = process.env.RUNTIME_ROLE_TEST_ADMIN_URL ?? "";

describe.skipIf(!ADMIN_URL)("WP-3P F6: runtime-role check sees live changes (native PostgreSQL 16, one open connection)", () => {
  const tag = randomBytes(4).toString("hex");
  const db = `rr_${tag}`;
  const rt = `rr_rt_${tag}`;
  const owner = `rr_owner_${tag}`;
  const group = `rr_group_${tag}`;
  const rtPassword = randomBytes(12).toString("hex");
  let admin: Client;
  let target: Client;
  let runtime: Client;

  const flags = async () => Object.entries((await runtime.query(RUNTIME_ROLE_CHECK_SQL)).rows[0]).filter(([, v]) => v !== false).map(([k]) => k);

  beforeAll(async () => {
    const url = new URL(ADMIN_URL);
    if (!["127.0.0.1", "localhost"].includes(url.hostname)) throw new Error("loopback only");
    admin = new Client({ connectionString: ADMIN_URL });
    await admin.connect();
    if (!(await admin.query("select rolsuper from pg_roles where rolname = current_user")).rows[0]?.rolsuper) throw new Error("superuser of a disposable cluster required");
    await admin.query(`create role "${owner}" nologin nosuperuser nobypassrls`);
    await admin.query(`create role "${group}" nologin nosuperuser nobypassrls`);
    await admin.query(`create role "${rt}" login nosuperuser nobypassrls noinherit password '${rtPassword}'`);
    await admin.query(`create database "${db}" owner "${owner}"`);
    url.pathname = `/${db}`;
    target = new Client({ connectionString: url.toString() });
    await target.connect();
    await target.query(`alter schema public owner to "${owner}"`);
    await target.query(`set role "${owner}"`);
    for (let i = 0; i < 40; i += 1) await target.query(`create table public.t${i} (id int primary key, note text)`);
    await target.query("create function public.plain_helper() returns int language sql as $$ select 1 $$");
    await target.query("reset role");
    await target.query(`grant usage on schema public to "${rt}"`);
    await target.query(`grant select on all tables in schema public to "${rt}"`);
    url.username = rt;
    url.password = rtPassword;
    runtime = new Client({ connectionString: url.toString() });
    await runtime.connect();
  });

  afterAll(async () => {
    await runtime?.end().catch(() => undefined);
    await target?.end().catch(() => undefined);
    if (admin) {
      await admin.query(`drop database if exists "${db}" with (force)`).catch(() => undefined);
      for (const role of [rt, group, owner]) await admin.query(`drop role if exists "${role}"`).catch(() => undefined);
      await admin.end();
    }
  });

  it("every unsafe state is seen by the next check on the already-open connection, and clears when undone", async () => {
    expect(await flags()).toEqual([]);
    await expect(assertRestrictedRuntimeRole(runtime)).resolves.toBeUndefined();

    const states: Array<[string, string, string, string]> = [
      ["superuser", `alter role "${rt}" superuser`, `alter role "${rt}" nosuperuser`, "superuser"],
      ["bypass", `alter role "${rt}" bypassrls`, `alter role "${rt}" nobypassrls`, "bypass"],
      ["createRole", `alter role "${rt}" createrole`, `alter role "${rt}" nocreaterole`, "createRole"],
      ["createDatabase", `alter role "${rt}" createdb`, `alter role "${rt}" nocreatedb`, "createDatabase"],
      ["owner membership", `grant "${owner}" to "${rt}"`, `revoke "${owner}" from "${rt}"`, "ownsTables"],
      ["one table owned", `alter table public.t7 owner to "${rt}"`, `alter table public.t7 owner to "${owner}"`, "ownsTables"],
      ["table owned by a group member of", `grant "${group}" to "${rt}"; alter table public.t3 owner to "${group}"`, `alter table public.t3 owner to "${owner}"; revoke "${group}" from "${rt}"`, "ownsTables"],
      ["privileged group", `alter role "${group}" bypassrls; grant "${group}" to "${rt}"`, `revoke "${group}" from "${rt}"; alter role "${group}" nobypassrls`, "privilegedMembership"],
      ["public definer", `create function public.rr_definer() returns int language sql security definer as $$ select 1 $$`, `drop function public.rr_definer()`, "callableDefiner"],
      ["definer granted to a group", `create function public.rr_definer2() returns int language sql security definer as $$ select 1 $$; revoke all on function public.rr_definer2() from public; grant execute on function public.rr_definer2() to "${group}"; grant "${group}" to "${rt}" with inherit true`, `drop function public.rr_definer2(); revoke "${group}" from "${rt}"`, "callableDefiner"],
      ["existing helper made a definer", `alter function public.plain_helper() security definer`, `alter function public.plain_helper() security invoker`, "callableDefiner"],
    ];
    for (const [label, make, undo, flag] of states) {
      for (const sql of make.split("; ")) await (sql.startsWith("alter role") || sql.startsWith("grant \"") || sql.startsWith("revoke \"") ? admin : target).query(sql);
      expect(await flags(), label).toContain(flag);
      await expect(assertRestrictedRuntimeRole(runtime), label).rejects.toThrow("TENANT_RUNTIME_ROLE_UNSAFE");
      for (const sql of undo.split("; ")) await (sql.startsWith("alter role") || sql.startsWith("grant \"") || sql.startsWith("revoke \"") ? admin : target).query(sql);
      expect(await flags(), `${label} undone`).toEqual([]);
    }
  });

  it("a temporary catalog shadow cannot hide anything", async () => {
    await target.query(`create function public.rr_shadowed() returns int language sql security definer as $$ select 1 $$`);
    try {
      await runtime.query("begin");
      await runtime.query("create temp table pg_proc (oid oid, pronamespace oid, prosecdef boolean) on commit drop");
      await runtime.query("set local search_path = pg_temp, public, pg_catalog");
      await expect(assertRestrictedRuntimeRole(runtime)).rejects.toThrow("TENANT_RUNTIME_ROLE_UNSAFE");
    } finally {
      await runtime.query("rollback");
      await target.query("drop function public.rr_shadowed()");
    }
  });
});
