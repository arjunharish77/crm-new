// Expanded audit only: generated local database, quiet-hours-only worker path, no provider calls.
import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import type { Client } from "pg";
import { runWithTenantContext } from "../../src/lib/db/tenant-context";
import { processCommunicationOutbox } from "../../src/lib/server/communications";
import { verifyInboundWebhookRequest } from "../../src/lib/server/inbound-webhooks";
import { sealSecret } from "../../src/lib/server/secret-encryption";

type Subject = { id: string; tenantId: string };
export async function auditWorkerIngress({ target, runtimeRole, a, b }: { target: Client; runtimeRole: string; a: Subject; b: Subject }) {
  assert.match(runtimeRole, /^comm_p0_runtime_[a-f0-9]+$/);
  assert.match((await target.query("select current_database() as db")).rows[0].db, /^comm_p0_check_[a-f0-9]+$/);
  const findings: { id: string; boundary: string; observed: string }[] = [];
  const passed: string[] = [];
  const flag = process.env.ENFORCE_TENANT_RLS;
  const setting = randomUUID(), message = randomUUID(), secret = randomUUID();
  const rawBody = '{"name":"Generated audit probe"}', timestamp = String(Math.floor(Date.now()/1000));
  const headers = { timestamp, signature: createHmac("sha256",secret).update(`${timestamp}.${rawBody}`).digest("hex") };
  const now = new Date("2026-12-12T12:00:00Z"), due = new Date("2026-12-12T11:00:00Z");
  const empty = <T>(work: () => Promise<T>) => runWithTenantContext({ tenantId: null, userId: null, roleId: null }, work);
  try {
    await target.query(`grant select,update on "CommunicationOutbox" to "${runtimeRole}"; grant select on "ReportEmailDelivery","TenantConfig","IntegrationSetting","Tenant" to "${runtimeRole}"`);
    assert.equal((await target.query('select 1 from "CommunicationOutbox" where status in (\'QUEUED\',\'SENDING\')')).rowCount, 0, "Only the generated quiet-hours message may be due");
    assert.equal((await target.query('select 1 from "ReportEmailDelivery" where status=\'PENDING\'')).rowCount, 0);
    await target.query('insert into "IntegrationSetting" (id,"tenantId",type,config,"isActive","updatedAt") values ($1,$2,\'INBOUND_WEBHOOK\',$3,true,now())', [setting,a.tenantId,{currentSecret:sealSecret(secret, {purpose:"inbound_webhook.secret",tenantId:a.tenantId})}]);
    process.env.ENFORCE_TENANT_RLS="false";
    assert.deepEqual(await empty(() => verifyInboundWebhookRequest(a.tenantId,rawBody,headers)),{ok:true,mode:"hmac"});
    process.env.ENFORCE_TENANT_RLS="true";
    const preauth = await empty(() => verifyInboundWebhookRequest(a.tenantId,rawBody,headers));
    const foreign = await runWithTenantContext({tenantId:b.tenantId,userId:b.id,roleId:null},()=>verifyInboundWebhookRequest(a.tenantId,rawBody,headers));
    if (!preauth.ok || !foreign.ok) {
      assert.deepEqual(preauth,{ok:false,reason:"NOT_CONFIGURED"}); assert.deepEqual(foreign,preauth);
      findings.push({id:"B11",boundary:"Inbound HMAC credential discovery before tenant authentication",observed:"A valid encrypted tenant-secret signature succeeds in owner mode but is NOT_CONFIGURED with no or foreign ambient scope under restricted RLS. The public lead/case routes verify before establishing context. Exact saved credential discovery and verified downstream tenant scope are required; no production breach or complete capture-flow certification inferred."});
    } else passed.push("B11 exact saved inbound HMAC resolves correctly before scope and under foreign parent in both database modes; full scoped-handler tests run separately.");
    // Embedded all-day quiet hours guarantee this probe cannot reach sendMessage/provider.
    await target.query('insert into "CommunicationOutbox" (id,"tenantId",channel,recipient,body,payload,status,"nextAttemptAt","updatedAt") values ($1,$2,\'EMAIL\',\'generated@test.invalid\',\'Generated quiet-hours probe\',$3,\'QUEUED\',$4,$4)',[message,a.tenantId,{deliveryControls:{quietHours:{enabled:true,start:"00:00",end:"23:59"}}},due.toISOString()]);
    const actualDue=async()=>new Date((await target.query('select "nextAttemptAt" from "CommunicationOutbox" where id=$1',[message])).rows[0].nextAttemptAt).getTime();
    const restricted=await empty(()=>processCommunicationOutbox(1,now));
    assert.equal(restricted.processed[0]?.status,"DEFERRED");
    const restrictedDue=await actualDue();
    await target.query('update "CommunicationOutbox" set "nextAttemptAt"=$1 where id=$2',[due.toISOString(),message]);
    process.env.ENFORCE_TENANT_RLS="false";
    const owner=await empty(()=>processCommunicationOutbox(1,now));
    assert.equal(owner.processed[0]?.status,"DEFERRED"); assert.ok(await actualDue()>due.getTime());
    if (restrictedDue===due.getTime()) findings.push({id:"B10",boundary:"Headless communication worker reports an unpersisted deferral",observed:"A generated quiet-hours message is globally discovered and reported DEFERRED under restricted RLS, but nextAttemptAt remains unchanged because the ordinary update has no tenant context. Owner mode persists the same deferral. No provider request is reached. Claims/result/effects/report discovery and D23 inline policy remain wider review; this is not the SES uncertainty contract."});
    else passed.push("B10 generated headless quiet-hours deferral persists under restricted and owner execution; wider dispatch checks remain required.");
  } finally {
    await target.query('delete from "IntegrationSetting" where id=$1',[setting]);
    await target.query('delete from "CommunicationOutbox" where id=$1',[message]);
    if(flag===undefined) delete process.env.ENFORCE_TENANT_RLS; else process.env.ENFORCE_TENANT_RLS=flag;
  }
  return {passed,findings};
}
