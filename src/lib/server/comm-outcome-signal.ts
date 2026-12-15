import { logEvent } from "@/lib/server/logger";

// Communications P1, review M-5: the one log line the WP-5 operations write. The WP-5 modules
// themselves never call the logger (tests/comm-wp5-operations.test.ts guards that, so no payload,
// recipient or token can reach a log line); they call this function, whose typed fields are ids,
// statuses and codes only.
//
//   comm_outcome_conflict            evidence refused with OUTCOME_CONFLICT (the message is SENT and
//                                    the report contradicts it)
//   comm_outcome_accepted_after_close acceptance evidence for a message already closed otherwise
//                                    (FAILED / EXPIRED / CANCELLED / SUPPRESSED): nothing changes
// possibleDoubleSend is true when the evidence shows (or may show) a second copy went out; the caller
// then flags the platform intent needsManualDecision.

export type CommOutcomeSignal = {
  kind: "CONFLICT" | "SETTLED";
  scope: "PLATFORM" | "TENANT";
  messageId: string;
  attemptId: string;
  claimGeneration: number;
  rowStatus: string;
  outcome: string | null;
  errorCode: string | null;
  possibleDoubleSend: boolean;
  flaggedForManualDecision: boolean;
};

const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;

export function logCommOutcomeSignal(signal: CommOutcomeSignal): void {
  const id = (value: string) => (ID.test(value) ? value : "INVALID_ID");
  const code = (value: string | null) => (value === null ? null : CODE.test(value) ? value : "INVALID_CODE");
  logEvent("warn", signal.kind === "CONFLICT" ? "comm_outcome_conflict" : "comm_outcome_accepted_after_close", {
    scope: signal.scope,
    messageId: id(signal.messageId),
    attemptId: id(signal.attemptId),
    claimGeneration: Number.isInteger(signal.claimGeneration) ? signal.claimGeneration : null,
    rowStatus: code(signal.rowStatus),
    outcome: code(signal.outcome),
    errorCode: code(signal.errorCode),
    possibleDoubleSend: signal.possibleDoubleSend === true,
    flaggedForManualDecision: signal.flaggedForManualDecision === true,
  });
}
