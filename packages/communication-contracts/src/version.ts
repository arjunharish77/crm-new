// Every service <-> CRM request and response carries `contractVersion` (p1-1 Task P1-1.1). Bump it
// only with a coordinated CRM + service release; the schemas below accept exactly this version.
export const COMM_CONTRACT_VERSION = 1 as const;
export type CommContractVersion = typeof COMM_CONTRACT_VERSION;
