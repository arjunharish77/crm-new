import { addressDomain, sameAddress } from "./address";
import {
  isSenderCategory,
  type AutomationPrincipal,
  type SenderCategory,
  type SenderKind,
  type SenderPrincipalType,
  type SenderRefusalCode,
  type SenderStatus,
} from "./constants";
import {
  evaluateRoutingRules,
  type RoutingConditionMatcher,
  type RoutingContext,
  type RoutingEvaluation,
  type RoutingReason,
  type RoutingRule,
} from "./routing";

// Communications P2 WP-G: THE sender decision for one email send (P2_PLAN §7.2; spec §11, §14;
// owner decision Q7). Pure and deterministic: the caller (src/lib/server/comm-senders.ts
// resolveSenderForSendNow, which WP-J calls at intent time and again inside the claim) loads a fresh
// snapshot on its own transaction and passes it here, so domain verification, permissions, the
// actor's current login email, team membership and Reply-To confirmations are all re-checked at
// call time. A domain that drifted, was removed or lost its SES tenant blocks the send.
//
// Routing (spec §14; P3 WP-3J added the ordered rules, routing.ts):
//   1. an explicitly selected sender wins, if this actor may use it now. A refused explicit choice
//      is returned as refused: it NEVER falls back to a rule or the default (no silent substitution);
//   2. otherwise the first matching tenant routing rule. Its sender passes every check below at
//      call time; a refused rule sender blocks (never a later rule, never the default);
//   3. otherwise the tenant default for the category, if this actor may use it;
//   4. otherwise SENDER_REQUIRED (blocking, actionable: choose a sender).
//
// Nobody sends as another user: a PERSONAL sender is usable only by its owner, signed in as
// themselves (not an impersonation session), while the workspace allows personal senders, and only
// while the owner's current login email is still exactly that address. Automations never use one.

export type SenderRow = {
  id: string;
  kind: SenderKind;
  status: SenderStatus;
  name: string;
  address: string;
  domainId: string;
  ownerUserId: string | null;
  categories: readonly string[];
  replyToAddress: string | null;
};

export type SenderPermissionRow = { senderId: string; principalType: SenderPrincipalType; principalId: string };

/** The domain and its SES tenant, as stored now. */
export type SenderDomainRow = {
  id: string;
  domain: string;
  state: string;
  verifiedForSending: boolean;
  dkimStatus: string | null;
  mailFromStatus: string | null;
  associationPresent: boolean | null;
  driftCodes: readonly string[];
  sesTenantState: string | null;
  sesTenantSendingStatus: string | null;
};

export type SenderSettingsRow = { personalSendersEnabled: boolean; personalSenderCategories: readonly string[] };

export type SenderSnapshot = {
  settings: SenderSettingsRow;
  /** At least the requested sender and the category default (more is fine). */
  senders: readonly SenderRow[];
  permissions: readonly SenderPermissionRow[];
  domains: readonly SenderDomainRow[];
  defaults: ReadonlyArray<{ category: string; senderId: string }>;
  /** Outside Reply-To mailboxes in state CONFIRMED. */
  confirmedReplyTo: readonly string[];
  /** Lowercased addresses (of the candidate senders) that are a live workspace user's login email now. */
  userLoginAddresses: readonly string[];
};

export type SenderActor =
  | {
      kind: "USER";
      userId: string;
      /** The user's current login email, read at call time (not from the session token). */
      email: string | null;
      roleId: string | null;
      teamIds: readonly string[];
      isTenantAdmin: boolean;
      isPartner?: boolean;
      /** A support session acting as this user: never sends as their personal address. */
      isImpersonating?: boolean;
    }
  | { kind: "AUTOMATION"; source: AutomationPrincipal };

export type ResolvedSender = {
  senderId: string;
  kind: SenderKind;
  fromName: string;
  fromAddress: string;
  replyTo: string | null;
  domainId: string;
  domain: string;
  route: "EXPLICIT" | "RULE" | "DEFAULT";
};

export type DomainBlockReason =
  | "DOMAIN_MISSING"
  | "DOMAIN_NOT_VERIFIED"
  | "DOMAIN_DRIFTED"
  | "DKIM_NOT_READY"
  | "MAIL_FROM_NOT_READY"
  | "ASSOCIATION_MISSING"
  | "SES_TENANT_NOT_READY"
  | "SES_TENANT_PAUSED";

export type SenderRefusal = {
  ok: false;
  code: SenderRefusalCode;
  /** More detail for logs and the composer; never another workspace's data. */
  reason?: string;
  senderId?: string;
};
export type SenderResolution = { ok: true; sender: ResolvedSender } | SenderRefusal;

export type ResolveSenderInput = {
  channel: string;
  category: string;
  requestedSenderId?: string | null;
  actor: SenderActor;
  snapshot: SenderSnapshot;
  /**
   * P3 WP-3J: the workspace's routing rules and this message's context. Omitted = no rules (the P2
   * behaviour). The snapshot must contain the matched rule's sender.
   */
  routing?: { rules: readonly RoutingRule[]; context: RoutingContext; matcher: RoutingConditionMatcher };
};

/**
 * P3 WP-3J: why this sender (stored on each message). `ruleId`/`ruleVersion` name the rule that
 * matched (also when its sender was then refused, for the preview). `reason` is null when the
 * request never reached routing (unsupported channel, unknown category).
 */
export type RoutingDecision = {
  reason: RoutingReason | "RECIPIENTS_ROUTE_DIFFERENTLY" | null;
  ruleId: string | null;
  ruleVersion: number | null;
  evaluation?: RoutingEvaluation;
};

/**
 * Whether a domain may carry business email right now. VERIFIED alone is not trusted: every
 * underlying SES fact must still hold (spec §7/E6: MAIL FROM SUCCESS required; drift pauses), and
 * the workspace's SES tenant must be usable and sending-enabled. Returns null when sendable.
 */
export function domainBlockReason(domain: SenderDomainRow | undefined | null): DomainBlockReason | null {
  if (!domain) return "DOMAIN_MISSING";
  if (domain.state === "DRIFTED" || (domain.driftCodes?.length ?? 0) > 0) return "DOMAIN_DRIFTED";
  if (domain.state !== "VERIFIED" || !domain.verifiedForSending) return "DOMAIN_NOT_VERIFIED";
  if (domain.dkimStatus !== "SUCCESS") return "DKIM_NOT_READY";
  if (domain.mailFromStatus !== "SUCCESS") return "MAIL_FROM_NOT_READY";
  if (domain.associationPresent !== true) return "ASSOCIATION_MISSING";
  if (domain.sesTenantState !== "ACTIVE") return "SES_TENANT_NOT_READY";
  if (domain.sesTenantSendingStatus !== "ENABLED") return "SES_TENANT_PAUSED";
  return null;
}

/** Whether this actor may use this sender under its permissions (status, domain and category aside). */
export function actorMayUseSender(
  sender: SenderRow,
  permissions: readonly SenderPermissionRow[],
  actor: SenderActor,
  settings: SenderSettingsRow,
): { ok: true } | { ok: false; code: "SENDER_NOT_PERMITTED" | "SENDER_NOT_OWNER" | "PERSONAL_SENDERS_DISABLED" | "PERSONAL_SENDER_ADDRESS_CHANGED"; reason?: string } {
  if (sender.kind === "PERSONAL") {
    if (actor.kind !== "USER" || actor.userId !== sender.ownerUserId) return { ok: false, code: "SENDER_NOT_OWNER" };
    if (actor.isImpersonating) return { ok: false, code: "SENDER_NOT_OWNER", reason: "IMPERSONATION" };
    if (actor.isPartner) return { ok: false, code: "SENDER_NOT_PERMITTED", reason: "PARTNER" };
    if (!settings.personalSendersEnabled) return { ok: false, code: "PERSONAL_SENDERS_DISABLED" };
    if (!sameAddress(actor.email, sender.address)) return { ok: false, code: "PERSONAL_SENDER_ADDRESS_CHANGED" };
    return { ok: true };
  }
  const rows = permissions.filter(row => row.senderId === sender.id);
  if (actor.kind === "AUTOMATION") {
    return rows.some(row => row.principalType === "AUTOMATION" && row.principalId === actor.source) ? { ok: true } : { ok: false, code: "SENDER_NOT_PERMITTED" };
  }
  if (actor.isPartner) return { ok: false, code: "SENDER_NOT_PERMITTED", reason: "PARTNER" };
  // Workspace admins manage every shared sender, so they may use every shared sender (WP-A rule:
  // admins pass every tenant permission rule).
  if (actor.isTenantAdmin) return { ok: true };
  const allowed = rows.some(row =>
    (row.principalType === "USER" && row.principalId === actor.userId)
    || (row.principalType === "ROLE" && !!actor.roleId && row.principalId === actor.roleId)
    || (row.principalType === "TEAM" && actor.teamIds.includes(row.principalId)));
  return allowed ? { ok: true } : { ok: false, code: "SENDER_NOT_PERMITTED" };
}

/** Reply-To is usable when it is on a sendable verified domain of the workspace, or a confirmed outside mailbox. */
export function replyToUsable(replyTo: string | null, snapshot: Pick<SenderSnapshot, "domains" | "confirmedReplyTo">): boolean {
  if (!replyTo) return true;
  const domain = addressDomain(replyTo);
  if (snapshot.domains.some(row => row.domain === domain && domainBlockReason(row) === null)) return true;
  return snapshot.confirmedReplyTo.some(address => sameAddress(address, replyTo));
}

function checkSender(sender: SenderRow, input: ResolveSenderInput, route: "EXPLICIT" | "RULE" | "DEFAULT"): SenderResolution {
  const { snapshot, actor } = input;
  const category = input.category as SenderCategory;
  if (sender.status !== "ACTIVE") return { ok: false, code: "SENDER_INACTIVE", senderId: sender.id, reason: sender.status };
  const permitted = actorMayUseSender(sender, snapshot.permissions, actor, snapshot.settings);
  if (!permitted.ok) return { ok: false, code: permitted.code, senderId: sender.id, ...(permitted.reason ? { reason: permitted.reason } : {}) };
  if (!sender.categories.includes(category)) return { ok: false, code: "SENDER_CATEGORY_NOT_ALLOWED", senderId: sender.id };
  if (sender.kind === "PERSONAL" && !snapshot.settings.personalSenderCategories.includes(category)) {
    return { ok: false, code: "SENDER_CATEGORY_NOT_ALLOWED", senderId: sender.id, reason: "PERSONAL_CATEGORY" };
  }
  if (sender.kind === "SHARED" && snapshot.userLoginAddresses.some(address => sameAddress(address, sender.address))) {
    return { ok: false, code: "SENDER_ADDRESS_BELONGS_TO_USER", senderId: sender.id };
  }
  const domain = snapshot.domains.find(row => row.id === sender.domainId);
  const blocked = domainBlockReason(domain);
  if (blocked) return { ok: false, code: "DOMAIN_UNVERIFIED", senderId: sender.id, reason: blocked };
  // Defence in depth: the address must still be on that exact domain (the database enforces it).
  if (!domain || addressDomain(sender.address) !== domain.domain) return { ok: false, code: "DOMAIN_UNVERIFIED", senderId: sender.id, reason: "DOMAIN_MISMATCH" };
  if (!replyToUsable(sender.replyToAddress, snapshot)) return { ok: false, code: "REPLY_TO_UNVERIFIED", senderId: sender.id };
  return {
    ok: true,
    sender: {
      senderId: sender.id,
      kind: sender.kind,
      fromName: sender.name,
      fromAddress: sender.address,
      replyTo: sender.replyToAddress,
      domainId: domain.id,
      domain: domain.domain,
      route,
    },
  };
}

export function resolveSenderForSend(input: ResolveSenderInput): SenderResolution {
  return resolveSenderWithRouting(input).resolution;
}

/** The sender and why (P3 WP-3J). resolveSenderForSend is this without the decision. */
export function resolveSenderWithRouting(input: ResolveSenderInput, options: { trace?: boolean } = {}): { resolution: SenderResolution; decision: RoutingDecision } {
  const none: RoutingDecision = { reason: null, ruleId: null, ruleVersion: null };
  if (input.channel !== "EMAIL") return { resolution: { ok: false, code: "UNSUPPORTED_CHANNEL" }, decision: none };
  if (!isSenderCategory(input.category)) return { resolution: { ok: false, code: "CATEGORY_INVALID" }, decision: none };
  const { snapshot } = input;
  const requested = typeof input.requestedSenderId === "string" ? input.requestedSenderId.trim() : "";
  if (requested) {
    const decision: RoutingDecision = { reason: "EXPLICIT_CHOICE", ruleId: null, ruleVersion: null };
    const sender = snapshot.senders.find(row => row.id === requested);
    if (!sender) return { resolution: { ok: false, code: "SENDER_NOT_FOUND" }, decision };
    return { resolution: checkSender(sender, input, "EXPLICIT"), decision };
  }
  let defaultReason: RoutingReason = "DEFAULT_NO_RULES";
  let evaluation: RoutingEvaluation | undefined;
  if (input.routing) {
    evaluation = evaluateRoutingRules(input.routing.rules, { ...input.routing.context, message: { ...input.routing.context.message, channel: "EMAIL", category: input.category } }, input.routing.matcher, options);
    const shown = options.trace ? { evaluation } : {};
    if (evaluation.kind === "SPLIT") {
      return { resolution: { ok: false, code: "SENDER_ROUTING_AMBIGUOUS", reason: "RECIPIENTS_ROUTE_DIFFERENTLY" }, decision: { reason: "RECIPIENTS_ROUTE_DIFFERENTLY", ruleId: null, ruleVersion: null, ...shown } };
    }
    if (evaluation.kind === "MATCH") {
      const rule = evaluation.rule;
      const decision: RoutingDecision = { reason: "RULE_MATCHED", ruleId: rule.id, ruleVersion: rule.version, ...shown };
      const sender = snapshot.senders.find(row => row.id === rule.senderId);
      if (!sender) return { resolution: { ok: false, code: "SENDER_INACTIVE", reason: "RULE_SENDER_MISSING", senderId: rule.senderId }, decision };
      if (sender.kind !== "SHARED") return { resolution: { ok: false, code: "SENDER_NOT_PERMITTED", reason: "RULE_SENDER_NOT_SHARED", senderId: sender.id }, decision };
      // A rule chose a sender this actor may not use: the author has to choose one (never a later rule or the default).
      const permitted = actorMayUseSender(sender, snapshot.permissions, input.actor, snapshot.settings);
      if (!permitted.ok) return { resolution: { ok: false, code: "SENDER_REQUIRED", reason: "RULE_SENDER_NOT_PERMITTED", senderId: sender.id }, decision };
      return { resolution: checkSender(sender, input, "RULE"), decision };
    }
    if (evaluation.kind === "NONE") defaultReason = "DEFAULT_NO_MATCH";
  }
  const decision: RoutingDecision = { reason: defaultReason, ruleId: null, ruleVersion: null, ...(options.trace && evaluation ? { evaluation } : {}) };
  return { resolution: resolveDefault(input), decision };
}

function resolveDefault(input: ResolveSenderInput): SenderResolution {
  const { snapshot } = input;
  const fallback = snapshot.defaults.find(row => row.category === input.category);
  if (!fallback) return { ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" };
  const sender = snapshot.senders.find(row => row.id === fallback.senderId);
  if (!sender) return { ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" };
  if (sender.kind !== "SHARED") return { ok: false, code: "SENDER_REQUIRED", reason: "NO_DEFAULT" };
  const permitted = actorMayUseSender(sender, snapshot.permissions, input.actor, snapshot.settings);
  if (!permitted.ok) return { ok: false, code: "SENDER_REQUIRED", reason: "DEFAULT_NOT_PERMITTED", senderId: sender.id };
  return checkSender(sender, input, "DEFAULT");
}

/** Every sender this actor may use now for a category (or any category), for "users see only the senders they may use". */
export function usableSenders(snapshot: SenderSnapshot, actor: SenderActor, category?: SenderCategory | null): Array<ResolvedSender & { categories: SenderCategory[] }> {
  const out: Array<ResolvedSender & { categories: SenderCategory[] }> = [];
  for (const sender of snapshot.senders) {
    const candidates = category ? [category] : sender.categories.filter(isSenderCategory);
    let first: ResolvedSender | null = null;
    const allowed: SenderCategory[] = [];
    for (const cat of candidates) {
      const resolved = resolveSenderForSend({ channel: "EMAIL", category: cat, requestedSenderId: sender.id, actor, snapshot });
      if (!resolved.ok) continue;
      first ??= resolved.sender;
      allowed.push(cat);
    }
    if (first) out.push({ ...first, categories: allowed });
  }
  return out;
}
