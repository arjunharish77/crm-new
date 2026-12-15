import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { requestApiKeyRotationForTenant, rotateApiKeyForTenant } from "../../src/lib/repositories/api-keys-postgres";
import { approvePrivilegedActionRequest, rejectPrivilegedActionRequest, listPrivilegedActionRequests } from "../../src/lib/server/privileged-actions";
import { sealSecret } from "../../src/lib/server/secret-encryption";

type Subject={id:string;tenantId:string};
export async function checkApiKeyApprovals({target,runtimeRole,a,b}:{target:Client;runtimeRole:string;a:Subject;b:Subject}) {
  const flag=process.env.ENFORCE_TENANT_RLS, policyId=randomUUID(), approver={id:randomUUID(),tenantId:a.tenantId}, keys:string[]=[];
  const one=async(sql:string,args:unknown[]=[]) => (await target.query(sql,args)).rows[0];
  const savedPolicy=await one('select id,"privilegedActionApprovalRequired" from "SecurityPolicy" where "tenantId"=$1',[a.tenantId]);
  const role=(await one('select "roleId" from "User" where id=$1',[a.id])).roleId;
  const scoped=<T>(subject:Subject,work:()=>Promise<T>)=>runWithTenantContext({tenantId:subject.tenantId,userId:subject.id,roleId:null},work);
  const keyState=async(id:string)=>JSON.stringify(await one('select secret,"previousSecret","previousSecretExpiresAt","updatedAt" from "ApiKey" where id=$1',[id]));
  async function key() {
    const id=randomUUID();keys.push(id);
    await target.query('insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,\'{}\',$5,now())',[id,a.tenantId,`Generated approved rotation ${id}`,sealSecret(randomUUID(), {purpose:"api_key.secret",tenantId:a.tenantId}),a.id]);return id;
  }
  async function auditFault(work:()=>Promise<unknown>) {
    await target.query(`create function comm_p0_key_approval_fault() returns trigger language plpgsql as $$ begin raise exception 'injected approval audit failure'; end $$;
      create trigger comm_p0_key_approval_fault before insert on "AuditLog" for each row execute function comm_p0_key_approval_fault()`);
    try {await assert.rejects(work(),/injected approval audit failure/);}
    finally {await target.query('drop trigger comm_p0_key_approval_fault on "AuditLog"; drop function comm_p0_key_approval_fault()');}
  }
  try {
    await target.query(`grant select,insert,update,delete on "PrivilegedActionRequest","SecurityPolicy" to "${runtimeRole}"`);
    await target.query('insert into "User" (id,"tenantId",name,email,password,"roleId","updatedAt") values ($1,$2,\'Generated approver\',$3,\'not-a-login\',$4,now())',[approver.id,a.tenantId,`${approver.id}@test.invalid`,role]);
    if(savedPolicy)await target.query('update "SecurityPolicy" set "privilegedActionApprovalRequired"=true where id=$1',[savedPolicy.id]);
    else await target.query('insert into "SecurityPolicy" (id,"tenantId","privilegedActionApprovalRequired","updatedAt") values ($1,$2,true,now())',[policyId,a.tenantId]);
    for(const enforcement of ["false","true"]) {
      process.env.ENFORCE_TENANT_RLS=enforcement;
      const id=await key(),before=await keyState(id);
      await assert.rejects(scoped(a,()=>rotateApiKeyForTenant(a,id)),/ROTATION_APPROVAL_REQUIRED/);
      const request=await scoped(a,()=>requestApiKeyRotationForTenant(a,id));
      const duplicate=await scoped(a,()=>requestApiKeyRotationForTenant(a,id));assert.equal(request.requestId,duplicate.requestId);
      await assert.rejects(scoped(a,()=>approvePrivilegedActionRequest(a,request.requestId)),/CANNOT_APPROVE_OWN_REQUEST/);
      await assert.rejects(scoped(b,()=>approvePrivilegedActionRequest(b,request.requestId)),/FORBIDDEN/);
      await auditFault(()=>scoped(approver,()=>approvePrivilegedActionRequest(approver,request.requestId)));
      assert.equal((await one('select status from "PrivilegedActionRequest" where id=$1',[request.requestId])).status,"PENDING");
      const approved=await scoped(approver,()=>approvePrivilegedActionRequest(approver,request.requestId));assert.equal(approved.status,"APPROVED");
      assert.ok(await keyState(id)===before,"Approval does not generate or mutate the secret");
      assert.ok(!('secret'in approved),"Approver never receives a secret");
      await assert.rejects(scoped(approver,()=>rotateApiKeyForTenant(approver,id,request.requestId)),/REQUEST_NOT_APPROVED/);
      await auditFault(()=>scoped(a,()=>rotateApiKeyForTenant(a,id,request.requestId)));
      assert.ok(await keyState(id)===before,"Failed completion restores old credential");
      assert.equal((await one('select status from "PrivilegedActionRequest" where id=$1',[request.requestId])).status,"APPROVED");
      await target.query(`create function comm_p0_key_claim_skip() returns trigger language plpgsql as $$ begin if new.status='EXECUTED' then return null; end if; return new; end $$;
        create trigger comm_p0_key_claim_skip before update on "PrivilegedActionRequest" for each row execute function comm_p0_key_claim_skip()`);
      try{await assert.rejects(scoped(a,()=>rotateApiKeyForTenant(a,id,request.requestId)),/REQUEST_NOT_APPROVED/);}
      finally{await target.query('drop trigger comm_p0_key_claim_skip on "PrivilegedActionRequest"; drop function comm_p0_key_claim_skip()');}
      assert.ok(await keyState(id)===before,"Skipped approval consumption rolls back the rotated key");
      const claimed=await Promise.allSettled([scoped(a,()=>rotateApiKeyForTenant(a,id,request.requestId)),scoped(a,()=>rotateApiKeyForTenant(a,id,request.requestId))]);
      assert.equal(claimed.filter(result=>result.status==="fulfilled").length,1,"One requester completion wins");
      assert.ok(await keyState(id)!==before,"Only requester completion changes credentials");
      const saved=await one('select status,"executedAt",payload from "PrivilegedActionRequest" where id=$1',[request.requestId]);
      assert.equal(saved.status,"EXECUTED");assert.ok(saved.executedAt);assert.deepEqual(Object.keys(saved.payload),["keyVersion"]);
      await assert.rejects(scoped(a,()=>rotateApiKeyForTenant(a,id,request.requestId)),/REQUEST_NOT_APPROVED/);
      const stale=await scoped(a,()=>requestApiKeyRotationForTenant(a,id));await scoped(approver,()=>approvePrivilegedActionRequest(approver,stale.requestId));
      await target.query('update "ApiKey" set secret=$1 where id=$2',[sealSecret(randomUUID(), {purpose:"api_key.secret",tenantId:a.tenantId}),id]);
      const changed=await keyState(id);
      await assert.rejects(scoped(a,()=>rotateApiKeyForTenant(a,id,stale.requestId)),/ROTATION_APPROVAL_STALE/);assert.ok(await keyState(id)===changed);
      const fresh=await scoped(a,()=>requestApiKeyRotationForTenant(a,id));assert.notEqual(fresh.requestId,stale.requestId);
      const decisions=await Promise.allSettled([scoped(approver,()=>approvePrivilegedActionRequest(approver,fresh.requestId)),scoped(approver,()=>rejectPrivilegedActionRequest(approver,fresh.requestId))]);
      assert.equal(decisions.filter(result=>result.status==="fulfilled").length,1,"One terminal decision wins");
      const disabledKey=await key();
      const rejectWhenDisabled=await scoped(a,()=>requestApiKeyRotationForTenant(a,disabledKey));
      await target.query('update "TenantFeature" set "apiAccessEnabled"=false where "tenantId"=$1',[a.tenantId]);
      try {
        await assert.rejects(scoped(approver,()=>approvePrivilegedActionRequest(approver,rejectWhenDisabled.requestId)),/FEATURE_DISABLED/);
        await scoped(approver,()=>rejectPrivilegedActionRequest(approver,rejectWhenDisabled.requestId));
        assert.equal((await one('select status from "PrivilegedActionRequest" where id=$1',[rejectWhenDisabled.requestId])).status,"REJECTED");
      } finally {await target.query('update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1',[a.tenantId]);}
      const listed=await scoped(a,()=>listPrivilegedActionRequests({tenantId:a.tenantId},undefined,a.id));
      assert.ok(listed.every(row=>row.requestedBy===a.id && row.targetType==="API_KEY" && ["PENDING","APPROVED"].includes(row.status)));
    }
    console.log("PASS: A04 requester-completed approved key rotation: real pending/deduped/deferred approval, distinct saved admin, no secret to approver/storage, one-winner completion/decision, replay/wrong requester/tenant/stale-key denial and audit rollback in both modes. Existing approval table reused; no new service credential.");
  } finally {
    await target.query('drop trigger if exists comm_p0_key_claim_skip on "PrivilegedActionRequest"; drop function if exists comm_p0_key_claim_skip()');
    await target.query('drop trigger if exists comm_p0_key_approval_fault on "AuditLog"; drop function if exists comm_p0_key_approval_fault()');
    await target.query('delete from "AuditLog" where "entityId"=any($1)',[keys]);await target.query('delete from "PrivilegedActionRequest" where "targetId"=any($1)',[keys]);await target.query('delete from "ApiKey" where id=any($1)',[keys]);
    await target.query('delete from "User" where id=$1',[approver.id]);
    if(savedPolicy)await target.query('update "SecurityPolicy" set "privilegedActionApprovalRequired"=$1 where id=$2',[savedPolicy.privilegedActionApprovalRequired,savedPolicy.id]);else await target.query('delete from "SecurityPolicy" where id=$1',[policyId]);
    if(flag===undefined)delete process.env.ENFORCE_TENANT_RLS;else process.env.ENFORCE_TENANT_RLS=flag;
  }
}
