import type { RequestState } from "@/lib/mcp/request-view";
import type { StatusTone } from "@/lib/display/status";

export type AiRequest = {
    id: string; title: string; from: string; isAgent: boolean; state: RequestState; records: number;
    createdAt: string; expiresAt: string; decidedAt: string | null; result: string | null;
};

export const REQUEST_TONES: Record<RequestState, StatusTone> = {
    WAITING: "info", RUNNING: "info", DONE: "success", FAILED: "danger", REJECTED: "neutral", EXPIRED: "neutral",
};
