// Generated fixture only. Never prints credentials or talks to providers/ordinary data.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { getPool, getRuntimePool } from "../../src/lib/db/pool";
import { rotateApiKeyForTenant, listApiKeysForTenant, authenticateApiKeyRequest } from "../../src/lib/repositories/api-keys-postgres";
import { checkApiKeyApprovals } from "./api-key-approval-check";
import { isSealedForCurrentWrite, readStoredSecret, sealSecret } from "../../src/lib/server/secret-encryption";

type Subject={id:string;tenantId:string};
type Input={target:Client;runtimeRole:string;a:Subject;b:Subject};
export async function auditApiKeyAdministration({target,runtimeRole,a,b}:Input,strict=false) {
  assert.match(runtimeRole,/^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query('select current_database() db')).rows[0].db,/^comm_p0_check_[a-f0-9]+$/);
  const flag=process.env.ENFORCE_TENANT_RLS, ids:string[]=[], marker=`Generated B14 ${randomUUID()}`, featureId=randomUUID();
  const one=async(sql:string,args:unknown[]=[]) => (await target.query(sql,args)).rows[0];
  const feature=await one('select * from "TenantFeature" where "tenantId"=$1',[a.tenantId]);
  const scoped=<T>(work:()=>Promise<T>)=>runWithTenantContext({tenantId:a.tenantId,userId:a.id,roleId:null},work);
  const user={...a}; const issues:string[]=[];
  const actorRole=(await one('select "roleId" from "User" where id=$1',[a.id])).roleId;
  const oldPermissions=(await one('select permissions from "Role" where id=$1',[actorRole])).permissions;
  async function make(plain=false) {
    const id=randomUUID(), secret=randomUUID();ids.push(id);
    await target.query('insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,\'{"leads":"full"}\',$5,now())',[id,a.tenantId,`${marker} ${id}`,plain?secret:sealSecret(secret, {purpose:"api_key.secret",tenantId:a.tenantId}),a.id]);
    return{id,secret};
  }
  try {
    await target.query(`grant select,insert,update,delete on "ApiKey","AuditLog" to "${runtimeRole}"; grant select on "TenantFeature","SecurityPolicy" to "${runtimeRole}"`);
    await target.query(`grant select,update on "User","Role","Tenant" to "${runtimeRole}"`);
    await target.query(`update "Role" set permissions='{"modules":{"admin":"full"}}' where id=$1`,[actorRole]);
    if(feature)await target.query('update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1',[a.tenantId]);
    else await target.query('insert into "TenantFeature" (id,"tenantId","apiAccessEnabled","updatedAt") values ($1,$2,true,now())',[featureId,a.tenantId]);
    for(const enforcement of ["false","true"]) {
      process.env.ENFORCE_TENANT_RLS=enforcement;
      const key=await make(enforcement==="false");
      await target.query('begin');await target.query('select id from "ApiKey" where id=$1 for update',[key.id]);
      const pending=Promise.allSettled([scoped(()=>rotateApiKeyForTenant(user,key.id)),scoped(()=>rotateApiKeyForTenant(user,key.id))]);
      let seen=false;
      try {
        for(let i=0;i<200;i++) {
          await target.query('select pg_stat_clear_snapshot()');
          if(Number((await one(`select count(*) n from pg_stat_activity where pid<>pg_backend_pid() and state='active' and wait_event_type='Lock' and query like '%"ApiKey"%'`)).n)>=2){seen=true;break;}
          await new Promise(resolve=>setTimeout(resolve,10));
        }
      } finally {await target.query('commit');}
      const outcomes=await pending;
      assert.ok(seen,"Both actual rotation requests must wait on the saved key row");
      assert.ok(outcomes.every(result=>result.status==="fulfilled"),"Both concurrent rotations complete without a provider call");
      const results=outcomes.map(result=>(result as PromiseFulfilledResult<Awaited<ReturnType<typeof rotateApiKeyForTenant>>>).value);
      const saved=await one('select secret,"previousSecret","previousSecretExpiresAt" from "ApiKey" where id=$1',[key.id]);
      const live=[readStoredSecret(saved.secret, {purpose:"api_key.secret",tenantId:a.tenantId}),readStoredSecret(saved.previousSecret, {purpose:"api_key.secret",tenantId:a.tenantId})];
      if(!results.every(result=>live.includes(result.secret)))issues.push(`Concurrent rotations (${enforcement==="true"?"restricted":"legacy"}) both report success, but one returned secret is absent from current/previous storage; the stale original secret survives as previous instead.`);
      if(strict) {
        assert.ok(results.every(result=>live.includes(result.secret)),"Latest two successful rotations must be current and previous");
        assert.ok(!live.includes(key.secret),"Only the immediate predecessor survives repeated rotation");
        assert.ok(isSealedForCurrentWrite(saved.secret) && isSealedForCurrentWrite(saved.previousSecret),"Both secrets sealed under the current key, including legacy predecessor");
        assert.ok(new Date(saved.previousSecretExpiresAt).getTime()>Date.now()+23*3600_000,"Existing 24-hour grace retained");
        assert.ok(results.every(result=>!('previousSecret' in result)),"Never return a previous secret");
        const response=await scoped(()=>listApiKeysForTenant(user));
        assert.ok(response.every(item=>!('secret'in item)&&!('previousSecret'in item)),"Lists never expose credentials");
        for(const secret of results.map(result=>result.secret))await scoped(()=>authenticateApiKeyRequest(new Request('http://localhost/api/v1/leads',{headers:{authorization:`Bearer ${key.id}.${secret}`}}),{method:'GET',path:'/api/v1/leads',rawBody:''}));
        const before=await one('select secret,"previousSecret","updatedAt" from "ApiKey" where id=$1',[key.id]);
        await target.query(`create function comm_p0_key_audit_fault() returns trigger language plpgsql as $$ begin raise exception 'injected rotation audit failure'; end $$;
          create trigger comm_p0_key_audit_fault before insert on "AuditLog" for each row execute function comm_p0_key_audit_fault()`);
        try {await assert.rejects(scoped(()=>rotateApiKeyForTenant(user,key.id)),/injected rotation audit failure/);}
        finally {await target.query('drop trigger comm_p0_key_audit_fault on "AuditLog"; drop function comm_p0_key_audit_fault()');}
        const after=await one('select secret,"previousSecret","updatedAt" from "ApiKey" where id=$1',[key.id]);
        assert.ok(JSON.stringify(before)===JSON.stringify(after),"Audit failure rolls back credential rotation");
        await runWithTenantContext({tenantId:b.tenantId,userId:b.id,roleId:null},async()=>{
          await rotateApiKeyForTenant(user,key.id);assert.equal(getTenantContext()?.tenantId,b.tenantId);
        });
        const foreign=randomUUID();ids.push(foreign);
        await target.query('insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,\'{}\',$5,now())',[foreign,b.tenantId,`${marker} foreign ${foreign}`,sealSecret(randomUUID(), {purpose:"api_key.secret",tenantId:b.tenantId}),b.id]);
        await assert.rejects(scoped(()=>rotateApiKeyForTenant(user,foreign)),/API_KEY_NOT_FOUND/);
        await assert.rejects(scoped(()=>rotateApiKeyForTenant({...user,isImpersonating:true},key.id)),/IMPERSONATION_BLOCKED/);
        const audits=(await target.query('select "userId",before,after,diff from "AuditLog" where "entityId"=$1',[key.id])).rows;
        assert.ok(audits.length>=3 && audits.every(row=>row.userId===a.id),"Each committed rotation has real-user audit");
        assert.ok(audits.every(row=>!JSON.stringify(row).match(/previousSecret"|"secret":/)),"Audit snapshots exclude current/previous plaintext/ciphertext");
      }
    }
    if(strict) {
      process.env.ENFORCE_TENANT_RLS="true";
      const key=await make();
      const beforeWait=JSON.stringify(await one('select secret,"previousSecret","updatedAt" from "ApiKey" where id=$1',[key.id]));
      await target.query('begin');await target.query('select id from "ApiKey" where id=$1 for update',[key.id]);
      const pending=Promise.allSettled([runWithTenantContext({tenantId:b.tenantId,userId:b.id,roleId:null},async()=>{
        try{await rotateApiKeyForTenant(user,key.id);}finally{assert.equal(getTenantContext()?.tenantId,b.tenantId);}
      })]);
      let seen=false;
      try {
        for(let i=0;i<200;i++) {
          await target.query('select pg_stat_clear_snapshot()');
          if(Number((await one(`select count(*) n from pg_stat_activity where pid<>pg_backend_pid() and wait_event_type='Lock' and query like '%"ApiKey"%'`)).n)>0){seen=true;break;}
          await new Promise(resolve=>setTimeout(resolve,10));
        }
        assert.ok(seen,"Actual rotation waits before saved-admin recheck");
        await target.query(`update "Role" set permissions='{}' where id=$1`,[actorRole]);
      } finally {await target.query('commit');}
      try {
        const [outcome]=await pending;assert.ok(outcome.status==="rejected" && outcome.reason.message==="FORBIDDEN","Admin removal during key wait refuses rotation");
        assert.ok(beforeWait===JSON.stringify(await one('select secret,"previousSecret","updatedAt" from "ApiKey" where id=$1',[key.id])));
      } finally {await target.query('update "Role" set permissions=$1 where id=$2',[{modules:{admin:"full"}},actorRole]);}
      await assert.rejects(scoped(()=>rotateApiKeyForTenant({...user,isPlatformAdmin:true},key.id)),/FORBIDDEN/);
      await assert.rejects(scoped(()=>rotateApiKeyForTenant({...user,id:randomUUID()},key.id)),/FORBIDDEN/);
      const ownerSlot=await getPool().connect(),runtimeSlot=await getRuntimePool().connect();
      try{await scoped(()=>rotateApiKeyForTenant(user,key.id));}finally{ownerSlot.release();runtimeSlot.release();}
      await checkApiKeyApprovals({target,runtimeRole,a,b});
      console.log("PASS: B14 real concurrent key rotations serialize current/previous secrets, legacy encryption and 24h grace, bearer proof/redacted lists and audits, audit-failure rollback, exact tenant/parent/impersonation guards and limited pools. Both runtime modes; A04 requester completion checked separately in the same fixture.");
    }
  } finally {
    await target.query('rollback');await target.query('drop trigger if exists comm_p0_key_audit_fault on "AuditLog"; drop function if exists comm_p0_key_audit_fault()');
    await target.query('delete from "AuditLog" where "entityId"=any($1)',[ids]);await target.query('delete from "ApiKey" where id=any($1)',[ids]);
    if(feature)await target.query('update "TenantFeature" set "apiAccessEnabled"=$1 where "tenantId"=$2',[feature.apiAccessEnabled,a.tenantId]);else await target.query('delete from "TenantFeature" where id=$1',[featureId]);
    await target.query('update "Role" set permissions=$1 where id=$2',[oldPermissions,actorRole]);
    if(flag===undefined)delete process.env.ENFORCE_TENANT_RLS;else process.env.ENFORCE_TENANT_RLS=flag;
  }
  return issues.length?{passed:[] as string[],findings:[{id:"B14",boundary:"API-key concurrent secret rotation",observed:issues.join(' ')}]}:{passed:["B14 concurrent rotations preserve the latest returned secret and immediate predecessor in both runtime modes."],findings:[]};
}
export async function checkApiKeyAdministration(input:Input) {await auditApiKeyAdministration(input,true);}
