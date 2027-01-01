import { randomUUID } from "node:crypto";
import { z } from "zod";
import { execute, query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { runInWorkspace } from "@/lib/db/tenant-context";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { allFields, formProgress, UPLOAD_TYPES } from "@/lib/portals/forms";
import type { SiteFile } from "@/lib/portals/site-types";
import { logEvent } from "@/lib/server/logger";
import { assertStorageForWorkspace } from "@/lib/server/usage-limits";
import { safeFileName } from "@/lib/storage/attachment-policy";
import { deletePrivateFile, readPrivateFile, writePrivateFile } from "@/lib/storage/file-storage";
import { insertFileObject } from "./assets";
import { PortalError } from "./errors";
import { accountPageLink, tellPerson } from "./mail";
import { packServer } from "./packs";
import { INCOMING_FOLDER, scanAnswer, scannerReady } from "./scan";
import { siteForPortal, todayOf, type AccountRow, type SiteContext } from "./site";
import { chargesForSubmission } from "./payments/charges";
import { actorOfAccount, addEvent, fileCounts, ownSubmission, sideOf, submissionById, SYSTEM_ACTOR, type SubmissionRow } from "./submission-row";
import { lockedKeys } from "@/lib/portals/staff-access";
import { locksOf } from "./staff-session";
import { assertFeeFirst, assertStepOpen, editableSteps } from "./submissions";
import { accountById, markForSync, syncSubmission } from "./sync";

// Files from strangers. What a file is comes from its first bytes. It waits in its own folder until the scanner has
// answered; until then nobody can open it, neither the person nor staff. Without a scanner a live portal takes none.

const MOST_PER_SUBMISSION = 60;
export const uploadsOpen = (site: Pick<SiteContext, "isTest">) => site.isTest || scannerReady();

export type FileRow = {
  id: string; tenantId: string; portalId: string; accountId: string; submissionId: string | null; fieldKey: string; documentTypeId: string | null; applicationDocumentId: string | null; fileName: string; contentType: string; byteSize: number;
  scanStatus: "WAITING" | "CLEAN" | "INFECTED" | "FAILED" | "NOT_SCANNED"; reviewStatus: "NEW" | "ACCEPTED" | "REFUSED"; reviewReason: string | null; createdAt: Date; deletedAt: Date | null; storageKey: string | null;
};
const FILE_SQL = `select f.id, f."tenantId", f."portalId", f."accountId", f."submissionId", f."fieldKey", f."documentTypeId", f."applicationDocumentId", f."fileName", f."contentType", f."byteSize", f."scanStatus", f."reviewStatus", f."reviewReason", f."createdAt", f."deletedAt", o."storageKey" from "PortalFile" f left join "FileObject" o on o.id = f."fileObjectId" and o."tenantId" = f."tenantId"`;
export const filesOf = (tenantId: string, submissionIds: string[], client?: Queryable) => query<FileRow>(`${FILE_SQL} where f."tenantId" = $1 and f."submissionId" = any($2::text[]) and f."deletedAt" is null order by f."createdAt"`, [tenantId, submissionIds], client);
export const shownFile = (file: FileRow): SiteFile => ({
  id: file.id, fieldKey: file.fieldKey, fileName: file.fileName, byteSize: file.byteSize, createdAt: new Date(file.createdAt).toISOString(), reason: file.reviewStatus === "REFUSED" ? file.reviewReason : null,
  state: file.scanStatus === "INFECTED" || file.scanStatus === "FAILED" ? "UNSAFE" : file.reviewStatus === "ACCEPTED" ? "ACCEPTED" : file.reviewStatus === "REFUSED" ? "REFUSED" : file.scanStatus === "WAITING" ? "CHECKING" : "READY",
});

/** PDF, PNG or JPEG, by what is in the file. */
export function fileTypeOf(bytes: Buffer): keyof typeof UPLOAD_TYPES | null {
  if (bytes.subarray(0, 5).toString("latin1") === "%PDF-") return "pdf";
  if (bytes.length > 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return "png";
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff ? "jpg" : null;
}

/** While it is being filled in: the form may wait for a fee, and the step for a fee or another step. Files wait with them. */
async function assertPlaceOpen(site: Pick<SiteContext, "timeZone">, row: SubmissionRow, stepId: string | null) {
  if (!["IN_PROGRESS", "WAITING_CONFIRM", "REOPENED"].includes(row.status)) return;
  const charges = await chargesForSubmission(null, row.tenantId, row.id);
  assertFeeFirst(charges);
  if (stepId) assertStepOpen(row.form, stepId, row.answers, await fileCounts(row.tenantId, row.id), charges, todayOf(site));
}
/** A question staff can't answer for the person takes no file from them either. */
function assertTheirs(site: SiteContext, account: AccountRow, row: SubmissionRow, fieldKey: string) {
  if (lockedKeys(locksOf(account, row, site.settings)).has(fieldKey)) throw new PortalError("This can't be done while you fill in for somebody.", 403, { code: "STAFF_FILL" });
}
/** What a file may answer: a question of an open step, or a paper of the pack. */
async function placeFor(site: SiteContext, account: AccountRow, row: SubmissionRow, fieldKey: string) {
  if (row.status === "WITHDRAWN" || row.status === "CLOSED") throw new PortalError("This is closed. Nothing can be uploaded any more.", 409);
  assertTheirs(site, account, row, fieldKey);
  const field = allFields(row.form).find((entry) => entry.type === "file" && entry.key === fieldKey);
  if (field) {
    const open = editableSteps(row, sideOf(account)), step = row.form.steps.find((entry) => entry.fields.some((part) => part.key === fieldKey))!;
    const refused = await queryOne(`select id from "PortalFile" where "tenantId" = $1 and "submissionId" = $2 and "fieldKey" = $3 and "deletedAt" is null and ("reviewStatus" = 'REFUSED' or "scanStatus" in ('INFECTED', 'FAILED')) limit 1`, [site.tenantId, row.id, fieldKey]);
    // A file that was turned down can be sent again without anything being reopened.
    if (!open.has(step.id) && !refused) throw new PortalError(row.status === "WAITING_PAYMENT" ? "This waits for the payment. Choose \"Change my answers\" first to change something." : "This was sent in and can't be changed any more.", 409, { code: "LOCKED" });
    await assertPlaceOpen(site, row, refused ? null : step.id);
    const counts = (await packServer(row.packKey).requirements(site.tenantId, row)).find((entry) => entry.fieldKey === field.key);
    return { accept: field.accept ?? (["pdf", "jpg", "png"] as const), maxFiles: field.maxFiles ?? 1, documentTypeId: counts?.key ?? null, maxMb: counts ? Math.min(counts.maxMb, site.settings.uploads.maxMb) : site.settings.uploads.maxMb };
  }
  const paper = (await packServer(row.packKey).requirements(site.tenantId, row)).find((entry) => `doc:${entry.key}` === fieldKey);
  if (!paper) throw new PortalError("This paper isn't asked for here.", 404);
  if (paper.state === "ACCEPTED") throw new PortalError("This paper was accepted already.", 409);
  await assertPlaceOpen(site, row, null);
  return { accept: ["pdf", "jpg", "png"] as const, maxFiles: 3, documentTypeId: paper.key, maxMb: Math.min(paper.maxMb, site.settings.uploads.maxMb) };
}

/** How far along somebody is counts the files too, also when they are sent without going through the form. */
async function noteProgress(tx: TransactionClient, site: Pick<SiteContext, "timeZone">, row: SubmissionRow) {
  if (row.status === "IN_PROGRESS") await execute(`update "PortalSubmission" set progress = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, formProgress(row.form, row.answers, await fileCounts(row.tenantId, row.id, tx), todayOf(site))], tx);
}
export async function uploadFile(site: SiteContext, account: AccountRow, submissionId: string, input: { fieldKey: string | null; requestKey: string | null; fileName: string; bytes: Buffer }): Promise<SiteFile> {
  if (!uploadsOpen(site)) throw new PortalError("Files can't be uploaded here yet.", 503, { code: "UPLOADS_CLOSED" });
  const row = await ownSubmission(site, account, submissionId);
  if (!input.fieldKey) throw new PortalError("Choose what this file is for.");
  if (!z.string().uuid().safeParse(input.requestKey).success) throw new PortalError("Choose the file again.");
  const known = await queryOne<FileRow>(`${FILE_SQL} where f."tenantId" = $1 and f."accountId" = $2 and f."requestKey" = $3`, [site.tenantId, account.id, input.requestKey]);
  if (known) return shownFile(known);
  const place = await placeFor(site, account, row, input.fieldKey), type = fileTypeOf(input.bytes);
  if (!type || !(place.accept as readonly string[]).includes(type)) throw new PortalError(`Choose a ${place.accept.map((entry) => entry.toUpperCase()).join(", ")} file.`, 415);
  if (input.bytes.length > place.maxMb * 1024 * 1024) throw new PortalError(`This file is larger than ${place.maxMb} MB.`, 413, { code: "TOO_LARGE" });
  await assertStorageForWorkspace(site.tenantId, input.bytes.length);
  const id = randomUUID(), objectId = randomUUID(), fileName = safeFileName(input.fileName).slice(-160), contentType = UPLOAD_TYPES[type], waits = scannerReady();
  const file = await writePrivateFile(`${INCOMING_FOLDER}/${site.tenantId}/${id}`, input.bytes, { contentType });
  try {
    await withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
      // Uploads of one submission count one after another; and it may have been sent in or locked while the file was on its way.
      const now = await ownSubmission(site, account, row.id, tx, true);
      if (now.status !== row.status) await placeFor(site, account, now, input.fieldKey!);
      const there = await query<{ fieldKey: string; bad: boolean }>(`select "fieldKey", "scanStatus" in ('INFECTED', 'FAILED') or "reviewStatus" = 'REFUSED' as bad from "PortalFile" where "tenantId" = $1 and "submissionId" = $2 and "deletedAt" is null`, [site.tenantId, row.id], tx);
      if (there.length >= MOST_PER_SUBMISSION) throw new PortalError("There are too many files here. Remove one first.", 409);
      if (there.filter((entry) => entry.fieldKey === input.fieldKey && !entry.bad).length >= place.maxFiles) throw new PortalError(place.maxFiles === 1 ? "There is a file here already. Remove it first." : `At most ${place.maxFiles} files fit here. Remove one first.`, 409);
      await insertFileObject(tx, { id: objectId, tenantId: site.tenantId, file, fileName, contentType, entityType: "PORTAL_FILE", entityId: id, createdBy: null, metadata: { portalId: site.portalId, submissionId: row.id } });
      await execute(`insert into "PortalFile" (id, "tenantId", "portalId", "accountId", "submissionId", "fieldKey", "documentTypeId", "fileName", "contentType", "byteSize", "fileObjectId", "scanStatus", "scanStartedAt", "requestKey") values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), $13)`,
        [id, site.tenantId, site.portalId, account.id, row.id, input.fieldKey, place.documentTypeId, fileName, contentType, input.bytes.length, objectId, waits ? "WAITING" : "NOT_SCANNED", input.requestKey], tx);
      await addEvent(tx, row, "FILE_UPLOADED", actorOfAccount(account), false, { fileName, fieldKey: input.fieldKey });
      await noteProgress(tx, site, now);
    });
  } catch (error) {
    await deletePrivateFile(file.storageKey).catch(() => undefined);
    if ((error as { code?: string }).code === "23505") { const twin = await queryOne<FileRow>(`${FILE_SQL} where f."tenantId" = $1 and f."accountId" = $2 and f."requestKey" = $3`, [site.tenantId, account.id, input.requestKey]); if (twin) return shownFile(twin); }
    throw error;
  }
  // A scanner that answers at once (the test one) shows its answer at once; the real one takes some seconds.
  if (waits) await scanFile({ id, tenantId: site.tenantId }).catch(() => undefined);
  return shownFile((await queryOne<FileRow>(`${FILE_SQL} where f."tenantId" = $1 and f.id = $2`, [site.tenantId, id]))!);
}

export async function removeFile(site: SiteContext, account: AccountRow, submissionId: string, fileId: string) {
  return withTransaction({ id: "", tenantId: site.tenantId }, async (tx) => {
    // One after another with sending it in: a file isn't taken from under it.
    const row = await ownSubmission(site, account, submissionId, tx, true);
    const file = await queryOne<FileRow>(`${FILE_SQL} where f."tenantId" = $1 and f."submissionId" = $2 and f.id = $3 and f."deletedAt" is null`, [site.tenantId, row.id, fileId], tx);
    if (!file) throw new PortalError("This file isn't there.", 404);
    assertTheirs(site, account, row, file.fieldKey);
    if (file.reviewStatus === "ACCEPTED") throw new PortalError("This file was accepted already.", 409);
    const bad = file.reviewStatus === "REFUSED" || file.scanStatus === "INFECTED" || file.scanStatus === "FAILED", step = row.form.steps.find((entry) => entry.fields.some((part) => part.key === file.fieldKey));
    if (!bad && step && !editableSteps(row, sideOf(account)).has(step.id)) throw new PortalError(row.status === "WAITING_PAYMENT" ? "This waits for the payment. Choose \"Change my answers\" first to change something." : "This was sent in and can't be changed any more.", 409, { code: "LOCKED" });
    if (!bad) await assertPlaceOpen(site, row, step?.id ?? null);
    if (!bad && file.applicationDocumentId) throw new PortalError("We are looking at this file already. Upload a newer one instead.", 409);
    await execute(`update "PortalFile" set "deletedAt" = now() where "tenantId" = $1 and id = $2`, [site.tenantId, fileId], tx);
    await addEvent(tx, row, "FILE_REMOVED", actorOfAccount(account), false, { fileName: file.fileName });
    await noteProgress(tx, site, row);
    return { ok: true };
  });
}

/** The bytes of a file that was found clean (on staging also one that wasn't scanned). */
export async function openFile(file: FileRow, isTest: boolean): Promise<Response> {
  if (file.scanStatus !== "CLEAN" && !(isTest && file.scanStatus === "NOT_SCANNED")) throw new PortalError(file.scanStatus === "WAITING" ? "This file is still being checked. Try again in a minute." : "This file can't be opened.", 409);
  const bytes = file.storageKey ? await readPrivateFile(file.storageKey).catch(() => null) : null;
  if (!bytes) throw new PortalError("This file isn't there any more.", 404);
  const ascii = file.fileName.replace(/[^\w .-]/g, "_");
  return new Response(new Uint8Array(bytes), { headers: {
    "Content-Type": file.contentType, "Content-Length": String(bytes.length), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; sandbox",
    "Content-Disposition": `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(file.fileName)}`,
  } });
}
export async function ownFile(site: SiteContext, account: AccountRow, submissionId: string, fileId: string) {
  const row = await ownSubmission(site, account, submissionId);
  const file = await queryOne<FileRow>(`${FILE_SQL} where f."tenantId" = $1 and f."submissionId" = $2 and f.id = $3 and f."deletedAt" is null`, [site.tenantId, row.id, fileId]);
  if (!file) throw new PortalError("This file isn't there.", 404);
  if (locksOf(account, row, site.settings).hidden.has(file.fieldKey)) throw new PortalError("This file isn't there.", 404);
  return openFile(file, site.isTest);
}
export const fileById = (tenantId: string, id: string) => queryOne<FileRow>(`${FILE_SQL} where f."tenantId" = $1 and f.id = $2`, [tenantId, id]);

// ---- The scanner's answers ------------------------------------------------------------------------------------
/** Asks for one file's answer and does what it means. True when there was one. */
export async function scanFile(ref: { id: string; tenantId: string }): Promise<boolean> {
  return runInWorkspace(ref.tenantId, async () => {
    const file = await fileById(ref.tenantId, ref.id);
    if (!file || file.scanStatus !== "WAITING" || !file.storageKey) return false;
    let answer = await scanAnswer(file.storageKey);
    // Nothing after a day: it was never scanned, and never will be.
    if (answer === "WAITING" && Date.now() - new Date(file.createdAt).getTime() > 86_400_000) answer = "UNREADABLE";
    if (answer === "WAITING") { await execute(`update "PortalFile" set "scanAttempts" = "scanAttempts" + 1 where "tenantId" = $1 and id = $2`, [file.tenantId, file.id]); return false; }
    const status = answer === "CLEAN" ? "CLEAN" : answer === "INFECTED" ? "INFECTED" : "FAILED";
    if (!(await execute(`update "PortalFile" set "scanStatus" = $3, "scannedAt" = now() where "tenantId" = $1 and id = $2 and "scanStatus" = 'WAITING'`, [file.tenantId, file.id, status]))) return false;
    const submission = file.submissionId ? await submissionById(file.tenantId, file.submissionId) : null;
    if (status === "CLEAN") {
      if (submission && file.documentTypeId && !submission.isTest) { await markForSync(undefined, file.tenantId, submission.id); await syncSubmission(file.tenantId, submission.id); }
      return true;
    }
    // An unsafe file is gone at once; only its name and what was found stay.
    await deletePrivateFile(file.storageKey).catch(() => undefined);
    logEvent("warn", "portal_file_unsafe", { tenantId: file.tenantId, fileId: file.id, status });
    if (submission) {
      await addEvent(undefined, submission, "FILE_UNSAFE", SYSTEM_ACTOR, true, { fileName: file.fileName });
      const site = await siteForPortal(file.tenantId, submission.portalId, submission.isTest), person = await accountById(file.tenantId, file.accountId);
      if (site && person) await tellPerson(site, person, { subject: "Please upload a file again", lines: [`We couldn't accept "${file.fileName}": ${status === "INFECTED" ? "our scanner found something unsafe in it" : "it couldn't be checked, for example because it has a password"}. Please upload another copy here:`], link: accountPageLink(site, submission.id), key: `unsafe.${file.id}`, news: "DOCUMENT", always: true, detail: file.fileName, submission });
    }
    return true;
  });
}
export async function scanWaiting(limit = 100): Promise<number> {
  if (!scannerReady()) return 0;
  const rows = await queryAsSystem<{ id: string; tenantId: string }>(`select id, "tenantId" from "PortalFile" where "scanStatus" = 'WAITING' and "deletedAt" is null order by "scanAttempts", "createdAt" limit $1`, [limit]);
  let answered = 0;
  for (const row of rows) if (await scanFile(row).catch((error) => { logEvent("warn", "portal_scan_deferred", { fileId: row.id, error: error instanceof Error ? error.message.slice(0, 120) : "" }); return false; })) answered += 1;
  return answered;
}
/** Files somebody took away are gone for good a day later; so are the leftovers of unsafe ones. */
export async function dropRemovedFiles(limit = 200): Promise<number> {
  const rows = await queryAsSystem<{ id: string; tenantId: string; fileObjectId: string; storageKey: string }>(`select f.id, f."tenantId", f."fileObjectId", o."storageKey" from "PortalFile" f join "FileObject" o on o.id = f."fileObjectId" and o."tenantId" = f."tenantId" where f."deletedAt" < now() - interval '1 day' or (f."scanStatus" in ('INFECTED', 'FAILED') and f."scannedAt" < now() - interval '1 day') limit $1`, [limit]);
  for (const row of rows) await runInWorkspace(row.tenantId, async () => {
    await execute(`update "PortalFile" set "fileObjectId" = null where "tenantId" = $1 and id = $2`, [row.tenantId, row.id]);
    await execute(`delete from "FileObject" where "tenantId" = $1 and id = $2`, [row.tenantId, row.fileObjectId]);
    await deletePrivateFile(row.storageKey).catch(() => undefined);
  });
  return rows.length;
}
