/* eslint-disable @typescript-eslint/no-require-imports -- Standalone browser runner. */
// Read-only fixtures and unsaved drafts. No external requests or configuration mutations.
const {chromium}=require('./ui-lib.cjs');
const assert=require('node:assert/strict');const fs=require('node:fs');const path=require('node:path');
async function main(){
 const browser=await chromium.launch({headless:true,executablePath:process.env.CRM_CHROMIUM_PATH || undefined});
 const output=process.env.CRM_UI_OUTPUT || path.resolve('ui-audit-2026-09/phase-e-integrations-interactions');fs.mkdirSync(output,{recursive:true});const results=[];
 try{
  const c=await browser.newContext({storageState:process.env.CRM_AUDIT_AUTH_STATE,viewport:{width:390,height:720}});const p=await c.newPage();p.setDefaultTimeout(15000);let mutations=0;let failTelephony=true;let failMarketplace=true;const failedSections=new Set(['/api/integrations/inbound/settings','/api/communications/providers','/api/settings/integrations/external','/api/settings/integrations/health']);
  const app={id:'fixture-app',installId:'fixture-install',name:'LongMarketplaceAppName'.repeat(7),description:'Read-only UI fixture',category:'CUSTOM',installStatus:'INSTALLED',publishStatus:'DRAFT',requestedPermissions:{leads:'read'}};
  await p.route('**/api/**',r=>{
   const url=new URL(r.request().url());const key=url.pathname;
   if(!['/api/integrations/','/api/settings/integrations/','/api/communications/','/api/marketplace/'].some(prefix=>key.startsWith(prefix)))return r.continue();
   if(r.request().method()!=='GET'){mutations++;return r.abort()}
   let data=[];let status=200;
   if(key==='/api/communications/blocked-numbers')data={rows:[],next:null,total:0};
   if(key==='/api/integrations/telephony'){data={config:{}};if(failTelephony)status=503}
   if(key==='/api/integrations/inbound/settings')data={currentSecret:'fixture-secret',previousSecret:null};
   if(key==='/api/settings/integrations/health')data={checks:[],checkedAt:'2026-09-11T00:00:00Z'};
   if(key==='/api/marketplace/apps'){data=[app];if(failMarketplace)status=503}
   if(key.endsWith('/sync-config'))data={syncDirection:'BIDIRECTIONAL',conflictResolution:'CRM_WINS',enabledModules:['leads'],notifyOnFailure:true};
   if(failedSections.has(key))status=503;
   return r.fulfill({status,contentType:'application/json',body:JSON.stringify(status===200?data:{message:'Fixture unavailable'})});
  });
  async function fit(name,scope){for(const width of [320,1280]){
   await p.setViewportSize({width,height:720});await p.waitForTimeout(200);
   assert.ok(await p.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1),name+' document overflow');
   const controls=await scope.locator('input:visible,button:visible,select:visible,textarea:visible').evaluateAll(es=>es.filter(e=>!e.closest('table')).map(e=>({label:e.getAttribute('aria-label')||e.textContent?.trim().slice(0,60),left:e.getBoundingClientRect().left,right:e.getBoundingClientRect().right})));
   assert.ok(controls.every(e=>e.left>=0&&e.right<=width+1),name+' clipped controls: '+JSON.stringify(controls.filter(e=>e.left<0||e.right>width+1)));
   const dialog=p.getByRole('dialog');if(await dialog.count()){const bounds=await dialog.boundingBox();assert.ok(bounds&&bounds.x>=0&&bounds.x+bounds.width<=width+1&&bounds.y>=0&&bounds.y+bounds.height<=721,name+' dialog bounds');const titles=await dialog.getByRole('heading').evaluateAll(es=>es.map(e=>({client:e.clientWidth,scroll:e.scrollWidth})));assert.ok(titles.every(e=>e.scroll<=e.client+1),name+' clipped title');}
   await p.screenshot({path:path.join(output,name+'-'+width+'.png')});results.push({scenario:name,width,fixture:true,result:'passed'});
  }}
  const base=require('./ui-lib.cjs').BASE;
  // Phone system and the message providers open on their own page (?section=) since 23 Dec 2026; the others are tabs of Integrations.
  const section=p.getByRole('combobox',{name:'Integration section',exact:true});
  const ownPage=new Set(['phone-system','messaging']);let current='';
  const chooseSection=async key=>{await p.setViewportSize({width:390,height:720});if(ownPage.has(key)||ownPage.has(current)||!current){await p.goto(base+'/dashboard/settings/integrations?section='+key);await p.waitForTimeout(800)}else await section.selectOption(key);current=key};
  await chooseSection('phone-system');const error=p.getByRole('alert').filter({hasText:'Unable to load telephony.'});await error.waitFor();assert.equal(await p.getByRole('radio',{name:/Custom \(HTTP\) connector/}).count(),0);failTelephony=false;await error.getByRole('button',{name:'Retry',exact:true}).click();await p.getByRole('radio',{name:/Custom \(HTTP\) connector/}).waitFor();results.push({scenario:'Telephony failure blocks editing until Retry',fixture:true,result:'passed'});
  /* The message providers live on the channel pages of Settings > Messaging & AI since 25 Dec 2026; the old Messaging section only points there. */
  for(const [sectionKey,endpoint,message,address] of [['lead-capture','/api/integrations/inbound/settings',"Lead capture couldn't be loaded"],['messaging','/api/communications/providers',"This couldn't be loaded",'/dashboard/settings/messaging/sms'],['external-push','/api/settings/integrations/external','Unable to load external integrations.'],['health','/api/settings/integrations/health',"Connection health couldn't be loaded"]]){if(address){await p.setViewportSize({width:390,height:720});await p.goto(base+address);current=sectionKey}else await chooseSection(sectionKey);const error=p.getByRole('alert').filter({hasText:message});await error.waitFor();failedSections.delete(endpoint);await error.getByRole('button',{name:/^(Retry|Try again)$/}).click();await error.waitFor({state:'detached'});if(address)await fit('messaging-sms',p.locator('[data-slot="settings-content"]'));results.push({scenario:message+' Retry recovers',fixture:true,result:'passed'});}
  for(const key of ['webhooks','lead-capture','imports','phone-system','messaging','external-push','health']){await chooseSection(key);await p.waitForTimeout(300);await fit('integration-section-'+key,p.locator('[data-slot="settings-content"]'));}
  // The phone system's own tabs: Provider first, then what the provider needs, Recent call logs last.
  await chooseSection('phone-system');await p.getByRole('radio',{name:/Custom \(HTTP\) connector/}).click();const telephony=p.getByRole('combobox',{name:'Phone system section',exact:true});
  for(const option of await telephony.locator('option').evaluateAll(es=>es.map(e=>e.value))){await p.setViewportSize({width:390,height:720});await telephony.selectOption(option);await fit('telephony-'+option,p.locator('[data-slot="settings-content"]'));}
  await p.setViewportSize({width:390,height:720});await telephony.selectOption('numbers');const draft=p.getByLabel('Default agent phone',{exact:true});await draft.fill('5551234567');await telephony.selectOption('provider');await telephony.selectOption('numbers');assert.equal(await draft.inputValue(),'5551234567');results.push({scenario:'Phone system tab switches preserve the draft',fixture:true,result:'passed'});
  await chooseSection('webhooks');await p.getByRole('button',{name:'Add webhook',exact:true}).first().click();let dialog=p.getByRole('dialog');await dialog.getByLabel('Webhook name',{exact:true}).fill('Unsaved webhook');await fit('webhook-dialog',dialog);await p.keyboard.press('Escape');
  await p.getByRole('button',{name:'Sample payloads',exact:true}).click();dialog=p.getByRole('dialog');await dialog.getByText('What each event sends to your address.').waitFor();await fit('webhook-samples',dialog);await p.keyboard.press('Escape');
  await p.goto(require('./ui-lib.cjs').BASE+'/dashboard/settings/integrations/marketplace');const marketplaceError=p.getByRole('alert').filter({hasText:'Unable to load marketplace data.'});await marketplaceError.waitFor();failMarketplace=false;await marketplaceError.getByRole('button',{name:'Retry',exact:true}).click();await p.getByText(app.name,{exact:true}).waitFor();results.push({scenario:'Marketplace failure and Retry',fixture:true,result:'passed'});
  await fit('marketplace-collapsed',p.locator('[data-slot="settings-content"]'));
  // A row's other actions are in its menu since 24 Dec 2026 (they used to open as a strip of buttons under the row).
  const openActions=async()=>{await p.setViewportSize({width:390,height:720});await p.getByRole('button',{name:/^More actions for /}).first().click();await p.getByRole('menu').waitFor()};
  await openActions();await p.screenshot({path:path.join(output,'marketplace-actions-390.png')});await p.keyboard.press('Escape');
  await p.getByRole('button',{name:'Register app',exact:true}).click();dialog=p.getByRole('dialog');await dialog.getByLabel('Name',{exact:true}).fill('Unsaved app');await fit('marketplace-register',dialog);await p.keyboard.press('Escape');
  await openActions();await p.getByRole('menuitem',{name:'Sync settings',exact:true}).click();dialog=p.getByRole('dialog');await dialog.getByRole('button',{name:'Add mapping',exact:true}).click();await fit('marketplace-sync',dialog);await p.keyboard.press('Escape');
  assert.equal(mutations,0,'No configuration mutations allowed');fs.writeFileSync(path.join(output,'results.json'),JSON.stringify(results,null,2));console.log('PASS '+results.length+' integration checks');
 }finally{await browser.close()}
}
main().catch(e=>{console.error(e);process.exitCode=1});
