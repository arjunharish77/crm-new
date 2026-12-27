/** Local-only integration smoke. Creates and removes isolated catalog/application fixtures. */
import { createRequire } from 'module';
import { randomUUID } from 'crypto';
import assert from 'node:assert/strict';
import { createApplication,getApplication,listApplications,saveNumberingRule,transitionApplication,getApplicationWorkflow,changeApplicationOwner,changeApplications,applicationIds,applicationOptions } from '../src/lib/repositories/applications-postgres';
import { getPool } from '../src/lib/db/pool';
const require=createRequire(import.meta.url);
const d=require('./db-utils.js');
async function main(){
 for(const url of [d.directDatabaseUrl(),d.appDatabaseUrl()])assert.ok(['localhost','127.0.0.1'].includes(new URL(url).hostname),'Local database required');
 const pool=getPool();const q=(sql:string,args:unknown[]=[])=>pool.query(sql,args);
 const user=(await q('select id,"tenantId" from "User" where email=$1',['admintest@test.com'])).rows[0];assert.ok(user);const actor={...user,isTenantAdmin:true};
 // The applicant lead belongs to the test admin, so "own records only" checks can see it: in seeded
 // data the first lead may belong to someone else. A temporary lead is made when the admin owns none.
 let tempLead:string|null=null;
 let lead=(await q('select id from "Lead" where "tenantId"=$1 and "ownerId"=$2 and "deletedAt" is null order by "createdAt" limit 1',[user.tenantId,user.id])).rows[0];
 if(!lead){const template=(await q('select "objectId" from "Lead" where "tenantId"=$1 limit 1',[user.tenantId])).rows[0];assert.ok(template,'A local applicant fixture is required');tempLead=randomUUID();await q(`insert into "Lead" (id,"tenantId","objectId",name,source,"ownerId","createdBy","updatedAt",tags) values ($1,$2,$3,'Smoke applicant','Website',$4,$4,now(),'{}')`,[tempLead,user.tenantId,template.objectId,user.id]);lead={id:tempLead};}
 const catalog=randomUUID(),university=randomUUID(),program=randomUUID(),stage=randomUUID();let checks=0;const colleague=randomUUID(),colleagueRole=randomUUID();
 const check=(v:unknown)=>{assert.ok(v);checks++;};
 try{
 await q('insert into "ProductCatalog" (id,"tenantId",name) values ($1,$2,$3)',[catalog,user.tenantId,'Application smoke']);
 await q('insert into "University" (id,"tenantId","catalogId",name) values ($1,$2,$3,$4)',[university,user.tenantId,catalog,'Application smoke university']);
 await q('insert into "Program" (id,"tenantId","universityId",name) values ($1,$2,$3,$4)',[program,user.tenantId,university,'Application smoke program']);
 await q('insert into "ApplicationStage" (id,"tenantId","programId",name) values ($1,$2,$3,$4)',[stage,user.tenantId,program,'New']);
 const rule=await saveNumberingRule(actor,{universityId:university,prefix:'SMOKE-{FY}-'});
 check(rule.prefix==='SMOKE-{FY}-');
 const edited=await saveNumberingRule(actor,{universityId:university,prefix:'SMOKE-{YYYY}-'});check(edited.id===rule.id);
 const input={leadId:lead.id,programId:program,stageId:stage,requestKey:randomUUID()};
 const duplicates=await Promise.all(Array.from({length:6},()=>createApplication(actor,input)));
 check(new Set(duplicates.map(r=>r.record.id)).size===1);check(duplicates.filter(r=>!r.replayed).length===1);
 const distinct=await Promise.all(Array.from({length:6},()=>createApplication(actor,{...input,requestKey:randomUUID()})));
 check(new Set(distinct.map(r=>r.record.applicationNumber)).size===6);check(distinct.every(r=>r.record.applicationNumber.startsWith('SMOKE-')));
 await assert.rejects(()=>createApplication(actor,{...input,courseId:'invalid'}),(e:any)=>e.status===409);checks++;
 await assert.rejects(()=>createApplication(actor,{...input,requestKey:randomUUID(),stageId:'invalid'}),(e:any)=>e.status===400);checks++;
 await assert.rejects(()=>createApplication(actor,{...input,requestKey:randomUUID(),leadId:'invalid'}),(e:any)=>e.status===400);checks++;
 const id=duplicates[0].record.id;
 check(await getApplication({...actor,tenantId:randomUUID()},id)===null);
 const own={...user,id:randomUUID(),role:{permissions:{recordAccess:'OWN',modules:{applications:{read:true}}}}};
 check(await getApplication(own,id)===null);check((await listApplications(own,'Application smoke',1)).total===0);
 await assert.rejects(()=>createApplication(own,input),(e:any)=>e.status===403);checks++;
 check(Number((await q('select count(*) from "ApplicationStageHistory" where "applicationId"=$1',[id])).rows[0].count)===1);
 check(Number((await q('select count(*) from "AuditLog" where "entityId"=$1',[id])).rows[0].count)===1);

 const guarded=randomUUID(),closed=randomUUID(),checklist=randomUUID(),document=randomUUID();
 await q('insert into "ApplicationStage" (id,"tenantId","programId",name,"requiresVerifiedDocuments") values ($1,$2,$3,$4,true)',[guarded,user.tenantId,program,'Review']);
 await q('insert into "ApplicationStage" (id,"tenantId","programId",name,"isClosed") values ($1,$2,$3,$4,true)',[closed,user.tenantId,program,'Closed']);
 await q('insert into "ApplicationChecklist" (id,"tenantId","programId",name) values ($1,$2,$3,$4)',[checklist,user.tenantId,program,'Transcript']);
 const change={expectedStageId:stage,stageId:guarded,reason:'Document review completed'};
 const status=async()=>(await getApplicationWorkflow(actor,id)).checklist[0].status;
 check(await status()==='MISSING');
 await assert.rejects(()=>transitionApplication(actor,id,change),(e:any)=>e.status===409);checks++;
 await assert.rejects(()=>createApplication(actor,{...input,requestKey:randomUUID(),stageId:guarded}),(e:any)=>e.status===400);checks++;
 await q('insert into "ApplicationDocument" (id,"tenantId","applicationId","checklistItemId",name,"uploadStatus","fileStoragePath") values ($1,$2,$3,$4,$5,$6,$7)',[document,user.tenantId,id,checklist,'Test transcript','UPLOADED','test-only/no-real-file']);
 check(await status()==='PENDING');
 await q('update "ApplicationDocument" set "verificationStatus"=$2,"rejectionReason"=$3 where id=$1',[document,'REJECTED','Unreadable']);
 check(await status()==='REJECTED');
 await assert.rejects(()=>transitionApplication(actor,id,change),(e:any)=>e.status===409);checks++;
 await q('update "ApplicationDocument" set "verificationStatus"=$2,"reviewerId"=$3,"verifiedAt"=now(),"expiryDate"=current_date-1 where id=$1',[document,'VERIFIED',user.id]);
 check(await status()==='EXPIRED');
 await assert.rejects(()=>transitionApplication(actor,id,change),(e:any)=>e.status===409);checks++;
 await q('update "ApplicationDocument" set "expiryDate"=current_date+1 where id=$1',[document]);
 check(await status()==='VERIFIED');
 const replacement=randomUUID();
 await q(`insert into "ApplicationDocument" (id,"tenantId","applicationId","checklistItemId",name,"uploadStatus","verificationStatus","updatedAt") values ($1,$2,$3,$4,$5,$6,$7,now()+interval '1 second')`,[replacement,user.tenantId,id,checklist,'Replacement','UPLOADED','REJECTED']);
 check(await status()==='REJECTED');
 await assert.rejects(()=>transitionApplication(actor,id,change),(e:any)=>e.status===409);checks++;
 await q(`update "ApplicationDocument" set "updatedAt"=now()+interval '2 seconds' where id=$1`,[document]);
 check(await status()==='REJECTED');
 await q('delete from "ApplicationDocument" where id=$1',[replacement]);
 await assert.rejects(()=>transitionApplication({...actor,tenantId:randomUUID()},id,change),(e:any)=>e.status===404);checks++;
 await assert.rejects(()=>transitionApplication(own,id,change),(e:any)=>e.status===403);checks++;
 const restricted={...user,role:{permissions:{recordAccess:'OWN',modules:{applications:{read:true,update:true}}}}};
 await assert.rejects(()=>transitionApplication(restricted,id,{...change,stageId:closed}),(e:any)=>e.status===403);checks++;
 const attempts=await Promise.allSettled(Array.from({length:6},()=>transitionApplication(actor,id,change)));
 for(const result of attempts)if(result.status==='rejected')throw result.reason;
 const moves=attempts.map(result=>(result as PromiseFulfilledResult<any>).value);
 check(moves.every(r=>r.stageId===guarded));
 check(Number((await q('select count(*) from "ApplicationStageHistory" where "applicationId"=$1',[id])).rows[0].count)===2);
 check(Number((await q('select count(*) from "AuditLog" where "entityId"=$1',[id])).rows[0].count)===2);
 await assert.rejects(()=>transitionApplication(actor,id,{...change,stageId:closed}),(e:any)=>e.status===409);checks++;
 await assert.rejects(()=>transitionApplication(actor,id,{...change,expectedStageId:guarded,stageId:randomUUID()}),(e:any)=>e.status===400);checks++;
 await transitionApplication(actor,id,{expectedStageId:guarded,stageId:closed,reason:'Applicant withdrew'});
 await assert.rejects(()=>transitionApplication(restricted,id,{expectedStageId:closed,stageId:stage,reason:'Reopen application'}),(e:any)=>e.status===403);checks++;
 const reopened=await transitionApplication(actor,id,{expectedStageId:closed,stageId:stage,reason:'Authorized reopening'});check(reopened.stageId===stage);
 // The list's filters: by stage name, open or closed, documents, owner.
 const listed=async(options:any)=>(await listApplications(actor,'Application smoke',1,{programId:program,limit:50,...options})).data.map((row:any)=>row.id);
 const all=await listed({});
 check(all.length===7);check((await listed({stageName:'New'})).length===7);check((await listed({stageName:'Review'})).length===0);
 await transitionApplication(actor,id,{expectedStageId:stage,stageId:closed,reason:'Closed again'});
 check((await listed({state:'CLOSED'})).join()===id);check((await listed({state:'OPEN'})).length===6);
 check((await listed({state:'OPEN',documents:'NEEDED'})).length===6);check((await listed({documents:'COMPLETE'})).join()===id);
 check((await listed({ownerId:user.id})).length===7);check((await listed({ownerId:'none'})).length===0);
 // Its owner: only for people who manage applications, only to somebody who can open them.
 const other=all.find((item:string)=>item!==id)!;
 await q(`insert into "Role" (id,"tenantId",name,permissions,"updatedAt") values ($1,$2,$3,'{"modules":{"leads":"full"}}',now())`,[colleagueRole,user.tenantId,'Application smoke role '+colleagueRole.slice(0,8)]);
 await q(`insert into "User" (id,"tenantId",email,name,password,"roleId","updatedAt") values ($1,$2,$3,'Smoke colleague','x',$4,now())`,[colleague,user.tenantId,`colleague.${colleague.slice(0,8)}@smoke.invalid`,colleagueRole]);
 await assert.rejects(()=>changeApplicationOwner(actor,other,{ownerId:colleague}),(e:any)=>e.status===400&&/no access to applications/.test(e.message));checks++;
 await q(`update "Role" set permissions='{"recordAccess":"OWN","modules":{"applications":{"read":true}}}' where id=$1`,[colleagueRole]);
 await assert.rejects(()=>changeApplicationOwner(restricted,other,{ownerId:colleague}),(e:any)=>e.status===403);checks++;
 await assert.rejects(()=>changeApplicationOwner(actor,other,{ownerId:colleague,expectedOwnerId:null}),(e:any)=>e.status===409);checks++;
 await assert.rejects(()=>changeApplicationOwner({...actor,tenantId:randomUUID()},other,{ownerId:colleague}),(e:any)=>e.status===400||e.status===403);checks++;
 await changeApplicationOwner(actor,other,{ownerId:colleague,expectedOwnerId:user.id,reason:'Covers this program'});
 check((await listed({ownerId:colleague})).join()===other);
 const asColleague={id:colleague,tenantId:user.tenantId,role:{permissions:{recordAccess:'OWN',modules:{applications:{read:true}}}}} as any;
 check((await listApplications(asColleague,'',1)).data.map((row:any)=>row.id).join()===other);
 check((await q('select title,message from "Notification" where "userId"=$1',[colleague])).rows.length===1);
 await changeApplicationOwner(actor,other,{ownerId:colleague});
 check((await q('select title from "Notification" where "userId"=$1',[colleague])).rows.length===1);
 check((await q(`select after->>'ownerId' as owner,metadata->>'reason' as reason from "AuditLog" where "entityId"=$1 and after ? 'ownerId' order by "createdAt" desc limit 1`,[other])).rows[0].reason==='Covers this program');
 // Several at once: the same rules for each, one that is refused doesn't stop the others, one notification.
 const rest=all.filter((item:string)=>item!==id&&item!==other);
 for(const raw of [{ids:rest},{ids:rest,ownerId:colleague,stageName:'New'},{ids:[],ownerId:colleague},{ids:rest,stageName:'Closed'}])await assert.rejects(()=>changeApplications(actor,raw));
 await assert.rejects(()=>changeApplications(restricted,{ids:rest,ownerId:colleague}),(e:any)=>e.status===403);checks+=5;
 const given=await changeApplications(actor,{ids:[...rest,other,rest[0],randomUUID()],ownerId:colleague});
 check(given.changed===5&&given.same===1&&given.refused.length===1&&given.refused[0].number===null);
 const told=(await q('select title,data from "Notification" where "userId"=$1 order by "createdAt" desc limit 1',[colleague])).rows[0];
 check(told.title==='5 applications are yours now'&&told.data.event==='APPLICATIONS_GIVEN');
 check((await applicationIds(actor,'Application smoke',{programId:program,ownerId:colleague})).ids.length===6);
 // One that breaks for an unforeseen reason: the ones around it are saved and their owner is told.
 const owner=new (require('pg').Client)({connectionString:d.directDatabaseUrl()});await owner.connect();
 await owner.query(`create or replace function app_smoke_break() returns trigger language plpgsql as $f$ begin raise exception 'broken on purpose'; end $f$`);
 await owner.query(`create trigger app_smoke_break before update on "Application" for each row when (old.id = '${rest[1]}') execute function app_smoke_break()`);
 const quiet=console.error;console.error=()=>undefined;
 try{const half=await changeApplications(actor,{ids:rest,ownerId:user.id});check(half.changed===4&&half.refused.length===1&&half.refused[0].id===rest[1]&&/Something went wrong/.test(half.refused[0].reason));}
 finally{console.error=quiet;await owner.query('drop trigger if exists app_smoke_break on "Application"');await owner.query('drop function if exists app_smoke_break()');await owner.end();}
 // Somebody who may not see phone numbers can't find one inside a name.
 const digits='98'+String(Date.now()).slice(-8);const named=(await q('select l.id,l.name from "Lead" l join "Application" a on a."leadId"=l.id where a.id=$1',[rest[0]])).rows[0];
 await q('update "Lead" set name=$2 where id=$1',[named.id,`+91${digits}`]);
 const noPhone={...actor,isTenantAdmin:false,role:{permissions:{recordAccess:'ALL',modules:{applications:'full',leads:'full'},fieldPermissions:{leads:{phone:'hidden'}}}}} as any;
 check((await applicationOptions(actor,digits,null,null)).leads.length===1&&(await applicationOptions(noPhone,digits,null,null)).leads.length===0);
 check(!JSON.stringify(await applicationOptions(noPhone,'',null,named.id)).includes(digits));
 await q('update "Lead" set name=$2 where id=$1',[named.id,named.name]);
 const blocked=await changeApplications(actor,{ids:rest,stageName:' review ',reason:'Try the review'});
 check(blocked.changed===0&&blocked.refused.length===5&&blocked.refused.every(item=>/document/.test(item.reason)&&item.number));
 const nowhere=await changeApplications(actor,{ids:[rest[0]],stageName:'Nowhere',reason:'Try it'});check(/has no stage called/.test(nowhere.refused[0].reason));
 const finished=await changeApplications(actor,{ids:[...rest,id],stageName:'Closed',reason:'End of the season'});check(finished.changed===5&&finished.same===1);
 check(Number((await q('select count(*) from "ApplicationStageHistory" where "applicationId"=any($1::text[]) and notes=$2',[rest,'End of the season'])).rows[0].count)===5);
 const notMine=await changeApplications({...asColleague,id:user.id,role:{permissions:{recordAccess:'OWN',modules:{applications:{read:true,update:true}}}}},{ids:[rest[0]],stageName:'New',reason:'Open it'});check(notMine.refused.length===1&&notMine.changed===0);
 await q(`update "User" set status='INACTIVE' where id=$1`,[colleague]);await changeApplicationOwner(actor,other,{ownerId:user.id});
 await assert.rejects(()=>changeApplicationOwner(actor,other,{ownerId:colleague}),(e:any)=>e.status===400);checks++;
 console.log(JSON.stringify({checks,status:'passed',concurrentSameRequest:6,concurrentDistinctRequests:6}));
 }finally{
 await q('delete from "Notification" where "userId"=$1',[colleague]);
 await q('delete from "AuditLog" where "tenantId"=$1 and ("entityId" in (select id from "Application" where "programId"=$2) or "entityId" in (select id from "ApplicationNumberRule" where "universityId"=$3))',[user.tenantId,program,university]);
 await q('delete from "ApplicationStageHistory" where "applicationId" in (select id from "Application" where "programId"=$1)',[program]);
 await q('delete from "Application" where "programId"=$1',[program]);
 await q('delete from "ApplicationNumberRule" where "universityId"=$1',[university]);
 await q('delete from "ApplicationStage" where "programId"=$1',[program]);
 await q('delete from "Program" where id=$1',[program]);await q('delete from "University" where id=$1',[university]);await q('delete from "ProductCatalog" where id=$1',[catalog]);
 await q('delete from "User" where id=$1',[colleague]);await q('delete from "Role" where id=$1',[colleagueRole]);
 if(tempLead)await q('delete from "Lead" where id=$1',[tempLead]).catch((e:any)=>console.warn('temporary smoke lead left behind:',e.message));
 await pool.end();
 }
}
main().catch(e=>{console.error(e.stack);process.exitCode=1;});
