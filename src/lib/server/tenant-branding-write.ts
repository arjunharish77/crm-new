import { randomBytes, randomUUID, createHash } from "node:crypto";
import sharp from "sharp";
import { queryOne, queryOneAsSystem } from "@/lib/db/query";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { withUserManagementContext } from "@/lib/server/user-management-context";
import { assertNotImpersonating } from "@/lib/server/sessions";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import { requireSavedPlatformAdmin } from "@/lib/server/platform-actor";
import { writeAuditRow } from "@/lib/server/audit-write";
import { assertStorageAvailable } from "@/lib/server/usage-limits";
import { writePrivateFile, deletePrivateFile, type PrivateFileWrite } from "@/lib/storage/file-storage";
import { safeOutboundFetch } from "@/lib/server/safe-fetch";
import { BRAND_IMAGE_MAX_BYTES, type BrandAssetKind } from "@/lib/tenant-branding";
import { BrandingError, canonicalCrmOrigin, dnsInstructions, normalizeTenantSubdomain } from "./tenant-branding-rules";
import { workspaceBranding, type BrandingRow } from "./tenant-branding-read";
import { checkBrandingDns } from "./tenant-branding-dns";
import { forgetClientHostnames } from "./client-hostnames";

export type BrandingActor = { id: string; tenantId: string | null; isPlatformAdmin?: boolean; isImpersonating?: boolean; /** A Super Admin working on this workspace from the platform pages; set only by platformBrandingHandler. */ forPlatform?: boolean };

async function adminTransaction<T>(user: BrandingActor, work: (tx: TransactionClient, name: string) => Promise<T>) {
  if (!user.id || !user.tenantId) throw new BrandingError("FORBIDDEN", "A workspace administrator is required.", 403);
  assertNotImpersonating(user, "change workspace branding");
  return withUserManagementContext(user.tenantId, user, context => withTransaction(context, async tx => {
    const tenant = await queryOne<{ name: string; status: string }>(`select name,status from "Tenant" where id=$1 for update`, [user.tenantId], tx);
    if (user.forPlatform) {
      await requireSavedPlatformAdmin(user, process.env.ENFORCE_TENANT_RLS !== "true" ? tx : undefined);
      if (!tenant) throw new BrandingError("TENANT_NOT_FOUND", "This workspace doesn't exist.", 404);
      return work(tx, tenant.name);
    }
    const actor = await queryOne<{ permissions: unknown }>(`select r.permissions from "User" u join "Role" r on r.id=u."roleId" and (r."tenantId"=u."tenantId" or r."tenantId" is null) where u.id=$1 and u."tenantId"=$2 and u."deletedAt" is null and coalesce(u.status,'ACTIVE')='ACTIVE'`, [user.id, user.tenantId], tx);
    if (!tenant || tenant.status !== "ACTIVE" || !actor || !isTenantAdminPermissions(actor.permissions)) throw new BrandingError("FORBIDDEN", "Only an active workspace administrator can change branding.", 403);
    return work(tx, tenant.name);
  }));
}

async function ensureBranding(user: BrandingActor, tx: TransactionClient, name: string) {
  return (await queryOne<BrandingRow>(`insert into "TenantBranding" ("tenantId","publicKey","displayName") values ($1,$2,$3) on conflict ("tenantId") do update set "tenantId"=excluded."tenantId" returning *`, [user.tenantId, randomUUID(), name.slice(0, 120) || "Workspace"], tx))!;
}

export async function readWorkspaceBranding(user: BrandingActor) {
  return adminTransaction(user, async (tx, name) => workspaceBranding(await queryOne<BrandingRow>(`select * from "TenantBranding" where "tenantId"=$1`, [user.tenantId], tx), name));
}

export async function sanitizeBrandImage(bytes: Buffer, kind: BrandAssetKind) {
  if (!bytes.length || bytes.length > BRAND_IMAGE_MAX_BYTES) throw new BrandingError("IMAGE_SIZE", "Choose a PNG, JPEG or WebP image up to 2 MB.");
  try {
    const image = sharp(bytes, { limitInputPixels: 16_777_216, animated: false, failOn: "warning" });
    const metadata = await image.metadata();
    if (!["png", "jpeg", "webp"].includes(metadata.format || "") || !metadata.width || !metadata.height || metadata.width > 8192 || metadata.height > 8192 || (metadata.pages ?? 1) > 1) throw new Error("UNSUPPORTED_RASTER");
    const result = await image.rotate().resize({ width: kind === "mark" ? 256 : 1200, height: kind === "mark" ? 256 : 400, fit: "inside", withoutEnlargement: true }).png().toBuffer();
    if (result.length > BRAND_IMAGE_MAX_BYTES) throw new Error("OUTPUT_TOO_LARGE");
    return result;
  } catch { throw new BrandingError("IMAGE_INVALID", "That image could not be read. Choose a still PNG, JPEG or WebP image."); }
}

type StoredAsset = { id: string; kind: BrandAssetKind; file: PrivateFileWrite };
async function discardUnreferenced(asset: StoredAsset, tenantId: string) {
  // A failed COMMIT can be ambiguous: never remove a file while its row may have committed.
  try {
    const used = await queryOneAsSystem(`select id from "FileObject" where "tenantId"=$1 and id=$2`, [tenantId, asset.id]);
    if (!used) await deletePrivateFile(asset.file.storageKey);
  } catch { /* Keep an unconfirmed private orphan rather than delete a published logo. */ }
}

export async function saveWorkspaceBranding(user: BrandingActor, input: { displayName: string; revision: number; removeLogo: boolean; removeMark: boolean; logo?: Buffer; mark?: Buffer }) {
  if (!user.tenantId) throw new BrandingError("FORBIDDEN", "A workspace is required.", 403);
  const displayName = input.displayName.trim();
  if (!displayName || displayName.length > 120 || /[\u0000-\u001f\u007f]/.test(displayName) || !Number.isSafeInteger(input.revision) || input.revision < 0) throw new BrandingError("BRANDING_INVALID", "Enter a display name of up to 120 characters and reload if this page is outdated.");
  const prepared: Array<{ kind: BrandAssetKind; bytes: Buffer }> = [];
  for (const kind of ["logo", "mark"] as const) if (input[kind]) prepared.push({ kind, bytes: await sanitizeBrandImage(input[kind]!, kind) });
  const stored: StoredAsset[] = [];
  const oldStorageKeys: string[] = [];
  try {
    await adminTransaction(user, async () => undefined);
    if (prepared.length) await withUserManagementContext(user.tenantId!, user, () => assertStorageAvailable(user.tenantId!, prepared.reduce((sum, a) => sum + a.bytes.length, 0)));
    for (const image of prepared) {
      const id = randomUUID();
      const tenantPrefix = createHash("sha256").update(user.tenantId!).digest("hex").slice(0, 32);
      const file = await writePrivateFile(`branding/${tenantPrefix}/${id}.png`, image.bytes, { bucket: "branding", contentType: "image/png" });
      stored.push({ id, kind: image.kind, file });
    }
    await adminTransaction(user, async (tx, name) => {
      const row = await ensureBranding(user, tx, name);
      if (row.revision !== input.revision) throw new BrandingError("BRANDING_CHANGED", "Branding changed in another session. Reload before saving.", 409);
      let logo = input.removeLogo ? null : row.logoFileId;
      let mark = input.removeMark ? null : row.markFileId;
      for (const asset of stored) {
        await tx.query(`insert into "FileObject" (id,"tenantId","storageDriver",bucket,"storageKey","originalFilename","contentType","byteSize",checksum,"entityType","entityId",visibility,metadata,"createdBy") values ($1,$2,$3,$4,$5,$6,'image/png',$7,$8,'TENANT_BRANDING',$2,'TENANT',$9,$10)`, [asset.id, user.tenantId, asset.file.driver, asset.file.bucket, asset.file.storageKey, `${asset.kind}.png`, asset.file.byteSize, asset.file.checksum, JSON.stringify({ sanitizedRaster: true, scanEngine: "none-configured" }), user.id]);
        if (asset.kind === "logo") logo = asset.id; else mark = asset.id;
      }
      await tx.query(`update "TenantBranding" set "displayName"=$1,"logoFileId"=$2,"markFileId"=$3,revision=revision+1,"updatedAt"=now() where "tenantId"=$4`, [displayName, logo, mark, user.tenantId]);
      for (const id of [row.logoFileId, row.markFileId]) if (id && id !== logo && id !== mark) {
        const removed = await queryOne<{ storageKey: string }>(`delete from "FileObject" where "tenantId"=$1 and id=$2 and "entityType"='TENANT_BRANDING' returning "storageKey"`, [user.tenantId, id], tx);
        if (removed) oldStorageKeys.push(removed.storageKey);
      }
      await writeAuditRow(user, { action: "TENANT_BRANDING_UPDATED", entityType: "TENANT_BRANDING", entityId: user.tenantId!, before: { displayName: row.displayName, revision: row.revision }, after: { displayName, revision: row.revision + 1, hasLogo: !!logo, hasMark: !!mark } }, tx);
    });
  } catch (error) {
    await Promise.all(stored.map(asset => discardUnreferenced(asset, user.tenantId!)));
    throw error;
  }
  await Promise.all(oldStorageKeys.map(key => deletePrivateFile(key).catch(() => undefined)));
  return readWorkspaceBranding(user);
}

export async function setWorkspaceDomain(user: BrandingActor, input: unknown) {
  const hostname = normalizeTenantSubdomain(input);
  dnsInstructions(hostname, "check");
  try {
    await adminTransaction(user, async (tx, name) => {
      const row = await ensureBranding(user, tx, name);
      if (row.domainHostname && row.domainHostname !== hostname) throw new BrandingError("DOMAIN_ALREADY_CONFIGURED", "Remove the current custom domain before adding another.", 409);
      if (row.domainHostname === hostname) return;
      await tx.query(`update "TenantBranding" set "domainHostname"=$1,"domainToken"=$2,"domainState"='PENDING',"domainError"=null,"domainCheckedAt"=null,revision=revision+1,"updatedAt"=now() where "tenantId"=$3`, [hostname, randomBytes(32).toString("hex"), user.tenantId]);
      await writeAuditRow(user, { action: "TENANT_DOMAIN_ADDED", entityType: "TENANT_BRANDING", entityId: user.tenantId!, after: { hostname } }, tx);
    });
  } catch (error) {
    if ((error as { code?: string }).code === "23505" || (error as { cause?: { error?: { code?: string } } }).cause?.error?.code === "23505") throw new BrandingError("DOMAIN_IN_USE", "This subdomain is already assigned. Contact the platform administrator if it should be released.", 409);
    throw error;
  }
  return readWorkspaceBranding(user);
}

export async function removeWorkspaceDomain(user: BrandingActor, hostname: string) {
  await adminTransaction(user, async (tx, name) => {
    const row = await ensureBranding(user, tx, name);
    if (row.domainHostname !== hostname) throw new BrandingError("DOMAIN_CHANGED", "The domain changed. Reload before removing it.", 409);
    await tx.query(`update "TenantBranding" set "domainHostname"=null,"domainToken"=null,"domainState"='NONE',"domainCheckedAt"=null,"domainError"=null,revision=revision+1,"updatedAt"=now() where "tenantId"=$1`, [user.tenantId]);
    await writeAuditRow(user, { action: "TENANT_DOMAIN_REMOVED", entityType: "TENANT_BRANDING", entityId: user.tenantId!, before: { hostname } }, tx);
  });
  return readWorkspaceBranding(user);
}

export async function verifyWorkspaceDomain(user: BrandingActor) {
  const initial = await queryOne<BrandingRow>(`select * from "TenantBranding" where "tenantId"=$1`, [user.tenantId]);
  if (!initial?.domainHostname) throw new BrandingError("DOMAIN_MISSING", "Add your custom subdomain first.");
  await adminTransaction(user, async () => undefined);
  const valid = await checkBrandingDns(initial);
  const checkedRevision = await adminTransaction(user, async tx => {
    const row = await queryOne<BrandingRow>(`select * from "TenantBranding" where "tenantId"=$1`, [user.tenantId], tx);
    if (row?.domainToken !== initial.domainToken || row.domainHostname !== initial.domainHostname || row.revision !== initial.revision) throw new BrandingError("DOMAIN_CHANGED", "The domain or branding changed. Reload before verifying.", 409);
    await tx.query(`update "TenantBranding" set "domainState"=$1,"domainCheckedAt"=now(),"domainError"=$2,revision=revision+1,"updatedAt"=now() where "tenantId"=$3`, [valid ? "DNS_VERIFIED" : "PENDING", valid ? null : "DNS_NOT_READY", user.tenantId]);
    await writeAuditRow(user, { action: "TENANT_DOMAIN_DNS_CHECKED", entityType: "TENANT_BRANDING", entityId: user.tenantId!, after: { hostname: initial.domainHostname, verified: valid } }, tx);
    return row.revision + 1;
  });
  // The address is opened right below, and the CRM and the web server only answer for one they know.
  if (valid) forgetClientHostnames();
  let ready = false;
  if (valid && process.env.TENANT_CUSTOM_DOMAINS_ENABLED === "true") {
    try {
      const response = await safeOutboundFetch(`https://${initial.domainHostname}/api/public/branding/health`, {}, { timeoutMs: 20_000, maxResponseBytes: 2048 });
      const body = JSON.parse(response.text);
      ready = response.ok && !response.truncated && body.publicKey === initial.publicKey && body.hostname === initial.domainHostname;
    } catch { ready = false; }
  }
  if (valid) await adminTransaction(user, async tx => {
    const updated = await tx.query(`update "TenantBranding" set "domainState"=$1,"domainError"=$2,revision=revision+1,"updatedAt"=now() where "tenantId"=$3 and "domainHostname"=$4 and "domainToken"=$5 and revision=$6`, [ready ? "ACTIVE" : "DNS_VERIFIED", ready ? null : process.env.TENANT_CUSTOM_DOMAINS_ENABLED === "true" ? "HTTPS_NOT_READY" : "PLATFORM_SETUP_REQUIRED", user.tenantId, initial.domainHostname, initial.domainToken, checkedRevision]);
    if (updated.rowCount !== 1) throw new BrandingError("DOMAIN_CHANGED", "The domain changed. Reload before verifying.", 409);
    if (ready) await writeAuditRow(user, { action: "TENANT_DOMAIN_CONNECTED", entityType: "TENANT_BRANDING", entityId: user.tenantId!, after: { hostname: initial.domainHostname } }, tx);
  });
  return readWorkspaceBranding(user);
}
