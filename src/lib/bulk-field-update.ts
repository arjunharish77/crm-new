// Change one field on many leads or opportunities, with a preview and an undo (old checklist #275,
// 25 Dec 2026). The limits, the words for a record that can't be changed, and the decisions the
// preview, the change and the undo all make the same way. Pure: used by the server
// (lib/server/bulk-field-update.ts) and by the windows in the browser.
//
// How a run is kept (no table of its own): in the audit log, as rows of type LEAD_FIELD or
// OPPORTUNITY_FIELD whose record id is the run's id. A BULK_UPDATE row per batch holds the field,
// the new value, the counts and, for each record changed, the id of that record's own audit line,
// which holds the old and the new value. A BULK_UNDO row per batch of an undo holds what it did.

export type BulkFieldModule = "LEAD" | "OPPORTUNITY";

/** Records one run may change, as the bulk "Change status". */
export const BULK_FIELD_UPDATE_MAX = 1000;
/** Records one request may carry; the browser sends fewer at a time to show progress. */
export const BULK_FIELD_REQUEST_MAX = 100;
export const BULK_FIELD_BATCH = 25;
/** Above this many records the confirmation asks for a typed word, as the other bulk actions do. */
export const BULK_FIELD_TYPED_ABOVE = 25;
/** How long a run is listed and can be undone: as long as a deleted record waits in the recycle bin. */
export const BULK_CHANGE_UNDO_DAYS = 30;
/** A run not finished after this long can't take more records. */
export const BULK_RUN_OPEN_HOURS = 6;

export const BULK_RUN_ENTITY: Record<BulkFieldModule, string> = { LEAD: "LEAD_FIELD", OPPORTUNITY: "OPPORTUNITY_FIELD" };
export const BULK_NOUNS: Record<BulkFieldModule, [string, string]> = { LEAD: ["lead", "leads"], OPPORTUNITY: ["opportunity", "opportunities"] };

/** The box a field's new value is entered in. */
export type BulkFieldInput = "TEXT" | "TEXTAREA" | "NUMBER" | "DROPDOWN" | "MULTI_SELECT" | "BOOLEAN" | "DATE" | "DATETIME" | "PHONE" | "LEAD_STATUS" | "SOURCE" | "STAGE" | "PRIORITY";
/** How two values of a field are compared. */
export type BulkFieldKind = "text" | "number" | "date" | "json";

export type BulkFieldChoice = {
  /** "status", "stageId", or "customFields.<key>": the name the change has in a record's history. */
  key: string;
  label: string;
  input: BulkFieldInput;
  custom: boolean;
  /** Whether the field may be emptied (the edit form allows it). */
  clearable: boolean;
  options?: Array<{ value: string; label: string; closed?: boolean; reasons?: string[] }>;
  /** The dropdown this one's choices depend on, when it has one the person may see. */
  dependsOnLabel?: string | null;
  /** The dropdowns whose choices depend on this one (those the person may see): a record whose choice there wouldn't belong to the new value is refused. */
  dependentLabels?: string[];
};

export type BulkRefusal =
  | "NOT_YOURS" | "GONE" | "FIELD_LOCKED" | "NOT_ON_TYPE" | "STAGE_OF_OTHER_TYPE" | "FIELD_RULE" | "STAGE_FIELDS" | "PARENT_CHOICE" | "CHILD_LEFT_BEHIND"
  | "STATUS_GONE" | "STAGE_GONE" | "DUPLICATE" | "OLD_VALUE_UNKNOWN" | "FAILED";

export const BULK_REFUSAL_LABELS: Record<BulkRefusal, string> = {
  NOT_YOURS: "Not yours to change",
  GONE: "No longer there (deleted or merged)",
  FIELD_LOCKED: "You can't change this field on this type of opportunity",
  NOT_ON_TYPE: "This type of opportunity doesn't have this field",
  STAGE_OF_OTHER_TYPE: "The stage belongs to another type of opportunity",
  FIELD_RULE: "The value breaks a rule set for this field in Settings",
  STAGE_FIELDS: "The stage needs fields that are still empty",
  PARENT_CHOICE: "The choice doesn't belong to the value of the dropdown it depends on",
  CHILD_LEFT_BEHIND: "A dropdown that depends on this field holds a choice that wouldn't belong to the new value",
  STATUS_GONE: "The status is no longer in use",
  STAGE_GONE: "The stage is no longer in use",
  DUPLICATE: "Stopped by a duplicate rule",
  OLD_VALUE_UNKNOWN: "The earlier value isn't on record",
  FAILED: "Couldn't be changed",
};

const blank = (value: unknown) => value === undefined || value === null || value === "" || (Array.isArray(value) && value.length === 0);

/** Whether a record's value and another are the same thing for this kind of field. Empty equals empty. */
export function sameFieldValue(kind: BulkFieldKind, a: unknown, b: unknown): boolean {
  if (blank(a) || blank(b)) return blank(a) && blank(b);
  if (kind === "number") {
    const [x, y] = [Number(a), Number(b)];
    return Number.isFinite(x) && Number.isFinite(y) ? x === y : String(a) === String(b);
  }
  if (kind === "date") {
    const [x, y] = [new Date(a as string | Date).getTime(), new Date(b as string | Date).getTime()];
    return Number.isNaN(x) || Number.isNaN(y) ? String(a) === String(b) : x === y;
  }
  if (kind === "json") return JSON.stringify(a) === JSON.stringify(b);
  return String(a) === String(b);
}

/** What the server found out about one record before deciding. */
export type BulkRecordFacts = {
  /** This person's list shows the record (workspace, record access, not merged away). */
  visible: boolean;
  /** The record is in the workspace at all. Only read when it isn't visible. */
  exists: boolean;
  /** The permission template lets this person edit records of its type. */
  mayEdit: boolean;
  /** The field for this person on a record of its type. */
  fieldAccess: "editable" | "readonly" | "hidden";
  /** The field exists on records of its type (a field of one opportunity type). */
  onType: boolean;
  /** A stage: it is one of the stages of the record's type. */
  stageFits: boolean;
  current: unknown;
  /**
   * The workspace's field rule or dependent dropdown that the new value breaks on this record: the field's
   * own rule, a choice that doesn't belong to its parent's value, or ("child", owner's answer 32) a
   * dropdown depending on this field whose stored choice wouldn't belong to the new value. ("stage"): a
   * field the new stage asks for is empty (lib/stage-rules.ts).
   */
  ruleProblem: { kind: "rule" | "parent" | "child" | "stage"; message: string } | null;
};

export type BulkDecision =
  | { outcome: "change" }
  | { outcome: "same" }
  | { outcome: "refused"; reason: BulkRefusal; detail?: string };

/** Whether a record gets the new value, already has it, or can't be changed and why. */
export function decideChange(kind: BulkFieldKind, value: unknown, facts: BulkRecordFacts): BulkDecision {
  if (!facts.visible) return { outcome: "refused", reason: facts.exists ? "NOT_YOURS" : "GONE" };
  if (!facts.mayEdit) return { outcome: "refused", reason: "NOT_YOURS" };
  if (facts.fieldAccess !== "editable") return { outcome: "refused", reason: "FIELD_LOCKED" };
  if (!facts.onType) return { outcome: "refused", reason: "NOT_ON_TYPE" };
  if (!facts.stageFits) return { outcome: "refused", reason: "STAGE_OF_OTHER_TYPE" };
  if (sameFieldValue(kind, facts.current, value)) return { outcome: "same" };
  if (facts.ruleProblem) {
    const reason: BulkRefusal = facts.ruleProblem.kind === "rule" ? "FIELD_RULE" : facts.ruleProblem.kind === "child" ? "CHILD_LEFT_BEHIND" : facts.ruleProblem.kind === "stage" ? "STAGE_FIELDS" : "PARENT_CHOICE";
    return { outcome: "refused", reason, detail: facts.ruleProblem.message };
  }
  return { outcome: "change" };
}

export type BulkUndoDecision =
  | { outcome: "restore"; to: unknown }
  | { outcome: "changed_since" }
  | { outcome: "gone" }
  | { outcome: "refused"; reason: BulkRefusal };

/**
 * What an undo does with one record. It gets its old value back only while it still holds the
 * value the bulk change gave it; anything else was changed since and is left as it is.
 * `given` is the record's own audit line of the bulk change: the value before and after.
 */
export function decideUndo(
  kind: BulkFieldKind,
  facts: Pick<BulkRecordFacts, "visible" | "exists" | "mayEdit" | "fieldAccess" | "current">,
  given: { before: unknown; after: unknown } | null,
): BulkUndoDecision {
  if (!facts.visible) return facts.exists ? { outcome: "refused", reason: "NOT_YOURS" } : { outcome: "gone" };
  if (!given) return { outcome: "refused", reason: "OLD_VALUE_UNKNOWN" };
  if (!sameFieldValue(kind, facts.current, given.after)) return { outcome: "changed_since" };
  if (!facts.mayEdit) return { outcome: "refused", reason: "NOT_YOURS" };
  if (facts.fieldAccess !== "editable") return { outcome: "refused", reason: "FIELD_LOCKED" };
  return { outcome: "restore", to: blank(given.before) ? null : given.before };
}

export type BulkRefusedGroup = { reason: BulkRefusal; label: string; detail: string | null; count: number; examples: string[] };

/** Records that can't be changed, by reason: how many, the first message, and a few names. */
export function groupRefusals(items: Array<{ reason: BulkRefusal; name?: string | null; detail?: string | null }>, examples = 3): BulkRefusedGroup[] {
  const groups = new Map<BulkRefusal, BulkRefusedGroup>();
  for (const item of items) {
    const group = groups.get(item.reason) ?? { reason: item.reason, label: BULK_REFUSAL_LABELS[item.reason] ?? BULK_REFUSAL_LABELS.FAILED, detail: null, count: 0, examples: [] };
    group.count += 1;
    if (!group.detail && item.detail) group.detail = item.detail;
    if (item.name && group.examples.length < examples && !group.examples.includes(item.name)) group.examples.push(item.name);
    groups.set(item.reason, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

/** Adds the groups of one batch to the running total. */
export function mergeRefusals(total: BulkRefusedGroup[], more: BulkRefusedGroup[], examples = 3): BulkRefusedGroup[] {
  const merged = new Map(total.map((group) => [group.reason, { ...group, examples: [...group.examples] }]));
  for (const group of more) {
    const into = merged.get(group.reason);
    if (!into) { merged.set(group.reason, { ...group, examples: [...group.examples] }); continue; }
    into.count += group.count;
    into.detail = into.detail ?? group.detail;
    for (const name of group.examples) if (into.examples.length < examples && !into.examples.includes(name)) into.examples.push(name);
  }
  return [...merged.values()].sort((a, b) => b.count - a.count);
}

/** The word to type before more than 25 records change; undefined for fewer. */
export function bulkTypedConfirmation(count: number): string | undefined {
  return count > BULK_FIELD_TYPED_ABOVE ? `UPDATE ${count}` : undefined;
}

export type BulkUndoState = "none" | "partial" | "done";

/** Where the undo of a run stands: not started, stopped part way, or finished. */
export function bulkUndoState(changed: number, undone: number): BulkUndoState {
  if (undone <= 0) return "none";
  return undone >= changed ? "done" : "partial";
}

/** What an undo did, for the message afterwards: one line, and a second one for what it left alone. */
export function bulkUndoSummary(noun: [string, string], outcome: { restored: number; changedSince: number; gone: number; refused: BulkRefusedGroup[] }): { message: string; description?: string; clean: boolean } {
  const refused = outcome.refused.reduce((total, group) => total + group.count, 0);
  const reason = outcome.refused[0]?.label ?? "";
  const parts = [
    outcome.changedSince ? `${outcome.changedSince.toLocaleString()} changed since, left as ${outcome.changedSince === 1 ? "it is" : "they are"}` : "",
    outcome.gone ? `${outcome.gone.toLocaleString()} no longer there` : "",
    refused ? `${refused.toLocaleString()} couldn't be put back (${reason.charAt(0).toLowerCase()}${reason.slice(1)})` : "",
  ].filter(Boolean);
  return { message: `${outcome.restored.toLocaleString()} ${outcome.restored === 1 ? noun[0] : noun[1]} put back`, description: parts.join("; ") || undefined, clean: !parts.length };
}

export type BulkPreview = {
  total: number;
  change: number;
  same: number;
  refused: BulkRefusedGroup[];
  /** The records that will change, in the order they are sent. */
  ids: string[];
  field: { key: string; label: string; input: BulkFieldInput };
  value: unknown;
  valueLabel: string;
  /** "Don't run automations and webhooks for this change" was asked for (admins only) and will be used. */
  quiet: boolean;
};

export type BulkApplyResult = { runId: string; changed: number; same: number; refused: BulkRefusedGroup[] };

export type BulkUndoResult = { restored: number; changedSince: number; gone: number; refused: BulkRefusedGroup[]; remaining: number; done: boolean };

export type BulkChangeEntry = {
  id: string;
  module: BulkFieldModule;
  field: string;
  fieldLabel: string;
  input: BulkFieldInput | null;
  value: unknown;
  valueLabel: string;
  by: { id: string; name: string };
  at: string;
  changed: number;
  undo: { state: BulkUndoState; by: string | null; at: string | null; restored: number; changedSince: number; gone: number; refused: number };
  canUndo: boolean;
  /** The run was made without automations and webhooks; its undo is too. */
  quiet: boolean;
};

/** The tick box an admin may tick, and what a run made with it says about itself. */
export const BULK_QUIET_LABEL = "Don't run automations and webhooks for this change";
export const BULK_QUIET_NOTE = "automations and webhooks not run";

/** What the list of the page narrows to, for "select all matching": the server finds the records itself. */
export type BulkSelection = { ids: string[] } | { all: true; filters?: unknown; q?: string | null; opportunityTypeId?: string | null };
