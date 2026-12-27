import { query, queryOne } from "@/lib/db/query";
import { getActingUserById } from "@/lib/server/acting-user";
import { createUserNotification } from "@/lib/server/notifications";
import { personName } from "@/lib/person-name";

// "@name" in a note on a lead or opportunity: the person is told in their notifications, if they can
// open that record. What the note says stays on the record, behind the record's own access check.

const MAX_MENTIONS = 20;

/** The people named in the request, as a clean list of ids (never the author). */
export function mentionIdsFrom(value: unknown, authorId: string): string[] {
  if (!Array.isArray(value)) return [];
  return [...new Set(value.filter((id): id is string => typeof id === "string" && !!id && id !== authorId))].slice(0, MAX_MENTIONS);
}

export async function saveMentions(input: {
  author: { id: string; tenantId: string | null; name?: string | null };
  noteId: string;
  entityType: "LEAD" | "OPPORTUNITY";
  entityId: string;
  ids: string[];
  /** The record's name as this person sees it, or null when they can't open the record. */
  open: (viewer: any) => Promise<string | null>;
}): Promise<{ notTold: string[] }> {
  const { author, noteId, entityType, entityId, ids, open } = input;
  const tenantId = author.tenantId;
  if (!tenantId) return { notTold: [] };
  const stored = await queryOne<{ mentions: string[] | null }>(`select mentions from "Note" where id = $1 and "tenantId" = $2`, [noteId, tenantId]);
  const already = new Set(stored?.mentions ?? []);
  if (!ids.length && !already.size) return { notTold: [] };

  const told: string[] = [];
  const notTold: string[] = [];
  for (const id of ids) {
    const viewer: any = await getActingUserById(id).catch(() => null);
    // Someone from another workspace is ignored without a word: the id didn't come from the list.
    if (!viewer || viewer.tenantId !== tenantId || viewer.isPartner || viewer.deletedAt || (viewer.status ?? "ACTIVE") !== "ACTIVE") continue;
    const recordName = await open(viewer).catch(() => null);
    if (recordName === null) { notTold.push(personName(viewer, "Someone")); continue; }
    told.push(id);
    if (already.has(id)) continue; // Told when the note was first written.
    const record = entityType === "LEAD" ? "lead" : "opportunity";
    await createUserNotification({
      tenantId, userId: id, category: "MENTIONS",
      title: `${author.name || "Someone"} mentioned you`,
      message: `In a note on the ${record}${recordName ? ` ${recordName}` : ""}.`,
      data: { type: "NOTE_MENTION", entityType, entityId },
    }).catch(() => undefined);
  }
  await query(`update "Note" set mentions = $3 where id = $1 and "tenantId" = $2 returning id`, [noteId, tenantId, told]);
  return { notTold };
}
