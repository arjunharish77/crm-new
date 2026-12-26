/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
const UI_BASE=require('./ui-lib.cjs').BASE;
const { chromium } = require('./ui-lib.cjs');
const assert = require('node:assert/strict');
const fs = require('node:fs');
async function main() {
 const browser = await chromium.launch({executablePath:process.env.CRM_CHROMIUM_PATH,headless:true});
 try {
  const context = await browser.newContext({storageState:process.env.CRM_AUDIT_AUTH_STATE,viewport:{width:390,height:800}});
  const page = await context.newPage(); const results=[];
  const out='ui-audit-2026-09/ai-report-final';fs.mkdirSync(out,{recursive:true});
  async function query(definition) {const r=await context.request.post(UI_BASE+'/api/reports/query',{data:definition});assert.equal(r.status(),200);return r.json()}
  // The three definitions used to be read from a results file left by an earlier run; they are written out here so this check stands alone.
  const prior=[{name:'filtered',definition:{root:'lead',fields:[{object:'lead',field:'name'},{object:'lead',field:'score'}],filters:[{object:'lead',field:'score',operator:'gte',value:10}],orderBy:{object:'lead',field:'score',direction:'desc'},limit:5}},{name:'dates',definition:{root:'lead',fields:[{object:'lead',field:'name'},{object:'lead',field:'createdAt'}],filters:[{object:'lead',field:'createdAt',operator:'gte',value:'2026-01-01'}],orderBy:{object:'lead',field:'createdAt',direction:'desc'},limit:5}},{name:'empty',definition:{root:'lead',fields:[{object:'lead',field:'name'}],filters:[{object:'lead',field:'name',operator:'equals',value:'__AI_REPORT_NO_MATCH_20260912__'}]}}];
  for(const name of ['filtered','dates','empty']) {
   const definition=prior.find(r=>r.name===name).definition;
   const all=await query({root:definition.root,fields:definition.fields,limit:1000});
   const expected=all.rows.filter(row=>name==='filtered'?Number(row['lead.score'])>=10:name==='dates'?Date.parse(row['lead.createdAt'])>=Date.parse('2026-01-01'):row['lead.name']==='__AI_REPORT_NO_MATCH_20260912__');
   if(definition.orderBy)expected.sort((a,b)=>name==='filtered'?Number(b['lead.score'])-Number(a['lead.score']):Date.parse(b['lead.createdAt'])-Date.parse(a['lead.createdAt']));
   const actual=await query(definition);assert.equal(actual.meta.totalRows,expected.length);const limited=expected.slice(0,definition.limit||200);assert.equal(actual.rows.length,limited.length);
   const validRows=new Set(expected.map(row=>JSON.stringify(row)));assert.ok(actual.rows.every(row=>validRows.has(JSON.stringify(row))));
   if(name!=='empty'){const key=name==='filtered'?'lead.score':'lead.createdAt';assert.deepEqual(actual.rows.map(row=>row[key]),limited.map(row=>row[key]));}
   results.push({name:name+'-independent-filter-sort-check',status:'passed',matched:actual.meta.totalRows,returned:actual.rows.length});
  }
  const writes=[];
  await page.route('**/api/**',r=>{const key=new URL(r.request().url()).pathname;if(r.request().method()!=='GET'&&!['/api/ai/nl-report','/api/reports/query'].includes(key)){writes.push(key);return r.abort()}return r.continue()});
  // The builder is its own page since the Dec 2026 rework (Reports > New report); the AI helper is under "Describe it instead".
  // Not run since that rework: the test copy has no AI provider. The steps up to "Build it" were run on 25 Dec 2026.
  await page.goto(UI_BASE+'/dashboard/reports/new');const rowLimit=page.getByLabel('Most rows to show',{exact:true});await rowLimit.fill('17');
  await page.getByText('Describe it instead',{exact:true}).click();await page.getByLabel('Describe the report',{exact:true}).fill('Show up to 5 leads created on or after 2026-01-01. Include name and created date, newest first.');
  const responsePromise=page.waitForResponse(r=>new URL(r.url()).pathname==='/api/ai/nl-report',{timeout:65000});await page.getByRole('button',{name:'Build it',exact:true}).click();const response=await responsePromise;assert.equal(response.status(),200,'The AI assistant did not answer: this check needs a workspace with a working AI provider.');const generated=await response.json();assert.ok(generated.preview.rows.length>0);await page.waitForTimeout(500);
  const manual=await query(generated.definition);assert.deepEqual(manual,generated.preview);
  /* The builder shows the Rows tab with what the AI filled in; running it again must send that same definition. */const requestPromise=page.waitForRequest(r=>new URL(r.url()).pathname==='/api/reports/query'&&r.method()==='POST');await page.getByRole('button',{name:'Run again',exact:true}).click();const payload=(await requestPromise).postDataJSON();assert.deepEqual(payload.orderBy,generated.definition.orderBy);assert.equal(payload.limit,5);await page.getByRole('tab',{name:'Records',exact:true}).click();assert.equal(await rowLimit.inputValue(),'5');
  await page.getByRole('tab',{name:'Rows',exact:true}).click();await page.waitForTimeout(500);await page.screenshot({path:out+'/preview-390.png',fullPage:true});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
  results.push({name:'live-ai-builder-date-preview',status:'passed',returned:generated.preview.rows.length});assert.deepEqual(writes,[]);results.push({name:'no-report-saves',status:'passed'});
  fs.writeFileSync(out+'/results.json',JSON.stringify(results,null,2));console.log(JSON.stringify(results));
 } finally {await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
