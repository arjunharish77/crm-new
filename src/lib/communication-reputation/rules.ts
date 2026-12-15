// Communications P3 WP-3K (P3_PLAN §6.11; spec §11 "Reputation defaults", §14, §16; owner decisions
// P3-Q12 and P3-Q13): the pure reputation and sending-safety rules. No I/O, browser-safe, imported by
// the WP-A gate registry (src/lib/communication-gates/registry.ts) so the reputation state is checked
// in the same shared policy path as the emergency stop.
//
// Shared-account warning (always true, never claimed otherwise): every tenant sends from ONE SES
// account. These rules attribute and contain one tenant's traffic; they do not isolate the account.
//
// Rates (spec §16 "distinct relevant failures / accepted cohort"): over the messages ACCEPTED in the
// window (the cohort), the share that later hard-bounced (PERMANENT) or complained. Integer maths in
// parts per million, so a threshold is never missed by float rounding.
//
// Thresholds (spec §11 defaults, Q12 "spec thresholds"): bounce 2 % warn, 3 % restrict, 5 % pause;
// complaint 0.03 % warn, 0.05 % restrict, 0.1 % pause. "At or above" a threshold triggers it.
// Windows (P3_PLAN §6.11, Q12 (a)): rolling 7 days with at least 200 accepted, plus a 24-hour burst
// check with at least 100 accepted. A window under its minimum never triggers anything.
//
// States: NORMAL -> WARNED -> RESTRICTED -> PAUSED (escalation may jump levels). Q12: observe-only
// first; only a Super Admin restores. WARNED (notification only) clears automatically once every
// window is healthy again; RESTRICTED and PAUSED never lower automatically.
// Effect when enforced (WP-3K brief): RESTRICTED holds marketing (transactional and business mail
// continue); PAUSED holds every tenant send. An unknown category is treated as marketing (fail closed).
//
// Warm-up (Q13): a daily (rolling 24 h) MARKETING cap per tenant and per sending domain, starting at
// 500, doubling after every 2 healthy days, never above 30 % of the account's 24-hour quota.

export const SENDING_STATES = ["NORMAL", "WARNED", "RESTRICTED", "PAUSED"] as const;
export type SendingState = (typeof SENDING_STATES)[number];
export const STATE_RANK: Readonly<Record<SendingState, number>> = Object.freeze({ NORMAL: 0, WARNED: 1, RESTRICTED: 2, PAUSED: 3 });

export type ReputationMode = "OBSERVE" | "ENFORCE";
export type ReputationScope = "TENANT" | "DOMAIN";
export type ReputationRateScope = ReputationScope | "SENDER";

/** Tenant send categories that pass through the tenant gate (platform AUTHENTICATION/SYSTEM never do). */
export const TENANT_SEND_CATEGORIES = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"] as const;
export type TenantSendCategory = (typeof TENANT_SEND_CATEGORIES)[number];

export type LevelThresholds = { warnPpm: number; restrictPpm: number; pausePpm: number };
export type ReputationThresholds = { bounce: LevelThresholds; complaint: LevelThresholds };
export type ReputationWindowKey = "7D" | "24H";
export type ReputationWindowRule = { key: ReputationWindowKey; hours: number; minAccepted: number };
export type WarmupSettings = {
  /** Q13: the first day's marketing cap. */
  baseCap: number;
  /** Q13: healthy days needed for one doubling. */
  healthyDaysToDouble: number;
  /** Q13: share of the account's 24-hour quota one tenant (or domain) may use, in ppm (300000 = 30 %). */
  accountSharePpm: number;
  /** A day counts (healthy or not) only with at least this many accepted marketing messages. */
  minAcceptedForHealthyDay: number;
  /** Hard ceiling on doublings (2^20 x 500 is far beyond any quota). */
  maxStage: number;
};
export type ReputationSettings = {
  thresholds: ReputationThresholds;
  windows: readonly ReputationWindowRule[];
  warmup: WarmupSettings;
  /** The account's SES Max24HourSend as known to the CRM (configured; see the WP-3K report §6). */
  accountDailyQuota: number;
};

export const PPM = 1_000_000;

export const DEFAULT_REPUTATION_SETTINGS: Readonly<ReputationSettings> = Object.freeze({
  thresholds: Object.freeze({
    bounce: Object.freeze({ warnPpm: 20_000, restrictPpm: 30_000, pausePpm: 50_000 }),
    complaint: Object.freeze({ warnPpm: 300, restrictPpm: 500, pausePpm: 1_000 }),
  }),
  windows: Object.freeze([
    Object.freeze({ key: "7D" as const, hours: 168, minAccepted: 200 }),
    Object.freeze({ key: "24H" as const, hours: 24, minAccepted: 100 }),
  ]),
  warmup: Object.freeze({ baseCap: 500, healthyDaysToDouble: 2, accountSharePpm: 300_000, minAcceptedForHealthyDay: 1, maxStage: 20 }),
  accountDailyQuota: 50_000,
});

/** `COMM_REPUTATION_ENFORCE`: only the exact word "enforce" enforces; anything else (default) observes. */
export function reputationModeFromSetting(value: string | null | undefined): ReputationMode {
  return typeof value === "string" && value.trim().toLowerCase() === "enforce" ? "ENFORCE" : "OBSERVE";
}

/** A stored state value. Missing = NORMAL; an unknown value fails closed as PAUSED. */
export function normalizeSendingState(value: unknown): SendingState {
  if (value === null || value === undefined) return "NORMAL";
  return (SENDING_STATES as readonly unknown[]).includes(value) ? (value as SendingState) : "PAUSED";
}

export function maxState(...states: SendingState[]): SendingState {
  return states.reduce<SendingState>((worst, state) => (STATE_RANK[state] > STATE_RANK[worst] ? state : worst), "NORMAL");
}

// ---------------------------------------------------------------------------------------------
// Settings validation (Super Admin may change them; the database checks the same ranges).
// ---------------------------------------------------------------------------------------------
export function validateReputationSettings(settings: ReputationSettings): string | null {
  const ordered = (t: LevelThresholds) => Number.isInteger(t.warnPpm) && Number.isInteger(t.restrictPpm) && Number.isInteger(t.pausePpm)
    && t.warnPpm > 0 && t.warnPpm <= t.restrictPpm && t.restrictPpm <= t.pausePpm && t.pausePpm <= PPM;
  if (!ordered(settings.thresholds.bounce) || !ordered(settings.thresholds.complaint)) return "THRESHOLDS_INVALID";
  const keys = settings.windows.map(w => w.key).sort().join(",");
  if (keys !== "24H,7D") return "WINDOWS_INVALID";
  for (const w of settings.windows) {
    if (w.hours !== (w.key === "7D" ? 168 : 24) || !Number.isInteger(w.minAccepted) || w.minAccepted < 1 || w.minAccepted > 1_000_000) return "WINDOWS_INVALID";
  }
  const wu = settings.warmup;
  if (!Number.isInteger(wu.baseCap) || wu.baseCap < 1 || wu.baseCap > 10_000_000) return "WARMUP_INVALID";
  if (!Number.isInteger(wu.healthyDaysToDouble) || wu.healthyDaysToDouble < 1 || wu.healthyDaysToDouble > 30) return "WARMUP_INVALID";
  if (!Number.isInteger(wu.accountSharePpm) || wu.accountSharePpm < 1 || wu.accountSharePpm > PPM) return "WARMUP_INVALID";
  if (!Number.isInteger(wu.minAcceptedForHealthyDay) || wu.minAcceptedForHealthyDay < 0 || wu.minAcceptedForHealthyDay > 1_000_000) return "WARMUP_INVALID";
  if (!Number.isInteger(wu.maxStage) || wu.maxStage < 0 || wu.maxStage > 30) return "WARMUP_INVALID";
  if (!Number.isInteger(settings.accountDailyQuota) || settings.accountDailyQuota < 1 || settings.accountDailyQuota > 1_000_000_000) return "ACCOUNT_QUOTA_INVALID";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Rates and thresholds
// ---------------------------------------------------------------------------------------------
export type WindowCounts = { accepted: number; hardBounces: number; complaints: number; rejects: number };
export type ReputationMetric = "BOUNCE" | "COMPLAINT";
export type ReputationReason = { metric: ReputationMetric; level: Exclude<SendingState, "NORMAL">; window: ReputationWindowKey };
export type WindowEvaluation = {
  window: ReputationWindowKey;
  counts: WindowCounts;
  /** Below the window's minimum accepted volume: never triggers. */
  sufficient: boolean;
  level: SendingState;
  reasons: ReputationReason[];
};

/** count / accepted against the three thresholds, in exact integer ppm arithmetic. */
export function rateLevel(count: number, accepted: number, thresholds: LevelThresholds): SendingState {
  if (!(accepted > 0) || !(count > 0)) return "NORMAL";
  const scaled = count * PPM;
  if (scaled >= thresholds.pausePpm * accepted) return "PAUSED";
  if (scaled >= thresholds.restrictPpm * accepted) return "RESTRICTED";
  if (scaled >= thresholds.warnPpm * accepted) return "WARNED";
  return "NORMAL";
}

/** A rate for display (percent, 4 decimals), or null without accepted volume. Never used for decisions. */
export function ratePercent(count: number, accepted: number): number | null {
  if (!(accepted > 0)) return null;
  return Math.round((count / accepted) * 100 * 10_000) / 10_000;
}

export function evaluateWindow(rule: ReputationWindowRule, counts: WindowCounts, thresholds: ReputationThresholds): WindowEvaluation {
  const sufficient = counts.accepted >= rule.minAccepted;
  if (!sufficient) return { window: rule.key, counts, sufficient, level: "NORMAL", reasons: [] };
  const reasons: ReputationReason[] = [];
  const bounce = rateLevel(counts.hardBounces, counts.accepted, thresholds.bounce);
  const complaint = rateLevel(counts.complaints, counts.accepted, thresholds.complaint);
  if (bounce !== "NORMAL") reasons.push({ metric: "BOUNCE", level: bounce, window: rule.key });
  if (complaint !== "NORMAL") reasons.push({ metric: "COMPLAINT", level: complaint, window: rule.key });
  return { window: rule.key, counts, sufficient, level: maxState(bounce, complaint), reasons };
}

export type ScopeEvaluation = { level: SendingState; reasons: ReputationReason[]; windows: WindowEvaluation[] };

/** The worst level over every window that meets its minimum volume. */
export function evaluateScope(windows: ReadonlyArray<{ rule: ReputationWindowRule; counts: WindowCounts }>, thresholds: ReputationThresholds): ScopeEvaluation {
  const evaluated = windows.map(w => evaluateWindow(w.rule, w.counts, thresholds));
  return {
    level: maxState(...evaluated.map(w => w.level)),
    reasons: evaluated.flatMap(w => w.reasons),
    windows: evaluated,
  };
}

/** Stable reason code, e.g. "BOUNCE_PAUSED_7D". */
export function reasonCode(reason: ReputationReason): string {
  return `${reason.metric}_${reason.level}_${reason.window}`;
}

// ---------------------------------------------------------------------------------------------
// State transitions
// ---------------------------------------------------------------------------------------------
export type ScopeState = { state: SendingState; observedState: SendingState };
export type TransitionKind =
  | "AUTO_ESCALATED"
  | "AUTO_CLEARED"
  | "OBSERVED_WOULD_ESCALATE"
  | "OBSERVED_WOULD_CLEAR"
  | "MANUAL_PAUSED"
  | "MANUAL_RESTRICTED"
  | "RESTORED";
export type Transition = { kind: TransitionKind; from: SendingState; to: SendingState; enforced: boolean };

/**
 * One automatic evaluation. ENFORCE: escalate the real state to the computed level; clear WARNED when
 * healthy; never lower RESTRICTED/PAUSED. OBSERVE: the real state never changes; `observedState`
 * records what enforcement would have done, by the same rule (so each would-be change is recorded once).
 */
export function autoTransition(current: ScopeState, level: SendingState, mode: ReputationMode): { next: ScopeState; transition: Transition | null } {
  const state = current.state;
  const observed = maxState(current.observedState, state);
  if (mode === "ENFORCE") {
    if (STATE_RANK[level] > STATE_RANK[state]) return { next: { state: level, observedState: level }, transition: { kind: "AUTO_ESCALATED", from: state, to: level, enforced: true } };
    if (state === "WARNED" && level === "NORMAL") return { next: { state: "NORMAL", observedState: "NORMAL" }, transition: { kind: "AUTO_CLEARED", from: state, to: "NORMAL", enforced: true } };
    return { next: { state, observedState: state }, transition: null };
  }
  if (STATE_RANK[level] > STATE_RANK[observed]) return { next: { state, observedState: level }, transition: { kind: "OBSERVED_WOULD_ESCALATE", from: observed, to: level, enforced: false } };
  if (observed === "WARNED" && level === "NORMAL" && state === "NORMAL") return { next: { state, observedState: "NORMAL" }, transition: { kind: "OBSERVED_WOULD_CLEAR", from: observed, to: "NORMAL", enforced: false } };
  return { next: { state, observedState: observed }, transition: null };
}

export type ManualAction = "PAUSE" | "RESTRICT" | "RESTORE";
export type ManualActor = { kind: "PLATFORM_ADMIN" | "USER" | "SYSTEM" | "API_KEY"; userId?: string | null };
export type ManualRefusal = "FORBIDDEN" | "STATE_UNCHANGED" | "INVALID_TRANSITION";

/**
 * A Super Admin action (Q12: only a Super Admin restores). Any other actor, including the job
 * ("SYSTEM") and a tenant admin ("USER"), is refused FORBIDDEN. RESTORE returns to NORMAL and also
 * clears the observe-only state; PAUSE / RESTRICT escalate by hand (any mode).
 */
export function manualTransition(current: ScopeState, action: ManualAction, actor: ManualActor): { ok: true; next: ScopeState; transition: Transition } | { ok: false; code: ManualRefusal } {
  if (actor?.kind !== "PLATFORM_ADMIN" || !actor.userId) return { ok: false, code: "FORBIDDEN" };
  const { state } = current;
  const observed = maxState(current.observedState, state);
  if (action === "RESTORE") {
    if (state === "NORMAL" && observed === "NORMAL") return { ok: false, code: "STATE_UNCHANGED" };
    return { ok: true, next: { state: "NORMAL", observedState: "NORMAL" }, transition: { kind: "RESTORED", from: state, to: "NORMAL", enforced: true } };
  }
  const target: SendingState = action === "PAUSE" ? "PAUSED" : "RESTRICTED";
  if (state === target) return { ok: false, code: "STATE_UNCHANGED" };
  if (STATE_RANK[state] > STATE_RANK[target]) return { ok: false, code: "INVALID_TRANSITION" };
  return {
    ok: true,
    next: { state: target, observedState: maxState(observed, target) },
    transition: { kind: action === "PAUSE" ? "MANUAL_PAUSED" : "MANUAL_RESTRICTED", from: state, to: target, enforced: true },
  };
}

/** What an enforced state does to one send. RESTRICTED holds marketing and any unknown category. */
export function stateRefusal(state: SendingState, category: string | null | undefined): "PAUSED" | "RESTRICTED" | null {
  if (state === "PAUSED") return "PAUSED";
  if (state === "RESTRICTED") return category === "TRANSACTIONAL" || category === "BUSINESS_COMMUNICATION" ? null : "RESTRICTED";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Notifications on a change (spec D14; existing notification system). Pure decision of who hears.
// ---------------------------------------------------------------------------------------------
export type NotificationPlan = { tenantAdmins: boolean; superAdmins: boolean; severity: "WARNING" | "CRITICAL" | "INFO" };

/**
 * Super Admins hear every change (enforced, observed and manual). Tenant admins hear enforced
 * changes and Super Admin actions; in observe mode only the warning level (never "you would have
 * been paused", which did not happen).
 */
export function notificationPlan(transition: Transition): NotificationPlan {
  const severity = transition.to === "PAUSED" || transition.to === "RESTRICTED" ? "CRITICAL" : transition.to === "WARNED" ? "WARNING" : "INFO";
  if (!transition.enforced) {
    return { tenantAdmins: transition.kind === "OBSERVED_WOULD_ESCALATE" && transition.from === "NORMAL", superAdmins: true, severity };
  }
  return { tenantAdmins: true, superAdmins: true, severity };
}

// ---------------------------------------------------------------------------------------------
// Warm-up and daily caps (Q13)
// ---------------------------------------------------------------------------------------------
export function warmupCap(stage: number, baseCap: number): number {
  const safeStage = Math.max(0, Math.min(Math.floor(stage), 30));
  return baseCap * 2 ** safeStage;
}

/** Q13: never above this share of the account's 24-hour quota. */
export function accountShareCap(accountDailyQuota: number, sharePpm: number): number {
  return Math.floor((accountDailyQuota * sharePpm) / PPM);
}

export type CapInput = { stage: number; capOverride: number | null };
export type DailyCap = { cap: number; warmupCap: number; shareCap: number; source: "WARMUP" | "OVERRIDE" | "ACCOUNT_SHARE" };

/** The day's marketing cap: the warm-up stage (or a Super Admin override), never above the account share. */
export function effectiveDailyCap(input: CapInput, settings: Pick<ReputationSettings, "warmup" | "accountDailyQuota">): DailyCap {
  const stageCap = warmupCap(input.stage, settings.warmup.baseCap);
  const shareCap = accountShareCap(settings.accountDailyQuota, settings.warmup.accountSharePpm);
  const base = input.capOverride ?? stageCap;
  if (shareCap < base) return { cap: shareCap, warmupCap: stageCap, shareCap, source: "ACCOUNT_SHARE" };
  return { cap: base, warmupCap: stageCap, shareCap, source: input.capOverride !== null ? "OVERRIDE" : "WARMUP" };
}

export type DayFacts = {
  /** Platform day key, YYYY-MM-DD. */
  day: string;
  acceptedMarketing: number;
  /** Worst state (real or observed) the scope reached during that day. */
  worstState: SendingState;
};

/** Healthy (true), unhealthy (false) or not counted (null: too little sending, nothing bad happened). */
export function dayHealth(facts: DayFacts, warmup: WarmupSettings): boolean | null {
  if (facts.worstState !== "NORMAL") return false;
  if (facts.acceptedMarketing < Math.max(1, warmup.minAcceptedForHealthyDay)) return null;
  return true;
}

export type WarmupProgress = { stage: number; streak: number; lastDay: string | null };

/**
 * Applies completed days in order (only days after `lastDay`). Every `healthyDaysToDouble` healthy
 * days in a row double the cap (stage + 1); an unhealthy day resets the streak; a day without enough
 * sending neither counts nor resets. The stage stops growing once its cap already reaches the account
 * share (more doublings would change nothing) or `maxStage`.
 */
export function advanceWarmup(progress: WarmupProgress, days: readonly DayFacts[], settings: Pick<ReputationSettings, "warmup" | "accountDailyQuota">): WarmupProgress & { doubled: number } {
  let { stage, streak, lastDay } = progress;
  let doubled = 0;
  const shareCap = accountShareCap(settings.accountDailyQuota, settings.warmup.accountSharePpm);
  for (const facts of [...days].sort((a, b) => a.day.localeCompare(b.day))) {
    if (lastDay !== null && facts.day <= lastDay) continue;
    const health = dayHealth(facts, settings.warmup);
    if (health === false) streak = 0;
    else if (health === true) {
      streak += 1;
      if (streak >= settings.warmup.healthyDaysToDouble) {
        streak = 0;
        if (stage < settings.warmup.maxStage && warmupCap(stage, settings.warmup.baseCap) < shareCap) {
          stage += 1;
          doubled += 1;
        }
      }
    }
    lastDay = facts.day;
  }
  return { stage, streak, lastDay, doubled };
}

// ---------------------------------------------------------------------------------------------
// checkSendingAllowance (the WP-3F / WP-J call; the server wrapper loads the snapshot)
// ---------------------------------------------------------------------------------------------
export const ALLOWANCE_CODES = [
  "INVALID_REQUEST",
  "REPUTATION_PAUSED",
  "REPUTATION_RESTRICTED",
  "DOMAIN_REPUTATION_PAUSED",
  "DOMAIN_REPUTATION_RESTRICTED",
  "DAILY_CAP_EXCEEDED",
  "DOMAIN_DAILY_CAP_EXCEEDED",
] as const;
export type AllowanceCode = (typeof ALLOWANCE_CODES)[number];

export type AllowanceScopeSnapshot = { state: SendingState; dailyCap: number; usedLast24h: number };
export type AllowanceSnapshot = {
  tenant: AllowanceScopeSnapshot;
  /** The sending domain's row when the caller named one. */
  domain: AllowanceScopeSnapshot | null;
  /** Without a named domain: the strictest domain state of the workspace (fail closed). */
  strictestDomainState: SendingState;
};
export type AllowanceRequest = { category: string; count: number; domainNamed: boolean };
export type AllowanceDecision =
  | { ok: true; state: SendingState; remaining: number | null; dailyCap: number | null }
  | { ok: false; code: AllowanceCode; state: SendingState; remaining: number | null; dailyCap: number | null; until: "RESTORE_BY_SUPER_ADMIN" | "ROLLING_24H" | null };

export const ALLOWANCE_MAX_COUNT = 1_000_000;

export function decideSendingAllowance(snapshot: AllowanceSnapshot, request: AllowanceRequest): AllowanceDecision {
  const state = snapshot.tenant.state;
  if (!(TENANT_SEND_CATEGORIES as readonly string[]).includes(request.category) || !Number.isInteger(request.count) || request.count < 1 || request.count > ALLOWANCE_MAX_COUNT) {
    return { ok: false, code: "INVALID_REQUEST", state, remaining: null, dailyCap: null, until: null };
  }
  const tenantRefusal = stateRefusal(state, request.category);
  if (tenantRefusal) return { ok: false, code: tenantRefusal === "PAUSED" ? "REPUTATION_PAUSED" : "REPUTATION_RESTRICTED", state, remaining: 0, dailyCap: null, until: "RESTORE_BY_SUPER_ADMIN" };
  const domainState = request.domainNamed ? (snapshot.domain?.state ?? "NORMAL") : snapshot.strictestDomainState;
  const domainRefusal = stateRefusal(domainState, request.category);
  if (domainRefusal) return { ok: false, code: domainRefusal === "PAUSED" ? "DOMAIN_REPUTATION_PAUSED" : "DOMAIN_REPUTATION_RESTRICTED", state, remaining: 0, dailyCap: null, until: "RESTORE_BY_SUPER_ADMIN" };
  if (request.category !== "MARKETING") return { ok: true, state, remaining: null, dailyCap: null };
  const tenantRemaining = Math.max(0, snapshot.tenant.dailyCap - snapshot.tenant.usedLast24h);
  if (request.count > tenantRemaining) return { ok: false, code: "DAILY_CAP_EXCEEDED", state, remaining: tenantRemaining, dailyCap: snapshot.tenant.dailyCap, until: "ROLLING_24H" };
  if (request.domainNamed && snapshot.domain) {
    const domainRemaining = Math.max(0, snapshot.domain.dailyCap - snapshot.domain.usedLast24h);
    if (request.count > domainRemaining) return { ok: false, code: "DOMAIN_DAILY_CAP_EXCEEDED", state, remaining: domainRemaining, dailyCap: snapshot.domain.dailyCap, until: "ROLLING_24H" };
    return { ok: true, state, remaining: Math.min(tenantRemaining, domainRemaining) - request.count, dailyCap: Math.min(snapshot.tenant.dailyCap, snapshot.domain.dailyCap) };
  }
  return { ok: true, state, remaining: tenantRemaining - request.count, dailyCap: snapshot.tenant.dailyCap };
}

/**
 * An enforced escalation to RESTRICTED or PAUSED (automatic or by hand) halves the warm-up cap
 * (P3_PLAN §6.11 "RESTRICTED halves the daily campaign cap") and restarts the healthy-day streak.
 */
export function warmupAfterTransition(progress: { stage: number; streak: number }, transition: Transition): { stage: number; streak: number } {
  const escalated = transition.enforced && STATE_RANK[transition.to] > STATE_RANK[transition.from] && STATE_RANK[transition.to] >= STATE_RANK.RESTRICTED;
  if (!escalated) return { stage: progress.stage, streak: progress.streak };
  return { stage: Math.max(0, progress.stage - 1), streak: 0 };
}

/** Replays one history event onto the (real, observed) pair, for per-day health. */
export function applyHistoryEvent(current: ScopeState, event: { kind: string; toState: SendingState | null; enforced: boolean }): ScopeState {
  if (!event.toState) return current;
  switch (event.kind) {
    case "AUTO_ESCALATED":
    case "MANUAL_PAUSED":
    case "MANUAL_RESTRICTED":
      return { state: event.toState, observedState: maxState(current.observedState, event.toState) };
    case "AUTO_CLEARED":
    case "RESTORED":
      return { state: event.toState, observedState: event.toState };
    case "OBSERVED_WOULD_ESCALATE":
    case "OBSERVED_WOULD_CLEAR":
      return { state: current.state, observedState: maxState(current.state, event.toState) };
    default:
      return current;
  }
}
