import { createHash } from "crypto";
import { readFileSync } from "fs";
import { describe, expect, it } from "vitest";
import { ATTEMPT_FENCE_CATALOG_SQL, ATTEMPT_FENCE_MESSAGE_PREFIX, ATTEMPT_FENCE_SQLSTATE } from "../apps/communications/src/dispatch/attempt-fence";

// Migration 0183 (review M-3, owner-approved 13 Dec 2026): the comm.attempt claim fence. Static house
// rules here; the behaviour is proven on PostgreSQL 16 by tests/communications-service/dispatch/
// attempts-pg.test.ts and attempt-fence-pg.test.ts, scripts/lib/comm-operations-check.ts, and in
// roles-smoke worlds A/B1/B2 by scripts/comm-p1-migration-roles-smoke.ts (via the G2 probe).
const sql = readFileSync("migrations/0183_comm_attempt_claim_fence.sql", "utf8");
const code = sql.replace(/--.*$/gm, "");
const body = sql.match(/as \$fence\$([\s\S]*?)\$fence\$;/)![1];
const check = readFileSync("deploy/vps/sql/comm-service-role-check.sql", "utf8");
const smoke = readFileSync("scripts/comm-p1-migration-roles-smoke.ts", "utf8");
const probe = readFileSync("scripts/lib/comm-service-db-probe.ts", "utf8");
const ops = readFileSync("deploy/vps/sql/comm-service-role.sql", "utf8");

describe("migration 0183 comm.attempt claim fence", () => {
  it("house rules: timeouts first, no role/grant/password/login changes, no table/policy/data change", () => {
    expect(code.trimStart()).toMatch(/^set local lock_timeout = '5s';\s*set local statement_timeout = '60s';/);
    expect(code).not.toMatch(/\b(create|alter)\s+role\b|\bpassword\b|\blogin\b|\bgrant\b/i);
    expect(code).not.toMatch(/\b(create|drop)\s+(table|policy|schema|index)\b|\balter\s+(policy|schema|index)\b|\b(insert\s+into|delete\s+from|truncate)\b/i);
    expect(code).not.toMatch(/\balter\s+table\s+(?!comm\.attempt enable always trigger comm_claim_fence;)/i);
  });

  it("a SECURITY DEFINER trigger function in schema comm (never public: B06), fixed search_path, PUBLIC EXECUTE revoked", () => {
    expect(code).toMatch(/create or replace function comm\.attempt_claim_fence\(\) returns trigger\s+language plpgsql security definer set search_path = pg_catalog, pg_temp as \$fence\$/);
    expect(code).not.toMatch(/create (or replace )?function public\./i);
    expect(code).toContain("revoke all on function comm.attempt_claim_fence() from public;");
  });

  it("idempotent BEFORE INSERT row trigger, ENABLE ALWAYS like the other comm triggers", () => {
    expect(code).toContain("drop trigger if exists comm_claim_fence on comm.attempt;");
    expect(code).toMatch(/create trigger comm_claim_fence before insert on comm\.attempt\s+for each row execute function comm\.attempt_claim_fence\(\);/);
    expect(code).toContain("alter table comm.attempt enable always trigger comm_claim_fence;");
  });

  it("the body checks SENDING + claim id + generation + an unexpired lease on the DATABASE clock, schema-qualified, FOR SHARE", () => {
    for (const [table, alias, extra] of [["PlatformMessageIntent", "i", `i.id = new."platformIntentId"`], ["CommunicationOutbox", "o", `o."tenantId" = new."tenantId"`]] as const) {
      expect(body).toContain(`from public."${table}" ${alias}`);
      expect(body).toContain(extra);
      expect(body).toContain(`${alias}.status = 'SENDING'`);
      expect(body).toContain(`${alias}."claimId" = new."claimId"`);
      expect(body).toContain(`${alias}."claimGeneration" = new."claimGeneration"`);
      expect(body).toContain(`${alias}."leaseExpiresAt" > pg_catalog.clock_timestamp()`);
      expect(body).toContain(`for share of ${alias};`);
    }
    expect(body).toContain(`o.id = new."outboxId"`);
    expect(body).toContain("o.dispatcher = 'COMM_SERVICE'");
    // Only the compared columns are read; no other clock; NEW is returned unchanged.
    expect(body.match(/select true into current_claim/g)).toHaveLength(2);
    expect(body).not.toMatch(/\bnow\(\)|current_timestamp|(?<!pg_catalog\.)clock_timestamp/);
    expect(body).not.toMatch(/new\.\S+\s*:=/);
    expect(body).toMatch(/return new;\s*end\s*$/);
  });

  it("one stable SQLSTATE and message for every refusal, matching the service's mapping", () => {
    expect(ATTEMPT_FENCE_SQLSTATE).toBe("P0001");
    expect(body.match(/raise exception/g)).toHaveLength(1);
    expect(body).toMatch(new RegExp(`raise exception using errcode = '${ATTEMPT_FENCE_SQLSTATE}', message = '${ATTEMPT_FENCE_MESSAGE_PREFIX}: `));
  });

  it("refuses to install where its owner could not read both message tables past row security", () => {
    expect(code).toMatch(/me\.rolsuper or me\.rolbypassrls\s+or \(pg_catalog\.pg_has_role\(current_user, t\.relowner, 'USAGE'\) and not t\.relforcerowsecurity\)/);
    expect(code).toContain("COMM_ATTEMPT_FENCE_OWNER");
  });

  it("the ops check (check 19) pins the deployed body to this migration and checks the owner's read path", () => {
    const pinned = check.match(/md5\(p\.prosrc\) = '([a-f0-9]{32})'/)![1];
    expect(pinned).toBe(createHash("md5").update(body).digest("hex"));
    expect(check).toContain("to_regprocedure('comm.attempt_claim_fence()')");
    expect(check).toContain("g.tgenabled = 'A' and (g.tgtype::int & 7) = 7");
    expect(check).toContain("not has_function_privilege(:'service_role', p.oid, 'EXECUTE')");
  });

  it("the service's readiness catalog query looks for exactly this trigger and function", () => {
    expect(ATTEMPT_FENCE_CATALOG_SQL).toContain("g.tgname = 'comm_claim_fence'");
    expect(ATTEMPT_FENCE_CATALOG_SQL).toContain("fn.nspname = 'comm' and p.proname = 'attempt_claim_fence'");
    expect(ATTEMPT_FENCE_CATALOG_SQL).toContain("array['search_path=pg_catalog, pg_temp']");
    // Catalog reads only (the service has no right in schema public).
    expect(ATTEMPT_FENCE_CATALOG_SQL).not.toMatch(/from\s+public\./i);
  });

  it("is applied by the non-superuser owner in roles-smoke world B and proven by the G2 probe in all worlds", () => {
    expect(smoke).toContain('"0183_comm_attempt_claim_fence.sql"');
    expect(smoke).toMatch(/fenceOwner\(target\), \{ owner: A\.owner, super: false, bypass: false, ownsTables: true \}/);
    expect(smoke).toMatch(/fenceOwner\(target\), \{ owner: B2\.owner/);
    expect(smoke).toMatch(/fenceOwner\(target\), \{ owner: B1\.owner/);
    for (const label of ["stale generation", "another claim id", "expired lease (database clock)", "intent not SENDING", "outbox not SENDING"]) expect(probe).toContain(label);
    // The ops SQL realigns every comm function (the fence included) to the migration owner.
    expect(ops).toMatch(/select p\.oid::regprocedure::text as signature from pg_proc p\s+where p\.pronamespace = 'comm'::regnamespace and p\.proowner <> target/);
  });
});
