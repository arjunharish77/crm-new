import type { RequestState } from "@/lib/mcp/request-view";
import type { StatusTone } from "@/lib/display/status";
import type { AiUndoOutcome } from "@/lib/mcp/ai-changes";

export type AiRequest = {
    id: string; title: string; from: string; isAgent: boolean; state: RequestState; records: number;
    createdAt: string; expiresAt: string; decidedAt: string | null; result: string | null;
};

export const REQUEST_TONES: Record<RequestState, StatusTone> = {
    WAITING: "info", RUNNING: "info", DONE: "success", FAILED: "danger", REJECTED: "neutral", EXPIRED: "neutral",
};

export const CHANGE_STATE_LABELS = { DONE: "Undone", ASKED: "Waiting for approval" } as const;
export const CHANGE_STATE_TONES: Record<keyof typeof CHANGE_STATE_LABELS, StatusTone> = { DONE: "neutral", ASKED: "info" };

export const OUTCOME_LABELS: Record<AiUndoOutcome, string> = { UNDONE: "Undone", PARTLY: "Partly undone", ASKED: "Waiting for approval", NOTHING: "Nothing to undo", REFUSED: "Not undone" };
export const OUTCOME_TONES: Record<AiUndoOutcome, StatusTone> = { UNDONE: "success", PARTLY: "warning", ASKED: "info", NOTHING: "neutral", REFUSED: "danger" };

export const UNDO_IS_A_CHANGE = "An undo is saved as a change by you: automations, notifications and connected apps run as for any other change. What the AI's change set off before, such as a message that was sent, isn't taken back.";
