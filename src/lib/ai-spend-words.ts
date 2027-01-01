// Words for the AI assistant's "Usage and cost" tab (safe for the browser). The figures themselves come
// from the server and are exactly what the spend limits count (src/lib/server/ai-spend.ts).

/** What a "Test connection" request is filed under in the usage log ("AiUsageLog".module). */
export const AI_CONNECTION_TEST = "CONNECTION_TEST";

/**
 * What the AI assistant of a workspace may spend in a month as long as no admin has set an amount (owner, 1 Jan 2027,
 * SVC-13). Voice bots aren't counted here: they have limits of their own.
 */
export const AI_MONTHLY_LIMIT_USD = 25;

/** The monthly limit that counts: the amount that was set, else the standard one. 0 is an amount: nothing at all. */
export function monthlyAiLimit(set: unknown): number {
  const amount = set == null || set === "" ? NaN : Number(set);
  return Number.isFinite(amount) && amount >= 0 ? amount : AI_MONTHLY_LIMIT_USD;
}

/** The longest text a person may type for the assistant: instructions for a draft, a question for a report. */
export const AI_TEXT_MAX_CHARACTERS = 2_000;

export function usd(value: unknown): string {
  const amount = Number(value);
  return `$${(Number.isFinite(amount) ? amount : 0).toFixed(2)}`;
}

/** "$0.42 of $1.00", or "$0.42 (no limit)". */
export function spendOfLimit(spent: unknown, limit: unknown): string {
  return limit == null || limit === "" ? `${usd(spent)} (no limit)` : `${usd(spent)} of ${usd(limit)}`;
}

/**
 * The red line when a limit is refusing requests. A limit refuses a request it can't cover, so spend
 * can stop a little short of the limit: the sentence says which of the two happened.
 */
export function limitAlert(period: "Today's" | "This month's", spent: unknown, limit: unknown, name: "daily" | "monthly"): string {
  const reached = Number(spent) >= Number(limit);
  return reached
    ? `${period} AI spend (${usd(spent)}) has reached the ${name} limit of ${usd(limit)}.`
    : `${period} AI spend is ${usd(spent)} of the ${name} limit of ${usd(limit)}, and what is left didn't cover the newest request.`;
}

export const AI_REQUEST_STATUS_WORDS: Record<string, string> = {
  SUCCESS: "Succeeded",
  FAILED: "Failed",
  IN_PROGRESS: "Running",
  BLOCKED_BUDGET: "Refused: spend limit",
  BLOCKED_GUARDRAIL: "Refused: too many requests",
  BLOCKED_MODULE: "Refused: not allowed here",
};
