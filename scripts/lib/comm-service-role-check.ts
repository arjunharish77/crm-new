// Generated fixture only. Group 2 (owner-approved design, G2_SERVICE_PRINCIPAL_DESIGN.md §3/§4.1/§7):
// a comm_service-shaped database role with no grants outside a fixture-only "comm" schema, tested by
// connecting AS that role. No migration file: the real comm schema arrives with P1.
// PostgreSQL's PUBLIC defaults (USAGE on schema public, TEMP on the database, EXECUTE on functions)
// cannot be removed for one role alone; they are measured and reported, and every CRM table,
// sequence, legacy helper, role switch and DDL path must still be denied.
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "pg";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject };

export async function checkCommServiceRole({ target, runtimeRole, a }: Input) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  const database = (await target.query("select current_database() db")).rows[0].db as string;
  assert.match(database, /^comm_p0_check_[a-f0-9]+$/);
  const suffix = randomBytes(6).toString("hex");
  const role = `comm_p0_svc_${suffix}`;
  const password = randomBytes(24).toString("hex");
  const outboxId = randomUUID();
  const issues: string[] = [];
  const observedPublicDefaults: string[] = [];
  let service: Client | undefined;
  let createdRole = false;
  let createdSchema = false;

  try {
    // Design §3: login only, no superuser/createdb/createrole/bypassrls/replication, no inheritance, no memberships.
    await target.query(`create role "${role}" login nosuperuser nocreatedb nocreaterole nobypassrls noreplication noinherit connection limit 5 password '${password}'`);
    createdRole = true;
    // Design §4.1: fixture-only comm schema owned by the admin (the migration identity), FORCE RLS.
    await target.query(`create schema comm;
      create table comm.attempt (id text primary key, "tenantId" text not null, "claimId" text not null, generation integer not null,
        "outboxId" text not null references public."CommunicationOutbox"(id), outcome text not null, "createdAt" timestamptz not null default now());
      create table comm.provider_event_inbox (id text primary key, "tenantId" text, "dedupeKey" text not null unique, payload jsonb not null default '{}', "receivedAt" timestamptz not null default now());
      create table comm.service_heartbeat (worker text primary key, "seenAt" timestamptz not null default now());
      alter table comm.attempt enable row level security; alter table comm.attempt force row level security;
      alter table comm.provider_event_inbox enable row level security; alter table comm.provider_event_inbox force row level security;
      alter table comm.service_heartbeat enable row level security; alter table comm.service_heartbeat force row level security;
      create policy comm_service_rows on comm.attempt to "${role}" using (true) with check (true);
      create policy comm_service_rows on comm.provider_event_inbox to "${role}" using (true) with check (true);
      create policy comm_service_rows on comm.service_heartbeat to "${role}" using (true) with check (true);
      grant usage on schema comm to "${role}";
      grant select, insert on comm.attempt, comm.provider_event_inbox to "${role}";
      grant select, insert, update on comm.service_heartbeat to "${role}";`);
    createdSchema = true;
    await target.query(`insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,status) values ($1,$2,'EMAIL','g2@a.invalid','Generated G2','QUEUED')`, [outboxId, a.tenantId]);

    service = new Client({ host: target.host, port: target.port, database, user: role, password });
    await service.connect();
    const as = async (sql: string, args: unknown[] = []) => {
      try { await service!.query("begin"); await service!.query(sql, args); await service!.query("commit"); return null; } catch (error) {
        await service!.query("rollback").catch(() => undefined);
        return (error as { code?: string }).code ?? "ERROR";
      }
    };
    const denied = async (label: string, sql: string, args: unknown[] = []) => {
      const code = await as(sql, args);
      if (code !== "42501") issues.push(`${label}: expected permission denied, got ${code ?? "success"}.`);
    };
    const allowed = async (label: string, sql: string, args: unknown[] = []) => {
      const code = await as(sql, args);
      if (code) issues.push(`${label}: expected success, got ${code}.`);
    };

    // Design §7 denied: CRM tables (including secrets and platform outboxes), DDL, sequences, legacy helpers, role switching.
    for (const table of ["User", "PasswordResetToken", "ApiKey", "CommunicationOutbox", "SecurityPolicy", "PlatformAdmin", "Tenant", "Lead", "AuditLog", "Notification", "PlatformAuditLog"]) {
      await denied(`select public."${table}"`, `select 1 from public."${table}" limit 1`);
    }
    await denied("insert DomainEventOutbox (A03 forgery)", `insert into public."DomainEventOutbox" (id) values ('x')`);
    await denied("insert PlatformAuditLog (B21 forgery)", `insert into public."PlatformAuditLog" (id,"actorType",channel,action,"targetType") values ('x','SYSTEM','JOB','FORGED_ROW','TENANT')`);
    await denied("update CommunicationOutbox", `update public."CommunicationOutbox" set status='SENT' where id=$1`, [outboxId]);
    await denied("create table in public", "create table public.comm_g2_probe (id int)");
    await denied("create table in comm", "create table comm.comm_g2_probe (id int)");
    await denied("create schema", "create schema comm_g2_probe");
    await denied("alter comm table", "alter table comm.attempt add column extra text");
    await denied("sequence nextval", `select nextval('public."AutomationEventBacklog_seq_seq"')`);
    for (const fn of ["public.get_user_by_email('x@y.z')", "public.fetch_pending_domain_events(1)", "public.ack_domain_event('x')"]) {
      await denied(`execute ${fn.split("(")[0]}`, `select ${fn}`);
    }
    await denied(`set role ${runtimeRole}`, `set role "${runtimeRole}"`);
    await denied("update comm.attempt", "update comm.attempt set outcome='ACCEPTED'");
    await denied("delete comm.provider_event_inbox", "delete from comm.provider_event_inbox");

    // Design §7 allowed: append-only intake under FORCE RLS, heartbeat upsert.
    await allowed("insert comm.attempt (FK checked by the table owner)", `insert into comm.attempt (id,"tenantId","claimId",generation,"outboxId",outcome) values ($1,$2,'claim-g2',1,$3,'ACCEPTED')`, [randomUUID(), a.tenantId, outboxId]);
    const fk = await as(`insert into comm.attempt (id,"tenantId","claimId",generation,"outboxId",outcome) values ($1,$2,'claim-g2',1,'no-such-outbox','ACCEPTED')`, [randomUUID(), a.tenantId]);
    if (fk !== "23503") issues.push(`insert comm.attempt with an unknown outbox: expected foreign-key violation, got ${fk ?? "success"}.`);
    await allowed("insert comm.provider_event_inbox", `insert into comm.provider_event_inbox (id,"tenantId","dedupeKey") values ($1,$2,$3)`, [randomUUID(), a.tenantId, `g2-${suffix}`]);
    const duplicate = await as(`insert into comm.provider_event_inbox (id,"tenantId","dedupeKey") values ($1,$2,$3)`, [randomUUID(), a.tenantId, `g2-${suffix}`]);
    if (duplicate !== "23505") issues.push(`duplicate provider event: expected unique violation, got ${duplicate ?? "success"}.`);
    await allowed("select own comm rows", "select count(*) from comm.attempt");
    await allowed("heartbeat upsert", `insert into comm.service_heartbeat (worker) values ('g2') on conflict (worker) do update set "seenAt"=now()`);

    // PUBLIC defaults: measured, not granted by this design (see design §3 note).
    if (!(await as("create temporary table comm_g2_temp (id int)"))) observedPublicDefaults.push("TEMP on the database (PUBLIC default)");
    if ((await service.query("select has_schema_privilege(current_user, 'public', 'USAGE') u")).rows[0].u) observedPublicDefaults.push("USAGE on schema public (PUBLIC default)");
    const attributes = (await target.query("select rolsuper, rolbypassrls, rolinherit, rolcreaterole, rolcreatedb from pg_roles where rolname=$1", [role])).rows[0];
    if (Object.values(attributes).some(Boolean)) issues.push(`role attributes not minimal: ${JSON.stringify(attributes)}.`);
    const memberships = Number((await target.query("select count(*) n from pg_auth_members m join pg_roles r on r.oid=m.member where r.rolname=$1", [role])).rows[0].n);
    if (memberships) issues.push(`role has ${memberships} memberships.`);
  } finally {
    await service?.end().catch(() => undefined);
    if (createdSchema) await target.query("drop schema comm cascade");
    await target.query('delete from "CommunicationOutbox" where id=$1', [outboxId]);
    if (createdRole) {
      await target.query(`drop owned by "${role}"`).catch(() => undefined);
      await target.query(`drop role "${role}"`);
    }
  }
  assert.deepEqual(issues, [], `Group 2 comm_service role:\n- ${issues.join("\n- ")}`);
  console.log(`PASS: Group 2 comm_service-shaped role (no grants outside a fixture comm schema) is denied every probed CRM table incl. secrets/platform/outboxes, DDL, sequences, legacy helpers and role switching; append-only comm intake, FK, dedupe and heartbeat work under FORCE RLS. PUBLIC defaults still present: ${observedPublicDefaults.join("; ") || "none"}.`);
  return { observedPublicDefaults };
}
