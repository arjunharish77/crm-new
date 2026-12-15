import { queryOne, queryOneAsSystem } from "@/lib/db/query";
import { readPrivateFile, getFileStorageDriver } from "@/lib/storage/file-storage";
import { createHash } from "node:crypto";
import type { PublicTenantBranding, WorkspaceBranding, DomainState } from "@/lib/tenant-branding";
import { BrandingError, canonicalCrmOrigin, dnsInstructions } from "./tenant-branding-rules";

export type BrandingRow = {
  tenantId: string; publicKey: string; displayName: string; logoFileId: string | null; markFileId: string | null;
  revision: number; domainHostname: string | null; domainToken: string | null; domainState: DomainState;
  domainCheckedAt: string | null; domainError: string | null;
};

export function publicBranding(row: BrandingRow, customDomain = false): PublicTenantBranding {
  const asset = (id: string | null) => id ? `/api/public/branding/${encodeURIComponent(row.publicKey)}/assets/${encodeURIComponent(id)}` : null;
  return { publicKey: row.publicKey, displayName: row.displayName, logoUrl: asset(row.logoFileId), markUrl: asset(row.markFileId), revision: row.revision, customDomain };
}

export function workspaceBranding(row: BrandingRow | null, name: string): WorkspaceBranding {
  const platformUrl = canonicalCrmOrigin();
  return {
    publicKey: row?.publicKey ?? null, displayName: row?.displayName ?? name, logoUrl: row ? publicBranding(row).logoUrl : null,
    markUrl: row ? publicBranding(row).markUrl : null, revision: row?.revision ?? 0,
    signInUrl: row ? `${platformUrl}/login?workspace=${encodeURIComponent(row.publicKey)}` : null, platformUrl,
    infrastructureEnabled: process.env.TENANT_CUSTOM_DOMAINS_ENABLED === "true",
    domain: row?.domainHostname && row.domainToken ? { hostname: row.domainHostname, state: row.domainState as Exclude<DomainState, "NONE">, checkedAt: row.domainCheckedAt, error: row.domainError, dns: dnsInstructions(row.domainHostname, row.domainToken) } : null,
  };
}

// Each pre-auth lookup names one public key, saved hostname or saved public-form identifier.
// They cannot accept a SQL fragment, arbitrary tenant context or private file reference.
export async function findPublicBrandingByKey(key: string) {
  if (!/^[a-f0-9-]{36}$/.test(key)) return null;
  return queryOneAsSystem<BrandingRow>(`select b.* from "TenantBranding" b join "Tenant" t on t.id=b."tenantId" where b."publicKey"=$1 and t.status='ACTIVE'`, [key]);
}

export async function findBrandingByHostname(hostname: string) {
  return queryOneAsSystem<BrandingRow>(`select b.* from "TenantBranding" b join "Tenant" t on t.id=b."tenantId" where b."domainHostname"=$1 and b."domainState" in ('DNS_VERIFIED','ACTIVE') and t.status='ACTIVE'`, [hostname]);
}

export async function findPublicFormTenant(identifier: string) {
  if (!identifier || identifier.length > 200) return null;
  return queryOneAsSystem<{ tenantId: string }>(`select f."tenantId" from "Form" f join "Tenant" t on t.id=f."tenantId" where f.id=$1 and f."deletedAt" is null and t.status='ACTIVE'`, [identifier]);
}

export async function findBrandingForPublicForm(identifier: string) {
  const scope = await findPublicFormTenant(identifier);
  if (!scope) return null;
  return queryOneAsSystem<BrandingRow>(`select b.* from "TenantBranding" b where b."tenantId"=$1`, [scope.tenantId]);
}

export async function getOwnPublicBranding(tenantId: string) {
  const row = await queryOne<BrandingRow>(`select * from "TenantBranding" where "tenantId"=$1`, [tenantId]);
  return row ? publicBranding(row) : null;
}

export async function readPublishedBrandAsset(publicKey: string, fileId: string) {
  if (!/^[a-f0-9-]{36}$/.test(publicKey) || !/^[a-f0-9-]{36}$/.test(fileId)) return null;
  const file = await queryOneAsSystem<{ storageKey: string; storageDriver: string; checksum: string }>(
    `select f."storageKey",f."storageDriver",f.checksum from "TenantBranding" b
     join "Tenant" t on t.id=b."tenantId" and t.status='ACTIVE'
     join "FileObject" f on f."tenantId"=b."tenantId" and f.id in (b."logoFileId",b."markFileId")
     where b."publicKey"=$1 and f.id=$2 and f."entityType"='TENANT_BRANDING' and f."entityId"=b."tenantId"
       and f."contentType"='image/png' and f.metadata->>'sanitizedRaster'='true'`, [publicKey, fileId]);
  if (!file) return null;
  if (file.storageDriver !== getFileStorageDriver()) throw new BrandingError("STORAGE_DRIVER_CHANGED", "The branding asset is temporarily unavailable.", 503);
  const bytes = await readPrivateFile(file.storageKey);
  if (createHash("sha256").update(bytes).digest("hex") !== file.checksum) throw new BrandingError("ASSET_INTEGRITY_FAILED", "The branding asset is temporarily unavailable.", 503);
  return bytes;
}
