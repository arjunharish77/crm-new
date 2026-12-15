// Real generated PostgreSQL fixture only. No IdP/provider/network sends or normal CRM data.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { getPool, getRuntimePool } from "../../src/lib/db/pool";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { createScimUser, replaceScimUser, patchScimUser, deleteScimUser, createScimGroup, replaceScimGroup, patchScimGroup, deleteScimGroup, type ScimContext } from "../../src/lib/server/scim";
import { sealSecret } from "../../src/lib/server/secret-encryption";

type Subject = { id: string; tenantId: string };
export async function checkScimMutations({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query('select current_database() db')).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const flag = process.env.ENFORCE_TENANT_RLS, key = randomUUID(), rep = randomUUID(), other = randomUUID(), admin = randomUUID(), sales = randomUUID();
  const marker = `Generated B13 ${randomUUID()}`, users: string[] = [], teams: string[] = [], sessions: string[] = [];
  const one = async (sql: string, args: unknown[] = []) => (await target.query(sql, args)).rows[0];
  const feature = await one('select * from "TenantFeature" where "tenantId"=$1', [a.tenantId]), featureId = randomUUID();
  const limits = await one('select * from "TenantUsageLimit" where "tenantId"=$1', [a.tenantId]);
  const cleanupTables = ["Notification", "DomainEventOutbox"];
  const retainedAlerts = (await target.query('select * from "TenantUsageAlert" where "tenantId"=$1',[a.tenantId])).rows;
  const retained = new Map<string, string[]>();
  for (const table of cleanupTables) retained.set(table, (await target.query(`select id from "${table}" where "tenantId"=$1`, [a.tenantId])).rows.map(r => r.id));
  const ctx: ScimContext = { tenantId: a.tenantId, actorId: key, writeActor: { id: a.id, tenantId: a.tenantId, apiKeyId: key, changeSource: { kind: "SCIM", id: key, label: marker } } };
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  const invoke = <T>(work: () => Promise<T>) => empty(work);
  const patch = (id: string, name: string) => patchScimUser(ctx, id, [{ op: "replace", path: "displayName", value: name }]);
  async function fingerprint() {
    const state = [];
    for (const table of ["User", "Team", "TeamMember", "SalesGroupMember", "ScimSyncLog", "UserSession", "PasswordResetToken", "TrustedDevice", "AuditLog"]) {
      state.push((await target.query(`select * from "${table}" where "tenantId"=$1 order by id`, [a.tenantId])).rows);
    }
    return createHash("sha256").update(JSON.stringify(state)).digest("hex");
  }
  async function fault(table: string, work: () => Promise<unknown>, skip = false) {
    const before = await fingerprint();
    await target.query(`create function comm_p0_scim_fault() returns trigger language plpgsql as $$ begin ${skip ? 'return null;' : "raise exception 'injected SCIM required write failure';"} end $$;
      create trigger comm_p0_scim_fault before insert or update or delete on "${table}" for each row execute function comm_p0_scim_fault()`);
    try { await assert.rejects(invoke(work), skip ? /not persisted|INSERT_FAILED|AUDIT_ACTOR_SCOPE_INVALID|TEAM_DELETE_NOT_PERSISTED/ : /injected SCIM required write failure/, `Fault at ${table}, skipped=${skip}`); }
    finally { await target.query(`drop trigger comm_p0_scim_fault on "${table}"; drop function comm_p0_scim_fault()`); }
    assert.equal(await fingerprint(), before, `SCIM rolls back every required effect when ${table} fails`);
  }
  try {
    // SELECT FOR SHARE/UPDATE needs a write privilege in PostgreSQL; fixture-only CRM grants.
    await target.query(`grant select,insert,update,delete on "User","Role","Team","TeamMember","SalesGroup","SalesGroupMember","ScimSyncLog","AuditLog","UserSession","PasswordResetToken","TrustedDevice","TenantUsageLimit" to "${runtimeRole}";
      grant select,update on "Tenant","TenantFeature","ApiKey" to "${runtimeRole}"`);
    if (feature) await target.query('update "TenantFeature" set "apiAccessEnabled"=true where "tenantId"=$1', [a.tenantId]);
    else await target.query('insert into "TenantFeature" (id,"tenantId","apiAccessEnabled","updatedAt") values ($1,$2,true,now())', [featureId,a.tenantId]);
    await target.query('insert into "ApiKey" (id,"tenantId",name,secret,permissions,"createdBy","updatedAt") values ($1,$2,$3,$4,\'{"users":"full"}\',$5,now())', [key,a.tenantId,marker,sealSecret(randomUUID(), {purpose:"api_key.secret",tenantId:a.tenantId}),a.id]);
    for (const [id, permissions] of [[rep,{}],[other,{}],[admin,{modules:{admin:"full"}}]] as const) await target.query('insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,$4,now())', [id,a.tenantId,`${marker} ${id}`,permissions]);
    await target.query('insert into "SalesGroup" (id,"tenantId",name,"updatedAt") values ($1,$2,$3,now())', [sales,a.tenantId,marker]);
    for (const enforcement of ["false", "true"]) {
      process.env.ENFORCE_TENANT_RLS = enforcement;
      const first = await invoke(() => createScimUser(ctx, { userName: `${randomUUID()}@test.invalid`,displayName:marker,roles:[{value:`${marker} ${rep}`}],active:false,externalId:`${marker} ${enforcement}` }));
      users.push(first.id); assert.equal(first.active,false);
      const second = await invoke(() => createScimUser(ctx, { userName: `${randomUUID()}@test.invalid`,displayName:marker,roles:[{value:`${marker} ${rep}`}],active:false })); users.push(second.id);
      const sid=randomUUID(); sessions.push(sid);
      await target.query('insert into "UserSession" (id,"userId","tenantId","expiresAt") values ($1,$2,$3,now()+interval \'1 hour\')',[sid,first.id,a.tenantId]);
      const reset=randomUUID(), device=randomUUID();
      await target.query('insert into "TrustedDevice" (id,"userId","tenantId","tokenHash","expiresAt") values ($1,$2,$3,$4,now()+interval \'1 hour\')',[device,first.id,a.tenantId,randomUUID()]);
      await target.query('insert into "PasswordResetToken" (id,"userId","tenantId","tokenHash","expiresAt","createdBy") values ($1,$2,$3,$4,now()+interval \'1 hour\',$5)',[reset,first.id,a.tenantId,randomUUID(),a.id]);
      await fault("ScimSyncLog",()=>patch(first.id,`${marker} rollback`));
      await fault("AuditLog",()=>patch(first.id,`${marker} rollback`));
      await fault("ScimSyncLog",()=>patch(first.id,`${marker} skipped`),true);
      const newEmail=`${randomUUID()}@test.invalid`;
      await fault("UserSession",()=>patchScimUser(ctx,first.id,[{op:"replace",path:"userName",value:newEmail}]));
      const updated=await invoke(()=>replaceScimUser(ctx,first.id,{userName:newEmail,displayName:marker,active:true,roles:[{value:`${marker} ${other}`}],externalId:`${marker} ${enforcement}`}));
      assert.equal(updated.userName,newEmail); assert.equal(updated.active,true);
      assert.equal(await one('select id from "TrustedDevice" where id=$1',[device]),undefined);
      assert.ok((await one('select "revokedAt" from "UserSession" where id=$1',[sid])).revokedAt);
      assert.ok(new Date((await one('select "expiresAt" from "PasswordResetToken" where id=$1',[reset])).expiresAt).getTime()<=Date.now());
      const group=await invoke(()=>createScimGroup(ctx,{displayName:marker,members:[{value:first.id},{value:first.id}]})); teams.push(group.id); assert.equal(group.members.length,1);
      await target.query('update "Team" set "defaultRoleId"=$1,"defaultSalesGroupId"=$2 where id=$3',[other,sales,group.id]);
      await fault("SalesGroupMember",()=>patchScimGroup(ctx,group.id,[{op:"add",path:"members",value:[{value:second.id}]}]));
      await fault("ScimSyncLog",()=>deleteScimGroup(ctx,group.id));
      await fault("Team",()=>deleteScimGroup(ctx,group.id),true);
      await fault("TeamMember",()=>patchScimGroup(ctx,group.id,[{op:"remove",path:"members",value:[{value:first.id}]}]),true);
      await fault("SalesGroupMember",()=>patchScimGroup(ctx,group.id,[{op:"add",path:"members",value:[{value:second.id}]}]),true);
      const mapped=await invoke(()=>patchScimGroup(ctx,group.id,[{op:"add",path:"members",value:[{value:second.id}]}])); assert.equal(mapped.members.length,2);
      assert.equal((await one('select "roleId" from "User" where id=$1',[second.id])).roleId,other);
      assert.ok(await one('select id from "SalesGroupMember" where "groupId"=$1 and "userId"=$2',[sales,second.id]));
      const prior=await fingerprint();
      await assert.rejects(invoke(()=>replaceScimGroup(ctx,group.id,{displayName:`${marker} rejected`,members:[{value:b.id}]})),/Member.*workspace/);
      assert.equal(await fingerprint(),prior);
      const changed=await invoke(()=>replaceScimGroup(ctx,group.id,{displayName:marker,externalId:`${marker} ${enforcement}`,members:[{value:second.id}]})); assert.deepEqual(changed.members.map(m=>m.value),[second.id]);
      await Promise.all([invoke(()=>patchScimGroup(ctx,group.id,[{op:"add",path:"members",value:[{value:first.id}]}])),invoke(()=>patchScimGroup(ctx,group.id,[{op:"add",path:"members",value:[{value:first.id}]}]))]);
      assert.equal(Number((await one('select count(*) n from "TeamMember" where "teamId"=$1',[group.id])).n),2);
      await fault("ScimSyncLog",()=>deleteScimUser(ctx,first.id));
      await invoke(()=>deleteScimUser(ctx,first.id));
      const removed=await one('select status,"deletedAt","deletedBy" from "User" where id=$1',[first.id]);
      assert.equal(removed.deletedBy,a.id); assert.equal(removed.status,"INACTIVE"); assert.ok(removed.deletedAt);
      await assert.rejects(invoke(()=>patch(first.id,marker)),{status:404});
      await assert.rejects(invoke(()=>patch(b.id,marker)),{status:404});
      await invoke(()=>deleteScimGroup(ctx,group.id));
      assert.equal(await one('select id from "TeamMember" where "teamId"=$1',[group.id]),undefined);
      await invoke(()=>deleteScimUser(ctx,second.id));
    }
    // Administrator protections and default-role/default-sales reference isolation.
    const boss=randomUUID();users.push(boss);
    await target.query('insert into "User" (id,"tenantId",name,email,password,"roleId","updatedAt") values ($1,$2,$3,$4,\'not-a-login\',$5,now())',[boss,a.tenantId,marker,`${boss}@test.invalid`,admin]);
    await assert.rejects(invoke(()=>patchScimUser(ctx,boss,[{op:"replace",path:"userName",value:`${randomUUID()}@test.invalid`}])),{status:403});
    await assert.rejects(invoke(()=>createScimUser(ctx,{userName:`${randomUUID()}@test.invalid`,roles:[{value:`${marker} ${admin}`}]})),{status:403});
    await invoke(()=>replaceScimUser(ctx,boss,{userName:`${boss}@test.invalid`,roles:[{value:`${marker} ${rep}`}]}));
    assert.equal((await one('select "roleId" from "User" where id=$1',[boss])).roleId,admin);
    const own=await invoke(()=>createScimGroup(ctx,{displayName:marker}));teams.push(own.id);
    const foreignRole=(await one('select "roleId" from "User" where id=$1',[b.id])).roleId;
    await target.query('update "Team" set "defaultRoleId"=$1 where id=$2',[foreignRole,own.id]);
    const beforeForeign=await fingerprint();
    await assert.rejects(invoke(()=>patchScimGroup(ctx,own.id,[{op:"add",path:"members",value:[{value:boss}]}])),/Group role.*workspace/);assert.equal(await fingerprint(),beforeForeign);
    await target.query('update "Team" set "defaultRoleId"=null where id=$1',[own.id]);
    // Reuse existing seat policy inside the whole SCIM unit: no partial user/log on refusal.
    await target.query('insert into "TenantUsageLimit" ("tenantId","maxActiveUsers") values ($1,1) on conflict ("tenantId") do update set "maxActiveUsers"=1',[a.tenantId]);
    try {
      const beforeQuota=await fingerprint();
      await assert.rejects(invoke(()=>createScimUser(ctx,{userName:`${randomUUID()}@test.invalid`,roles:[{value:`${marker} ${rep}`}]})),/USAGE_LIMIT_REACHED/);
      assert.equal(await fingerprint(),beforeQuota);
      const inactive=await invoke(()=>createScimUser(ctx,{userName:`${randomUUID()}@test.invalid`,roles:[{value:`${marker} ${rep}`}],active:false}));users.push(inactive.id);
      await assert.rejects(invoke(()=>patchScimUser(ctx,inactive.id,[{op:"replace",path:"active",value:true}])),/USAGE_LIMIT_REACHED/);
      assert.equal((await one('select status from "User" where id=$1',[inactive.id])).status,"INACTIVE");
    } finally {
      if(limits)await target.query('update "TenantUsageLimit" set "maxActiveUsers"=$1 where "tenantId"=$2',[limits.maxActiveUsers,a.tenantId]);
      else await target.query('delete from "TenantUsageLimit" where "tenantId"=$1',[a.tenantId]);
    }
    for(const assignment of ['"isActive"=false', `"expiresAt"=now()-interval '1 day'`, `"createdBy"='${b.id}'`]) {
      await target.query(`update "ApiKey" set ${assignment} where id=$1`,[key]);
      await assert.rejects(invoke(()=>patch(boss,marker)),{status:403});
      await target.query('update "ApiKey" set "isActive"=true,"expiresAt"=null,"createdBy"=$1 where id=$2',[a.id,key]);
    }
    // The saved key must still authorize writes after waiting, with foreign parent restored.
    await target.query('begin');await target.query("select pg_advisory_xact_lock(hashtextextended($1,0))",[`tenant-seats:${a.tenantId}`]);
    const waiting=runWithTenantContext({tenantId:b.tenantId,userId:b.id,roleId:null},async()=>{
      await assert.rejects(patchScimGroup(ctx,own.id,[{op:"replace",path:"displayName",value:`${marker} revoked` }]),{status:403});
      assert.equal(getTenantContext()?.tenantId,b.tenantId);
    });
    try {
      let seen=false;
      for(let i=0;i<100;i++) {
        await target.query("select pg_stat_clear_snapshot()");
        if(Number((await one("select count(*) n from pg_stat_activity where pid<>pg_backend_pid() and wait_event='advisory' and query like '%pg_advisory_xact_lock%'")).n)>0){seen=true;break;}
        await new Promise(resolve=>setTimeout(resolve,10));
      }
      assert.ok(seen,"SCIM request really waits for the tenant seat lock");
      await target.query('update "ApiKey" set permissions=\'{"users":{"read":true}}\' where id=$1',[key]);
    } finally {await target.query('commit');await waiting;}
    assert.equal((await one('select name from "Team" where id=$1',[own.id])).name,marker);
    await target.query('update "ApiKey" set permissions=\'{"users":"full"}\' where id=$1',[key]);
    const ownerSlot=await getPool().connect(),runtimeSlot=await getRuntimePool().connect();
    try { await invoke(()=>patch(boss,marker)); } finally {ownerSlot.release();runtimeSlot.release();}
    const audits=(await target.query('select "userId",metadata,after from "AuditLog" where metadata->>\'apiKeyId\'=$1',[key])).rows;
    assert.ok(audits.length>=10);assert.ok(audits.every(row=>row.userId===a.id && row.metadata.source.kind==="SCIM"));
    assert.ok(audits.every(row=>!JSON.stringify(row.after).includes('password')));
    console.log("PASS: B13 actual SCIM user/group create/PUT/PATCH/delete, duplicate adds/default mappings/admin and foreign-reference protections; required log/audit/session/mapping and skipped-write rollback; real actor/deletion metadata; concurrent group adds, lock-wait permission recheck, parent restoration and limited pools. Both runtime modes; no IdP/provider or production activation.");
  } finally {
    await target.query('rollback');
    for(const table of ["User","Team","TeamMember","ScimSyncLog","AuditLog","UserSession","SalesGroupMember"])await target.query(`drop trigger if exists comm_p0_scim_fault on "${table}"`);
    await target.query('drop function if exists comm_p0_scim_fault()');
    await target.query('delete from "TeamMember" where "teamId"=any($1)',[teams]);await target.query('delete from "Team" where id=any($1)',[teams]);
    for(const table of ["SalesGroupMember","UserSession","PasswordResetToken","TrustedDevice"])await target.query(`delete from "${table}" where "userId"=any($1)`,[users]);
    await target.query('delete from "ScimSyncLog" where "resourceId"=any($1)',[[...users,...teams]]);
    await target.query('delete from "AuditLog" where metadata->>\'apiKeyId\'=$1',[key]);
    await target.query('delete from "User" where id=any($1)',[users]);await target.query('delete from "Role" where id=any($1)',[[rep,other,admin]]);await target.query('delete from "SalesGroup" where id=$1',[sales]);await target.query('delete from "ApiKey" where id=$1',[key]);
    if(feature)await target.query('update "TenantFeature" set "apiAccessEnabled"=$1 where "tenantId"=$2',[feature.apiAccessEnabled,a.tenantId]);else await target.query('delete from "TenantFeature" where id=$1',[featureId]);
    for(const table of cleanupTables)await target.query(`delete from "${table}" where "tenantId"=$1 and not(id=any($2))`,[a.tenantId,retained.get(table)]);
    await target.query('delete from "TenantUsageAlert" where "tenantId"=$1',[a.tenantId]);
    for(const row of retainedAlerts)await target.query('insert into "TenantUsageAlert" ("tenantId",metric,period,level,"sentAt") values ($1,$2,$3,$4,$5)',[a.tenantId,row.metric,row.period,row.level,row.sentAt]);
    if(limits)assert.deepEqual(await one('select * from "TenantUsageLimit" where "tenantId"=$1',[a.tenantId]),limits);
    if(flag===undefined)delete process.env.ENFORCE_TENANT_RLS;else process.env.ENFORCE_TENANT_RLS=flag;
  }
}
