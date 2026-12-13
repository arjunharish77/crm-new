import { describe,it,expect,vi,beforeEach,afterEach } from 'vitest';
import { tenantProvisioningSchema,resolveTenantProvisioning,effectiveTenantFeatures } from '@/lib/tenant-provisioning';
import { runWithTenantContext } from '@/lib/db/tenant-context';
const catalog=[{key:'LEADS',name:'Leads',category:'CORE',isCore:true},{key:'OPPORTUNITIES',name:'Opportunities',category:'SALES',isCore:false},{key:'AI_COPILOT',name:'AI',category:'AI',isCore:false},{key:'PAYOUTS',name:'Payouts',category:'PARTNER',isCore:false}];
const input={name:'Tenant',adminName:'Admin',adminEmail:'admin@example.invalid',adminPassword:'Test-only-pass'};
describe('tenant provisioning selection',()=>{
 it('persists every catalog module and matches legacy flags to selected modules',()=>{const result=resolveTenantProvisioning(catalog,{...input,modules:{OPPORTUNITIES:false,AI_COPILOT:false,PAYOUTS:false},features:{apiAccessEnabled:true}});expect(result.modules).toHaveLength(4);expect(result.modules.find(m=>m.moduleKey==='AI_COPILOT')?.status).toBe('DISABLED');expect(result.features).toMatchObject({opportunityEnabled:false,payoutsEnabled:false,apiAccessEnabled:true});});
 it('preserves old caller defaults and the legacy Opportunities switch',()=>{const result=resolveTenantProvisioning(catalog,{...input,opportunityEnabled:false});expect(result.features.apiAccessEnabled).toBe(false);expect(result.modules.find(m=>m.moduleKey==='OPPORTUNITIES')?.status).toBe('DISABLED');});
 it('rejects unknown modules and disabled core modules before provisioning',()=>{expect(()=>resolveTenantProvisioning(catalog,{...input,modules:{UNKNOWN:true}})).toThrow('UNKNOWN_MODULE_SELECTION');expect(()=>resolveTenantProvisioning(catalog,{...input,modules:{LEADS:false}})).toThrow('CORE_MODULE_CANNOT_BE_DISABLED');expect(()=>resolveTenantProvisioning([],input)).toThrow('MODULE_CATALOG_UNAVAILABLE');});
 it('refuses a selection that breaks a module dependency, naming it',()=>{const withPartners=[...catalog,{key:'PARTNERS',name:'Partners',category:'PARTNER',isCore:false}];expect(()=>resolveTenantProvisioning(withPartners,{...input,modules:{PARTNERS:false,PAYOUTS:true}})).toThrow("MODULE_DEPENDENCY: Payouts won't work: Partners is disabled.");expect(resolveTenantProvisioning(withPartners,{...input,modules:{PARTNERS:false,PAYOUTS:false}}).modules.find(m=>m.moduleKey==='PAYOUTS')?.status).toBe('DISABLED');});
 it('starts unbuilt modules and Voice bots off unless chosen, and refuses switching an unbuilt one on',()=>{
  const full=[...catalog,{key:'COUNSELING',name:'Counseling',category:'OPERATIONS',isCore:false},{key:'VOICE_BOT',name:'Voice bots',category:'AI',isCore:false},{key:'TELEPHONY',name:'Telephony',category:'COMMS',isCore:false}];
  const result=resolveTenantProvisioning(full,input);
  expect(result.modules.find(m=>m.moduleKey==='COUNSELING')?.status).toBe('DISABLED');
  expect(result.modules.find(m=>m.moduleKey==='VOICE_BOT')?.status).toBe('DISABLED');
  expect(result.modules.find(m=>m.moduleKey==='TELEPHONY')?.status).toBe('ENABLED');
  expect(resolveTenantProvisioning(full,{...input,modules:{VOICE_BOT:true}}).modules.find(m=>m.moduleKey==='VOICE_BOT')?.status).toBe('ENABLED');
  expect(()=>resolveTenantProvisioning(full,{...input,modules:{COUNSELING:true}})).toThrow('MODULE_NOT_AVAILABLE');
 });
 it('rejects malformed switches and unknown feature flags',()=>{expect(tenantProvisioningSchema.safeParse({...input,modules:{LEADS:'false'}}).success).toBe(false);expect(tenantProvisioningSchema.safeParse({...input,features:{unknown:true}}).success).toBe(false);});
 it('disabled and suspended catalog modules override true feature flags',()=>{expect(effectiveTenantFeatures({opportunityEnabled:true,payoutsEnabled:true},{OPPORTUNITIES:'DISABLED',PAYOUTS:'SUSPENDED'})).toMatchObject({opportunityEnabled:false,payoutsEnabled:false});expect(effectiveTenantFeatures({gamificationEnabled:false},{}).gamificationEnabled).toBe(true);expect(effectiveTenantFeatures({opportunityEnabled:true},{OPPORTUNITIES:'TRIAL'}).opportunityEnabled).toBe(true);});
});
const db=vi.hoisted(()=>({query:vi.fn(),queryOne:vi.fn(),execute:vi.fn()}));
const tx=vi.hoisted(()=>({query:vi.fn()}));
const platform=vi.hoisted(()=>({check:vi.fn()}));
const transaction=vi.hoisted(()=>vi.fn(async(_:unknown,fn:(tx:unknown)=>Promise<unknown>)=>fn(tx)));
vi.mock('@/lib/db/query',()=>db);
vi.mock('@/lib/db/transaction',()=>({withTransaction:transaction}));
vi.mock('@/lib/server/platform-actor',()=>({requireSavedPlatformAdmin:platform.check}));
vi.mock('bcryptjs',()=>({default:{hash:vi.fn().mockResolvedValue('test-hash')}}));
// B21: the TENANT_CREATED platform audit row joins the provisioning transaction (never the password or email).
const platformAudit=vi.hoisted(()=>({writePlatformAuditRow:vi.fn(async()=>'platform-audit-1')}));
vi.mock('@/lib/server/platform-audit',()=>platformAudit);
describe('atomic tenant provisioning repository',()=>{
 afterEach(()=>vi.unstubAllEnvs());
 beforeEach(()=>{vi.unstubAllEnvs();vi.clearAllMocks();platform.check.mockResolvedValue({id:'platform-admin',tenantId:null,roleId:'saved-role'});db.query.mockResolvedValue(catalog);db.queryOne.mockImplementation(async(_sql:string,args:unknown[])=>({id:args[0]}));});
 it('writes selected entitlements, feature flags and audit rows in the same transaction as tenant/admin',async()=>{const {createTenantWithAdmin}=await import('@/lib/repositories/auth-admin-postgres');await createTenantWithAdmin({...input,modules:{AI_COPILOT:false,OPPORTUNITIES:false}},{id:'platform-admin'});const calls=db.queryOne.mock.calls;expect(calls.every(c=>c[2]===tx)).toBe(true);expect(calls.filter(c=>c[0].startsWith('insert into "TenantModuleEntitlement"'))).toHaveLength(4);expect(calls.filter(c=>c[0].startsWith('insert into "TenantModuleAuditLog"'))).toHaveLength(4);expect(calls.find(c=>c[0].startsWith('insert into "TenantFeature"'))?.[1]).toContain(false);const [auditClient,entry]=platformAudit.writePlatformAuditRow.mock.calls[0] as unknown as [unknown,{action:string;actor:unknown;after:Record<string,unknown>}];expect(auditClient).toBe(tx);expect(entry).toMatchObject({action:'TENANT_CREATED',actor:{kind:'PLATFORM_ADMIN',userId:'platform-admin'}});expect(JSON.stringify(entry)).not.toContain(input.adminPassword);expect(JSON.stringify(entry)).not.toContain(input.adminEmail);});
 it('does not insert any tenant data for an invalid catalog selection',async()=>{const {createTenantWithAdmin}=await import('@/lib/repositories/auth-admin-postgres');await expect(createTenantWithAdmin({...input,modules:{LEADS:false}})).rejects.toThrow('CORE_MODULE_CANNOT_BE_DISABLED');expect(db.queryOne).not.toHaveBeenCalled();});
 it('uses the new target rather than a foreign parent context',async()=>{const {createTenantWithAdmin}=await import('@/lib/repositories/auth-admin-postgres');const created=await runWithTenantContext({tenantId:'parent',userId:'parent-user',roleId:null},()=>createTenantWithAdmin(input,{id:'platform-admin'}));expect(transaction.mock.calls[0][0]).toEqual({id:'platform-admin',tenantId:created.tenantId,roleId:'saved-role'});});
 it('refuses a rejected creator before creating any tenant data',async()=>{platform.check.mockRejectedValueOnce(new Error('FORBIDDEN'));const {createTenantWithAdmin}=await import('@/lib/repositories/auth-admin-postgres');await expect(createTenantWithAdmin(input,{id:'ordinary-user'})).rejects.toThrow('FORBIDDEN');expect(transaction).not.toHaveBeenCalled();expect(db.queryOne).not.toHaveBeenCalled();});
 it('refuses actorless restricted execution and actorless request execution',async()=>{const {createTenantWithAdmin}=await import('@/lib/repositories/auth-admin-postgres');vi.stubEnv('ENFORCE_TENANT_RLS','true');await expect(createTenantWithAdmin(input)).rejects.toThrow('FORBIDDEN');vi.stubEnv('ENFORCE_TENANT_RLS','false');await expect(runWithTenantContext({tenantId:null,userId:null,roleId:null,requestScoped:true},()=>createTenantWithAdmin(input))).rejects.toThrow('FORBIDDEN');expect(transaction).not.toHaveBeenCalled();});
});
