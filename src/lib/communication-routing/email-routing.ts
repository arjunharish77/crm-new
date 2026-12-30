import { createHash } from "node:crypto";

// Communications P2 WP-N (P2_PLAN §7.10, §9; owner decision Q14 = (a)): the per-workspace email route
// from the legacy B10 path (the workspace's own SMTP/HTTP email connector) to the Communications (SES)
// intent path. Pure rules only (no database), shared by the enqueue path, the Super Admin action, the
// daily rollback-expiry job and the tests.
//
//   LEGACY      every email goes through B10 (missing row = LEGACY).
//   SES_CANARY  a fraction of recipients, chosen users and/or chosen legacy sources go through the
//               intent path; the rest stays on B10.
//   SES         every new email goes through the intent path; the legacy email connector is kept as a
//               rollback for LEGACY_ROLLBACK_DAYS (14, Q14).
//   BLOCKED     the rollback window is over: the legacy email connector refuses new email
//               (LEGACY_EMAIL_CONNECTOR_BLOCKED). Final.
// WhatsApp and SMS are never routed or blocked by this module.

import { CANARY_SOURCES, EMAIL_ROUTING_STATES, type CanarySource, type EmailRoutingState } from "@/lib/communication-routing/sources";
export { CANARY_SOURCES, EMAIL_ROUTING_STATES, type CanarySource, type EmailRoutingState };
export const LEGACY_ROLLBACK_DAYS = 14;
export const LEGACY_ROLLBACK_MS = LEGACY_ROLLBACK_DAYS * 86_400_000;
/** The stable refusal code for new email on a blocked legacy email connector. */
export const LEGACY_EMAIL_CONNECTOR_BLOCKED = "LEGACY_EMAIL_CONNECTOR_BLOCKED";
export const DEFAULT_MARKETING_PURPOSE = "newsletter";
export const CANARY_MAX_USERS = 50;

export type EmailRouting = {
  state: EmailRoutingState;
  canaryPercent: number;
  canaryUserIds: string[];
  canarySources: CanarySource[];
  marketingPurposeKey: string;
  canaryStartedAt: Date | null;
  sesSince: Date | null;
  legacyRollbackUntil: Date | null;
  blockedAt: Date | null;
  version: number;
};

export const DEFAULT_EMAIL_ROUTING: Readonly<EmailRouting> = Object.freeze({
  state: "LEGACY", canaryPercent: 0, canaryUserIds: [], canarySources: [], marketingPurposeKey: DEFAULT_MARKETING_PURPOSE,
  canaryStartedAt: null, sesSince: null, legacyRollbackUntil: null, blockedAt: null, version: 0,
});

/** A stored value outside the known set fails closed to... nothing: it is an error (never silently LEGACY or SES). */
export function normalizeEmailRoutingState(value: unknown): EmailRoutingState {
  if (value === null || value === undefined) return "LEGACY";
  if (typeof value === "string" && (EMAIL_ROUTING_STATES as readonly string[]).includes(value)) return value as EmailRoutingState;
  throw new Error("EMAIL_ROUTING_STATE_INVALID");
}

// ---------------------------------------------------------------------------------------------
// Legacy entry points -> intent mapping
// ---------------------------------------------------------------------------------------------

export type IntentCategory = "TRANSACTIONAL" | "BUSINESS_COMMUNICATION" | "MARKETING";
export type LegacyEntryRoute = {
  /** The canary source key (null: never selected by the canary; campaigns follow the state only). */
  canarySource: CanarySource | null;
  entryPoint: "INDIVIDUAL" | "WORKFLOW" | "CAMPAIGN";
  /** USER: the person who asked (re-read from the database); SYSTEM: an automation/system run. */
  actor: "USER" | "SYSTEM";
  category: IntentCategory;
  /** A purpose key, or MARKETING_DEFAULT: the workspace's marketingPurposeKey. */
  purpose: string;
};

const TX = (canarySource: CanarySource): LegacyEntryRoute => ({ canarySource, entryPoint: "WORKFLOW", actor: "SYSTEM", category: "TRANSACTIONAL", purpose: "transactional" });

/**
 * Every legacy producer of tenant email (queueCommunicationForTenant callers and the report delivery
 * queue). Unknown sources route as OTHER: a system business message (never as a user, never marketing).
 */
export const LEGACY_EMAIL_ROUTES: Readonly<Record<string, LegacyEntryRoute>> = Object.freeze({
  // A person writes and sends it (composer "Send message", AI draft send, case macro reply).
  MANUAL: { canarySource: "MANUAL", entryPoint: "INDIVIDUAL", actor: "USER", category: "BUSINESS_COMMUNICATION", purpose: "business_updates" },
  AI_ASSISTANT: { canarySource: "AI_ASSISTANT", entryPoint: "INDIVIDUAL", actor: "USER", category: "BUSINESS_COMMUNICATION", purpose: "business_updates" },
  CASE_MACRO: { canarySource: "CASE_MACRO", entryPoint: "INDIVIDUAL", actor: "USER", category: "TRANSACTIONAL", purpose: "transactional" },
  // The automation send_email node (every Marketing Journey step). Legacy treated it as marketing
  // (fatigue caps, unsubscribe footer); the node may declare another category and purpose.
  AUTOMATION: { canarySource: "AUTOMATION", entryPoint: "WORKFLOW", actor: "SYSTEM", category: "MARKETING", purpose: "MARKETING_DEFAULT" },
  // Case acknowledgements and other service mail.
  CASE_AUTO_ACK: TX("CASE_AUTO_ACK"),
  CASE_AUTOMATION_RESPONSE: TX("CASE_AUTOMATION_RESPONSE"),
  CASE_SURVEY: TX("CASE_SURVEY"),
  REPORT_SCHEDULE: TX("REPORT_SCHEDULE"),
  REPORT_EMAIL_DELIVERY: TX("REPORT_EMAIL_DELIVERY"),
  // Portals: sign-in codes, news about somebody's own application or request, and receipts.
  PORTAL_CODE: TX("OTHER"),
  PORTAL_MESSAGE: TX("OTHER"),
  PORTAL_RECEIPT: TX("OTHER"),
  // Legacy campaigns (launch steps and test sends): the campaign engine follows the state, never the canary.
  MARKETING_CAMPAIGN: { canarySource: null, entryPoint: "CAMPAIGN", actor: "SYSTEM", category: "MARKETING", purpose: "MARKETING_DEFAULT" },
  MARKETING_CAMPAIGN_TEST: { canarySource: null, entryPoint: "CAMPAIGN", actor: "SYSTEM", category: "MARKETING", purpose: "MARKETING_DEFAULT" },
});
const OTHER_ROUTE: LegacyEntryRoute = { canarySource: "OTHER", entryPoint: "WORKFLOW", actor: "SYSTEM", category: "BUSINESS_COMMUNICATION", purpose: "business_updates" };

export function legacyEntryRouteFor(sourceType: string | null | undefined): LegacyEntryRoute {
  const key = String(sourceType ?? "").toUpperCase();
  return Object.prototype.hasOwnProperty.call(LEGACY_EMAIL_ROUTES, key) ? LEGACY_EMAIL_ROUTES[key] : OTHER_ROUTE;
}

const CATEGORIES: readonly IntentCategory[] = ["TRANSACTIONAL", "BUSINESS_COMMUNICATION", "MARKETING"];
const PURPOSE_KEY = /^[a-z][a-z0-9_]{1,39}$/;

/**
 * The intent's category and purpose for one legacy message. A producer may declare both (the
 * automation node's emailCategory/purposeKey); an invalid declaration is ignored, never widened.
 */
export function intentClassification(route: LegacyEntryRoute, routing: Pick<EmailRouting, "marketingPurposeKey">, hint?: { category?: unknown; purposeKey?: unknown } | null) {
  const hinted = typeof hint?.category === "string" && (CATEGORIES as readonly string[]).includes(hint.category) ? hint.category as IntentCategory : null;
  const category = hinted ?? route.category;
  const hintedPurpose = typeof hint?.purposeKey === "string" && PURPOSE_KEY.test(hint.purposeKey) ? hint.purposeKey : null;
  const defaultPurpose = category === "MARKETING"
    ? (PURPOSE_KEY.test(routing.marketingPurposeKey) ? routing.marketingPurposeKey : DEFAULT_MARKETING_PURPOSE)
    : category === "TRANSACTIONAL" ? "transactional" : "business_updates";
  const purposeKey = hintedPurpose ?? (hinted ? defaultPurpose : route.purpose === "MARKETING_DEFAULT" ? defaultPurpose : route.purpose);
  return { category, purposeKey };
}

// ---------------------------------------------------------------------------------------------
// Canary selection and the route decision (once per message, at enqueue)
// ---------------------------------------------------------------------------------------------
/** A stable bucket 0..9999 for (workspace, recipient): the same person goes the same way all canary long. */
export function canaryBucket(tenantId: string, recipient: string): number {
  const digest = createHash("sha256").update(`wpn.canary.v1:${tenantId}:${recipient.trim().toLowerCase()}`).digest();
  return digest.readUInt32BE(0) % 10_000;
}

export type CanaryContext = { tenantId: string; recipient: string; userId: string | null; source: CanarySource | null };

export function canarySelects(routing: Pick<EmailRouting, "canaryPercent" | "canaryUserIds" | "canarySources">, context: CanaryContext): boolean {
  if (!context.source) return false; // campaigns never take part in the canary
  if (context.userId && routing.canaryUserIds.includes(context.userId)) return true;
  if (routing.canarySources.includes(context.source)) return true;
  const percent = Math.max(0, Math.min(100, Math.floor(routing.canaryPercent)));
  return percent > 0 && canaryBucket(context.tenantId, context.recipient) < percent * 100;
}

export type LegacyEmailRouteDecision =
  | { route: "LEGACY"; reason: "STATE_LEGACY" | "CANARY_NOT_SELECTED" }
  | { route: "COMM_SERVICE"; reason: "CANARY_SELECTED" | "STATE_SES" | "STATE_BLOCKED" };

export function decideLegacyEmailRoute(routing: Pick<EmailRouting, "state" | "canaryPercent" | "canaryUserIds" | "canarySources">, context: CanaryContext): LegacyEmailRouteDecision {
  switch (routing.state) {
    case "LEGACY": return { route: "LEGACY", reason: "STATE_LEGACY" };
    case "SES": return { route: "COMM_SERVICE", reason: "STATE_SES" };
    case "BLOCKED": return { route: "COMM_SERVICE", reason: "STATE_BLOCKED" };
    case "SES_CANARY":
      return canarySelects(routing, context) ? { route: "COMM_SERVICE", reason: "CANARY_SELECTED" } : { route: "LEGACY", reason: "CANARY_NOT_SELECTED" };
    default: {
      const never: never = routing.state;
      throw new Error(`EMAIL_ROUTING_STATE_INVALID:${String(never)}`);
    }
  }
}

/** P3 hook (P3 LEDGER P3-03): the email engine for campaigns follows the workspace's route. */
export function campaignEmailEngineFor(state: EmailRoutingState): "LEGACY" | "COMM_V1" {
  return state === "SES" || state === "BLOCKED" ? "COMM_V1" : "LEGACY";
}

/** True when the workspace's legacy email connector may not be used for new email. */
export function legacyEmailConnectorBlocked(state: EmailRoutingState): boolean {
  return state === "BLOCKED";
}

// ---------------------------------------------------------------------------------------------
// Readiness (preconditions for moving forward) and canary health
// ---------------------------------------------------------------------------------------------
export type ReadinessFacts = {
  /** At least one domain VERIFIED for sending, with its SES tenant ACTIVE and sending ENABLED. */
  verifiedDomainCount: number;
  /** The workspace SES tenant's configuration sets by profile. */
  configurationSets: { TX: string | null; MKT: string | null };
  /** Sender resolution for an automation (workflow) actor per category: null = resolves, else the refusal code. */
  senders: Record<IntentCategory, string | null>;
  credits: { account: boolean; price: boolean; availableCredits: number; postpaidHeadroom: boolean };
  features: { email: boolean; workflow: boolean };
};

export type ReadinessBlocker =
  | "FEATURE_DISABLED_EMAIL" | "FEATURE_DISABLED_WORKFLOW" | "DOMAIN_UNVERIFIED" | "CONFIGURATION_SET_NOT_READY"
  | "SENDER_NOT_READY" | "CREDIT_ACCOUNT_MISSING" | "PRICE_NOT_CONFIGURED" | "NO_CREDITS_AVAILABLE";
export type ReadinessWarning = "SENDER_NOT_READY_BUSINESS_COMMUNICATION" | "SENDER_NOT_READY_MARKETING";

export type Readiness = { ready: boolean; blockers: ReadinessBlocker[]; warnings: ReadinessWarning[] };

/**
 * The four Q14/brief preconditions (verified domain, READY configuration sets, a usable sender, credits
 * and a price) plus the two features every routed message needs (COMMUNICATIONS_EMAIL, and
 * COMMUNICATIONS_EMAIL_WORKFLOW because most legacy producers are system runs). The sender must resolve
 * for TRANSACTIONAL (system mail: case acknowledgements, reports); the other categories are warnings
 * (their routed messages would be refused SENDER_REQUIRED until a sender exists).
 */
export function evaluateReadiness(facts: ReadinessFacts): Readiness {
  const blockers: ReadinessBlocker[] = [];
  const warnings: ReadinessWarning[] = [];
  if (!facts.features.email) blockers.push("FEATURE_DISABLED_EMAIL");
  if (!facts.features.workflow) blockers.push("FEATURE_DISABLED_WORKFLOW");
  if (facts.verifiedDomainCount < 1) blockers.push("DOMAIN_UNVERIFIED");
  if (facts.configurationSets.TX !== "READY" || facts.configurationSets.MKT !== "READY") blockers.push("CONFIGURATION_SET_NOT_READY");
  if (facts.senders.TRANSACTIONAL !== null) blockers.push("SENDER_NOT_READY");
  if (facts.senders.BUSINESS_COMMUNICATION !== null) warnings.push("SENDER_NOT_READY_BUSINESS_COMMUNICATION");
  if (facts.senders.MARKETING !== null) warnings.push("SENDER_NOT_READY_MARKETING");
  if (!facts.credits.account) blockers.push("CREDIT_ACCOUNT_MISSING");
  else if (!facts.credits.price) blockers.push("PRICE_NOT_CONFIGURED");
  else if (facts.credits.availableCredits < 1 && !facts.credits.postpaidHeadroom) blockers.push("NO_CREDITS_AVAILABLE");
  return { ready: blockers.length === 0, blockers, warnings };
}

export type CanaryStats = { total: number; accepted: number; failed: number; bounced: number; complained: number; needsManualDecision: number };
export const CANARY_MIN_ACCEPTED = 1;
/** Failed + bounced + complained, out of every canary message since the canary started. */
export const CANARY_MAX_PROBLEM_RATE = 0.05;

export type CanaryHealth = { healthy: boolean; code: "HEALTHY" | "CANARY_NO_ACCEPTED_MESSAGES" | "CANARY_MANUAL_DECISIONS_OPEN" | "CANARY_PROBLEM_RATE_HIGH"; problemRate: number };

export function evaluateCanaryHealth(stats: CanaryStats): CanaryHealth {
  const problems = stats.failed + stats.bounced + stats.complained;
  const problemRate = stats.total > 0 ? problems / stats.total : 0;
  if (stats.accepted < CANARY_MIN_ACCEPTED) return { healthy: false, code: "CANARY_NO_ACCEPTED_MESSAGES", problemRate };
  if (stats.needsManualDecision > 0) return { healthy: false, code: "CANARY_MANUAL_DECISIONS_OPEN", problemRate };
  if (problemRate > CANARY_MAX_PROBLEM_RATE) return { healthy: false, code: "CANARY_PROBLEM_RATE_HIGH", problemRate };
  return { healthy: true, code: "HEALTHY", problemRate };
}

// ---------------------------------------------------------------------------------------------
// Transitions
// ---------------------------------------------------------------------------------------------
export const EMAIL_ROUTING_ACTIONS = ["START_CANARY", "UPDATE_CANARY", "MOVE_TO_SES", "ROLLBACK", "BLOCK"] as const;
export type EmailRoutingAction = (typeof EMAIL_ROUTING_ACTIONS)[number];

export type CanaryConfig = { percent: number; userIds: string[]; sources: CanarySource[] };

export type TransitionRequest =
  | { action: "START_CANARY" | "UPDATE_CANARY"; canary: CanaryConfig }
  | { action: "MOVE_TO_SES" | "ROLLBACK" | "BLOCK" };

export type TransitionRefusal =
  | "TRANSITION_NOT_ALLOWED" | "NOT_READY" | "CANARY_UNHEALTHY" | "CANARY_EMPTY" | "ROLLBACK_WINDOW_CLOSED" | "ROLLBACK_WINDOW_OPEN";

export type TransitionPlan =
  | { ok: true; next: EmailRouting; changed: boolean }
  | { ok: false; code: TransitionRefusal; blockers?: ReadinessBlocker[]; health?: CanaryHealth["code"] };

/**
 * One transition, decided on the locked current row and the clock. Readiness is required to move
 * forward (START_CANARY, UPDATE_CANARY, MOVE_TO_SES); MOVE_TO_SES also needs a healthy canary. A
 * rollback never needs readiness (an emergency is exactly when SES may not be ready). BLOCK is the
 * daily job's, at or after the rollback window's end.
 */
export function planEmailRoutingTransition(current: EmailRouting, request: TransitionRequest, now: Date, readiness: Readiness | null, health: CanaryHealth | null): TransitionPlan {
  const base = { ...current };
  switch (request.action) {
    case "START_CANARY":
    case "UPDATE_CANARY": {
      if (request.action === "START_CANARY" ? current.state !== "LEGACY" : current.state !== "SES_CANARY") return { ok: false, code: "TRANSITION_NOT_ALLOWED" };
      if (!readiness?.ready) return { ok: false, code: "NOT_READY", blockers: readiness?.blockers ?? [] };
      const canary = normalizeCanary(request.canary);
      if (canary.percent === 0 && !canary.userIds.length && !canary.sources.length) return { ok: false, code: "CANARY_EMPTY" };
      return {
        ok: true,
        changed: request.action === "START_CANARY",
        next: {
          ...base, state: "SES_CANARY", canaryPercent: canary.percent, canaryUserIds: canary.userIds, canarySources: canary.sources,
          canaryStartedAt: request.action === "START_CANARY" ? now : current.canaryStartedAt ?? now,
          sesSince: null, legacyRollbackUntil: null, blockedAt: null,
          version: current.version + 1,
        },
      };
    }
    case "MOVE_TO_SES": {
      if (current.state !== "SES_CANARY") return { ok: false, code: "TRANSITION_NOT_ALLOWED" };
      if (!readiness?.ready) return { ok: false, code: "NOT_READY", blockers: readiness?.blockers ?? [] };
      if (!health?.healthy) return { ok: false, code: "CANARY_UNHEALTHY", health: health?.code ?? "CANARY_NO_ACCEPTED_MESSAGES" };
      return { ok: true, changed: true, next: { ...base, state: "SES", sesSince: now, legacyRollbackUntil: new Date(now.getTime() + LEGACY_ROLLBACK_MS), blockedAt: null, version: current.version + 1 } };
    }
    case "ROLLBACK": {
      if (current.state === "SES_CANARY") return { ok: true, changed: true, next: { ...base, state: "LEGACY", sesSince: null, legacyRollbackUntil: null, blockedAt: null, version: current.version + 1 } };
      if (current.state === "SES") {
        if (!current.legacyRollbackUntil || now.getTime() >= current.legacyRollbackUntil.getTime()) return { ok: false, code: "ROLLBACK_WINDOW_CLOSED" };
        return { ok: true, changed: true, next: { ...base, state: "LEGACY", sesSince: null, legacyRollbackUntil: null, blockedAt: null, version: current.version + 1 } };
      }
      return { ok: false, code: current.state === "BLOCKED" ? "ROLLBACK_WINDOW_CLOSED" : "TRANSITION_NOT_ALLOWED" };
    }
    case "BLOCK": {
      if (current.state !== "SES") return { ok: false, code: "TRANSITION_NOT_ALLOWED" };
      if (!current.legacyRollbackUntil || now.getTime() < current.legacyRollbackUntil.getTime()) return { ok: false, code: "ROLLBACK_WINDOW_OPEN" };
      return { ok: true, changed: true, next: { ...base, state: "BLOCKED", blockedAt: now, version: current.version + 1 } };
    }
    default: {
      const never: never = request;
      throw new Error(`EMAIL_ROUTING_ACTION_INVALID:${JSON.stringify(never)}`);
    }
  }
}

export function normalizeCanary(canary: CanaryConfig): CanaryConfig {
  const percent = Math.max(0, Math.min(100, Math.floor(Number(canary.percent) || 0)));
  const userIds = [...new Set(canary.userIds.map(id => String(id).trim()).filter(Boolean))].slice(0, CANARY_MAX_USERS);
  const sources = [...new Set(canary.sources.filter(source => (CANARY_SOURCES as readonly string[]).includes(source)))];
  return { percent, userIds, sources };
}
