// Call statuses and "Log outcome" prefill rules. Client-safe: the server's call-event
// handling and the browser's active-call tracker use the same definition of "ended".
export const ANSWERED_CALL_STATUSES: ReadonlySet<string> = new Set(["completed"]);
export const MISSED_CALL_STATUSES: ReadonlySet<string> = new Set(["missed", "no-answer"]);
export const FAILED_CALL_STATUSES: ReadonlySet<string> = new Set(["failed", "busy"]);
export const VOICEMAIL_CALL_STATUSES: ReadonlySet<string> = new Set(["voicemail"]);
export const TERMINAL_CALL_STATUSES: ReadonlySet<string> = new Set([...ANSWERED_CALL_STATUSES, ...MISSED_CALL_STATUSES, ...FAILED_CALL_STATUSES, ...VOICEMAIL_CALL_STATUSES]);

export function isTerminalCallStatus(status: unknown): boolean {
    return typeof status === "string" && TERMINAL_CALL_STATUSES.has(status);
}
export function isMissedCallStatus(status: unknown): boolean {
    return typeof status === "string" && MISSED_CALL_STATUSES.has(status);
}
export function callbackNumber(call: { direction?: string | null; fromNumber?: string | null; toNumber?: string | null }): string | null {
    return (call.direction === "INBOUND" ? call.fromNumber : call.toNumber) || null;
}

export function pickDispositionGroup(groups: Array<{ id: string; isActive?: boolean }>, restrictToGroupId?: string | null): string {
    if (restrictToGroupId) return restrictToGroupId;
    const active = groups.filter((group) => group.isActive !== false);
    return active.length === 1 ? active[0].id : "";
}

const SUGGESTED: Array<[ReadonlySet<string>, RegExp]> = [
    [MISSED_CALL_STATUSES, /no[\s-]?answer|not reachable|unreachable|missed|did not pick|didn't pick/i],
    [new Set(["busy"]), /busy/i],
    [VOICEMAIL_CALL_STATUSES, /voice\s?mail/i],
];
export function suggestDispositionOutcome(outcomes: Array<{ id: string; name: string; parentOutcomeId: string | null; isActive?: boolean }>, callStatus?: string | null): string {
    if (!callStatus) return "";
    const rule = SUGGESTED.find(([statuses]) => statuses.has(callStatus));
    if (!rule) return "";
    return outcomes.find((outcome) => !outcome.parentOutcomeId && outcome.isActive !== false && rule[1].test(outcome.name))?.id ?? "";
}

export type CallForDisposition = { id: string; leadId: string | null; opportunityId: string | null; activityId: string | null };
export function mergeDispositionWithCall<T extends { leadId?: string | null; opportunityId?: string | null; activityId?: string | null }>(input: T, call: CallForDisposition): T {
    return { ...input, leadId: input.leadId || call.leadId, opportunityId: input.opportunityId || call.opportunityId, activityId: input.activityId || call.activityId };
}

export function popupOutcomeLead(leadMatches: Array<{ id: string }>, chosenLeadId?: string | null): string | null {
    if (chosenLeadId && leadMatches.some((lead) => lead.id === chosenLeadId)) return chosenLeadId;
    return leadMatches.length === 1 ? leadMatches[0].id : null;
}
