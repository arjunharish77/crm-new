/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
const UI_BASE=require('./ui-lib.cjs').BASE;
const {chromium}=require('./ui-lib.cjs');
const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
async function main(){
 const b=await chromium.launch({headless:true,executablePath:process.env.CRM_CHROMIUM_PATH});
 const output=path.resolve('ui-audit-2026-09/phase-f-reports');fs.mkdirSync(output,{recursive:true});const results=[];
 try{
 const c=await b.newContext({storageState:process.env.CRM_AUDIT_AUTH_STATE,viewport:{width:390,height:720}});const p=await c.newPage();p.setDefaultTimeout(15000);
 let failCatalog=true,failSaved=true;const writes=[];
 const report={id:'fixture-report',name:'LongReportName'.repeat(12),module:'LEADS',createdAt:'2026-09-11T00:00:00Z',config:{queryDefinition:{root:'lead',fields:[{object:'lead',field:'name',label:'Lead name'}],filters:[]}}};
 await p.route('**/api/reports/**',r=>{const key=new URL(r.request().url()).pathname;/* The Rows tab reads its rows with a POST; that is not a write. */if(r.request().method()==='POST'&&key==='/api/reports/query')return r.fulfill({status:200,contentType:'application/json',body:JSON.stringify({columns:[{key:'lead.name',label:'Lead name',object:'lead',field:'name'}],rows:[],meta:{totalRows:0,returnedRows:0}})});if(r.request().method()!=='GET'){writes.push(key);return r.fulfill({status:200,contentType:'application/json',body:'{}'})}/* Everything else the page reads (favourites, the standard reports) comes from the CRM itself. */if(key!=='/api/reports/query'&&!key.startsWith('/api/reports/custom'))return r.continue();let data={},status=200;if(key==='/api/reports/query'){data={objects:{lead:['name','email','createdAt']}};if(failCatalog)status=503}if(key==='/api/reports/custom'){data=[report];if(failSaved)status=503}return r.fulfill({status,contentType:'application/json',body:JSON.stringify(status===200?data:{message:'Fixture unavailable'})})});
 // Since the Dec 2026 rework: /dashboard/reports has two tabs (Standard reports, Saved reports); a saved report opens
 // on its own page, which is the builder (tabs Records, Columns, Filters and order, Rows) and asks for the fields itself.
 await p.goto(UI_BASE+'/dashboard/reports');await p.getByRole('heading',{name:'Reports',exact:true}).waitFor();await p.waitForTimeout(1500);
 async function fit(name){for(const width of [320,768,1280]){await p.setViewportSize({width,height:720});await p.waitForTimeout(250);const failures=await p.evaluate(()=>{const bad=[];if(document.documentElement.scrollWidth>innerWidth+1)bad.push('document overflow');for(const el of document.querySelectorAll('main input, main button, main select, main [role="combobox"]')){if(!el.getClientRects().length||el.closest('table,[role="tablist"]'))continue;const r=el.getBoundingClientRect();if(r.x < -1 || r.right>innerWidth+1)bad.push(el.outerHTML.slice(0,150))}return bad});assert.deepEqual(failures,[],name+' '+width);await p.screenshot({path:path.join(output,name+'-'+width+'.png'),fullPage:true});results.push({name,width,status:'passed',source:'fixture'})}}
 await p.getByRole('tab',{name:'Saved reports',exact:true}).click();await p.getByText('Saved reports could not be loaded.').waitFor();failSaved=false;await p.getByRole('button',{name:'Try again',exact:true}).click();const saved=p.getByRole('link',{name:report.name,exact:true});await saved.waitFor();await fit('saved-library');
 // Opening a saved report must work even though the builder has never been open.
 await p.setViewportSize({width:1280,height:720});await saved.click();await p.getByText('Report fields could not be loaded.').waitFor();failCatalog=false;await p.getByRole('button',{name:'Try again',exact:true}).click();const tab=name=>p.getByRole('tab',{name,exact:true}).click();await tab('Records');const reportName=p.getByLabel(/^Report name/);await reportName.waitFor();assert.equal(await reportName.inputValue(),report.name);results.push({name:'first-visit-edit-and-independent-retries',status:'passed'});
 await reportName.fill('Unsaved report draft');await fit('builder-setup');
 await tab('Columns');await p.getByRole('button',{name:'Add column',exact:true}).click();await fit('builder-columns');
 await tab('Filters and order');await p.getByRole('button',{name:'Add filter',exact:true}).click();await p.getByRole('button',{name:'Remove filter 1',exact:true}).waitFor();await fit('builder-filters');
 await tab('Rows');await tab('Records');assert.equal(await reportName.inputValue(),'Unsaved report draft');await tab('Columns');assert.equal(await p.getByRole('button',{name:/^Remove column \d+$/}).count(),2);await tab('Filters and order');assert.equal(await p.getByRole('button',{name:/^Remove filter \d+$/}).count(),1);results.push({name:'draft-and-column-retention',status:'passed'});
 assert.deepEqual(writes,['/api/reports/custom/fixture-report/open']);results.push({name:'only-intercepted-open-usage-write',status:'passed',writes});
 fs.writeFileSync(path.join(output,'results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify({passed:results.length,output}));
 }finally{await b.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
