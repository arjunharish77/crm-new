import { readFileSync } from "fs";
import { join } from "path";
import { describe, expect, it } from "vitest";

// Communications P1 WP-4/WP-2: static review of migrations 0171/0172 and the comm_service ops SQL
// (P1-1.4 step 1, P1-2.2 step 1). The behaviour is proven on real PostgreSQL 16 by the harness
// (scripts/lib/comm-service-db-probe.ts, scripts/lib/comm-p1-schema-check.ts) and by
// scripts/comm-p1-migration-roles-smoke.ts (non-superuser owner, both orders).
const ROOT = join(__dirname, "..");
const read = (path: string) => readFileSync(join(ROOT, path), "utf8");
// SQL without `--` comments (the comments name roles and logins on purpose), and `bare` also without
// string literals (notice texts and check labels mention logins and privileges). A small scanner, so a
// `--` inside a literal or an apostrophe inside a comment can't desynchronise it.
function scan(sql: string, dropLiterals: boolean) {
  let out = "";
  for (let i = 0; i < sql.length; i++) {
    if (sql[i] === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      out += "\n";
    } else if (sql[i] === "'") {
      let j = i + 1;
      while (j < sql.length && !(sql[j] === "'" && sql[j + 1] !== "'")) j += sql[j] === "'" ? 2 : 1;
      out += dropLiterals ? "''" : sql.slice(i, j + 1);
      i = j;
    } else out += sql[i];
  }
  return out;
}
const code = (sql: string) => scan(sql, false);
const bare = (sql: string) => scan(sql, true);
const lifecycle = read("migrations/0171_communication_lifecycle_platform_intents.sql");
const comm = read("migrations/0172_comm_service_schema.sql");
const ops = read("deploy/vps/sql/comm-service-role.sql");
const check = read("deploy/vps/sql/comm-service-role-check.sql");
const wrapper = read("deploy/vps/scripts/comm-service-role.sh");
const PLATFORM_TABLES = ["PlatformMessageIntent", "PlatformEmailSuppression", "PlatformCommunicationSettings", "CommunicationEventProjection", "CommServiceNonce"];
const COMM_TABLES = ["attempt", "attempt_result", "provider_event_inbox", "service_heartbeat"];

describe("migrations 0171/0172 house rules", () => {
  it("set lock and statement timeouts first", () => {
    for (const sql of [lifecycle, comm]) {
      expect(code(sql).trimStart()).toMatch(/^set local lock_timeout = '5s';\s*set local statement_timeout = '60s';/);
    }
  });
  it("never create or alter a role, set a password or a login (owner decision: the role lives in ops SQL)", () => {
    for (const sql of [code(lifecycle), code(comm)]) {
      expect(sql).not.toMatch(/\bcreate\s+role\b/i);
      expect(sql).not.toMatch(/\balter\s+role\b/i);
      expect(sql).not.toMatch(/\bpassword\b/i);
      expect(sql).not.toMatch(/\blogin\b/i);
      expect(sql).not.toMatch(/security\s+definer/i);
    }
  });
  it("0171 is additive: no drop of a table or column, no grant", () => {
    const sql = code(lifecycle);
    expect(sql).not.toMatch(/\bdrop\s+(table|column|index|schema)\b/i);
    expect(sql).not.toMatch(/alter\s+table[^;]*\bdrop\s+column/i);
    expect(sql).not.toMatch(/\bgrant\b/i);
    // The only constraint it drops is the status CHECK it immediately re-adds with more values.
    expect(sql.match(/drop constraint/gi)).toHaveLength(1);
    expect(sql).toMatch(/alter table public\."CommunicationOutbox" drop constraint %I', c\.conname\);\s*execute format\('alter table public\."CommunicationOutbox" add constraint %I check/);
  });
  it("every new outbox column is nullable or has a constant default (the previous image keeps inserting)", () => {
    const block = code(lifecycle).match(/alter table public\."CommunicationOutbox"\s+(add column[\s\S]*?);/)![1];
    for (const column of block.split(/,\s*\n/)) {
      if (/not null/i.test(column)) expect(column).toMatch(/default ('LEGACY'|0)/);
    }
    expect(block).toMatch(/dispatcher text not null default 'LEGACY'/);
  });
  it("0172 grants only on schema comm objects and CONNECT, only inside the two grant functions", () => {
    const sql = code(comm);
    const grants = [...sql.matchAll(/\bgrant\b[^;']*/gi)].map((m) => m[0]);
    expect(grants.length).toBeGreaterThan(0);
    for (const grant of grants) expect(grant).toMatch(/^grant (connect on database|usage on schema comm|select(, insert)? on (comm\.|all tables in schema comm)|update \("seenAt", "queueAgesMs", version\) on comm\.service_heartbeat)/i);
    expect(sql).not.toMatch(/on schema public/i);
    expect(sql).not.toMatch(/grant[^;]*on\s+(table\s+)?public\./i);
  });
  it("the grant functions are invoker, fixed search_path, EXECUTE revoked from PUBLIC, and refuse unsafe roles", () => {
    for (const fn of ["comm_admin_grant_service_role", "comm_admin_grant_crm_reader"]) {
      expect(comm).toMatch(new RegExp(`create or replace function public\\.${fn}\\(\\w+ text\\) returns void\\s+language plpgsql security invoker set search_path = pg_catalog, pg_temp`));
      expect(comm).toContain(`revoke all on function public.${fn}(text) from public;`);
    }
    expect(comm).toMatch(/r\.rolsuper or r\.rolcreatedb or r\.rolcreaterole or r\.rolbypassrls or r\.rolreplication or r\.rolinherit/);
    expect(comm).toMatch(/pg_auth_members where member = r\.oid or roleid = r\.oid/);
    // The migration's own call skips (warning) a refused role but lets lock errors fail the migration.
    expect(comm).toMatch(/exception when raise_exception then\s+raise warning 'comm_service grants skipped/);
  });
});

describe("schema comm (0172)", () => {
  const sql = code(comm);
  it("creates exactly the four intake tables, all with row security enabled and FORCED", () => {
    expect([...sql.matchAll(/create table if not exists comm\.(\w+)/g)].map((m) => m[1])).toEqual(COMM_TABLES);
    expect(sql).toMatch(/foreach t in array array\['attempt', 'attempt_result', 'provider_event_inbox', 'service_heartbeat'\] loop\s+execute format\('alter table comm\.%I enable row level security', t\);\s+execute format\('alter table comm\.%I force row level security', t\);/);
  });
  it("has SELECT and INSERT policies only, plus UPDATE on heartbeats; never UPDATE/DELETE/ALL on intake", () => {
    const policies = [...sql.matchAll(/create policy (\w+) on comm\.(%I|\w+) for (\w+)/g)].map((m) => `${m[1]}:${m[2]}:${m[3]}`);
    expect(policies.sort()).toEqual(["comm_append:%I:insert", "comm_heartbeat_update:service_heartbeat:update", "comm_read:%I:select"]);
    expect(sql).not.toMatch(/for (delete|all)\b/i);
  });
  it("append-only triggers on attempts, results and events are ENABLE ALWAYS, with insert stamps", () => {
    expect(sql).toMatch(/foreach t in array array\['attempt', 'attempt_result', 'provider_event_inbox'\] loop/);
    for (const trigger of ["comm_stamp", "comm_no_change", "comm_no_truncate"]) expect(sql).toContain(`'alter table comm.%I enable always trigger ${trigger}'`);
    expect(sql).toContain("alter table comm.service_heartbeat enable always trigger comm_stamp;");
    for (const fn of ["stamp_recorded", "stamp_heartbeat", "append_only"]) expect(sql).toContain(`revoke all on function comm.${fn}() from public;`);
  });
  it("attempts reference the public intent tables (the tenant one by composite key); events dedupe twice", () => {
    expect(sql).toMatch(/"platformIntentId" text references public\."PlatformMessageIntent"\(id\)/);
    expect(sql).toMatch(/foreign key \("tenantId", "outboxId"\) references public\."CommunicationOutbox"\("tenantId", id\)/);
    expect(lifecycle).toMatch(/create unique index if not exists "CommunicationOutbox_tenant_id_key"\s+on public\."CommunicationOutbox" \("tenantId", id\)/);
    expect(sql).toMatch(/constraint provider_event_transport_key unique \(source, "transportKey"\)/);
    expect(sql).toMatch(/constraint provider_event_fingerprint_key unique \(source, "eventFingerprint"\)/);
    expect(sql).toMatch(/"attemptId" text not null unique references comm\.attempt\(id\)/);
  });
  it("never stores a plaintext recipient in the inbox", () => {
    const inbox = sql.match(/create table if not exists comm\.provider_event_inbox \(([\s\S]*?)\n\);/)![1];
    expect(inbox).toMatch(/"recipientHash" text not null check \("recipientHash" ~ '\^\[a-f0-9\]\{64\}\$'\)/);
    expect(inbox).not.toMatch(/\brecipient text\b/);
  });
});

describe("platform tables (0171, nonce in 0172)", () => {
  it("row security on, no policy, no grant to anyone", () => {
    for (const table of PLATFORM_TABLES) {
      const source = table === "CommServiceNonce" ? comm : lifecycle;
      expect(source).toContain(`alter table public."${table}" enable row level security;`);
      expect(code(source)).not.toMatch(new RegExp(`create policy[^;]*on public\\."${table}"`));
    }
  });
  it("platform intents: sealed payload only while sendable, never plaintext; subjectTenantId is attribution only", () => {
    expect(lifecycle).toMatch(/"sealedPayload" text check \("sealedPayload" is null or \("sealedPayload" ~ '\^v\[12\]:'/);
    expect(lifecycle).toMatch(/"sealedPayload" is null or \(route = 'SES' and status in \('QUEUED', 'SENDING', 'UNKNOWN_ACCEPTANCE'\)\)/);
    expect(lifecycle).toMatch(/"subjectTenantId" text check/);
    expect(lifecycle).not.toMatch(/"subjectTenantId" text not null/);
    expect(code(lifecycle)).not.toMatch(/policy[\s\S]*subjectTenantId/);
    expect(lifecycle).toMatch(/"idempotencyKey" text not null unique/);
  });
  it("the settings table is a singleton defaulting to SMTP", () => {
    expect(lifecycle).toMatch(/id text primary key default 'singleton' check \(id = 'singleton'\)/);
    expect(lifecycle).toMatch(/"systemEmailRoute" text not null default 'SMTP'/);
    expect(lifecycle).toContain(`insert into public."PlatformCommunicationSettings" (id) values ('singleton') on conflict (id) do nothing;`);
  });
});

describe("ops SQL (deploy/vps/sql/comm-service-role.sql)", () => {
  const sql = code(ops);
  it("creates the role with the G2 attributes and never sets LOGIN, a password or a connection limit", () => {
    expect(sql).toContain("create role %I nologin nosuperuser nocreatedb nocreaterole nobypassrls noinherit noreplication");
    expect(sql).toContain("alter role %I nosuperuser nocreatedb nocreaterole nobypassrls noinherit noreplication");
    expect(bare(ops).replace(/nologin/gi, "")).not.toMatch(/\blogin\b/i);
    expect(sql).not.toMatch(/\bpassword\b/i);
    expect(sql).not.toMatch(/connection limit/i);
    expect(sql).not.toMatch(/\bdrop\b/i);
  });
  it("runs in one transaction, refuses non-superusers and the CRM logins, removes memberships", () => {
    expect(sql).toMatch(/^begin;$/m);
    expect(sql).toMatch(/^commit;$/m);
    expect(sql).toMatch(/run this as a superuser/);
    expect(sql).toMatch(/svc in \(current_user::text, session_user::text, app, 'crm_app', 'crm_owner', 'crm_admin', 'crm_bootstrap', 'postgres', 'public'\)/);
    expect(sql).toMatch(/revoke %I from %I cascade/);
  });
  it("uses the migrations' grant functions (one source of the grant list)", () => {
    expect(sql).toContain("perform public.comm_admin_grant_service_role(svc);");
    expect(sql).toContain("perform public.comm_admin_grant_crm_reader(app);");
    // Review I-3: the functions live in schema public, which the (non-superuser) migration owner owns
    // and could redefine, so they run AS that owner, never with the script's superuser rights.
    const step4 = sql.slice(sql.indexOf("owner_name text :="));
    expect(step4.indexOf("execute format('set local role %I', owner_name);")).toBeGreaterThan(-1);
    expect(step4.indexOf("execute format('set local role %I', owner_name);")).toBeLessThan(step4.indexOf("perform public.comm_admin_grant_service_role(svc);"));
    expect(step4).toContain("reset role;");
    expect(sql).not.toMatch(/\bgrant\s+(select|insert|update|usage|connect)\b/i);
  });
  it("realigns schema comm to the migration owner (the owner of SchemaMigration)", () => {
    expect(sql).toMatch(/relowner from pg_class where oid = 'public\."SchemaMigration"'::regclass/);
    expect(sql).toContain("alter schema comm owner to %I");
  });
  it("the check SQL is read-only and ends with READY / NOT READY", () => {
    const body = bare(check);
    expect(body).not.toMatch(/\b(insert|update|delete|alter|create|drop|grant|revoke|truncate)\s+(into|table|role|schema|on|from|function|policy)\b/i);
    expect(code(check)).toMatch(/then 'READY' else 'NOT READY'/);
  });
});

describe("wrapper (deploy/vps/scripts/comm-service-role.sh)", () => {
  it("uses \\password for the secret and never reads or prints a password", () => {
    expect(wrapper).toContain(`-c "\\\\password $SERVICE_ROLE"`);
    expect(wrapper).not.toMatch(/url_field[^\n]*password/);
    expect(wrapper).not.toMatch(/PASSWORD=/);
    expect(wrapper).toMatch(/^set -uo pipefail$/m);
  });
});
