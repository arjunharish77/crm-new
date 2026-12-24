import { queryOne } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { createAuditLog } from "@/lib/repositories/leads-postgres";
import { cleanSource, userIdForWrite, type ChangeSource } from "@/lib/change-source";

// Note writes. Only the author edits or deletes a note (unchanged);
// the caller (crm.ts) checks the person can open the note's record. Every change writes an audit
// row on the same transaction; a delete keeps the full last row as `before`, which the Activity
// tab shows as "Note deleted by …" (the tombstone).

type NoteUser = { id: string; tenantId: string | null; name?: string | null; email?: string | null; changeSource?: ChangeSource | null };

export const NOTE_COLUMNS = 'id, "tenantId", "entityType", "entityId", content, "authorId", "isPinned", "createdAt", "updatedAt", "updatedBy", "updatedSource"';

function tenantSql(user: NoteUser, index: number) {
  return user.tenantId ? `"tenantId" = $${index}` : '"tenantId" is null';
}

function keyValues(user: NoteUser, ...values: unknown[]) {
  return user.tenantId ? [...values, user.tenantId] : values;
}

async function changeNote(user: NoteUser, noteId: string, column: "content" | "isPinned", next: (stored: any) => unknown, authorOnly: boolean) {
  return withTransaction(user as any, async (client) => {
    const before = await queryOne<any>(
      `select ${NOTE_COLUMNS} from "Note" where id = $1${authorOnly ? ' and "authorId" = $2' : ""} and ${tenantSql(user, authorOnly ? 3 : 2)} for update`,
      authorOnly ? keyValues(user, noteId, user.id) : keyValues(user, noteId),
      client,
    );
    if (!before) throw new Error("NOTE_NOT_FOUND");
    const value = next(before[column]);
    if (before[column] === value) return before;
    const after = await queryOne<any>(
      `update "Note" set "${column}" = $1, "updatedAt" = now(), "updatedBy" = $2, "updatedSource" = $3
        where id = $4 and ${tenantSql(user, 5)}
        returning ${NOTE_COLUMNS}`,
      keyValues(user, value, userIdForWrite(user), cleanSource(user.changeSource), noteId),
      client,
    );
    if (!after) throw new Error("NOTE_NOT_FOUND");
    await createAuditLog(user, "UPDATE", "NOTE", noteId, before, after, { [column]: { before: before[column], after: after[column] } }, client);
    return after;
  });
}

/** `content` may be worked out from the stored text: someone who saw "[number hidden]" in it sends that back (crm.ts puts the number back). */
export function updateNoteContent(user: NoteUser, noteId: string, content: string | ((stored: string) => string)) {
  return changeNote(user, noteId, "content", typeof content === "function" ? content : () => content, true);
}

// Anyone who can open the record may pin (unchanged); crm.ts checks that first.
export function setNotePinned(user: NoteUser, noteId: string, pinned: boolean) {
  return changeNote(user, noteId, "isPinned", () => pinned, false);
}

export async function deleteNote(user: NoteUser, noteId: string) {
  await withTransaction(user as any, async (client) => {
    const before = await queryOne<any>(
      `delete from "Note" where id = $1 and "authorId" = $2 and ${tenantSql(user, 3)} returning ${NOTE_COLUMNS}`,
      keyValues(user, noteId, user.id),
      client,
    );
    if (!before) throw new Error("NOTE_NOT_FOUND");
    await createAuditLog(user, "DELETE", "NOTE", noteId, before, null, null, client);
  });
}
