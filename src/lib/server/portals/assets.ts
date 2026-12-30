import { createHash, randomBytes, randomUUID } from "node:crypto";
import sharp from "sharp";
import { z } from "zod";
import { execute, query, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { queryOneAsSystem } from "@/lib/db/query";
import { checkRateLimit } from "@/lib/server/rate-limit";
import { safeOutboundFetchBytes } from "@/lib/server/safe-fetch";
import { assertStorageForWorkspace } from "@/lib/server/usage-limits";
import { safeFileName } from "@/lib/storage/attachment-policy";
import { deletePrivateFile, readPrivateFile, writePrivateFile } from "@/lib/storage/file-storage";
import { getActingUserById } from "@/lib/server/acting-user";
import { assertPortals, findPortal, mayUsePortals, type PortalUser } from "./access";
import { PortalError, portalInputError } from "./errors";
import { logPortal, type PortalAssetView } from "./store";
import { hashToken } from "./site";
import { canonicalCrmOrigin } from "@/lib/server/tenant-branding-rules";

// Pictures, fonts and downloads of a portal's pages. Staff put them there, but they are shown to the world, so what a
// file is comes from its first bytes, never from its name: a picture is drawn again (which drops anything hidden in
// it), a font has to be one, a document has to be a PDF. SVG and HTML are never taken: both can run scripts.

const IMAGE_MAX = 10 * 1024 * 1024, FONT_MAX = 2 * 1024 * 1024, DOCUMENT_MAX = 20 * 1024 * 1024, MOST_ASSETS = 1000;
export const MAX_ASSET_MB = DOCUMENT_MAX / 1024 / 1024;
export const ASSET_KINDS = ["IMAGE", "FONT", "DOCUMENT"] as const;
type Kind = (typeof ASSET_KINDS)[number];
type Prepared = { bytes: Buffer; contentType: string; extension: string; width: number | null; height: number | null };

export async function prepareAsset(kind: Kind, bytes: Buffer): Promise<Prepared> {
  if (!bytes.length) throw new PortalError("The file is empty.");
  const most = kind === "IMAGE" ? IMAGE_MAX : kind === "FONT" ? FONT_MAX : DOCUMENT_MAX;
  if (bytes.length > most) throw new PortalError(`This file is too large. The most is ${most / 1024 / 1024} MB.`, 413);
  const start = bytes.subarray(0, 4).toString("latin1");
  if (kind === "FONT") {
    if (start !== "wOF2" && start !== "wOFF") throw new PortalError("Choose a font as a WOFF2 or WOFF file.");
    return { bytes, contentType: start === "wOF2" ? "font/woff2" : "font/woff", extension: start === "wOF2" ? "woff2" : "woff", width: null, height: null };
  }
  if (kind === "DOCUMENT") {
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new PortalError("Choose a PDF file.");
    return { bytes, contentType: "application/pdf", extension: "pdf", width: null, height: null };
  }
  try {
    const source = sharp(bytes, { limitInputPixels: 60_000_000, animated: true, failOn: "error" });
    const about = await source.metadata();
    if (!["png", "jpeg", "webp", "gif", "heif"].includes(about.format ?? "")) throw new Error("FORMAT");
    const moving = (about.pages ?? 1) > 1;
    // A photo from a phone is far larger than any screen: kept at up to 2400 wide, as WebP.
    const drawn = moving ? source.resize({ width: 1200, withoutEnlargement: true }) : sharp(bytes, { limitInputPixels: 60_000_000, failOn: "error" }).rotate().resize({ width: 2400, height: 2400, fit: "inside", withoutEnlargement: true });
    const { data, info } = await drawn.webp({ quality: 84, ...(about.format === "png" && !moving ? { nearLossless: true } : {}) }).toBuffer({ resolveWithObject: true });
    return { bytes: data, contentType: "image/webp", extension: "webp", width: info.width, height: moving && info.pageHeight ? info.pageHeight : info.height };
  } catch { throw new PortalError("This picture can't be read. Choose a PNG, JPG, WebP or GIF."); }
}

const about = z.object({ kind: z.enum(ASSET_KINDS).default("IMAGE"), alt: z.string().trim().max(300).default(""), name: z.string().trim().max(160).optional() });
export async function addAsset(user: PortalUser, portalId: string, input: { bytes: Buffer; fileName: string; kind?: unknown; alt?: unknown; name?: unknown }): Promise<PortalAssetView> {
  const tenantId = await assertPortals(user, "write");
  await findPortal(tenantId, portalId);
  return storeAsset(tenantId, portalId, user, input);
}
/** A public picture by its web address, into the portal's own files: fetched by the guarded client (no internal address, no large answer), then checked and drawn again like an upload. Whatever goes wrong there reads the same, so that nobody can look around in a network with it. */
export async function addPictureFromAddress(user: PortalUser, portalId: string, input: { url: string; alt?: string; name?: string }, fetchBytes: typeof safeOutboundFetchBytes = safeOutboundFetchBytes): Promise<PortalAssetView> {
  const tenantId = await assertPortals(user, "write");
  await findPortal(tenantId, portalId);
  let address: URL;
  try { address = new URL(input.url); } catch { throw new PortalError("Give the picture's full address, such as https://example.com/logo.png."); }
  if (address.protocol !== "https:" || address.username || address.password || address.port || input.url.length > 2000) throw new PortalError("Only a plain https:// address of a picture works here.");
  if (!(await checkRateLimit({ key: `portal-picture:${tenantId}:${user.id}`, limit: 60, windowSeconds: 3600 })).allowed) throw new PortalError("That were many pictures at once. Try again later, or upload them.", 429);
  const answer = await fetchBytes(address.toString(), { timeoutMs: 15_000, maxResponseBytes: IMAGE_MAX, maxRedirects: 2 }).catch(() => null);
  if (!answer?.ok || !answer.bytes.length) throw new PortalError("This picture couldn't be fetched. The address has to be public and lead to the picture itself (at most 10 MB). Otherwise upload the file.", 422);
  return storeAsset(tenantId, portalId, user, { bytes: answer.bytes, fileName: decodeName(address.pathname), kind: "IMAGE", alt: input.alt, name: input.name });
}
const decodeName = (path: string) => { const last = path.split("/").filter(Boolean).at(-1) ?? ""; try { return decodeURIComponent(last).slice(0, 160) || "picture"; } catch { return last.slice(0, 160) || "picture"; } };
async function storeAsset(tenantId: string, portalId: string, user: PortalUser | null, input: { bytes: Buffer; fileName: string; kind?: unknown; alt?: unknown; name?: unknown }): Promise<PortalAssetView> {
  const checked = about.safeParse({ kind: input.kind || undefined, alt: input.alt || undefined, name: input.name || undefined });
  if (!checked.success) throw portalInputError(checked.error);
  const { kind, alt } = checked.data, name = checked.data.name || safeFileName(input.fileName);
  const count = await queryOne<{ count: number }>(`select count(*)::int as count from "PortalAsset" where "tenantId" = $1 and "portalId" = $2 and "deletedAt" is null`, [tenantId, portalId]);
  if ((count?.count ?? 0) >= MOST_ASSETS) throw new PortalError(`A portal can have ${MOST_ASSETS} files. Delete some first.`, 409);
  const ready = await prepareAsset(kind, input.bytes), checksum = createHash("sha256").update(ready.bytes).digest("hex");
  // The same picture again is the one that is there.
  const same = await queryOne<PortalAssetView>(`select id, kind, name, alt, "contentType", "byteSize", width, height from "PortalAsset" where "tenantId" = $1 and "portalId" = $2 and checksum = $3 and kind = $4 and "deletedAt" is null`, [tenantId, portalId, checksum, kind]);
  if (same) return { ...same, url: `/api/portals/${portalId}/assets/${same.id}` };
  await assertStorageForWorkspace(tenantId, ready.bytes.length);
  const id = randomUUID(), objectId = randomUUID();
  const file = await writePrivateFile(`portals/${tenantId}/assets/${objectId}.${ready.extension}`, ready.bytes, { bucket: "portal-assets", contentType: ready.contentType });
  try {
    await withTransaction({ id: user?.id ?? "", tenantId }, async (tx) => {
      await insertFileObject(tx, { id: objectId, tenantId, file, fileName: name, contentType: ready.contentType, entityType: "PORTAL_ASSET", entityId: id, createdBy: user?.id ?? null });
      await execute(`insert into "PortalAsset" (id, "tenantId", "portalId", kind, name, alt, "fileObjectId", "contentType", "byteSize", width, height, checksum, "createdBy") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
        [id, tenantId, portalId, kind, name, alt, objectId, ready.contentType, ready.bytes.length, ready.width, ready.height, checksum, user?.id ?? null], tx);
    });
  } catch (error) { await deletePrivateFile(file.storageKey).catch(() => undefined); throw error; }
  return { id, kind, name, alt, contentType: ready.contentType, byteSize: ready.bytes.length, width: ready.width, height: ready.height, url: `/api/portals/${portalId}/assets/${id}` };
}
export const insertFileObject = (tx: Queryable, input: { id: string; tenantId: string; file: { driver: string; bucket: string; storageKey: string; byteSize: number; checksum: string }; fileName: string; contentType: string; entityType: string; entityId: string; createdBy: string | null; metadata?: Record<string, unknown> }) =>
  execute(`insert into "FileObject" (id, "tenantId", "storageDriver", bucket, "storageKey", "originalFilename", "contentType", "byteSize", checksum, "entityType", "entityId", visibility, metadata, "createdBy", "createdAt", "updatedAt") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'PRIVATE', $12, $13, now(), now())`,
    [input.id, input.tenantId, input.file.driver, input.file.bucket, input.file.storageKey, input.fileName, input.contentType, input.file.byteSize, input.file.checksum, input.entityType, input.entityId, JSON.stringify(input.metadata ?? {}), input.createdBy], tx);

export async function changeAsset(user: PortalUser, portalId: string, assetId: string, raw: unknown) {
  const tenantId = await assertPortals(user, "write");
  const checked = z.object({ name: z.string().trim().min(1, "Give it a name").max(160).optional(), alt: z.string().trim().max(300).optional() }).safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const row = await queryOne<PortalAssetView>(`update "PortalAsset" set name = coalesce($4, name), alt = coalesce($5, alt) where "tenantId" = $1 and "portalId" = $2 and id = $3 and "deletedAt" is null returning id, kind, name, alt, "contentType", "byteSize", width, height`, [tenantId, portalId, assetId, checked.data.name ?? null, checked.data.alt ?? null]);
  if (!row) throw new PortalError("This file isn't there any more.", 404);
  return { ...row, url: `/api/portals/${portalId}/assets/${row.id}` };
}
/** Off the list at once. While the draft, or a version on staging or live, still shows it, the file itself stays readable there. */
export async function removeAsset(user: PortalUser, portalId: string, assetId: string) {
  const tenantId = await assertPortals(user, "write");
  await withTransaction({ id: user.id, tenantId }, async (tx) => {
    const used = await queryOne<{ live: boolean; draft: boolean }>(
      `select coalesce(position($3 in (select v.document::text from "PortalVersion" v where v.id = p."liveVersionId")) > 0, false) as live, position($3 in p.draft::text) > 0 as draft from "Portal" p where p."tenantId" = $1 and p.id = $2`, [tenantId, portalId, assetId], tx);
    if (used?.live || used?.draft) throw new PortalError(used.draft ? "This file is used on a page. Take it off the page first." : "The live portal still shows this file. Publish a version without it first.", 409);
    if (!(await execute(`update "PortalAsset" set "deletedAt" = now() where "tenantId" = $1 and "portalId" = $2 and id = $3 and "deletedAt" is null`, [tenantId, portalId, assetId], tx))) throw new PortalError("This file isn't there any more.", 404);
    await logPortal(tx, user, tenantId, portalId, "FILE_DELETED", null, { assetId });
  });
}

export type AssetBytes = { bytes: Buffer; contentType: string; name: string; kind: Kind };
/** `scope`: only what this version shows, for an address the world can open. */
export async function assetBytes(tenantId: string, portalId: string, assetId: string, options: { deletedToo?: boolean } = {}): Promise<AssetBytes> {
  const row = /^[A-Za-z0-9_-]{8,64}$/.test(assetId) ? await queryOne<{ storageKey: string; contentType: string; name: string; kind: Kind }>(
    `select f."storageKey", a."contentType", a.name, a.kind from "PortalAsset" a join "FileObject" f on f.id = a."fileObjectId" and f."tenantId" = a."tenantId" where a."tenantId" = $1 and a."portalId" = $2 and a.id = $3${options.deletedToo ? "" : ` and a."deletedAt" is null`}`, [tenantId, portalId, assetId]) : null;
  if (!row) throw new PortalError("This file isn't there.", 404);
  const bytes = await readPrivateFile(row.storageKey).catch(() => null);
  if (!bytes) throw new PortalError("This file isn't there.", 404);
  return { bytes: Buffer.from(bytes), contentType: row.contentType, name: row.name, kind: row.kind };
}
export async function staffAsset(user: PortalUser, portalId: string, assetId: string) {
  const tenantId = await assertPortals(user, "read");
  return assetBytes(tenantId, portalId, assetId, { deletedToo: true });
}
export function assetResponse(asset: AssetBytes, cache: string) {
  const fileName = asset.name.replace(/[^\w .-]/g, "_").slice(0, 120) || "file";
  return new Response(new Uint8Array(asset.bytes), { headers: {
    "Content-Type": asset.contentType, "Content-Length": String(asset.bytes.length), "Cache-Control": cache, "X-Content-Type-Options": "nosniff", "Cross-Origin-Resource-Policy": "same-origin",
    // A PDF opened straight from here may not run anything either.
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox", "Content-Disposition": `${asset.kind === "DOCUMENT" ? "attachment" : "inline"}; filename="${fileName}"`,
  } });
}

// ---- One-time links ---------------------------------------------------------------------------------------
type LinkRow = { id: string; tenantId: string; portalId: string; versionId: string | null; createdBy: string | null };
const linkInput = z.object({ kind: z.enum(["PREVIEW", "UPLOAD"]), versionId: z.string().max(100).nullish() });
/** PREVIEW: a private page of the draft (as it is when it is opened) or of one version, for two days. UPLOAD: a drop box for files, for an hour. */
export async function makeLink(user: PortalUser, portalId: string, raw: unknown) {
  const tenantId = await assertPortals(user, "write");
  const checked = linkInput.safeParse(raw);
  if (!checked.success) throw portalInputError(checked.error);
  const { kind, versionId } = checked.data;
  await findPortal(tenantId, portalId);
  if (versionId && !(await queryOne(`select id from "PortalVersion" where "tenantId" = $1 and "portalId" = $2 and id = $3`, [tenantId, portalId, versionId]))) throw new PortalError("This version isn't there.", 404);
  const token = randomBytes(32).toString("base64url");
  const row = await queryOne<{ expiresAt: Date }>(`insert into "PortalLink" (id, "tenantId", "portalId", kind, "tokenHash", "versionId", "maxUses", "expiresAt", "createdBy") values ($1, $2, $3, $4, $5, $6, $7, now() + make_interval(hours => $8), $9) returning "expiresAt"`,
    [randomUUID(), tenantId, portalId, kind, hashToken(token), versionId ?? null, kind === "UPLOAD" ? 40 : 100_000, kind === "UPLOAD" ? 1 : 48, user.id]);
  await execute(`delete from "PortalLink" where "tenantId" = $1 and "expiresAt" < now() - interval '7 days'`, [tenantId]);
  return { url: `${canonicalCrmOrigin()}${kind === "UPLOAD" ? `/portal-upload/${token}` : `/portal-preview/${token}`}`, expiresAt: row!.expiresAt };
}
/** The link behind a token, while it works. Whoever made it must still be somebody who may do this. */
export async function openLink(token: string, kind: "PREVIEW" | "UPLOAD"): Promise<LinkRow> {
  const row = /^[A-Za-z0-9_-]{40,60}$/.test(token) ? await queryOneAsSystem<LinkRow>(
    `select l.id, l."tenantId", l."portalId", l."versionId", l."createdBy" from "PortalLink" l join "Portal" p on p."tenantId" = l."tenantId" and p.id = l."portalId" and p.status <> 'ARCHIVED' join "Tenant" t on t.id = l."tenantId" and t.status = 'ACTIVE'
       join "User" u on u.id = l."createdBy" and u."tenantId" = l."tenantId" and u.status = 'ACTIVE' and u."deletedAt" is null
      where l."tokenHash" = $1 and l.kind = $2 and l."revokedAt" is null and l."expiresAt" > now() and l.uses < l."maxUses"`, [hashToken(token), kind]) : null;
  // Their rights as they are now: a link made before they lost them ends with them.
  const maker = row?.createdBy ? await getActingUserById(row.createdBy) : null;
  if (!row || !maker || maker.tenantId !== row.tenantId || !mayUsePortals(maker as never, "write")) throw new PortalError("This link has ended. Ask for a new one.", 404);
  return row;
}
export async function uploadThroughLink(token: string, input: { bytes: Buffer; fileName: string; kind?: unknown; alt?: unknown; name?: unknown }) {
  const link = await openLink(token, "UPLOAD");
  return runInWorkspace(link.tenantId, async () => {
    const counted = await execute(`update "PortalLink" set uses = uses + 1 where "tenantId" = $1 and id = $2 and uses < "maxUses"`, [link.tenantId, link.id]);
    if (!counted) throw new PortalError("This link has been used up. Ask for a new one.", 429);
    const { id, name, contentType, width, height, kind } = await storeAsset(link.tenantId, link.portalId, link.createdBy ? { id: link.createdBy } : null, input);
    return { assetId: id, name, contentType, width, height, kind };
  });
}
/** Files taken off the list that no page, version or template shows any more are removed for good, a week later. */
export async function dropDeletedAssets(tenantId: string): Promise<number> {
  const rows = await query<{ id: string; fileObjectId: string; storageKey: string }>(
    `select a.id, a."fileObjectId", f."storageKey" from "PortalAsset" a join "FileObject" f on f.id = a."fileObjectId" and f."tenantId" = a."tenantId"
      where a."tenantId" = $1 and a."deletedAt" < now() - interval '7 days'
        and not exists (select 1 from "PortalVersion" v join "Portal" p on p.id = v."portalId" where v."tenantId" = $1 and v."portalId" = a."portalId" and position(a.id in v.document::text) > 0)
        and not exists (select 1 from "Portal" p where p."tenantId" = $1 and p.id = a."portalId" and position(a.id in p.draft::text) > 0) limit 100`, [tenantId]);
  for (const row of rows) {
    await execute(`delete from "PortalAsset" where "tenantId" = $1 and id = $2`, [tenantId, row.id]);
    if (await queryOne(`select id from "PortalAsset" where "tenantId" = $1 and "fileObjectId" = $2 limit 1`, [tenantId, row.fileObjectId])) continue; // A copy of the portal still uses it.
    await execute(`delete from "FileObject" where "tenantId" = $1 and id = $2`, [tenantId, row.fileObjectId]);
    await deletePrivateFile(row.storageKey).catch(() => undefined);
  }
  return rows.length;
}
