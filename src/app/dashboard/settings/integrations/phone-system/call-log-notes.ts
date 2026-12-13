// What the Recent Call Logs table adds under a call's status: whether its outcome reached the dialler,
// and a status word the call-update table did not know. Both are read from the call's metadata.
export type OutcomePushNote = { label: string; tone: "success" | "danger" | "info" };

const OUTCOME_PUSH: Record<string, OutcomePushNote> = {
  SENT: { label: "Outcome sent", tone: "success" },
  FAILED: { label: "Outcome not sent", tone: "danger" },
  QUEUED: { label: "Sending outcome", tone: "info" },
};

const record = (value: unknown): Record<string, unknown> | null => (value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null);

export function callLogNotes(metadata: unknown): { outcomePush: OutcomePushNote | null; unmappedStatus: string | null } {
  const meta = record(metadata);
  const push = record(meta?.dispositionPush);
  const word = typeof meta?.unmappedStatus === "string" ? meta.unmappedStatus.trim() : "";
  return {
    outcomePush: push ? OUTCOME_PUSH[String(push.status ?? "")] ?? null : null,
    unmappedStatus: word || null,
  };
}
