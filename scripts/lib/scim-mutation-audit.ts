// Expanded generated fixture audit. No provider, IdP or normal data is used.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { patchScimUser, createScimGroup } from "../../src/lib/server/scim";
import { sealSecret } from "../../src/lib/server/secret-encryption";

type Subject={id:string;tenantId:string};
export async function auditScimMutations({target,runtimeRole,a,b}:{target:Client;runtimeRole:string;a:Subject;b:Subject}) {
  assert.match(runtimeRole,/^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query('select current_database() db')).rows[0].db,/^comm_p0_check_[a-f0-9]+$/);
  const flag=process.env.ENFORCE_TENANT_RLS, key=randomUUID(), role=randomUUID(), user=randomUUID(), marker=`Generated B13 ${randomUUID()}`;
  const feature=(await target.query('select * from "TenantFeature" where "tenantId"=$1',[a.tenantId])).rows[0], featureId=randomUUID();
  const ctx={tenantId:a.tenantId,actorId:key,writeActor:{id:a.id,tenantId:a.tenantId,apiKeyId:key,changeSource:{kind:"SCIM" as const,id:key,label:marker}}};
  const scoped=<T>(work:()=>Promise<T>)=>runWithTenantContext({tenantId:a.tenantId,userId:null,roleId:null},work);
  const issues:string[]=[];
  try {
    await target.query(`grant select,insert,update,delete on "User","Role","Team","TeamMember","ScimSyncLog","AuditLog" to "${runtimeRole}";
      grant select on "ApiKey","Tenant","TenantFeature","TenantUsageLimit","TenantUsageAlert","SalesGroup","SalesGroupMember" to "${runtimeRole}"`);
    if(feature)await target.query('update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1',[a.tenantId]);
    else await target.query('insert into "TenantFeature" (id,"tenantId","apiAccessEnabled","updatedAt") values ($1,$2,true,now())',[featureId,a.tenantId]);
    await target.query('insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,\'{"users":"full"}\',$5,now())',[key,a.tenantId,marker,sealSecret(randomUUID(), {purpose:"api_key.secret",tenantId:a.tenantId}),a.id]);
    await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,\'{}\',now())',[role,a.tenantId,marker]);
    await target.query('insert into "User" (id,"tenantId",name,email,password,"roleId","updatedAt") values ($1,$2,\'Before B13\',$3,\'generated-not-login\',$4,now())',[user,a.tenantId,`${user}@test.invalid`,role]);
    await target.query(`create function comm_p0_scim_audit_fault() returns trigger language plpgsql as $$ begin
      if new."externalId"='reject-generated-b13' then raise exception 'injected B13 external failure'; end if; return new; end $$;
      create trigger comm_p0_scim_audit_fault before update on "User" for each row execute function comm_p0_scim_audit_fault()`);
    process.env.ENFORCE_TENANT_RLS="true";
    await assert.rejects(scoped(()=>patchScimUser(ctx,user,[{op:"replace",path:"displayName",value:"After B13"},{op:"replace",path:"externalId",value:"reject-generated-b13"}])),/injected B13 external failure/);
    if((await target.query('select name from "User" where id=$1',[user])).rows[0].name!=="Before B13")issues.push("A failed SCIM PATCH commits displayName before externalId fails, leaving a partial user update.");
    await target.query('drop trigger comm_p0_scim_audit_fault on "User"; drop function comm_p0_scim_audit_fault()');
    try {
      await scoped(()=>createScimGroup(ctx,{displayName:marker,members:[{value:b.id}]}));
      issues.push("SCIM group creation reports success after ignoring a rejected foreign-tenant member; the group persists without requested membership.");
    } catch(error) { assert.match(String((error as Error).message),/USER_NOT_FOUND|Member.*workspace|member.*tenant|User not found/i); }
    if(!issues.length)assert.equal((await target.query('select id from "Team" where name=$1',[marker])).rowCount,0);
  } finally {
    await target.query('drop trigger if exists comm_p0_scim_audit_fault on "User"; drop function if exists comm_p0_scim_audit_fault()');
    await target.query('delete from "TeamMember" where "teamId" in (select id from "Team" where name=$1)',[marker]);
    await target.query('delete from "Team" where name=$1',[marker]);
    await target.query('delete from "ScimSyncLog" where "resourceId"=$1 or payload::text like $2',[user,`%${marker}%`]);
    await target.query('delete from "AuditLog" where "entityId"=$1 or metadata->>\'apiKeyId\'=$2',[user,key]);
    await target.query('delete from "User" where id=$1',[user]);await target.query('delete from "Role" where id=$1',[role]);await target.query('delete from "ApiKey" where id=$1',[key]);
    if(feature)await target.query('update "TenantFeature" set "apiAccessEnabled"=$1 where "tenantId"=$2',[feature.apiAccessEnabled,a.tenantId]);else await target.query('delete from "TenantFeature" where id=$1',[featureId]);
    if(flag===undefined)delete process.env.ENFORCE_TENANT_RLS;else process.env.ENFORCE_TENANT_RLS=flag;
  }
  return issues.length?{passed:[] as string[],findings:[{id:"B13",boundary:"SCIM mutation atomicity and truthful group success",observed:issues.join(" ")}]}:{passed:["B13 failed user PATCH rolls back profile fields; foreign-member group creation is rejected without persisting a group."],findings:[]};
}
