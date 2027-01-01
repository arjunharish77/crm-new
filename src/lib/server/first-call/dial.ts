import { PhoneValidationError } from "@/lib/phone";
import { getActingUserById } from "@/lib/server/acting-user";
import { errorDetail, logEvent } from "@/lib/server/logger";
import { AccessDeniedError } from "@/lib/server/module-access-error";
import { bookedPhone, callById } from "./store";

/**
 * BY_HAND: this workspace has no phone system that starts calls, so the person dials themselves. WAIT: not at this hour.
 * CANNOT: this student may not be called, or has no usable number. FAILED: the phone system or the person's own phone.
 */
export type Dialled = { outcome: "STARTED" | "BY_HAND" | "WAIT" | "CANNOT" | "FAILED"; callLogId: string | null; words: string };

const BLOCKED: Record<string, Dialled["outcome"]> = { QUIET_HOURS: "WAIT", TELEPHONY_NOT_ACTIVE: "FAILED" };
const WORDS: Record<string, string> = {
  QUIET_HOURS: "Calls aren't allowed at this hour.", TELEPHONY_NOT_ACTIVE: "The phone system is switched off.", SUPPRESSED: "The number is on the do-not-call list.", OPTED_OUT: "They don't want to be called.",
  DO_NOT_CALL: "The lead is marked Do not call.", PLIVO_AGENT_NUMBER_MISSING: "You have no phone number for calls yet. Ask an admin to add it.", PLIVO_PHONE_INVALID: "The student's number can't be called.", PHONE_NUMBER_REQUIRED: "The student has no phone number.",
};

/** Starts the call as this person, through the same door as every other call of theirs. Never throws. */
export async function dialFor(tenantId: string, userId: string, firstCallId: string, asked?: unknown): Promise<Dialled> {
  const failed = (words: string, outcome: Dialled["outcome"] = "FAILED"): Dialled => ({ outcome, callLogId: null, words });
  try {
    const call = await callById(tenantId, firstCallId), user = asked ?? (await getActingUserById(userId));
    if (!call || !user || (user as { tenantId?: string }).tenantId !== tenantId) return failed("The call couldn't be started.");
    const number = await bookedPhone(call);
    const { buildClickToCallPayloadForTenant } = await import("@/lib/server/telephony-click-to-call");
    const result = await buildClickToCallPayloadForTenant(user as never, { ...(number ? { phoneNumber: number } : {}), leadId: call.leadId, ...(call.opportunityId ? { opportunityId: call.opportunityId } : {}) }, { automatic: true });
    const callLogId = result.callLogId ? String(result.callLogId) : null;
    if (result.blocked) return { outcome: BLOCKED[String(result.blockReason)] ?? "CANNOT", callLogId, words: WORDS[String(result.blockReason)] ?? "They can't be called." };
    if (!result.executed) return { outcome: "BY_HAND", callLogId, words: "Call them from your phone." };
    if (result.success) return { outcome: "STARTED", callLogId, words: "" };
    const problem = String((result.providerResponse as { error?: unknown } | null)?.error ?? "");
    if (!WORDS[problem]) logEvent("warn", "first_call_not_dialled", { tenantId, firstCallId, provider: result.provider, problem: problem.slice(0, 120) || "REFUSED" });
    return { outcome: problem === "PLIVO_PHONE_INVALID" ? "CANNOT" : "FAILED", callLogId, words: WORDS[problem] ?? "The phone system didn't start the call." };
  } catch (error) {
    const code = error instanceof Error ? error.message : "";
    if (code === "PHONE_NUMBER_REQUIRED") return failed(WORDS.PHONE_NUMBER_REQUIRED, "CANNOT");
    if (error instanceof PhoneValidationError) return failed(WORDS.PLIVO_PHONE_INVALID, "CANNOT");
    if (error instanceof AccessDeniedError) return failed(error.message);
    logEvent("error", "first_call_dial_failed", { tenantId, firstCallId, error: errorDetail(error) });
    return failed("The call couldn't be started.");
  }
}
