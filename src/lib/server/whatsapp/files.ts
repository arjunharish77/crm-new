import { randomUUID } from "node:crypto";
import { executeAsSystem, queryAsSystem } from "@/lib/db/query";
import { deletePrivateFile, openPrivateFile, writePrivateFile, writePrivateFileStream, type PrivateFileWrite } from "@/lib/storage/file-storage";
import { safeFileName } from "@/lib/storage/attachment-policy";
import { upsertFileObjectForTenant } from "@/lib/repositories/files-postgres";
import { assertAccountActiveForDownload } from "@/lib/server/file-download-guards";
import { logEvent } from "@/lib/server/logger";
import { assertStorageAvailable, UsageLimitError } from "@/lib/server/usage-limits";
import { asWorkspace, closedLeads, inTenant, inWorkspace, requireWhatsApp, WhatsAppError, type WhatsAppUser } from "@/lib/server/whatsapp/access";
import { openConnectionSecrets, type ConnectionRow } from "@/lib/server/whatsapp/connections";
import { requireChat } from "@/lib/server/whatsapp/conversations";
import { hiddenBlanksFor, opportunityTypeSql } from "@/lib/server/whatsapp/shown-message";
import { metaDownload, metaMedia } from "@/lib/server/whatsapp/meta-client";
import { loadConversation, signalChat } from "@/lib/server/whatsapp/store";
import { checkFile, contentMatches, extensionFor, knownMimeType, MAX_RECEIVED_BYTES, receivedFileRoom, type FileKind, type NotDownloadedReason } from "@/lib/whatsapp/files";
import { isVoiceNote } from "@/lib/whatsapp/voice";

// Files in chats: private storage, reached only through the chat's own permission check.

export type StoredFile = { storageKey: string; mimeType: string | null; fileName: string; size: number; voice?: true };
const MAX_ATTEMPTS = 8;

async function record(tenantId: string, messageId: string, file: PrivateFileWrite, fileName: string, userId: string | null) {
  // Counts towards the workspace's storage, like every other file.
  await asWorkspace(tenantId, () => upsertFileObjectForTenant({ id: userId, tenantId } as never, {
    storageDriver: file.driver, bucket: file.bucket, storageKey: file.storageKey, originalFilename: fileName, contentType: file.contentType, byteSize: file.byteSize, checksum: file.checksum,
    entityType: "WHATSAPP_MESSAGE", entityId: messageId, visibility: "PRIVATE",
  }));
}

/** Checks and stores a file someone is about to send. `discard` removes it again when the message isn't stored. */
export async function storeOutgoingFile(user: WhatsAppUser, name: string, bytes: Buffer, voice = false): Promise<{ kind: FileKind; file: StoredFile; keep: (messageId: string) => Promise<void>; discard: () => Promise<void> }> {
  const tenantId = user.tenantId!;
  const checked = checkFile(name, bytes.length);
  if (!checked.ok) throw new WhatsAppError(checked.code);
  if (!contentMatches(checked.type.mimeType, bytes)) throw new WhatsAppError("FILE_CONTENT");
  await assertStorageAvailable(tenantId, bytes.length);
  const fileName = safeFileName(name);
  const written = await writePrivateFile(`whatsapp/${tenantId}/${randomUUID()}/${randomUUID()}.${extensionFor(checked.type.mimeType)}`, bytes, { contentType: checked.type.mimeType });
  return {
    kind: checked.type.kind, file: { storageKey: written.storageKey, mimeType: checked.type.mimeType, fileName, size: bytes.length,
      // Sent as a voice message only when it really is one; Meta refuses anything else.
      ...(voice && isVoiceNote(bytes) ? { voice: true as const } : {}) },
    keep: (messageId) => record(tenantId, messageId, written, fileName, user.id),
    discard: () => deletePrivateFile(written.storageKey).catch(() => undefined),
  };
}

type Waiting = { id: string; tenantId: string; conversationId: string; media: { providerId: string; mimeType?: string | null; fileName?: string | null; attempts?: number }; phoneNumberId: string; connection: ConnectionRow };

/** Copies files customers sent from Meta, which keeps them for 7 days. One workspace's right after they arrive; the worker does the rest. */
export async function fetchReceivedFiles(options: { tenantId?: string; limit?: number } = {}) {
  // Claiming moves the next attempt five minutes ahead, longer than one download may take.
  const claimed = await queryAsSystem<{ id: string; tenantId: string; conversationId: string; media: Waiting["media"] }>(
    // Chosen once in a materialised step, so no more than $2 files are taken in one go (see inbound.ts).
    `with due as materialized (select x.id from public."WhatsAppMessage" x where x.media ->> 'state' = 'PENDING' and x.direction = 'IN' and ($1::text is null or x."tenantId" = $1)
                        and coalesce((x.media ->> 'nextAt')::timestamptz, '-infinity') <= now() order by x."occurredAt" limit $2 for update skip locked)
     update public."WhatsAppMessage" m set media = m.media || jsonb_build_object('attempts', coalesce((m.media ->> 'attempts')::int, 0) + 1, 'nextAt', now() + interval '5 minutes')
       from due
      where m.id = due.id
      returning m.id, m."tenantId", m."conversationId", m.media`, [options.tenantId ?? null, options.limit ?? 5]);
  const result = { stored: 0, failed: 0, skipped: 0 };
  for (const row of claimed) {
    const route = (await queryAsSystem<ConnectionRow & { phoneNumberId: string }>(
      `select c.id, c."tenantId", c.provider, c.name, c.status, c."accountId", c.secrets, n."externalId" as "phoneNumberId" from public."WhatsAppConversation" v
         join public."WhatsAppNumber" n on n.id = v."numberId" join public."WhatsAppConnection" c on c.id = n."connectionId" where v.id = $1 and v."tenantId" = $2`, [row.conversationId, row.tenantId]))[0];
    let stored: PrivateFileWrite | null = null;
    let room = MAX_RECEIVED_BYTES;
    try {
      if (!route) throw new Error("NO_CONNECTION");
      const credentials = openConnectionSecrets(route);
      const found = await metaMedia(credentials, row.media.providerId, route.phoneNumberId);
      // Before anything is downloaded: the chat's day and the workspace's storage. Both close the file
      // for good ("not downloaded", with the reason in the chat); neither is tried again in a loop.
      const fits = receivedFileRoom(await receivedToday(row.tenantId, row.conversationId), found.size);
      if (!fits.ok) { await notDownloaded(row, "DAILY_LIMIT"); result.skipped++; continue; }
      room = fits.maxBytes;
      const full = await inWorkspace(row.tenantId, (tx) => assertStorageAvailable(row.tenantId, found.size ?? 0, tx)).then(() => false, (error) => { if (error instanceof UsageLimitError) return true; throw error; });
      if (full) { await notDownloaded(row, "STORAGE_FULL"); result.skipped++; continue; }
      const mimeType = knownMimeType(found.mimeType ?? row.media.mimeType);
      const written = await metaDownload(credentials, found.url, (body) => writePrivateFileStream(`whatsapp/${row.tenantId}/${row.id}/${randomUUID()}.${extensionFor(mimeType)}`, body, { maxBytes: room, contentType: mimeType }));
      stored = written;
      const fileName = row.media.fileName ? safeFileName(row.media.fileName) : `whatsapp-${row.id.slice(0, 8)}.${extensionFor(mimeType)}`;
      // Shown or played in the page only when the content really is that type.
      const trusted = mimeType && contentMatches(mimeType, written.prefix) ? mimeType : null;
      const media = { state: "READY", storageKey: written.storageKey, size: written.byteSize, mimeType: trusted, fileName: row.media.fileName ?? null, downloadName: fileName };
      const kept = await inWorkspace(row.tenantId, async (tx) => {
        const updated = (await tx.query(`update public."WhatsAppMessage" set media = $3, "updatedAt" = now() where "tenantId" = $1 and id = $2 returning id`, [row.tenantId, row.id, JSON.stringify(media)])).rows[0];
        const conversation = await loadConversation(tx, row.tenantId, row.conversationId);
        if (updated && conversation) await signalChat(tx, conversation);
        return !!updated;
      });
      // The chat was erased while the file was on its way.
      if (!kept) await deletePrivateFile(written.storageKey);
      else await record(row.tenantId, row.id, written, fileName, null);
      result.stored++;
    } catch (error) {
      if (stored) await deletePrivateFile(stored.storageKey).catch(() => undefined);
      const tooLarge = (error as Error)?.message === "PRIVATE_FILE_TOO_LARGE";
      // Cut off at what was left of the chat's day, not at Meta's own limit.
      if (tooLarge && room < MAX_RECEIVED_BYTES) { await notDownloaded(row, "DAILY_LIMIT"); result.skipped++; continue; }
      result.failed++;
      const attempts = Number(row.media.attempts ?? 1), over = attempts >= MAX_ATTEMPTS || tooLarge;
      await executeAsSystem(
        `update public."WhatsAppMessage" set media = (media - 'nextAt') || jsonb_build_object('state', $2::text, 'nextAt', now() + make_interval(secs => $3)), "updatedAt" = now() where id = $1`,
        [row.id, over ? "FAILED" : "PENDING", Math.min(6 * 3600, 30 * 4 ** attempts)]);
      logEvent(over ? "error" : "warn", "whatsapp_file_not_fetched", { tenantId: row.tenantId, messageId: row.id, attempts, code: /^[A-Z][A-Z0-9_]{0,63}$/.test(String((error as Error)?.message)) ? (error as Error).message : "DOWNLOAD_FAILED" });
    }
  }
  return result;
}

/** What this chat's customer has sent us in the last 24 hours that was copied from Meta. */
async function receivedToday(tenantId: string, conversationId: string): Promise<{ files: number; bytes: number }> {
  const row = (await queryAsSystem<{ files: number; bytes: string }>(
    `select count(*)::int as files, coalesce(sum((media ->> 'size')::bigint), 0)::text as bytes from public."WhatsAppMessage"
      where "tenantId" = $1 and "conversationId" = $2 and direction = 'IN' and media ->> 'state' = 'READY' and "occurredAt" > now() - interval '24 hours'`, [tenantId, conversationId]))[0];
  return { files: Number(row?.files ?? 0), bytes: Number(row?.bytes ?? 0) };
}

/** Closes a received file without copying it. The message stays; the chat says why the file isn't there. */
async function notDownloaded(row: { id: string; tenantId: string; conversationId: string }, reason: NotDownloadedReason) {
  await inWorkspace(row.tenantId, async (tx) => {
    await tx.query(
      `update public."WhatsAppMessage" set media = (media - 'nextAt') || jsonb_build_object('state', 'NOT_DOWNLOADED', 'reason', $3::text), "updatedAt" = now() where "tenantId" = $1 and id = $2`, [row.tenantId, row.id, reason]);
    const conversation = await loadConversation(tx, row.tenantId, row.conversationId);
    if (conversation) await signalChat(tx, conversation);
  });
  logEvent("warn", "whatsapp_file_not_downloaded", { tenantId: row.tenantId, messageId: row.id, code: reason });
}

/** A file for someone who may open its chat: up to 100 MB, so it is sent on as it is read. */
/** `part`: for a template message, the blank whose file is meant ("header.media", "card.0.header.media"): the file it was sent with (W15). */
export async function readChatFile(user: WhatsAppUser, conversationId: string, messageId: string, part?: string | null) {
  const media = await inTenant(user, async (tx) => {
    const tenantId = await requireWhatsApp(tx, user, "read");
    const chat = await requireChat(tx, user, conversationId);
    const row = (await tx.query<{ media: (StoredFile & { state?: string; downloadName?: string }) | null; files: Record<string, StoredFile> | null; templateSnapshot: unknown; source: string | null; opportunityTypeId: string | null }>(
      `select m.media, m."templateSnapshot" -> 'files' as files, m."templateSnapshot", m.source, ${opportunityTypeSql("m")} as "opportunityTypeId" from public."WhatsAppMessage" m where m."tenantId" = $1 and m."conversationId" = $2 and m.id = $3`, [tenantId, conversationId, messageId])).rows[0];
    if (!part) return row?.media;
    // A file that came from a field hidden from this person is not theirs to open (as its text is not theirs to read).
    if (row && hiddenBlanksFor(user, row, (await closedLeads(tx, user, [chat])).get(chat.leadId ?? "")).has(part)) return null;
    const file = row?.files && Object.hasOwn(row.files, part) ? row.files[part] : null;
    return file?.storageKey ? { ...file, state: "READY" } : null;
  });
  if (!media?.storageKey || media.state !== "READY") throw new WhatsAppError("NOT_FOUND");
  await assertAccountActiveForDownload(user as never);
  return { ...(await openPrivateFile(media.storageKey)), mimeType: media.mimeType, fileName: media.downloadName ?? media.fileName ?? "file" };
}
