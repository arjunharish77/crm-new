// Expanded audit only: exact generated credentials, no provider/HTTP server or normal data.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { authenticateApiKeyRequest } from "../../src/lib/repositories/api-keys-postgres";
import { sealSecret } from "../../src/lib/server/secret-encryption";

type Subject = { id: string; tenantId: string };
export async function auditApiKeyTransition({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS, key = randomUUID(), secret = randomUUID();
  const saved = (await target.query('select "apiAccessEnabled" from "TenantFeature" where "tenantId"=$1', [a.tenantId])).rows[0];
  const feature = randomUUID(), issues: string[] = [];
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const context = { method: "GET", path: "/api/v1/leads", rawBody: "" };
  const request = () => new Request(`http://localhost${context.path}`, { headers: { authorization: `Bearer ${key}.${secret}` } });
  try {
    await target.query(`grant select on "TenantFeature" to "${runtimeRole}"`);
    if (saved) await target.query('update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1', [a.tenantId]);
    else await target.query('insert into "TenantFeature" (id,"tenantId","apiAccessEnabled","updatedAt") values ($1,$2,true,now())', [feature, a.tenantId]);
    await target.query('insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,$5,$6,now())', [key, a.tenantId, `Generated B12 ${key}`, sealSecret(secret, { purpose: "api_key.secret", tenantId: a.tenantId }), { leads: "full" }, a.id]);
    process.env.ENFORCE_TENANT_RLS = "false";
    assert.equal((await empty(() => authenticateApiKeyRequest(request(), context))).tenantId, a.tenantId);
    process.env.ENFORCE_TENANT_RLS = "true";
    try { assert.equal((await empty(() => authenticateApiKeyRequest(request(), context))).tenantId, a.tenantId); }
    catch (error) { assert.equal((error as { reason?: string }).reason, "FEATURE_DISABLED"); issues.push("A valid enabled key is FEATURE_DISABLED under restricted headless execution because its feature read runs before tenant scope; owner control succeeds."); }
    process.env.ENFORCE_TENANT_RLS = "false";
    const timestamp = String(Math.floor(Date.now()/1000));
    const digest = createHmac("sha256", secret).update(`${timestamp}.${context.method}.${context.path}.${context.rawBody}`).digest("hex");
    const signed = new Request(`http://localhost${context.path}`, { headers: { "x-api-key-id": key, "x-api-timestamp": timestamp, "x-api-signature": `${digest}zz` } });
    try { await empty(() => authenticateApiKeyRequest(signed, context)); issues.push("A correct signed digest with a non-hex suffix is accepted because Buffer.from(hex) silently truncates it."); }
    catch (error) { assert.equal((error as { reason?: string }).reason, "INVALID_SIGNATURE"); }
    const parent = { tenantId: b.tenantId, userId: b.id, roleId: "foreign-role", requestId: "B12-parent", requestScoped: true };
    await runWithTenantContext(parent, () => authenticateApiKeyRequest(request(), context));
    if (parent.tenantId !== b.tenantId || parent.userId !== b.id) issues.push("Successful authentication mutates an existing foreign request-scoped context instead of restoring it; production handlers rely on that ambient mutation for subsequent SQL.");
  } finally {
    await target.query('delete from "ApiKey" where id=$1', [key]);
    if (saved) await target.query('update "TenantFeature" set "apiAccessEnabled"=$1 where "tenantId"=$2', [saved.apiAccessEnabled, a.tenantId]);
    else await target.query('delete from "TenantFeature" where id=$1', [feature]);
    if (flag === undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS = flag;
  }
  return issues.length
    ? { passed: [] as string[], findings: [{ id: "B12", boundary: "Delegated API-key proof, tenant feature scope and request lifetime", observed: issues.join(" ") }] }
    : { passed: ["B12 exact API-key proof resolves current tenant feature policy without inherited scope, rejects malformed digests and preserves parent context; full handler/SCIM checks run separately."], findings: [] };
}
