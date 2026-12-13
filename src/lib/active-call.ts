import { isTerminalCallStatus } from "@/lib/telephony-call-status";

// The call a user just placed with click-to-call, watched until it ends.
export type TrackedCall = { callLogId: string; leadId: string | null; opportunityId: string | null; label: string | null; startedAt: number };

const FAST_MS = 3000;
const SLOW_MS = 10_000;
const FAST_WINDOW_MS = 2 * 60_000;
const GIVE_UP_MS = 45 * 60_000;

export function nextPollDelayMs(elapsedMs: number): number | null {
    if (elapsedMs > GIVE_UP_MS) return null;
    return elapsedMs < FAST_WINDOW_MS ? FAST_MS : SLOW_MS;
}

export function shouldPromptOutcome(status: unknown, alreadyPrompted: boolean): boolean {
    return !alreadyPrompted && isTerminalCallStatus(status);
}
