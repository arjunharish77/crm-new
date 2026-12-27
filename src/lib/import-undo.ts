// "Undo import": what the window and the server share. Client-safe.
export type UndoKept = { /** Somebody has worked on it since. */ worked: number; /** Something else still hangs on it. */ linked: number };
export type UndoPlan = {
  module: "LEAD" | "OPPORTUNITY"; fileName: string | null; createdAt: string;
  created: number; remove: number; kept: UndoKept;
  /** Deleted or merged already. */
  gone: number;
  /** Rows that changed a record that was there before: these stay changed. */
  updated: number;
  /** Created, but missing from the import's own list. */
  unlisted: number;
};
export type UndoStep = { removed: number; kept: UndoKept; next: number | null };

const UNDO_STATUSES = new Set(["COMPLETED", "COMPLETED_WITH_ERRORS", "CANCELLED", "FAILED"]);

/** The records an import created, by its row report (import-report.ts: [row, outcome, record id, ...]). */
export function importCreatedIds(report: unknown): string[] {
  const entries = report && typeof report === "object" ? (report as { entries?: unknown }).entries : null;
  if (!Array.isArray(entries)) return [];
  return [...new Set(entries.flatMap((entry) => (Array.isArray(entry) && entry[1] === "C" && typeof entry[2] === "string" && entry[2] ? [entry[2]] : [])))];
}

/** Whether an import in the history gets the "Undo" button. */
export function canUndoImport(job: { module: string; status: string; stats?: { created?: number; undone?: number } | null }): boolean {
  return (job.module === "LEAD" || job.module === "OPPORTUNITY") && UNDO_STATUSES.has(job.status) && (job.stats?.created ?? 0) > (job.stats?.undone ?? 0);
}

const NOUN = { LEAD: ["lead", "leads"], OPPORTUNITY: ["opportunity", "opportunities"] } as const;
export function undoNoun(module: UndoPlan["module"], count: number) { return `${count.toLocaleString("en-IN")} ${NOUN[module][count === 1 ? 0 : 1]}`; }

/** The lines under the question: what is kept, and why. Only those that apply. */
export function undoNotes(plan: UndoPlan): string[] {
  const { module, kept } = plan;
  const them = (count: number, one: string, many: string) => `${undoNoun(module, count)} ${count === 1 ? one : many}`;
  return [
    ...(kept.worked ? [`${them(kept.worked, "stays", "stay")}, because somebody has worked on ${kept.worked === 1 ? "it" : "them"} since the import.`] : []),
    ...(kept.linked ? [`${them(kept.linked, "stays", "stay")}, because ${module === "LEAD" ? "opportunities are" : "commission entries are"} linked to ${kept.linked === 1 ? "it" : "them"}.`] : []),
    ...(plan.gone ? [`${them(plan.gone, "was", "were")} already deleted or merged.`] : []),
    ...(plan.updated ? [`${them(plan.updated, "that was here before keeps its", "that were here before keep their")} new details. Undo doesn't bring the old ones back.`] : []),
    ...(plan.unlisted ? [`${them(plan.unlisted, "isn't", "aren't")} on this import's list and ${plan.unlisted === 1 ? "has" : "have"} to be deleted by hand.`] : []),
  ];
}
