// Handing over a person's records (ADM-3). Work that is finished stays with the person who did it, so
// reports of the past keep their numbers.

export const HANDOVER_KINDS = ["leads", "opportunities", "tasks", "cases", "applications", "tickets"] as const;
export type HandoverKind = (typeof HANDOVER_KINDS)[number];

export const HANDOVER_LABELS: Record<HandoverKind, [string, string]> = {
  leads: ["lead", "leads"],
  opportunities: ["open opportunity", "open opportunities"],
  tasks: ["open task", "open tasks"],
  cases: ["open case", "open cases"],
  applications: ["open application", "open applications"],
  tickets: ["open internal ticket", "open internal tickets"],
};

export const HANDOVER_BATCH = 100;

export type HandoverCounts = Partial<Record<HandoverKind, number>>;
export type HandoverCursor = { kind: HandoverKind; after: string };
export type HandoverStep = { moved: number; pendingApproval: number; failures: Array<{ label: string; reason: string }>; next: HandoverCursor | null };

export const isHandoverKind = (value: unknown): value is HandoverKind => HANDOVER_KINDS.includes(value as HandoverKind);

/** "3 leads, 1 open task" */
export function describeHandover(counts: HandoverCounts): string {
  return HANDOVER_KINDS.filter((kind) => counts[kind]).map((kind) => `${counts[kind]!.toLocaleString("en-IN")} ${HANDOVER_LABELS[kind][counts[kind] === 1 ? 0 : 1]}`).join(", ");
}
