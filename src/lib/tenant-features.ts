// The features of a workspace, on their own: every page of the CRM reads them (feature-gate.tsx), so this file must not
// import zod. Creating a workspace, with its checks, is in tenant-provisioning.ts (January 2027 audit, FE-11).
export const TENANT_FEATURE_LABELS = {
 opportunityEnabled:'Opportunities', automationEnabled:'Automations', salesGroupsEnabled:'Sales Groups',
 formBuilderEnabled:'Form Builder', advancedReporting:'Advanced Reporting', apiAccessEnabled:'API Access',
 payoutsEnabled:'Payouts & Commissions', gamificationEnabled:'Gamification',
} as const;
export type TenantFeatureKey = keyof typeof TENANT_FEATURE_LABELS;
export const MODULE_FEATURE_KEYS: Record<string,TenantFeatureKey> = {
 OPPORTUNITIES:'opportunityEnabled', AUTOMATIONS:'automationEnabled', FORMS:'formBuilderEnabled',
 REPORTS:'advancedReporting', PAYOUTS:'payoutsEnabled', GAMIFICATION:'gamificationEnabled',
};

// The features a workspace has. The six that are modules follow the module alone (decision 15,
// migration 0126); the stored flag values for them are ignored.
export function effectiveTenantFeatures(features:Record<string,boolean>, statuses:Record<string,string>){
 const result={...features};
 for(const [module,feature] of Object.entries(MODULE_FEATURE_KEYS))result[feature]=statuses[module]!=='DISABLED'&&statuses[module]!=='SUSPENDED';
 return result;
}
