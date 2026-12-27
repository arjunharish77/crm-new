import { reportWarning } from "@/lib/server/error-reporting";
import { errorDetail, logEvent } from "@/lib/server/logger";

/**
 * For work that follows a save and must never undo it: the audit entry, automations, webhooks, notifications,
 * finding an owner. The callers swallow its errors (`.catch(() => undefined)`), so without this nobody would ever
 * learn that it failed. Writes one log line and one grouped warning, then passes the error on unchanged.
 */
export async function backgroundStep<T>(step: string, run: () => Promise<T>, fields: Record<string, unknown> = {}): Promise<T> {
  try {
    return await run();
  } catch (error) {
    logEvent("error", "background_step_failed", { step, ...fields, error: errorDetail(error) });
    reportWarning(`Background step failed: ${step}`, `background-step:${step}`, { step });
    throw error;
  }
}
