// Generated local P0 fixture only. Calls real handlers/domain functions, no HTTP listener/provider.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { getTenantContext, runWithTenantContext } from "../../src/lib/db/tenant-context";
import { getPool, getRuntimePool } from "../../src/lib/db/pool";
import { query } from "../../src/lib/db/query";
import { verifyInboundWebhookRequest, runVerifiedInboundWebhookRequest, rotateInboundWebhookSecret, sendTestInboundWebhookPayload } from "../../src/lib/server/inbound-webhooks";
import { sealSecret } from "../../src/lib/server/secret-encryption";

type Subject={id:string;tenantId:string};
export async function checkInboundHmac({target,runtimeRole,a,b}:{target:Client;runtimeRole:string;a:Subject;b:Subject}) {
  assert.match(runtimeRole,/^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() as db")).rows[0].db,/^comm_p0_check_[a-f0-9]+$/);
  const previousFlag=process.env.ENFORCE_TENANT_RLS;
  const secrets={a:randomUUID(),b:randomUUID(),old:randomUUID()};
  const ids=[randomUUID(),randomUUID()],tenants=[a.tenantId,b.tenantId],key=randomUUID(),provider=randomUUID();
  const one=async(sql:string,args:unknown[]=[]) => (await target.query(sql,args)).rows[0];
  const headers=(secret:string,body:string,timestamp=String(Math.floor(Date.now()/1000)))=>({timestamp,signature:createHmac("sha256",secret).update(`${timestamp}.${body}`).digest("hex")});
  const parent=<T>(work:()=>Promise<T>)=>runWithTenantContext({tenantId:b.tenantId,userId:b.id,roleId:null,requestId:"B11-parent"},work);
  const empty=<T>(work:()=>Promise<T>)=>runWithTenantContext({tenantId:null,userId:null,roleId:null},work);
  // A signed request is remembered (signed-once.ts); this check sends the same one again within the second.
  const forgetRequests=()=>target.query('delete from "TelephonyWebhookNonce" where "tenantId"=any($1)',[tenants]);
  const clearEvents=async()=>{
    await target.query('delete from "InboundWebhookEvent" where "tenantId"=any($1)',[tenants]);
    await target.query('delete from "CaseInboundMessage" where "tenantId"=any($1)',[tenants]);
    await forgetRequests();
    await target.query('delete from "TenantModuleEntitlement" where "tenantId"=any($1) and "moduleKey" in (\'DATA_PLATFORM\',\'SERVICE_DESK\')',[tenants]);
    await target.query('delete from "AuditLog" where "entityType"=\'INBOUND_WEBHOOK_SECRET\' and "entityId"=any($1)',[ids]);
  };
  const fingerprint=async()=>{
    const rows=[];
    for(const table of ["InboundWebhookEvent","CaseInboundMessage","Lead"]) rows.push((await target.query(`select * from "${table}" where "tenantId"=any($1) order by id`,[tenants])).rows);
    return JSON.stringify(rows);
  };
  const config=(current=secrets.a)=>({currentSecret:sealSecret(current, {purpose:"inbound_webhook.secret",tenantId:a.tenantId}),previousSecret:sealSecret(secrets.old, {purpose:"inbound_webhook.secret",tenantId:a.tenantId}),previousSecretExpiresAt:new Date(Date.now()+60000).toISOString()});
  const request=(path:string,body:string,secret=secrets.a,extra:Record<string,string>={})=>{
    const h=headers(secret,body);
    return new Request(`http://localhost/api/integrations/inbound/${path}/${a.tenantId}`,{method:"POST",headers:{"content-type":"application/json","x-webhook-signature":h.signature,"x-webhook-timestamp":h.timestamp,...extra},body});
  };
  try {
    for(const table of ["InboundWebhookEvent","CaseInboundMessage","Lead"]) assert.equal((await target.query(`select 1 from "${table}" where "tenantId"=any($1)`,[tenants])).rowCount,0);
    await target.query(`grant select,insert,update,delete on "IntegrationSetting","InboundWebhookEvent","CaseInboundMessage","TenantModuleEntitlement" to "${runtimeRole}"; grant select on "CaseInboundAddress","PlatformModule","Tenant","Lead" to "${runtimeRole}"`);
    for(let i=0;i<2;i++) await target.query('insert into "IntegrationSetting" (id,"tenantId",type,config,"isActive") values ($1,$2,\'INBOUND_WEBHOOK\',$3,true)',[ids[i],tenants[i],config(i?secrets.b:secrets.a)]);
    const {POST:leadPost}=await import("../../src/app/api/integrations/inbound/leads/[tenantId]/route");
    const {POST:casePost}=await import("../../src/app/api/integrations/inbound/case-messages/[tenantId]/route");
    const params={params:Promise.resolve({tenantId:a.tenantId})};
    for(const mode of ["false","true"]) {
      process.env.ENFORCE_TENANT_RLS=mode;
      const body=JSON.stringify({name:"Generated B11",tenantId:b.tenantId}),signed=headers(secrets.a,body);
      assert.deepEqual(await empty(()=>verifyInboundWebhookRequest(a.tenantId,body,signed)),{ok:true,mode:"hmac"});
      await parent(async()=>{
        const saved=getTenantContext();
        const verified=await runVerifiedInboundWebhookRequest(a.tenantId,body,signed,async()=>{
          assert.equal(getTenantContext()?.tenantId,a.tenantId);assert.equal(getTenantContext()?.userId,null);assert.equal(getTenantContext()?.roleId,null);assert.equal(getTenantContext()?.requestId,"B11-parent");
          const own=await query('select id from "IntegrationSetting" where id=$1',[ids[0]]);assert.equal(own.length,1);
          if(mode==="true") {
            assert.equal((await query('select id from "IntegrationSetting" where id=$1',[ids[1]])).length,0);
            assert.equal((await query('update "IntegrationSetting" set "isActive"=false where id=$1 returning id',[ids[1]])).length,0);
          }
          return "scoped";
        });
        assert.deepEqual(verified,{ok:true,value:"scoped"});assert.equal(getTenantContext(),saved);
        await assert.rejects(runVerifiedInboundWebhookRequest(a.tenantId,body,signed,async()=>{throw new Error("injected callback failure");}),/injected callback failure/);
        assert.equal(getTenantContext(),saved);
      });
      const baseline=await fingerprint();
      const rejects=[{...signed,signature:headers(secrets.b,body).signature},{...signed,signature:signed.signature+"junk"},{...signed,signature:signed.signature.slice(0,-1)},{...signed,timestamp:String(Number(signed.timestamp)+1)},headers(secrets.a,body,String(Math.floor(Date.now()/1000)-600)),headers(secrets.a,body,String(Math.floor(Date.now()/1000)+600)),{}];
      for(const bad of rejects) {
        let invoked=false;const denied=await parent(()=>runVerifiedInboundWebhookRequest(a.tenantId,body,bad,async()=>{invoked=true;}));
        assert.equal(denied.ok,false);assert.equal(invoked,false);
      }
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,body+" ",signed)).ok,false);
      assert.equal((await verifyInboundWebhookRequest(b.tenantId,body,signed)).ok,false);
      assert.equal((await verifyInboundWebhookRequest(randomUUID(),body,signed)).ok,false);
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,body,headers(secrets.old,body))).ok,true);
      await target.query('update "IntegrationSetting" set config=config||jsonb_build_object(\'previousSecretExpiresAt\',now()-interval \'1 second\') where id=$1',[ids[0]]);
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,body,headers(secrets.old,body))).ok,false);
      await target.query('update "IntegrationSetting" set config=$2,"isActive"=false where id=$1',[ids[0],config()]);
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,body,signed)).ok,false);
      await target.query('update "IntegrationSetting" set "isActive"=true where id=$1',[ids[0]]);
      await target.query('update "Tenant" set status=\'SUSPENDED\' where id=$1',[a.tenantId]);
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,body,signed)).ok,false);
      await target.query('update "Tenant" set status=\'ACTIVE\' where id=$1',[a.tenantId]);
      assert.equal(await fingerprint(),baseline,"Rejected proofs cannot reach downstream state");
      // Real handler paths after authentication: malformed/invalid JSON, gated modules and
      // positive duplicate capture all exercise ordinary RLS reads/writes without provider work.
      assert.equal((await parent(()=>leadPost(request("leads","{",secrets.b),params))).status,403);
      assert.equal((await parent(()=>leadPost(request("leads","{"),params))).status,400);
      assert.equal((await parent(()=>leadPost(request("leads",'{}'),params))).status,400);
      assert.equal((await one('select count(*)::int n from "InboundWebhookEvent" where "tenantId"=$1 and status=\'REJECTED\'',[a.tenantId])).n,1);
      await target.query('insert into "InboundWebhookEvent" (id,"tenantId","idempotencyKey",status) values ($1,$2,$3,\'ACCEPTED\')',[randomUUID(),a.tenantId,key]);
      const duplicate=await parent(()=>leadPost(request("leads",body,secrets.a,{"x-idempotency-key":key}),params));
      assert.equal(duplicate.status,200,await duplicate.clone().text());assert.deepEqual(await duplicate.json(),{duplicate:true,leadId:null});
      const caseBody=JSON.stringify({channel:"EMAIL",fromAddress:"generated@test.invalid",body:"Generated B11",providerMessageId:provider,tenantId:b.tenantId});
      await target.query('insert into "CaseInboundMessage" (id,"tenantId",channel,"fromAddress",body,"providerMessageId",status) values ($1,$2,\'EMAIL\',\'generated@test.invalid\',\'Generated B11\',$3,\'REJECTED\')',[randomUUID(),a.tenantId,provider]);
      const caseDuplicate=await parent(()=>casePost(request("case-messages",caseBody),params));
      assert.equal(caseDuplicate.status,200,await caseDuplicate.clone().text());assert.equal((await caseDuplicate.json()).status,"DUPLICATE");
      await forgetRequests();
      await target.query('insert into "TenantModuleEntitlement" (id,"tenantId","moduleKey",status) values ($1,$2,\'DATA_PLATFORM\',\'SUSPENDED\')',[randomUUID(),a.tenantId]);
      assert.equal((await parent(()=>leadPost(request("leads",body),params))).status,403);
      await target.query('insert into "TenantModuleEntitlement" (id,"tenantId","moduleKey",status) values ($1,$2,\'SERVICE_DESK\',\'SUSPENDED\')',[randomUUID(),a.tenantId]);
      const disabledCase=await parent(()=>casePost(request("case-messages",caseBody),params));assert.equal((await disabledCase.json()).status,"REJECTED");
      await clearEvents();
      // The admin test tool must sign plaintext rather than the stored ciphertext envelope.
      const test=await runWithTenantContext({tenantId:a.tenantId,userId:a.id,roleId:null},()=>sendTestInboundWebhookPayload(a,{}));
      assert.ok(test.error?.startsWith("VALIDATION:"));
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,test.request.body,{timestamp:test.request.headers["x-webhook-timestamp"],signature:test.request.headers["x-webhook-signature"]})).ok,true);
      const rotated=await runWithTenantContext({tenantId:a.tenantId,userId:a.id,roleId:null},()=>rotateInboundWebhookSecret(a));
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,body,headers(rotated.currentSecret,body))).ok,true);
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,body,headers(secrets.a,body))).ok,true);
      await target.query('update "IntegrationSetting" set config=$2 where id=$1',[ids[0],{currentSecret:secrets.a}]);
      assert.equal((await verifyInboundWebhookRequest(a.tenantId,body,signed)).ok,true,"Legacy plaintext remains compatible");
      await target.query('update "IntegrationSetting" set config=$2 where id=$1',[ids[0],config()]);await clearEvents();
    }
    process.env.ENFORCE_TENANT_RLS="true";
    await Promise.all([a,b,a,b].map(subject=>empty(()=>runVerifiedInboundWebhookRequest(subject.tenantId,"{}",headers(subject===a?secrets.a:secrets.b,"{}"),async()=>assert.equal(getTenantContext()?.tenantId,subject.tenantId)))));
    const held=await Promise.all([getRuntimePool().connect(),getRuntimePool().connect()]);
    try{assert.equal((await empty(()=>verifyInboundWebhookRequest(a.tenantId,"{}",headers(secrets.a,"{}")))).ok,true);}
    finally{held.forEach(client=>client.release());}
    const ownerHeld=await getPool().connect();
    try{assert.deepEqual(await empty(()=>runVerifiedInboundWebhookRequest(a.tenantId,"{}",headers(secrets.a,"{}"),async()=>query('select id from "IntegrationSetting" where id=$1',[ids[0]]).then(rows=>rows.length))),{ok:true,value:1});}
    finally{ownerHeld.release();}
    assert.equal((await one('select "isActive" from "IntegrationSetting" where id=$1',[ids[1]])).isActive,true);
    console.log("PASS: B11 exact pre-auth credential projection, real restricted/legacy lead/case handler validation/duplicate/module gates, HMAC body/timestamp/tenant/rotation/format denial, active tenant, scoped callback/no impersonation, parent/concurrent/pool isolation and encrypted admin test signature. Full new-record/file/idempotency-race/ingress certification remains open.");
  } finally {
    await clearEvents();await target.query('delete from "IntegrationSetting" where id=any($1::uuid[])',[ids]);
    await target.query('update "Tenant" set status=\'ACTIVE\' where id=any($1)',[tenants]);
    if(previousFlag===undefined)delete process.env.ENFORCE_TENANT_RLS;else process.env.ENFORCE_TENANT_RLS=previousFlag;
  }
}
