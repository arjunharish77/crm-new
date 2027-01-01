// The AI assistant's spend limits, counted strictly (owner decision 9, 25 Dec 2026).
//
// Three gaps were closed here:
//   (a) a request that failed after the provider had already used tokens was not counted;
//   (b) "today" and "this month" were UTC; they are the workspace's own day and month now;
//   (c) several requests at the same moment each passed the check and together went over the limit.
//
// How it works, with no new table: every request gets its AiUsageLog row BEFORE the provider is called,
// holding the amount the request is expected to cost (the reservation). The check and the insert run in
// one transaction under a per-workspace advisory lock, so two requests can't both look at the same
// "what is left". Afterwards the same row is settled: the real cost for a request that worked or that
// failed after using tokens, nothing for a failure that never reached the provider, and the reserved
// amount when nobody can know (a timeout, or a process that died mid-request).
//
// A row still in flight is stored as FAILED with the marker below as its message: the status column's
// check constraint has no "running" value, and a request that never comes back is a failed request.
import { randomUUID } from "crypto";
import { execute, queryOne, type Queryable } from "@/lib/db/query";
import { withTransaction } from "@/lib/db/transaction";
import { getTenantTimeZone, zonedWallClockParts, zonedWallClockToUTC } from "@/lib/server/date-format";
import { logEvent } from "@/lib/server/logger";
import { usd } from "@/lib/ai-spend-words";

export const AI_SPEND_IN_PROGRESS = "AI_REQUEST_IN_PROGRESS";
/** SQL condition for "this row is a reservation that hasn't been settled". */
export const AI_SPEND_IN_PROGRESS_SQL = `(status = 'FAILED' and "errorMessage" = '${AI_SPEND_IN_PROGRESS}')`;
/** After this long a row still in flight belongs to a request that never came back. */
export const AI_SPEND_IN_PROGRESS_STALE_MS = 10 * 60_000;

/** What a failed request cost: nothing, the tokens the provider reported, or nobody can know. */
export type AiFailureUsage = "NONE" | "UNKNOWN" | { tokensIn: number; tokensOut: number };

// ---- Pure parts ----

/**
 * Tokens a prompt is expected to use. Tokenisers differ per model, so this leans high: one token for
 * every three bytes (English is nearer four characters a token; Indian scripts are three bytes a letter),
 * plus a little for each message's wrapper.
 */
export function estimateAiInputTokens(messages: ReadonlyArray<{ role: string; content: string }>): number {
  let tokens = 8;
  for (const message of messages) tokens += 8 + Math.ceil(Buffer.byteLength(String(message.content ?? ""), "utf8") / 3);
  return tokens;
}

/** Where the workspace's day and month began, as instants. */
export function aiSpendWindows(now: Date, timeZone: string): { dayStart: Date; monthStart: Date; nextDayStart: Date } {
  const local = zonedWallClockParts(now, timeZone);
  const dayStart = zonedWallClockToUTC(local.year, local.month, local.day, 0, 0, timeZone);
  const monthStart = zonedWallClockToUTC(local.year, local.month, 1, 0, 0, timeZone);
  // Noon of the next calendar day, read back in the zone, so a day with a clock change stays right.
  const tomorrow = zonedWallClockParts(new Date(dayStart.getTime() + 36 * 3_600_000), timeZone);
  const nextDayStart = zonedWallClockToUTC(tomorrow.year, tomorrow.month, tomorrow.day, 0, 0, timeZone);
  return { dayStart, monthStart, nextDayStart };
}

export type AiSpendWindow = { limitUsd: number | null; settledUsd: number; inFlightUsd: number };
export type AiSpendDecision =
  | { allowed: true }
  | { allowed: false; window: "DAY" | "MONTH"; reason: "REACHED" | "NOT_ENOUGH_LEFT"; busy: boolean };

/**
 * May a request expected to cost `expectedUsd` start? A limit counts what is settled and what is
 * reserved by requests running now; the request is refused when adding its own expected cost would go
 * past the limit. `busy` says the refusal is only because of requests still running.
 */
export function decideAiSpend(expectedUsd: number, day: AiSpendWindow, month: AiSpendWindow): AiSpendDecision {
  const expected = Math.max(0, expectedUsd);
  for (const [window, state] of [["DAY", day], ["MONTH", month]] as const) {
    if (state.limitUsd == null) continue;
    const limit = Number(state.limitUsd);
    if (state.settledUsd >= limit) return { allowed: false, window, reason: "REACHED", busy: false };
    if (state.settledUsd + state.inFlightUsd + expected > limit) {
      return { allowed: false, window, reason: "NOT_ENOUGH_LEFT", busy: state.inFlightUsd > 0 && state.settledUsd + expected <= limit };
    }
  }
  return { allowed: true };
}

/** The sentence the person who asked sees. */
export function aiSpendBlockedMessage(decision: Extract<AiSpendDecision, { allowed: false }>): string {
  const period = decision.window === "DAY" ? "today" : "this month";
  const restart = decision.window === "DAY" ? "It starts again at midnight." : "It starts again on the 1st.";
  const admin = "An admin can raise it in Settings › Messaging & AI › AI assistant.";
  if (decision.reason === "REACHED") return `This workspace has used up its AI spend limit for ${period}. ${restart} ${admin}`;
  if (decision.busy) return `Other AI requests are running and may use what is left of the AI spend limit for ${period}. Try again in a moment.`;
  return `What is left of this workspace's AI spend limit for ${period} doesn't cover this request. ${restart} ${admin}`;
}

/**
 * The same refusal for "Test connection" in the settings (owner's answer of 26 Dec 2026). It starts by saying
 * that nothing was tested, so it can't be mistaken for a broken connection.
 */
export function aiSpendTestBlockedMessage(decision: Extract<AiSpendDecision, { allowed: false }>): string {
  const period = decision.window === "DAY" ? "today" : "this month";
  const restart = decision.window === "DAY" ? "It starts again at midnight" : "It starts again on the 1st";
  const untested = "The connection wasn't tested:";
  if (decision.reason === "REACHED") return `${untested} this workspace's AI spend limit for ${period} is used up. ${restart}, or raise it under Limits on this page.`;
  if (decision.busy) return `${untested} other AI requests are running and may use what is left of this workspace's AI spend limit for ${period}. Try again in a moment.`;
  return `${untested} what is left of this workspace's AI spend limit for ${period} doesn't cover a test. ${restart}, or raise it under Limits on this page.`;
}

/** Stored on the BLOCKED_BUDGET row, so the usage page can say which limit refused the newest request. */
export function aiSpendBlockedCode(decision: Extract<AiSpendDecision, { allowed: false }>): string {
  return `AI_BUDGET_${decision.window}_${decision.reason}`;
}

/** What a settled row holds for a failed request. `reservedUsd` is kept when nobody can know. */
export function failedRequestCost(usage: AiFailureUsage, reservedUsd: number, price: (tokensIn: number, tokensOut: number) => number): { tokensIn: number | null; tokensOut: number | null; costUsd: number | null } {
  if (usage === "NONE") return { tokensIn: null, tokensOut: null, costUsd: null };
  if (usage === "UNKNOWN") return { tokensIn: null, tokensOut: null, costUsd: reservedUsd };
  return { tokensIn: usage.tokensIn, tokensOut: usage.tokensOut, costUsd: price(usage.tokensIn, usage.tokensOut) };
}

// ---- Database parts ----

export type AiSpendTotals = { day: { settledUsd: number; inFlightUsd: number }; month: { settledUsd: number; inFlightUsd: number } };

/**
 * What the limits count since the workspace's day and month began: every request that worked, every
 * failed request that cost something, and the reservations of requests running now.
 */
export async function readAiSpend(tenantId: string, windows: { dayStart: Date; monthStart: Date }, client?: Queryable): Promise<AiSpendTotals> {
  const row = await queryOne<{ daySettled: string; dayInFlight: string; monthSettled: string; monthInFlight: string }>(
    `select coalesce(sum("estimatedCostUsd") filter (where "createdAt" >= $2 and not ${AI_SPEND_IN_PROGRESS_SQL}), 0) as "daySettled",
            coalesce(sum("estimatedCostUsd") filter (where "createdAt" >= $2 and ${AI_SPEND_IN_PROGRESS_SQL}), 0) as "dayInFlight",
            coalesce(sum("estimatedCostUsd") filter (where not ${AI_SPEND_IN_PROGRESS_SQL}), 0) as "monthSettled",
            coalesce(sum("estimatedCostUsd") filter (where ${AI_SPEND_IN_PROGRESS_SQL}), 0) as "monthInFlight"
     from "AiUsageLog"
     where "tenantId" = $1 and "createdAt" >= $3 and status in ('SUCCESS', 'FAILED')`,
    [tenantId, windows.dayStart.toISOString(), windows.monthStart.toISOString()],
    client,
  );
  return {
    day: { settledUsd: Number(row?.daySettled ?? 0), inFlightUsd: Number(row?.dayInFlight ?? 0) },
    month: { settledUsd: Number(row?.monthSettled ?? 0), inFlightUsd: Number(row?.monthInFlight ?? 0) },
  };
}

export type AiSpendRequest = {
  tenantId: string;
  userId: string;
  module: string;
  promptTemplateKey?: string | null;
  entityType?: string | null;
  entityId?: string | null;
  expectedUsd: number;
  dailyLimitUsd: number | null;
  monthlyLimitUsd: number | null;
};

export type AiSpendReservation = { id: string; tenantId: string; reservedUsd: number };

export class AiSpendBlockedError extends Error {
  constructor(readonly decision: Extract<AiSpendDecision, { allowed: false }>) {
    super(aiSpendBlockedMessage(decision));
  }
}

function limitOf(value: unknown): number | null {
  return value == null || value === "" || !Number.isFinite(Number(value)) ? null : Number(value);
}

/**
 * Checks the limits and sets the expected amount aside, as one step per workspace. Throws
 * AiSpendBlockedError (after writing the BLOCKED_BUDGET row) when the request may not start.
 * `now` is a parameter so the day boundary can be tested.
 */
export async function reserveAiSpend(request: AiSpendRequest, now: Date = new Date()): Promise<AiSpendReservation> {
  const id = randomUUID();
  const reservedUsd = Math.max(0, Number(request.expectedUsd) || 0);
  const dailyLimitUsd = limitOf(request.dailyLimitUsd);
  const monthlyLimitUsd = limitOf(request.monthlyLimitUsd);
  const limited = dailyLimitUsd != null || monthlyLimitUsd != null;
  const insertSql =
    `insert into "AiUsageLog" (id, "tenantId", "userId", module, "promptTemplateKey", "entityType", "entityId", "estimatedCostUsd", status, "errorMessage", "createdAt")
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)`;
  const row = (status: string, cost: number | null, message: string) => [
    id, request.tenantId, request.userId, request.module, request.promptTemplateKey ?? null,
    request.entityType ?? null, request.entityId ?? null, cost, status, message, now.toISOString(),
  ];

  const decision = await withTransaction({ id: request.userId, tenantId: request.tenantId }, async (tx): Promise<AiSpendDecision> => {
    if (limited) {
      // One request at a time per workspace between "how much is left" and "set this much aside".
      await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`ai-spend:${request.tenantId}`]);
      const timeZone = await getTenantTimeZone(request.tenantId, tx);
      const totals = await readAiSpend(request.tenantId, aiSpendWindows(now, timeZone), tx);
      const verdict = decideAiSpend(reservedUsd, { limitUsd: dailyLimitUsd, ...totals.day }, { limitUsd: monthlyLimitUsd, ...totals.month });
      if (!verdict.allowed) return verdict;
    }
    await tx.query(insertSql, row("FAILED", reservedUsd, AI_SPEND_IN_PROGRESS));
    return { allowed: true };
  });

  if (!decision.allowed) {
    await execute(insertSql, row("BLOCKED_BUDGET", null, aiSpendBlockedCode(decision))).catch(() => undefined);
    throw new AiSpendBlockedError(decision);
  }
  return { id, tenantId: request.tenantId, reservedUsd };
}

export type AiSpendOutcome =
  | { status: "SUCCESS"; tokensIn: number | null; tokensOut: number | null; costUsd: number | null; latencyMs: number }
  | { status: "FAILED"; tokensIn: number | null; tokensOut: number | null; costUsd: number | null; latencyMs: number; errorMessage: string };

/**
 * Replaces the reservation with what the request really cost. If this write fails the row keeps its
 * reserved amount, which errs on the side of the limit.
 */
export async function settleAiSpend(reservation: AiSpendReservation, outcome: AiSpendOutcome): Promise<void> {
  // A failure message can never be the in-flight marker, or the row would look unsettled for ever.
  const message = outcome.status === "FAILED" ? (outcome.errorMessage === AI_SPEND_IN_PROGRESS ? "AI_CALL_FAILED" : outcome.errorMessage || "AI_CALL_FAILED") : null;
  await execute(
    `update "AiUsageLog" set status = $3, "tokensIn" = $4, "tokensOut" = $5, "estimatedCostUsd" = $6, "latencyMs" = $7, "errorMessage" = $8
     where "tenantId" = $1 and id = $2`,
    [reservation.tenantId, reservation.id, outcome.status, outcome.tokensIn, outcome.tokensOut, outcome.costUsd, Math.max(0, Math.round(outcome.latencyMs)), message],
  ).catch((error) => {
    logEvent("error", "AI_SPEND_SETTLE_FAILED", { tenantId: reservation.tenantId, usageLogId: reservation.id, error: error instanceof Error ? error.message.slice(0, 200) : String(error).slice(0, 200) });
  });
}

const ALERT_PERCENT = 80;

/**
 * Tells the workspace's admins about the month's limit, each once a month and again when the limit was changed: at 80%,
 * and when it is used up or has refused a request (`refused`). Kept in "VoiceProviderAlert", like the alerts of the
 * voice bots' limits. Never stops the request it follows.
 */
export async function alertAiMonth(tenantId: string, limitUsd: number, refused: boolean, now: Date = new Date()): Promise<void> {
  try {
    const timeZone = await getTenantTimeZone(tenantId);
    const { month } = await readAiSpend(tenantId, aiSpendWindows(now, timeZone));
    const level = refused || month.settledUsd >= limitUsd ? 100 : month.settledUsd >= (limitUsd * ALERT_PERCENT) / 100 ? ALERT_PERCENT : null;
    if (!level) return;
    const local = zonedWallClockParts(now, timeZone);
    const first = await queryOne<{ id: string }>(
      `insert into "VoiceProviderAlert" (id, "tenantId", provider, month, level) values ($1, $2, 'ai-assistant', $3, $4)
       on conflict ("tenantId", provider, month, level) do nothing returning id`,
      [randomUUID(), tenantId, `${local.year}-${String(local.month).padStart(2, "0")}:${limitUsd}`, level],
    );
    if (!first) return;
    const [{ tenantAdminIds }, { createUserNotification }] = await Promise.all([import("@/lib/server/voice-providers"), import("@/lib/server/notifications")]);
    const where = "Settings › Messaging & AI › AI assistant";
    const title = level === 100 ? `The AI assistant has reached this month's limit of ${usd(limitUsd)}` : `The AI assistant has used ${ALERT_PERCENT}% of this month's limit`;
    const message = level === 100
      ? `Summaries, drafts and AI reports stop until the 1st, or until you raise the monthly limit in ${where}. Voice bots have their own limits and go on.`
      : `${usd(month.settledUsd)} of ${usd(limitUsd)} is used. At the limit, summaries, drafts and AI reports stop until the 1st. You can change the limit in ${where}.`;
    for (const userId of await tenantAdminIds(tenantId)) {
      await createUserNotification({ tenantId, userId, title, message, data: { type: "AI_SPEND", level } }).catch(() => undefined);
    }
  } catch (error) {
    logEvent("warn", "AI_SPEND_ALERT_FAILED", { tenantId, error: error instanceof Error ? error.message.slice(0, 200) : "unknown" });
  }
}
