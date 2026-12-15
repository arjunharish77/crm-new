// P3 WP-3M (reduced, Q16: CRM records only): the four do-not-contact flags arriving with a lead from a CSV
// import, the lead API or a website push. Client-safe (no server imports): the import mapping screen, the
// import worker, the API routes and the tests share these rules.
//
// The rules (docs/communications-p3/reports/WP-3M-REPORT.md):
// - Accepted values: true/false, yes/no, 1/0 (any case, surrounding spaces ignored); a JSON boolean, or the
//   numbers 1/0, from a parsed CSV. Anything else fails the row with a clear reason.
// - A blank cell (or an omitted / null API field) leaves the flag unchanged on an update and false on a create.
// - A user (or API key) without edit permission on a flag can't set it: a non-blank cell is skipped with a
//   reason; the rest of the row is imported.
// - Intake only ever ADDS a restriction. "false" never clears a flag that is already on (a duplicate merge
//   keeps the stricter value; an address on the suppression list keeps Do not Email). Turning a flag off is
//   the do-not-contact action (lead card / bulk "Do not contact"), which also resets the person's unsubscribe.

import { CONTACT_FLAGS, CONTACT_FLAG_LABELS, type ContactFlag, type ContactFlags } from "@/lib/contact-flags";

export type FlagCell = { kind: "blank" } | { kind: "value"; value: boolean } | { kind: "invalid"; raw: string };
export type FlagCells = Partial<Record<ContactFlag, FlagCell>>;
export type FlagFieldAccess = "editable" | "readonly" | "hidden";
export type FlagAccessMap = Record<ContactFlag, FlagFieldAccess>;

export const ALL_FLAGS_EDITABLE: FlagAccessMap = Object.freeze({ doNotEmail: "editable", doNotCall: "editable", doNotSms: "editable", doNotWhatsapp: "editable" });

const TRUE_WORDS = new Set(["true", "yes", "1"]);
const FALSE_WORDS = new Set(["false", "no", "0"]);
/** How much of a rejected value is repeated in a reason (the report neutralises formulas on export). */
const RAW_PREVIEW = 40;

/** One CSV cell (or a value from a parsed row). */
export function parseFlagCell(raw: unknown): FlagCell {
  if (raw === undefined || raw === null) return { kind: "blank" };
  if (typeof raw === "boolean") return { kind: "value", value: raw };
  if (typeof raw === "number") {
    if (raw === 1) return { kind: "value", value: true };
    if (raw === 0) return { kind: "value", value: false };
    return { kind: "invalid", raw: String(raw).slice(0, RAW_PREVIEW) };
  }
  if (typeof raw !== "string") return { kind: "invalid", raw: "(not text)" };
  const text = raw.trim().toLowerCase();
  if (!text) return { kind: "blank" };
  if (TRUE_WORDS.has(text)) return { kind: "value", value: true };
  if (FALSE_WORDS.has(text)) return { kind: "value", value: false };
  return { kind: "invalid", raw: raw.trim().slice(0, RAW_PREVIEW) };
}

/**
 * An API body's flag fields: booleans only (an omitted or null field is "blank"). A string such as "yes"
 * is refused here: the API contract is a JSON boolean, CSV words are for files.
 */
export function parseApiFlagFields(body: unknown): { cells: FlagCells; invalid: ContactFlag[] } {
  const cells: FlagCells = {};
  const invalid: ContactFlag[] = [];
  if (!body || typeof body !== "object" || Array.isArray(body)) return { cells, invalid };
  for (const flag of CONTACT_FLAGS) {
    if (!(flag in body)) continue;
    const value = (body as Record<string, unknown>)[flag];
    if (value === undefined || value === null) cells[flag] = { kind: "blank" };
    else if (typeof value === "boolean") cells[flag] = { kind: "value", value };
    else invalid.push(flag);
  }
  return { cells, invalid };
}

/** Takes the four flag keys out of a mapped import row (they are never written as ordinary columns). */
export function takeFlagCells(payload: Record<string, unknown>): FlagCells {
  const cells: FlagCells = {};
  for (const flag of CONTACT_FLAGS) {
    if (!(flag in payload)) continue;
    cells[flag] = parseFlagCell(payload[flag]);
    delete payload[flag];
  }
  return cells;
}

export function hasFlagCells(cells: FlagCells): boolean {
  return CONTACT_FLAGS.some(flag => cells[flag] && cells[flag]!.kind !== "blank");
}

/** Per-flag result of one row / request. */
export type FlagOutcome =
  | "SET" // turned on
  | "ALREADY_ON" // asked for on; it already was
  | "OFF" // asked for off; it is off
  | "KEPT_ON" // asked for off; it stays on (intake never clears a flag)
  | "NOT_EDITABLE"; // no edit permission: the cell was skipped

export type FlagIntakeNote = { flag: ContactFlag; outcome: FlagOutcome };

export type FlagIntakePlan = {
  /** Cells whose value isn't accepted (the row / request must be refused). Only editable flags are checked. */
  invalid: Array<{ flag: ContactFlag; raw: string }>;
  /** Flags to turn on. */
  toSet: ContactFlag[];
  notes: FlagIntakeNote[];
};

/**
 * The decision for one lead. `current` is the lead's flags as they are now (after insert, and after the
 * suppressed-address rule, for a create), or null when no lead exists yet (preview / pre-validation).
 */
export function planFlagIntake(cells: FlagCells, access: FlagAccessMap, current: ContactFlags | null): FlagIntakePlan {
  const plan: FlagIntakePlan = { invalid: [], toSet: [], notes: [] };
  for (const flag of CONTACT_FLAGS) {
    const cell = cells[flag];
    if (!cell || cell.kind === "blank") continue;
    if ((access[flag] ?? "editable") !== "editable") {
      plan.notes.push({ flag, outcome: "NOT_EDITABLE" });
      continue;
    }
    if (cell.kind === "invalid") {
      plan.invalid.push({ flag, raw: cell.raw });
      continue;
    }
    const isOn = current?.[flag] === true;
    if (cell.value) {
      if (isOn) plan.notes.push({ flag, outcome: "ALREADY_ON" });
      else {
        plan.toSet.push(flag);
        plan.notes.push({ flag, outcome: "SET" });
      }
    } else {
      plan.notes.push({ flag, outcome: isOn ? "KEPT_ON" : "OFF" });
    }
  }
  return plan;
}

export function invalidFlagReason(invalid: ReadonlyArray<{ flag: ContactFlag; raw: string }>): string {
  return invalid
    .map(item => `${CONTACT_FLAG_LABELS[item.flag]}: "${item.raw}" is not accepted. Use true/false, yes/no or 1/0.`)
    .join(" ");
}

const OUTCOME_TEXT: Record<FlagOutcome, string> = {
  SET: "turned on",
  ALREADY_ON: "already on",
  OFF: "off",
  KEPT_ON: "kept on (imports never turn a flag off; use Do not contact)",
  NOT_EDITABLE: "skipped: you don't have permission to edit this field",
};

/** Report text for the notes that matter (plain "off" is left out). */
export function flagNoteTexts(notes: readonly FlagIntakeNote[]): string[] {
  return notes.filter(note => note.outcome !== "OFF").map(note => `${CONTACT_FLAG_LABELS[note.flag]}: ${OUTCOME_TEXT[note.outcome]}`);
}

/** API response shape: what happened to each flag that was sent. */
export function flagResultsForApi(notes: readonly FlagIntakeNote[]): Partial<Record<ContactFlag, FlagOutcome>> {
  return Object.fromEntries(notes.map(note => [note.flag, note.outcome]));
}

/**
 * API keys have no role: their own scope decides. A key that may create leads may set the flags; an
 * object scope can withhold them with `"contactFlags": false` (e.g. `{ "create": true, "contactFlags": false }`).
 */
export function apiKeyFlagAccess(permissions: Record<string, unknown> | null | undefined): FlagAccessMap {
  const scope = permissions?.leads;
  const allowed = scope === "full"
    || (!!scope && typeof scope === "object" && ((scope as Record<string, unknown>).create === true || (scope as Record<string, unknown>).update === true)
      && (scope as Record<string, unknown>).contactFlags !== false);
  const access: FlagFieldAccess = allowed ? "editable" : "readonly";
  return { doNotEmail: access, doNotCall: access, doNotSms: access, doNotWhatsapp: access };
}
