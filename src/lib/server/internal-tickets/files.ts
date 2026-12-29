import { randomUUID } from "crypto";
import { execute, query, queryAsSystem, queryOne } from "@/lib/db/query";
import type { TicketFile } from "@/lib/internal-tickets/types";
import { upsertFileObjectForTenant } from "@/lib/repositories/files-postgres";
import { ticketViewer, type TicketUser } from "@/lib/server/internal-tickets/access";
import { TicketError } from "@/lib/server/internal-tickets/errors";
import { canSeeEarlier } from "@/lib/server/internal-tickets/messages";
import { openTicketFor } from "@/lib/server/internal-tickets/store";
import { assertStorageAvailable } from "@/lib/server/usage-limits";
import { ALLOWED_ATTACHMENT_EXTENSIONS, base64DecodedLength, checkAttachment, MAX_ATTACHMENT_BYTES } from "@/lib/storage/attachment-policy";
import { deletePrivateFile, readPrivateFile, writePrivateFile } from "@/lib/storage/file-storage";

// Files of internal tickets. One is uploaded first and belongs to nobody's ticket until it is sent; until then only
// the person who uploaded it can open it. After that it follows its message: a team note's file is the team's only.

const gone = () => new TicketError("This file doesn't exist, or you don't have access to it.", 404);

export async function uploadTicketFile(user: TicketUser, value: any): Promise<TicketFile> {
  const viewer = await ticketViewer(user);
  const { tenantId } = viewer;
  if (typeof value?.filename !== "string" || !value.filename.trim() || typeof value?.base64 !== "string" || !value.base64) throw new TicketError("Choose a file first.");
  const check = checkAttachment(value.filename, base64DecodedLength(value.base64));
  if (!check.ok) {
    if (check.reason === "TOO_LARGE") throw new TicketError(`Files can be up to ${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)} MB.`);
    if (check.reason === "TYPE_NOT_ALLOWED") throw new TicketError(`That file type can't be attached. Allowed: ${ALLOWED_ATTACHMENT_EXTENSIONS.join(", ")}.`);
    throw new TicketError("The file is empty.");
  }
  // Forty files nobody sent are a mistake or worse.
  const waiting = await queryOne<{ count: number }>(`select count(*)::int as count from "InternalTicketFile" where "tenantId" = $1 and "uploadedBy" = $2 and "ticketId" is null`, [tenantId, user.id]);
  if ((waiting?.count ?? 0) >= 40) throw new TicketError("You have many files attached that were never sent. Send or remove some first.", 429);
  const buffer = Buffer.from(value.base64, "base64");
  await assertStorageAvailable(tenantId, buffer.length);
  const id = randomUUID();
  const written = await writePrivateFile(`internal-tickets/${tenantId}/${id}-${check.fileName}`, buffer, { bucket: "internal-tickets", contentType: check.contentType });
  const object = await upsertFileObjectForTenant(user as any, {
    bucket: written.bucket, storageKey: written.storageKey, storageDriver: written.driver, originalFilename: check.fileName, contentType: written.contentType,
    byteSize: written.byteSize, checksum: written.checksum, entityType: "INTERNAL_TICKET", entityId: id, visibility: "PRIVATE",
  });
  await execute(`insert into "InternalTicketFile" (id, "tenantId", "fileObjectId", filename, "contentType", "byteSize", "uploadedBy") values ($1,$2,$3,$4,$5,$6,$7)`,
    [id, tenantId, object.id, check.fileName, written.contentType, written.byteSize, user.id]);
  return { id, filename: check.fileName, contentType: written.contentType ?? null, byteSize: written.byteSize };
}

type FileRow = { id: string; ticketId: string | null; uploadedBy: string | null; fileObjectId: string; filename: string; contentType: string | null; kind: string | null; deletedAt: Date | null; storageKey: string; storageDriver: string };
const findFile = (tenantId: string, id: string) => queryOne<FileRow>(
  `select f.id, f."ticketId", f."uploadedBy", f."fileObjectId", f.filename, f."contentType", m.kind, m."deletedAt", o."storageKey", o."storageDriver"
     from "InternalTicketFile" f join "FileObject" o on o.id = f."fileObjectId" and o."tenantId" = $1 left join "InternalTicketMessage" m on m.id = f."messageId" where f."tenantId" = $1 and f.id = $2`, [tenantId, id]);

export async function downloadTicketFile(user: TicketUser, id: string): Promise<{ filename: string; contentType: string; content: Awaited<ReturnType<typeof readPrivateFile>> }> {
  const viewer = await ticketViewer(user);
  const file = await findFile(viewer.tenantId, id);
  if (!file) throw gone();
  if (!file.ticketId) { if (file.uploadedBy !== viewer.id) throw gone(); }
  else {
    const { sides } = await openTicketFor(viewer, file.ticketId).catch(() => { throw gone(); });
    if (file.kind === "NOTE" && !sides.handling) throw gone();
    if (file.deletedAt && !canSeeEarlier(viewer, sides)) throw gone();
  }
  if (file.storageDriver !== "local") throw new Error(`Unsupported storage driver ${file.storageDriver}`);
  return {
    filename: file.filename, content: await readPrivateFile(file.storageKey),
    // Never one a browser would run as a page or script.
    contentType: /html|svg|xml|javascript/i.test(file.contentType ?? "") ? "application/octet-stream" : file.contentType || "application/octet-stream",
  };
}

/** Takes back a file that wasn't sent yet. */
export async function removeUnsentFile(user: TicketUser, id: string) {
  const viewer = await ticketViewer(user);
  const file = await findFile(viewer.tenantId, id);
  if (!file || file.ticketId || file.uploadedBy !== viewer.id) throw gone();
  await dropFile(viewer.tenantId, file);
}
async function dropFile(tenantId: string, file: Pick<FileRow, "id" | "fileObjectId" | "storageKey" | "storageDriver">) {
  // Claimed in the meantime: it stays.
  if (!(await execute(`delete from "InternalTicketFile" where "tenantId" = $1 and id = $2 and "ticketId" is null`, [tenantId, file.id]))) return;
  await execute(`delete from "FileObject" where "tenantId" = $1 and id = $2`, [tenantId, file.fileObjectId]);
  if (file.storageDriver === "local") await deletePrivateFile(file.storageKey).catch(() => undefined);
}

/** Files uploaded over a day ago and never sent. The caller runs it as the workspace. */
export async function dropUnsentFiles(tenantId: string): Promise<number> {
  const rows = await query<FileRow>(
    `select f.id, f."fileObjectId", o."storageKey", o."storageDriver" from "InternalTicketFile" f join "FileObject" o on o.id = f."fileObjectId" where f."tenantId" = $1 and f."ticketId" is null and f."createdAt" < now() - interval '1 day' limit 200`, [tenantId]);
  for (const file of rows) await dropFile(tenantId, file);
  return rows.length;
}
export const tenantsWithUnsentFiles = async () => (await queryAsSystem<{ tenantId: string }>(`select distinct "tenantId" from "InternalTicketFile" where "ticketId" is null and "createdAt" < now() - interval '1 day'`)).map((row) => row.tenantId);
