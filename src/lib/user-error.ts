// CQ-05 (audit of January 2027). Nothing is imported here, so that any file may throw it: server, shared and browser code.

/**
 * A refusal because of what somebody typed or chose, thrown where the rule is. The message is written here, once, for
 * the person who reads it: a full sentence that says what to do. serverError answers it with code USER_MESSAGE, which
 * apiFetch shows as it is, and with `code` as `errorCode`. Not for a fault of ours: those stay `new Error("SOME_CODE")`,
 * are answered with a reference and reach Sentry.
 */
export class UserError extends Error {
  /** @param code stable, for other code to compare; the message may be rewritten. @param fieldErrors the words beside each field of a form. */
  constructor(readonly code: string, message: string, readonly status = 400, readonly fieldErrors: Record<string, string> | null = null) {
    super(message);
    this.name = "UserError";
  }
}
