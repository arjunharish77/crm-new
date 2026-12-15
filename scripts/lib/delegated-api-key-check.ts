// Real SQL in the generated P0 database; no HTTP listener, IdP, provider or normal CRM data.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { getPool, getRuntimePool } from "../../src/lib/db/pool";
import { query } from "../../src/lib/db/query";
import { authenticateApiKeyRequest, runApiKeyRequest } from "../../src/lib/repositories/api-keys-postgres";
import { authenticateScim, runScimRequest } from "../../src/lib/server/scim-http";
import { sealSecret } from "../../src/lib/server/secret-encryption";

type Subject = { id: string; tenantId: string };
export async function checkDelegatedApiKeys({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS;
  const subjects = [a, b], keys = [randomUUID(), randomUUID()], secrets = [randomUUID(), randomUUID()];
  const features = (await target.query('select * from "TenantFeature" where "tenantId"=any($1)', [subjects.map(s => s.tenantId)])).rows;
  const featureIds: string[] = [];
  const savedOwner = (await target.query('select status,"deletedAt" from "User" where id=$1',[a.id])).rows[0];
  const ctx = { method: "POST", path: "/api/v1/leads", rawBody: '{"name":"Generated B12"}' };
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const request = (index = 0, path = ctx.path, method = ctx.method, body = ctx.rawBody, secret: string = secrets[index]) => new Request(`http://localhost${path}`, {
    method, headers: { authorization: `Bearer ${keys[index]}.${secret}`, "content-type": "application/json" }, ...(method === "GET" ? {} : { body }),
  });
  const signed = (secret: string = secrets[0], overrides: { timestamp?: string; digest?: string } = {}) => {
    const timestamp = overrides.timestamp ?? String(Math.floor(Date.now()/1000));
    const digest = overrides.digest ?? createHmac("sha256", secret).update(`${timestamp}.${ctx.method}.${ctx.path}.${ctx.rawBody}`).digest("hex");
    return new Request(`http://localhost${ctx.path}`, { headers: { "x-api-key-id": keys[0], "x-api-timestamp": timestamp, "x-api-signature": digest } });
  };
  const fail = async (reason: string, req = request(), context = ctx) => {
    let ran = false;
    await assert.rejects(empty(() => runApiKeyRequest(req, context, async () => { ran = true; })), (error: unknown) => (error as { reason?: string }).reason === reason);
    assert.equal(ran, false);
  };
  const setKey = async (sql: string, args: unknown[] = []) => target.query(`update "ApiKey" set ${sql} where id=$${args.length+1}`, [...args, keys[0]]);
  try {
    await target.query(`grant select,update on "ApiKey" to "${runtimeRole}";
      grant select on "TenantFeature","User","Role","Team","TeamMember","TenantModuleEntitlement","PlatformModule" to "${runtimeRole}"`);
    for (let i=0;i<2;i++) {
      if (features.some(f => f.tenantId === subjects[i].tenantId)) await target.query('update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1', [subjects[i].tenantId]);
      else { const id=randomUUID(); featureIds.push(id); await target.query('insert into "TenantFeature" (id,"tenantId","apiAccessEnabled","updatedAt") values ($1,$2,true,now())', [id,subjects[i].tenantId]); }
      await target.query('insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,$5,$6,now())', [keys[i],subjects[i].tenantId,`Generated B12 ${keys[i]}`,sealSecret(secrets[i], {purpose:"api_key.secret",tenantId:subjects[i].tenantId}),{users:"full",leads:"full",opportunities:"full"},subjects[i].id]);
    }
    const { GET: usersGet, POST: usersPost } = await import("../../src/app/api/scim/v2/Users/route");
    const { GET: userGet } = await import("../../src/app/api/scim/v2/Users/[id]/route");
    const { GET: groupsGet } = await import("../../src/app/api/scim/v2/Groups/route");
    const { POST: leadPost, GET: leadGet } = await import("../../src/app/api/v1/leads/route");
    const { POST: opportunityPost } = await import("../../src/app/api/v1/opportunities/route");
    const { GET: typesGet } = await import("../../src/app/api/v1/opportunity-types/route");
    const { POST: combinedPost } = await import("../../src/app/api/v1/leads-with-opportunity/route");
    for (const mode of ["true", "false"]) {
      process.env.ENFORCE_TENANT_RLS=mode;
      const parent = { tenantId:b.tenantId,userId:b.id,roleId:"foreign-role",requestId:"B12-parent",requestScoped:true };
      await runWithTenantContext(parent, async () => {
        assert.equal((await authenticateApiKeyRequest(request(),ctx)).tenantId,a.tenantId);
        assert.deepEqual(getTenantContext(),parent); assert.equal(parent.tenantId,b.tenantId);
        const authenticated = await runApiKeyRequest(request(),ctx,async auth => {
          assert.equal(auth.tenantId,a.tenantId); assert.equal(getTenantContext()?.tenantId,a.tenantId);
          assert.equal(getTenantContext()?.userId,null); assert.equal(getTenantContext()?.roleId,null); assert.equal(getTenantContext()?.requestId,"B12-parent");
          if (mode==="true") {
            const own=await query<{tenantId:string}>('select "tenantId" from "ApiKey"'); assert.equal(own.length,1); assert.equal(own[0].tenantId,a.tenantId);
            assert.equal((await query('select id from "ApiKey" where id=$1',[keys[1]])).length,0);
          }
          return auth;
        });
        assert.equal(authenticated.apiKey.id,keys[0]); assert.ok(!("secret" in authenticated.apiKey)); assert.ok(!("previousSecret" in authenticated.apiKey));
        await assert.rejects(runApiKeyRequest(request(),ctx,async()=>{throw new Error("generated callback failure");}),/generated callback failure/);
        assert.equal(getTenantContext(),parent); assert.equal(parent.userId,b.id);
        const write = await authenticateScim(request(0,"/api/scim/v2/Users","POST","{}"),"write");
        assert.equal(write.writeActor?.id,a.id); assert.equal(write.actorId,keys[0]); assert.equal(write.writeActor?.changeSource?.kind,"SCIM");
        assert.equal((await authenticateScim(request(0,"/api/scim/v2/Users","GET",""),"read")).writeActor,undefined);
        const response = await usersGet(request(0,"/api/scim/v2/Users","GET","")); assert.equal(response.status,200,await response.clone().text());
        const list=await response.json(); assert.ok(list.Resources.some((r:{id:string})=>r.id===a.id)); assert.ok(!list.Resources.some((r:{id:string})=>r.id===b.id));
        assert.equal((await userGet(request(0,`/api/scim/v2/Users/${b.id}`,"GET",""),{params:Promise.resolve({id:b.id})})).status,404);
        assert.equal((await groupsGet(request(0,"/api/scim/v2/Groups","GET",""))).status,200);
        assert.equal((await usersPost(request(0,"/api/scim/v2/Users","POST","{}"))).status,400);
        assert.equal((await leadPost(request(0,ctx.path,"POST","{}"))).status,400);
        assert.equal((await opportunityPost(request(0,"/api/v1/opportunities","POST","{}"))).status,400);
        assert.equal((await combinedPost(request(0,"/api/v1/leads-with-opportunity","POST","{}"))).status,400);
        assert.equal(getTenantContext(),parent); assert.equal(parent.tenantId,b.tenantId);
      });
      assert.ok((await one('select "lastUsedAt" from "ApiKey" where id=$1',[keys[0]])).lastUsedAt);
      assert.equal((await empty(()=>authenticateApiKeyRequest(signed(),ctx))).mode,"signed");
      const timestamp=String(Math.floor(Date.now()/1000)), digest=createHmac("sha256",secrets[0]).update(`${timestamp}.${ctx.method}.${ctx.path}.${ctx.rawBody}`).digest("hex");
      for(const malformed of [digest+"zz",digest+"00",digest.slice(0,-1),"g".repeat(64)]) await fail("INVALID_SIGNATURE",signed(secrets[0],{timestamp,digest:malformed}));
      for(const change of [{...ctx,method:"GET"},{...ctx,path:"/api/v1/opportunities"},{...ctx,rawBody:"{}"}]) await fail("INVALID_SIGNATURE",signed(),change);
      await fail("STALE_TIMESTAMP",signed(secrets[0],{timestamp:"100"})); await fail("INVALID_SECRET",request(0,ctx.path,ctx.method,ctx.rawBody,"wrong"));
      await setKey('"previousSecret"=$1,"previousSecretExpiresAt"=now()+interval \'1 hour\'',[sealSecret("generated-previous", {purpose:"api_key.secret",tenantId:subjects[0].tenantId})]);
      assert.equal((await empty(()=>authenticateApiKeyRequest(signed("generated-previous"),ctx))).mode,"signed");
      assert.equal((await empty(()=>authenticateApiKeyRequest(request(0,ctx.path,ctx.method,ctx.rawBody,"generated-previous"),ctx))).mode,"bearer");
      await setKey('"previousSecretExpiresAt"=now()-interval \'1 hour\''); await fail("INVALID_SECRET",request(0,ctx.path,ctx.method,ctx.rawBody,"generated-previous"));
      await setKey('secret=$1',[secrets[0]]); assert.equal((await empty(()=>authenticateApiKeyRequest(request(),ctx))).mode,"bearer"); await setKey('secret=$1',[sealSecret(secrets[0], {purpose:"api_key.secret",tenantId:subjects[0].tenantId})]);
      await setKey('"isActive"=false'); await fail("API_KEY_REVOKED"); await setKey('"isActive"=true,"expiresAt"=now()-interval \'1 minute\''); await fail("API_KEY_EXPIRED"); await setKey('"expiresAt"=null');
      await target.query('update "Tenant" set status=\'SUSPENDED\' where id=$1',[a.tenantId]); await fail("WORKSPACE_SUSPENDED"); await target.query('update "Tenant" set status=\'ACTIVE\' where id=$1',[a.tenantId]);
      await target.query('update "TenantFeature" set "apiAccessEnabled"=false where "tenantId"=$1',[a.tenantId]); await fail("FEATURE_DISABLED"); await target.query('update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1',[a.tenantId]);
      await setKey('"ipAllowlist"=$1',[["198.51.100.254"]]); await fail("IP_NOT_ALLOWED"); await setKey('"ipAllowlist"=null');
      // Per-key service scopes remain independent of a cookie user's or creator's role.
      // Read-only sync retains the existing no-write-owner requirement; writes fail closed.
      for (const state of ["inactive", "deleted"]) {
        await target.query('update "User" set status=$1,"deletedAt"=$2 where id=$3',[state==="inactive"?"INACTIVE":"ACTIVE",state==="deleted"?new Date():null,a.id]);
        await assert.rejects(empty(()=>authenticateScim(request(0,"/api/scim/v2/Users","POST","{}"),"write")),(e:unknown)=>(e as {reason?:string}).reason==="API_KEY_OWNER_UNAVAILABLE");
        assert.equal((await empty(()=>authenticateScim(request(0,"/api/scim/v2/Users","GET",""),"read"))).writeActor,undefined);
      }
      await target.query('update "User" set status=$1,"deletedAt"=$2 where id=$3',[savedOwner.status,savedOwner.deletedAt,a.id]);
      await setKey('"createdBy"=$1',[b.id]);
      assert.equal((await empty(()=>authenticateScim(request(0,"/api/scim/v2/Users","GET",""),"read"))).writeActor,undefined);
      await assert.rejects(empty(()=>authenticateScim(request(0,"/api/scim/v2/Users","POST","{}"),"write")),(e:unknown)=>(e as {reason?:string}).reason==="API_KEY_OWNER_UNAVAILABLE");
      await setKey('"createdBy"=$1',[a.id]);
      await setKey('permissions=$1',[{}]);
      assert.equal((await empty(()=>usersGet(request(0,"/api/scim/v2/Users","GET","")))).status,403);
      assert.equal((await empty(()=>leadGet(request(0,ctx.path,"GET","")))).status,403);
      assert.equal((await empty(()=>typesGet(request(0,"/api/v1/opportunity-types","GET","")))).status,403);
      await setKey('permissions=$1',[{users:"full",leads:"full",opportunities:"full"}]);
      await target.query(`create function comm_p0_api_usage_fault() returns trigger language plpgsql as $$ begin raise exception 'injected key metadata failure'; end $$;
        create trigger comm_p0_api_usage_fault before update on "ApiKey" for each row execute function comm_p0_api_usage_fault()`);
      assert.equal((await empty(()=>authenticateApiKeyRequest(request(),ctx))).tenantId,a.tenantId);
      await target.query('drop trigger comm_p0_api_usage_fault on "ApiKey"; drop function comm_p0_api_usage_fault()');
      const heldOwner=await getPool().connect(), heldRuntime=await getRuntimePool().connect();
      try {
        await empty(()=>Promise.all(subjects.map((subject,i)=>runApiKeyRequest(request(i),ctx,async auth=>{
          assert.equal(auth.tenantId,subject.tenantId); await Promise.resolve(); assert.equal(getTenantContext()?.tenantId,subject.tenantId);
        }))));
        await empty(()=>runScimRequest(request(0,"/api/scim/v2/Users","GET",""),"read",async scim=>{assert.equal(scim.tenantId,a.tenantId);assert.equal(getTenantContext()?.tenantId,a.tenantId);}));
      } finally { heldOwner.release();heldRuntime.release(); }
    }
    console.log("PASS: B12 real restricted/legacy delegated credential/policy/last-used scope, strict signed proof/rotation, parent and concurrent/finite-pool isolation; actual v1 validation/permission and SCIM user/group read/foreign-ID handlers, write actor/source binding. No full SCIM write-atomicity/IdP/Redis/ingress signoff; no provider called.");
  } finally {
    await target.query('drop trigger if exists comm_p0_api_usage_fault on "ApiKey"; drop function if exists comm_p0_api_usage_fault()');
    await target.query('update "User" set status=$1,"deletedAt"=$2 where id=$3',[savedOwner.status,savedOwner.deletedAt,a.id]);
    await target.query('delete from "ApiKey" where id=any($1)',[keys]);
    for(const feature of features) await target.query('update "TenantFeature" set "apiAccessEnabled"=$1 where "tenantId"=$2',[feature.apiAccessEnabled,feature.tenantId]);
    await target.query('delete from "TenantFeature" where id=any($1)',[featureIds]);
    await target.query('update "Tenant" set status=\'ACTIVE\' where id=any($1)',[subjects.map(s=>s.tenantId)]);
    if(flag===undefined)delete process.env.ENFORCE_TENANT_RLS;else process.env.ENFORCE_TENANT_RLS=flag;
  }
}
