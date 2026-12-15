// Generated fixture only. Never prints credentials or talks to providers/ordinary data.
// B15: API-key create / edit / revoke — input validation, saved authority after the key lock,
// required redacted audit in the same transaction, idempotent revoke and revoked-key refusal.
// Every expectation is an observation: the expanded audit reports unmet ones as a finding;
// the default (strict) harness fails on any of them.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import {
  createApiKeyForTenant,
  updateApiKeyForTenant,
  revokeApiKeyForTenant,
  rotateApiKeyForTenant,
} from "../../src/lib/repositories/api-keys-postgres";
import { sealSecret } from "../../src/lib/server/secret-encryption";

type Subject = { id: string; tenantId: string };
type Input = { target: Client; runtimeRole: string; a: Subject; b: Subject };
type Outcome<T> = { ok: true; value: T } | { ok: false; error: string };

async function outcome<T>(work: () => Promise<T>): Promise<Outcome<T>> {
  try { return { ok: true, value: await work() }; } catch (error) { return { ok: false, error: error instanceof Error ? error.message : String(error) }; }
}

export async function auditApiKeyCrud({ target, runtimeRole, a, b }: Input, strict = false) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS;
  const marker = `Generated B15 ${randomUUID()}`;
  const featureId = randomUUID();
  const ids: string[] = [];
  const issues: string[] = [];
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const scoped = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: a.tenantId, userId: a.id, roleId: null }, work);
  const user = { ...a };
  const feature = await one('select * from "TenantFeature" where "tenantId"=$1', [a.tenantId]);
  const actorRole = (await one('select "roleId" from "User" where id=$1', [a.id])).roleId;
  const oldPermissions = (await one('select permissions from "Role" where id=$1', [actorRole])).permissions;
  const audits = async (id: string) => (await target.query('select "userId",action,before,after,diff from "AuditLog" where "entityId"=$1 order by "createdAt"', [id])).rows;
  const keyRow = (id: string) => one('select name,secret,permissions,"ipAllowlist","rateLimitPerMinute","expiresAt","isActive","revokedAt","updatedAt" from "ApiKey" where id=$1', [id]);
  const expectInvalid = (label: string, result: Outcome<unknown>, field: string) => {
    if (result.ok || !result.error.startsWith(`API_KEY_INPUT_INVALID:${field}`)) {
      issues.push(`${label}: expected a validation refusal for ${field}, observed ${result.ok ? "success" : `error ${result.error.slice(0, 80)}`}.`);
    }
  };
  const lockWait = async () => {
    for (let i = 0; i < 300; i++) {
      await target.query("select pg_stat_clear_snapshot()");
      const n = Number((await one(`select count(*) n from pg_stat_activity where pid<>pg_backend_pid() and datname=current_database() and wait_event_type='Lock' and query like '%"ApiKey"%'`)).n);
      if (n > 0) return true;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return false;
  };
  async function seedKey(tenant: Subject = a) {
    const id = randomUUID(); ids.push(id);
    await target.query(`insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,'{"leads":"full"}',$5,now())`,
      [id, tenant.tenantId, `${marker} ${id}`, sealSecret(randomUUID(), { purpose: "api_key.secret", tenantId: tenant.tenantId }), tenant.id]);
    return id;
  }

  try {
    await target.query(`grant select,insert,update,delete on "ApiKey","AuditLog" to "${runtimeRole}"; grant select on "TenantFeature","SecurityPolicy" to "${runtimeRole}"`);
    await target.query(`grant select,update on "User","Role","Tenant" to "${runtimeRole}"`);
    await target.query(`update "Role" set permissions='{"modules":{"admin":"full"}}' where id=$1`, [actorRole]);
    if (feature) await target.query('update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1', [a.tenantId]);
    else await target.query('insert into "TenantFeature" (id,"tenantId","apiAccessEnabled","updatedAt") values ($1,$2,true,now())', [featureId, a.tenantId]);

    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const mode = enforcement === "true" ? "restricted" : "legacy";

      // Create: valid input, shown-once secret, redacted real-user audit, parent scope kept.
      const created = await runWithTenantContext({ tenantId: b.tenantId, userId: b.id, roleId: null }, async () => {
        const result = await outcome(() => scoped(() => createApiKeyForTenant(user, {
          name: `${marker} ${mode} create`, permissions: { leads: "full", opportunities: { read: true } },
          ipAllowlist: [" 203.0.113.7 ", "2001:db8::1"], rateLimitPerMinute: 120, expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
        })));
        if (getTenantContext()?.tenantId !== b.tenantId) issues.push(`${mode}: create did not restore the parent scope.`);
        return result;
      });
      assert.ok(created.ok, `${mode}: valid create must succeed (${created.ok ? "" : created.error})`);
      const key = created.value; ids.push(key.id);
      assert.match(key.secret, /^[0-9a-f]{48}$/, "create returns the plaintext secret once");
      const createdRow = await keyRow(key.id);
      if (JSON.stringify(createdRow.ipAllowlist) !== JSON.stringify(["203.0.113.7", "2001:db8::1"])) issues.push(`${mode}: create stored IP entries without trimming (${JSON.stringify(createdRow.ipAllowlist)}).`);
      const createAudits = await audits(key.id);
      if (!createAudits.some(row => row.action === "CREATE" && row.userId === a.id)) issues.push(`${mode}: creating a key writes no CREATE audit for the real user.`);
      if (createAudits.some(row => /"secret":|"previousSecret":/.test(JSON.stringify(row)))) issues.push(`${mode}: create audit contains secret fields.`);

      // Edit: audited with before/after; invalid patch rejected without any change.
      const edited = await outcome(() => scoped(() => updateApiKeyForTenant(user, key.id, { name: `${marker} ${mode} edited`, permissions: { leads: { read: true } } })));
      assert.ok(edited.ok, `${mode}: valid edit must succeed (${edited.ok ? "" : edited.error})`);
      const editAudits = (await audits(key.id)).filter(row => row.action === "UPDATE");
      if (!editAudits.some(row => row.userId === a.id && row.before?.name === `${marker} ${mode} create` && row.after?.name === `${marker} ${mode} edited`)) issues.push(`${mode}: editing a key's name/permissions writes no UPDATE audit with before/after.`);
      const beforeBadPatch = JSON.stringify(await keyRow(key.id));
      expectInvalid(`${mode} edit`, await outcome(() => scoped(() => updateApiKeyForTenant(user, key.id, { rateLimitPerMinute: "fast" as unknown as number }))), "rateLimitPerMinute");
      if (JSON.stringify(await keyRow(key.id)) !== beforeBadPatch) issues.push(`${mode}: a rejected edit still changed the key.`);

      // Revoke: audited once; repeating keeps the original revokedAt; revoked keys stay revoked.
      const revoked = await outcome(() => scoped(() => revokeApiKeyForTenant(user, key.id)));
      assert.ok(revoked.ok, `${mode}: revoke must succeed (${revoked.ok ? "" : revoked.error})`);
      const firstRevokedAt = (await keyRow(key.id)).revokedAt?.toISOString();
      await new Promise(resolve => setTimeout(resolve, 5));
      const again = await outcome(() => scoped(() => revokeApiKeyForTenant(user, key.id)));
      if (!again.ok) issues.push(`${mode}: repeating a revoke fails (${again.error}); it should be a no-op success.`);
      if ((await keyRow(key.id)).revokedAt?.toISOString() !== firstRevokedAt) issues.push(`${mode}: repeating a revoke overwrites the original revokedAt.`);
      const revokeAudits = (await audits(key.id)).filter(row => row.diff?.operation === "REVOKE");
      if (revokeAudits.length !== 1) issues.push(`${mode}: revoke wrote ${revokeAudits.length} REVOKE audits (expected exactly one for two calls).`);
      const secretBefore = (await keyRow(key.id)).secret;
      const rotateRevoked = await outcome(() => scoped(() => rotateApiKeyForTenant(user, key.id)));
      if (rotateRevoked.ok || rotateRevoked.error !== "API_KEY_REVOKED") issues.push(`${mode}: rotating a revoked key ${rotateRevoked.ok ? "returns a new (unusable) secret" : `fails with ${rotateRevoked.error}`} instead of API_KEY_REVOKED.`);
      if ((await keyRow(key.id)).secret !== secretBefore) issues.push(`${mode}: rotating a revoked key changed its stored secret.`);
      const editRevoked = await outcome(() => scoped(() => updateApiKeyForTenant(user, key.id, { name: `${marker} ${mode} after revoke` })));
      if (editRevoked.ok || editRevoked.error !== "API_KEY_REVOKED") issues.push(`${mode}: editing a revoked key ${editRevoked.ok ? "succeeds" : `fails with ${editRevoked.error}`} instead of API_KEY_REVOKED.`);

      // Exact tenant and impersonation (positive controls in the domain layer).
      const foreign = await seedKey(b);
      const foreignBefore = JSON.stringify(await keyRow(foreign));
      for (const [label, work] of [["edit", () => updateApiKeyForTenant(user, foreign, { name: "forged" })], ["revoke", () => revokeApiKeyForTenant(user, foreign)]] as const) {
        const result = await outcome(() => scoped(work));
        if (result.ok || result.error !== "API_KEY_NOT_FOUND") issues.push(`${mode}: foreign-tenant ${label} observed ${result.ok ? "success" : result.error}.`);
      }
      if (JSON.stringify(await keyRow(foreign)) !== foreignBefore) issues.push(`${mode}: a foreign-tenant key changed.`);
      const own = await seedKey();
      for (const [label, work] of [
        ["create", () => createApiKeyForTenant({ ...user, isImpersonating: true }, { name: `${marker} ${mode} impersonated` })],
        ["edit", () => updateApiKeyForTenant({ ...user, isImpersonating: true }, own, { permissions: { leads: "full", users: "full" } })],
        ["revoke", () => revokeApiKeyForTenant({ ...user, isImpersonating: true }, own)],
      ] as const) {
        const result = await outcome(() => scoped(work));
        if (result.ok || !result.error.startsWith("IMPERSONATION_BLOCKED")) issues.push(`${mode}: ${label} while impersonating observed ${result.ok ? "success" : result.error} (HTTP blocks it; the domain function should too).`);
      }
      if ((await keyRow(own)).isActive !== true) issues.push(`${mode}: an impersonated revoke disabled the key.`);
    }

    // Input validation: refused before any write, with a field-specific error.
    process.env.ENFORCE_TENANT_RLS = "false";
    const bad: Array<[string, Record<string, unknown>]> = [
      ["name", { name: { first: "x" } }],
      ["name", { name: "x".repeat(201) }],
      ["rateLimitPerMinute", { name: `${marker} r1`, rateLimitPerMinute: "abc" }],
      ["rateLimitPerMinute", { name: `${marker} r2`, rateLimitPerMinute: 1e12 }],
      ["ipAllowlist", { name: `${marker} i1`, ipAllowlist: "203.0.113.5" }],
      ["ipAllowlist", { name: `${marker} i2`, ipAllowlist: ["10.0.0.0/8"] }],
      ["expiresAt", { name: `${marker} e1`, expiresAt: "not-a-date" }],
      ["expiresAt", { name: `${marker} e2`, expiresAt: new Date(Date.now() - 60_000).toISOString() }],
      ["permissions", { name: `${marker} p1`, permissions: "full" }],
      ["permissions", { name: `${marker} p2`, permissions: { leads: { read: "yes" } } }],
    ];
    for (const [field, body] of bad) {
      const result = await outcome(() => scoped(() => createApiKeyForTenant(user, body as never)));
      if (result.ok) ids.push((result.value as { id: string }).id);
      expectInvalid(`create ${JSON.stringify(body).slice(0, 60)}`, result, field);
    }
    const strays = Number((await one(`select count(*) n from "ApiKey" where "tenantId"=$1 and name like $2 and name ~ ' [riep][12]$'`, [a.tenantId, `${marker}%`])).n);
    if (strays) issues.push(`Invalid create inputs left ${strays} stored key(s).`);
    await target.query(`delete from "ApiKey" where "tenantId"=$1 and name like $2 and name ~ ' [riep][12]$'`, [a.tenantId, `${marker}%`]);

    // Required audit: a failed audit insert rolls back create / edit / revoke.
    process.env.ENFORCE_TENANT_RLS = "true";
    const auditTarget = await seedKey();
    const auditBefore = JSON.stringify(await keyRow(auditTarget));
    await target.query(`create function comm_p0_b15_audit_fault() returns trigger language plpgsql as $$ begin raise exception 'injected key audit failure'; end $$;
      create trigger comm_p0_b15_audit_fault before insert on "AuditLog" for each row execute function comm_p0_b15_audit_fault()`);
    try {
      const failedCreate = await outcome(() => scoped(() => createApiKeyForTenant(user, { name: `${marker} audit fault` })));
      if (failedCreate.ok) { ids.push(failedCreate.value.id); issues.push("Create succeeded although its audit insert failed."); }
      if (Number((await one('select count(*) n from "ApiKey" where name=$1', [`${marker} audit fault`])).n)) issues.push("A failed create audit left the key stored (no shared transaction).");
      await outcome(() => scoped(() => updateApiKeyForTenant(user, auditTarget, { name: `${marker} audit fault edit` })));
      await outcome(() => scoped(() => revokeApiKeyForTenant(user, auditTarget)));
      if (JSON.stringify(await keyRow(auditTarget)) !== auditBefore) issues.push("A failed edit/revoke audit still changed the key (no shared transaction).");
    } finally {
      await target.query("drop trigger if exists comm_p0_b15_audit_fault on \"AuditLog\"; drop function if exists comm_p0_b15_audit_fault()");
    }
    await target.query('delete from "ApiKey" where name=$1', [`${marker} audit fault`]);

    // Saved authority after the key lock: admin removed while edit/revoke waits.
    for (const [label, work] of [
      ["edit", (id: string) => updateApiKeyForTenant(user, id, { permissions: { leads: "full", users: "full" } })],
      ["revoke", (id: string) => revokeApiKeyForTenant(user, id)],
    ] as const) {
      const id = await seedKey();
      const before = JSON.stringify(await keyRow(id));
      await target.query("begin");
      await target.query('select id from "ApiKey" where id=$1 for update', [id]);
      const pending = outcome(() => scoped(() => work(id)));
      let seen = false;
      try {
        seen = await lockWait();
        await target.query(`update "Role" set permissions='{}' where id=$1`, [actorRole]);
      } finally {
        await target.query("commit");
      }
      try {
        const result = await pending;
        assert.ok(seen, `${label} must wait on the saved key row`);
        if (result.ok || result.error !== "FORBIDDEN") issues.push(`${label === "edit" ? "An" : "A"} ${label} that waited on the key lock ${result.ok ? "succeeded" : `failed with ${result.error}`} after the actor lost admin (no saved-authority recheck).`);
        if (JSON.stringify(await keyRow(id)) !== before) issues.push(`${label === "edit" ? "An" : "A"} ${label} by a demoted admin changed the key.`);
      } finally {
        await target.query("update \"Role\" set permissions=$1 where id=$2", [{ modules: { admin: "full" } }, actorRole]);
      }
    }

    // Concurrent revokes: one winner, one audit, one revokedAt.
    const racing = await seedKey();
    await target.query("begin");
    await target.query('select id from "ApiKey" where id=$1 for update', [racing]);
    const both = Promise.all([outcome(() => scoped(() => revokeApiKeyForTenant(user, racing))), outcome(() => scoped(() => revokeApiKeyForTenant(user, racing)))]);
    try { await lockWait(); } finally { await target.query("commit"); }
    const raced = await both;
    if (!raced.every(result => result.ok)) issues.push(`Concurrent revokes: ${raced.filter(result => !result.ok).map(result => (result as { error: string }).error).join(", ")}.`);
    const racedAudits = (await audits(racing)).filter(row => row.diff?.operation === "REVOKE");
    if (racedAudits.length !== 1) issues.push(`Concurrent revokes wrote ${racedAudits.length} REVOKE audits (expected one).`);
    const allAudits = (await target.query('select before,after,diff from "AuditLog" where "entityId"=any($1)', [ids])).rows;
    if (!allAudits.length || allAudits.some(row => /"secret":|"previousSecret":/.test(JSON.stringify(row)))) issues.push("Key audits are missing or contain current/previous secret fields.");
  } finally {
    await target.query("rollback").catch(() => undefined);
    await target.query("drop trigger if exists comm_p0_b15_audit_fault on \"AuditLog\"; drop function if exists comm_p0_b15_audit_fault()");
    await target.query('delete from "AuditLog" where "entityId"=any($1)', [ids]);
    await target.query('delete from "ApiKey" where id=any($1) or ("tenantId"=$2 and name like $3)', [ids, a.tenantId, `${marker}%`]);
    if (feature) await target.query('update "TenantFeature" set "apiAccessEnabled"=$1 where "tenantId"=$2', [feature.apiAccessEnabled, a.tenantId]);
    else await target.query('delete from "TenantFeature" where id=$1', [featureId]);
    await target.query('update "Role" set permissions=$1 where id=$2', [oldPermissions, actorRole]);
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
  }
  if (strict) {
    assert.deepEqual(issues, [], `B15 API-key create/edit/revoke boundary:\n- ${issues.join("\n- ")}`);
    console.log("PASS: B15 API-key create/edit/revoke validate input before writing, recheck the saved admin after the key lock, commit a redacted real-user audit with each change (audit failure rolls back), keep revoke idempotent with one audit under concurrency, refuse edit/rotation of revoked keys, foreign keys and impersonation. Both runtime modes.");
  }
  return issues.length
    ? { passed: [] as string[], findings: [{ id: "B15", boundary: "API-key create/edit/revoke", observed: issues.join(" ") }] }
    : { passed: ["B15 API-key create/edit/revoke validation, saved authority, required audit, idempotent revoke and revoked-key refusal hold in both runtime modes."], findings: [] };
}

export async function checkApiKeyCrud(input: Input) { await auditApiKeyCrud(input, true); }
