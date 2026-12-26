import { randomUUID } from "node:crypto";
import type { Queryable } from "@/lib/db/query";
import { deletePrivateFile, openPrivateFile, writePrivateFile } from "@/lib/storage/file-storage";
import { safeFileName } from "@/lib/storage/attachment-policy";
import { upsertFileObjectForTenant } from "@/lib/repositories/files-postgres";
import { assertAccountActiveForDownload } from "@/lib/server/file-download-guards";
import { assertStorageAvailable } from "@/lib/server/usage-limits";
import { asWorkspace, inTenant, inWorkspace, requireWhatsApp, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import type { StoredFile } from "@/lib/server/whatsapp/files";
import { blankSettings, MEDIA_REUSE_MS, type MediaUpload } from "@/lib/whatsapp/blanks";
import { checkFile, contentMatches, extensionFor, headerFileFits } from "@/lib/whatsapp/files";
import { fileRefs, templateFields, type MediaKind, type TemplateComponent } from "@/lib/whatsapp/templates";

// The picture, video or file on top of a template, or on a card of a carousel (W15). It is a blank like any
// other: an admin sets the default file in the template's settings, and the person sending may put another in
// its place only when the blank's switch is on. Kept in private storage like a chat's files.
//
// Sending: Meta takes a file by an id it gives when the file is uploaded to it, and keeps the upload for 30
// days. The default file's id is kept beside the file, for each of our numbers, and used again for 25 days:
// a campaign to thousands uploads once, not once for each lead. After 25 days, or when Meta refuses the id,
// the file is uploaded again. A file one person chose for one message is uploaded for that message.

/** Checks a file against what the heading takes and WhatsApp's limits. Returns its type. */
export function checkHeaderFile(media: MediaKind, name: string, bytes: Buffer): string {
  const checked = checkFile(name, bytes.length);
  if (!checked.ok) throw new WhatsAppError(checked.code);
  if (!headerFileFits(media, checked.type.mimeType, checked.type.kind)) throw new WhatsAppError("HEADER_FILE_TYPE");
  if (!contentMatches(checked.type.mimeType, bytes)) throw new WhatsAppError("FILE_CONTENT");
  return checked.type.mimeType;
}

/** The same by name and size alone, asked before a file is copied into memory. */
export function checkHeaderFileSize(media: MediaKind, name: string, size: number): void {
  const checked = checkFile(name, size);
  if (!checked.ok) throw new WhatsAppError(checked.code);
  if (!headerFileFits(media, checked.type.mimeType, checked.type.kind)) throw new WhatsAppError("HEADER_FILE_TYPE");
}

export type KeptFile = { file: StoredFile; record: (entityType: "WHATSAPP_TEMPLATE" | "WHATSAPP_MESSAGE", entityId: string) => Promise<void>; discard: () => Promise<void> };

/** Checks and stores a heading's file. `record` counts it towards the workspace's storage once it is used; `discard` removes it when it isn't. */
export async function storeHeaderFile(user: WhatsAppUser, media: MediaKind, name: string, bytes: Buffer, folder: string): Promise<KeptFile> {
  const tenantId = user.tenantId!;
  const mimeType = checkHeaderFile(media, name, bytes);
  await assertStorageAvailable(tenantId, bytes.length);
  const fileName = safeFileName(name);
  const written = await writePrivateFile(`whatsapp/${tenantId}/${folder}/${randomUUID()}.${extensionFor(mimeType)}`, bytes, { contentType: mimeType });
  return {
    file: { storageKey: written.storageKey, mimeType, fileName, size: bytes.length },
    record: (entityType, entityId) => asWorkspace(tenantId, async () => {
      await upsertFileObjectForTenant({ id: user.id, tenantId } as never, {
        storageDriver: written.driver, bucket: written.bucket, storageKey: written.storageKey, originalFilename: fileName, contentType: written.contentType, byteSize: written.byteSize, checksum: written.checksum,
        entityType, entityId, visibility: "PRIVATE",
      });
    }),
    discard: () => deletePrivateFile(written.storageKey).catch(() => undefined),
  };
}

type TemplateFiles = { components: TemplateComponent[]; category: string; variables: unknown };

/** A template's default file for one blank, for the people who may send it: shown in the settings and in the chat's form. */
export async function readTemplateFile(user: WhatsAppUser, templateId: string, key: string) {
  const row = await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    return (await tx.query<TemplateFiles>(`select components, category, variables from public."WhatsAppTemplate" where "tenantId" = $1 and id = $2`, [tenantId, templateId])).rows[0];
  });
  const field = row ? templateFields(row.components, row.category).find((item) => item.key === key && item.kind === "file") : null;
  const file = field ? blankSettings(row.variables)[key]?.file : null;
  if (!file?.storageKey) throw new WhatsAppError("NOT_FOUND");
  await assertAccountActiveForDownload(user as never);
  return { ...(await openPrivateFile(file.storageKey)), mimeType: file.mimeType, fileName: file.fileName };
}

// ---- The ids Meta gave an uploaded file --------------------------------------------------------------------

/** A file a queued template message needs. `mediaId`: the id Meta gave it earlier for this number, when that is still good. */
export type FileToSend = { key: string; file: StoredFile; shared: boolean; mediaId: string | null };

/**
 * The files a stored template message has to give to Meta, by blank. `variables`: the template's settings
 * now; a default file that is still the template's default carries the id Meta gave it for this number.
 * Null when the message names a file it doesn't hold.
 */
export function filesToSend(snapshot: { components?: unknown; files?: unknown } | null, variables: unknown, numberId: string, now: number = Date.now()): FileToSend[] | null {
  const held = snapshot?.files && typeof snapshot.files === "object" ? (snapshot.files as Record<string, (StoredFile & { shared?: boolean }) | undefined>) : {};
  const settings = blankSettings(variables);
  const out: FileToSend[] = [];
  for (const key of fileRefs(snapshot?.components)) {
    const file = held[key];
    if (!file?.storageKey) return null;
    const upload: MediaUpload | undefined = file.shared ? settings[key]?.uploads?.[numberId] : undefined;
    const fresh = !!upload && upload.storageKey === file.storageKey && typeof upload.id === "string" && !!upload.id && now - new Date(upload.at).getTime() < MEDIA_REUSE_MS;
    out.push({ key, file: { storageKey: file.storageKey, mimeType: file.mimeType, fileName: file.fileName, size: file.size }, shared: file.shared === true, mediaId: fresh ? upload!.id : null });
  }
  return out;
}

/** Keeps the id Meta gave a template's default file for one of our numbers, while that file is still the default. */
export async function rememberUpload(tenantId: string, templateId: string, key: string, numberId: string, file: StoredFile, mediaId: string) {
  const upload: MediaUpload = { id: mediaId, at: new Date().toISOString(), storageKey: file.storageKey };
  await inWorkspace(tenantId, (tx) => tx.query(
    `update public."WhatsAppTemplate" set variables = jsonb_set(variables, array[$3::text, 'uploads'], coalesce(variables #> array[$3::text, 'uploads'], '{}'::jsonb) || jsonb_build_object($4::text, $5::jsonb))
      where "tenantId" = $1 and id = $2 and variables #>> array[$3::text, 'file', 'storageKey'] = $6`, [tenantId, templateId, key, numberId, JSON.stringify(upload), file.storageKey]));
}

/** Meta no longer takes an id it gave: forgotten, so the next message uploads the file again. */
export async function forgetUploads(tx: Queryable, tenantId: string, templateId: string, keys: string[], numberId: string) {
  for (const key of keys) {
    await tx.query(
      `update public."WhatsAppTemplate" set variables = variables #- array[$3::text, 'uploads', $4::text] where "tenantId" = $1 and id = $2 and variables #> array[$3::text, 'uploads', $4::text] is not null`, [tenantId, templateId, key, numberId]);
  }
}
