import { BULK_CHANGE_UNDO_DAYS, sameFieldValue, type BulkFieldKind } from "@/lib/bulk-field-update";
import type { RequestState } from "@/lib/mcp/request-view";
import type { ChangeValueType, FieldChange } from "@/types/record-feed";

// AI changes (docs/crm/modules/mcp.md): what AI apps and agents changed, and what of it can be undone. The
// decisions and the words, without the database, shared by the server and the page.

export const AI_CHANGES_DAYS = 90;
export const AI_CHANGES_PAGE = 50;
export const AI_UNDO_DAYS = BULK_CHANGE_UNDO_DAYS;
export const AI_UNDO_MAX = 100;

/** OFFERED: can be undone. ASKED: an owner change that waits for a manager's approval. */
export type AiUndoState = "OFFERED" | "DONE" | "ASKED" | "NONE";

export type AiChange = {
  id: string;
  at: string;
  /** "Asha (with Claude)" or "AI agent: Night desk". */
  by: string;
  /** "Changed lead", "Created task". */
  what: string;
  record: { name: string; href: string | null };
  changes: FieldChange[];
  undo: { state: AiUndoState; note: string | null };
  /** It changed a phone number or an address: shown before the others for as long as it can be undone. */
  contact?: boolean;
};

/** A message or call that an AI change set off and that a person decides. `mine`: the reader is that person. */
export type AiHeldContact = { requestId: string; at: string; by: string; state: RequestState; record: { name: string; href: string | null }; mine: boolean };

/** One field of an opened change. READY goes back; the others stay as they are, `reason` says why. */
export type AiFieldState = "READY" | "CHANGED_SINCE" | "BACK" | "DONE" | "REFUSED";
export type AiChangeField = FieldChange & { now?: unknown; state: AiFieldState; reason: string | null };
export type AiChangeOpened = AiChange & { fields: AiChangeField[]; hints: string[] };

export type AiUndoOutcome = "UNDONE" | "PARTLY" | "ASKED" | "NOTHING" | "REFUSED";
export type AiUndoResult = {
  id: string;
  record: string;
  outcome: AiUndoOutcome;
  message: string;
  /** Fields that were left alone, with the value they hold now. */
  left: Array<{ label: string; reason: string; type: ChangeValueType; now?: unknown }>;
};

export const CHANGED_SINCE = "Changed again since";

export function fieldState(given: { kind: BulkFieldKind; current: unknown; before: unknown; after: unknown; beforeUnknown?: boolean; changedLater?: boolean; settled: boolean; refusal: string | null }): { state: AiFieldState; reason: string | null } {
  if (given.settled) return { state: "DONE", reason: "Already undone" };
  // The value itself comes before any reason why it couldn't be changed: it is what the person looks for.
  if (!sameFieldValue(given.kind, given.current, given.after)) {
    return !given.beforeUnknown && sameFieldValue(given.kind, given.current, given.before) ? { state: "BACK", reason: "Holds the old value already" } : { state: "CHANGED_SINCE", reason: CHANGED_SINCE };
  }
  // It holds the AI's value, but because somebody chose that value again later: theirs to keep.
  if (given.changedLater) return { state: "CHANGED_SINCE", reason: CHANGED_SINCE };
  if (given.beforeUnknown) return { state: "REFUSED", reason: "The old value isn't on record" };
  if (given.refusal) return { state: "REFUSED", reason: given.refusal };
  return { state: "READY", reason: null };
}

export type LaterChange = { id: string; userId: string | null; field: string; before: unknown; after: unknown };

/**
 * The fields somebody changed after this change, in the order it happened. An AI change that was itself undone
 * doesn't count, nor does the save that undid it: undoing two changes, the newest first, ends where it began.
 */
export function changedLater(later: readonly LaterChange[], undone: ReadonlyMap<string, { fields: ReadonlySet<string>; userId: string; asked: boolean }>): Set<string> {
  const same = (one: unknown, other: unknown) => JSON.stringify(one ?? null) === JSON.stringify(other ?? null);
  const left = [...later];
  for (const change of later) {
    const mark = undone.get(change.id);
    if (!mark?.fields.has(change.field)) continue;
    const at = left.indexOf(change);
    const back = left.findIndex((other, index) => index > at && other.field === change.field && same(other.before, change.after) && same(other.after, change.before) && (mark.asked || other.userId === mark.userId));
    // An owner change that still waits for a manager hasn't gone back yet.
    if (back < 0) continue;
    left.splice(back, 1);
    left.splice(at, 1);
  }
  return new Set(left.map((change) => change.field));
}

/** What to do instead, for a change that has no Undo. Null: the change is a field change of a lead, opportunity or task. */
export function noUndoReason(entityType: string, action: string): string | null {
  const type = entityType.toUpperCase();
  const did = action.toUpperCase();
  if (type === "MANUAL_COMMUNICATION" || type.includes("MESSAGE")) return "A sent message can't be taken back. Write to the person again if something was wrong.";
  if (type.includes("CALL")) return "A call can't be undone. Log its outcome or a note on the record.";
  if (type.includes("EXPORT")) return "An export can't be undone. An admin can see who exported what under Settings › Integrations › AI apps.";
  if (type === "NOTE") return "Notes have no Undo. Edit or delete the note on the record.";
  if (type === "ACTIVITY") return "Activities have no Undo. Edit or delete the activity on the record.";
  if (type === "LEAD" || type === "OPPORTUNITY" || type === "TASK") {
    if (did === "UPDATE" || did === "ASSIGN") return null;
    if (did === "CREATE") return type === "TASK" ? "A new task has no Undo. Cancel or delete it if it isn't needed." : "A new record has no Undo. Delete it on its page if it isn't needed.";
  }
  return "This has no Undo. Open the record and change it there.";
}

/** The outcome of one undo in a sentence. */
export function undoMessage(back: string[], left: Array<{ label: string; reason: string }>): string {
  const stays = left.map((field) => `${field.label} (${field.reason.charAt(0).toLowerCase()}${field.reason.slice(1)})`).join(", ");
  if (!back.length) return left.length ? `Nothing was undone: ${stays}.` : "There is nothing left to undo here.";
  return `Put back: ${back.join(", ")}.${left.length ? ` Left as it is: ${stays}.` : ""}`;
}
