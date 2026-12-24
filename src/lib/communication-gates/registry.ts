// Communications P2 WP-A (P2_PLAN §7.3; spec §4 and D23): the Communications feature keys and
// actions, and the pure tenant half of the spec §4 eligibility chain. Browser-safe: no server or
// database imports, so the Super Admin and tenant screens use the same rules as the server.
//
// Where the state lives (the existing registries are canonical, spec §4):
// - Five keys are rows of the existing module catalog ("PlatformModule", migration 0179) and are
//   switched per workspace through the existing "TenantModuleEntitlement" (enable, disable,
//   suspend, trial; audited in TenantModuleAuditLog and PlatformAuditLog).
// - COMMUNICATIONS_EMAIL_DOMAINS already lives in "CommunicationDomainSettings" (domain slice,
//   migration 0173) together with the domain limit, and stays there.
// Unlike the rest of the catalog (audit F13: a module with no row is ENABLED), a Communications key
// with no row is OFF (module-availability.ts moduleStatusWhenNoRow), and a TRIAL counts only until
// its "trialEndsAt", checked inline (not only by the periodic trial job).
//
// These keys gate the NEW Communications service path (SES). They do not gate today's legacy
// tenant email/SMS/WhatsApp (the B10 worker); switching them on or off changes nothing there.
// The platform emergency stop is different: it holds ALL tenant communications (comm-gates.ts).
// Platform authentication and system mail never depend on any of this (D23).

import { maxState, normalizeSendingState, stateRefusal, type SendingState } from "@/lib/communication-reputation/rules";

export const COMMUNICATIONS_CATEGORY = "COMMUNICATIONS";

export const COMMUNICATION_FEATURE_KEYS = [
  "COMMUNICATIONS_EMAIL",
  "COMMUNICATIONS_EMAIL_BULK",
  "COMMUNICATIONS_EMAIL_WORKFLOW",
  "COMMUNICATIONS_EMAIL_API",
  "COMMUNICATIONS_EMAIL_CAMPAIGNS",
  "COMMUNICATIONS_EMAIL_DOMAINS",
  "COMMUNICATIONS_WHATSAPP",
] as const;
export type CommunicationFeatureKey = (typeof COMMUNICATION_FEATURE_KEYS)[number];

export type CommunicationFeature = {
  key: CommunicationFeatureKey;
  name: string;
  description: string;
  /** MODULE: "TenantModuleEntitlement" row; DOMAIN_SETTINGS: "CommunicationDomainSettings".enabled. */
  storage: "MODULE" | "DOMAIN_SETTINGS";
  /** Module keys that must be on before this one can be switched on (module-dependencies.ts). */
  requires: readonly string[];
  /** false: a hook for a later phase. It can't be switched on for any workspace (NOT_BUILT). */
  built: boolean;
  phase: "P2" | "P3" | "P4";
};

export const COMMUNICATION_FEATURES: readonly CommunicationFeature[] = [
  {
    key: "COMMUNICATIONS_EMAIL", storage: "MODULE", requires: [], built: true, phase: "P2",
    name: "Email through Unnatify",
    description: "Business email sent through the Unnatify Communications service (Amazon SES) from the workspace's verified domains. Needed by every other Communications email feature.",
  },
  {
    key: "COMMUNICATIONS_EMAIL_BULK", storage: "MODULE", requires: ["COMMUNICATIONS_EMAIL"], built: true, phase: "P2",
    name: "Bulk email",
    description: "Basic bulk email to a selected list of records, in bounded batches.",
  },
  {
    key: "COMMUNICATIONS_EMAIL_WORKFLOW", storage: "MODULE", requires: ["COMMUNICATIONS_EMAIL", "AUTOMATIONS"], built: true, phase: "P2",
    name: "Workflow email",
    description: "The automation \"send email\" step sends through the Communications service.",
  },
  {
    key: "COMMUNICATIONS_EMAIL_API", storage: "MODULE", requires: ["COMMUNICATIONS_EMAIL"], built: true, phase: "P2",
    name: "Email by API",
    description: "API-key callers can send email through the Communications service (also needs API access).",
  },
  {
    // P3 WP-3A: the campaign foundation exists (drafts, versions, the state machine, approvals), so the
    // key can be switched on; still off by default. Execution (sending) is WP-3F and refused until then.
    key: "COMMUNICATIONS_EMAIL_CAMPAIGNS", storage: "MODULE", requires: ["COMMUNICATIONS_EMAIL_BULK", "MARKETING"], built: true, phase: "P3",
    name: "Email campaigns",
    description: "Email campaigns on the Communications engine: drafts, frozen versions, review and scheduling. Sending campaigns is not available yet. Switching this on also stops new legacy email campaign launches for the workspace.",
  },
  {
    key: "COMMUNICATIONS_EMAIL_DOMAINS", storage: "DOMAIN_SETTINGS", requires: [], built: true, phase: "P2",
    name: "Email domains",
    description: "Workspace admins add and verify sending domains. Switched on, with its domain limit, on the Email domains page.",
  },
  {
    // WhatsApp (docs/crm/WHATSAPP_DESIGN.md): independent of email, on the workspace's own WhatsApp account.
    key: "COMMUNICATIONS_WHATSAPP", storage: "MODULE", requires: [], built: true, phase: "P4",
    name: "WhatsApp",
    description: "Two-way WhatsApp chat with leads through the workspace's own WhatsApp Business account.",
  },
];

export const COMMUNICATION_MODULE_KEYS = COMMUNICATION_FEATURES.filter(feature => feature.storage === "MODULE").map(feature => feature.key);
/** Keys in the module catalog that are hooks for a later phase (module-availability.ts NOT_BUILT). */
export const COMMUNICATION_NOT_BUILT_MODULE_KEYS = [] as const;

const FEATURE_BY_KEY = new Map<string, CommunicationFeature>(COMMUNICATION_FEATURES.map(feature => [feature.key, feature]));

export function communicationFeature(key: string): CommunicationFeature | null {
  return FEATURE_BY_KEY.get(key) ?? null;
}

export function isCommunicationModuleKey(key: string): boolean {
  return FEATURE_BY_KEY.get(key)?.storage === "MODULE";
}

// ---------------------------------------------------------------------------------------------
// Entry points: which features one send needs (P2_PLAN §7.6: individual, basic bulk, workflow and
// API callers on one policy path; campaigns are the P3 hook).
// ---------------------------------------------------------------------------------------------
export const COMMUNICATION_ENTRY_POINTS = {
  INDIVIDUAL: ["COMMUNICATIONS_EMAIL"],
  BULK: ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK"],
  WORKFLOW: ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_WORKFLOW"],
  API: ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_API"],
  CAMPAIGN: ["COMMUNICATIONS_EMAIL", "COMMUNICATIONS_EMAIL_BULK", "COMMUNICATIONS_EMAIL_CAMPAIGNS"],
} as const satisfies Record<string, readonly CommunicationFeatureKey[]>;
export type CommunicationEntryPoint = keyof typeof COMMUNICATION_ENTRY_POINTS;

// ---------------------------------------------------------------------------------------------
// Actions (spec §4 list), mapped onto the existing permission names: role module levels
// (lib/module-access.ts PERMISSION_MODULES: none/read/write/full), the workspace admin rule
// (lib/tenant-admin.ts: "Admin & Settings" = full), API keys with the existing API access feature,
// and platform admins. There is no separate per-action table: the CRM has none.
// ---------------------------------------------------------------------------------------------
export type CommunicationPermissionRule =
  /** The level on the target record's own module ("leads" or "opportunities"); record scope is WP-J. */
  | { kind: "RECORD_MODULE"; need: "read" | "write" | "full" }
  /** A PERMISSION_MODULES key and level. */
  | { kind: "MODULE"; module: string; need: "read" | "write" | "full" }
  | { kind: "TENANT_ADMIN" }
  /** An API key of the workspace, with the existing tenant feature apiAccessEnabled on. */
  | { kind: "API_KEY" }
  | { kind: "PLATFORM_ADMIN" }
  /** A role switch (Role.permissions[right] === true, or on a permission template); P3-Q3 campaign rights. */
  | { kind: "ROLE_RIGHT"; right: CommunicationRoleRight };

/** Role switches used by ROLE_RIGHT rules (src/lib/communication-campaigns/state-machine.ts CAMPAIGN_RIGHTS). */
export type CommunicationRoleRight = "emailCampaignsManage" | "emailCampaignsApprove";

export type CommunicationActionDefinition = {
  /** Features that must all be on (none: the action is not tied to a Communications feature). */
  features: readonly CommunicationFeatureKey[];
  permission: CommunicationPermissionRule;
  /** false: listed by the spec, built in a later phase; refused with ACTION_UNAVAILABLE. */
  built: boolean;
  description: string;
};

export const COMMUNICATION_ACTIONS = {
  "communication.send": {
    features: COMMUNICATION_ENTRY_POINTS.INDIVIDUAL, permission: { kind: "RECORD_MODULE", need: "write" }, built: true,
    description: "Send one email from a lead or opportunity the user can edit.",
  },
  // Fail closed until owner decision Q7 / WP-J: only workspace admins send in bulk.
  "communication.bulk_send": {
    features: COMMUNICATION_ENTRY_POINTS.BULK, permission: { kind: "TENANT_ADMIN" }, built: true,
    description: "Send one email to a selected list of records.",
  },
  // The workflow's author is checked when the workflow is saved (automations write); the run itself
  // is a system actor, so only the features are checked at send time.
  "communication.workflow_send": {
    features: COMMUNICATION_ENTRY_POINTS.WORKFLOW, permission: { kind: "MODULE", module: "automations", need: "write" }, built: true,
    description: "Add a send-email step that sends through the Communications service.",
  },
  "communication.api_send": {
    features: COMMUNICATION_ENTRY_POINTS.API, permission: { kind: "API_KEY" }, built: true,
    description: "Send email with a workspace API key.",
  },
  // P3 WP-3A, owner decision P3-Q3: "Email campaigns: Manage" / "Email campaigns: Approve" role rights
  // (workspace admins hold both). Nobody approves their own campaign (checked by the campaign service).
  "communication.campaign.manage": {
    features: COMMUNICATION_ENTRY_POINTS.CAMPAIGN, permission: { kind: "ROLE_RIGHT", right: "emailCampaignsManage" }, built: true,
    description: "Create, edit, submit, schedule, pause and cancel email campaigns.",
  },
  "communication.campaign.approve": {
    features: COMMUNICATION_ENTRY_POINTS.CAMPAIGN, permission: { kind: "ROLE_RIGHT", right: "emailCampaignsApprove" }, built: true,
    description: "Approve or reject an email campaign someone else submitted.",
  },
  // P3 WP-3B (template catalogue), added with WP-3A at the coordinator's request. Mapped onto the existing
  // workspace-admin rule, like the catalogue routes today (Tenant Admin only); custom-HTML mode is
  // admin-only by default (P3_PLAN §6.7). A role right can replace TENANT_ADMIN later if the owner wants one.
  "communication.template.manage": {
    features: ["COMMUNICATIONS_EMAIL"], permission: { kind: "TENANT_ADMIN" }, built: true,
    description: "Create, edit, clone, file and archive email templates and their versions.",
  },
  "communication.template.html": {
    features: ["COMMUNICATIONS_EMAIL"], permission: { kind: "TENANT_ADMIN" }, built: true,
    description: "Use the custom-HTML editing mode for email templates (sanitized on the server).",
  },
  "communication.template.publish": {
    features: ["COMMUNICATIONS_EMAIL"], permission: { kind: "TENANT_ADMIN" }, built: true,
    description: "Approve a template version for sending through the Communications service.",
  },
  "communication.sender.manage": {
    features: ["COMMUNICATIONS_EMAIL"], permission: { kind: "TENANT_ADMIN" }, built: true,
    description: "Manage Communications senders and Reply-To addresses.",
  },
  "communication.domain.manage": {
    features: ["COMMUNICATIONS_EMAIL_DOMAINS"], permission: { kind: "TENANT_ADMIN" }, built: true,
    description: "Add, check and remove sending domains (owner decision Q4).",
  },
  // Consent is legally necessary data (spec §4): kept and manageable whatever the features say.
  "communication.consent.manage": {
    features: [], permission: { kind: "TENANT_ADMIN" }, built: true,
    description: "Manage consent categories, preferences and suppressions.",
  },
  "communication.report.export": {
    features: ["COMMUNICATIONS_EMAIL"], permission: { kind: "MODULE", module: "reports", need: "read" }, built: true,
    description: "Export Communications reports.",
  },
  "communication.connector.manage": {
    features: ["COMMUNICATIONS_WHATSAPP"], permission: { kind: "TENANT_ADMIN" }, built: true,
    description: "Manage WhatsApp connections, numbers and templates.",
  },
  "communication.inbox.reply": {
    features: [], permission: { kind: "RECORD_MODULE", need: "write" }, built: false,
    description: "Reply from the shared inbox (P5).",
  },
  "communication.billing.adjust": {
    features: [], permission: { kind: "PLATFORM_ADMIN" }, built: true,
    description: "Adjust or settle a workspace's communication credits (Super Admin).",
  },
  "platform.communication.pause": {
    features: [], permission: { kind: "PLATFORM_ADMIN" }, built: true,
    description: "Start or lift the platform emergency stop for tenant communications (Super Admin).",
  },
} as const satisfies Record<string, CommunicationActionDefinition>;
export type CommunicationAction = keyof typeof COMMUNICATION_ACTIONS;

export function isCommunicationAction(value: unknown): value is CommunicationAction {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(COMMUNICATION_ACTIONS, value);
}

// ---------------------------------------------------------------------------------------------
// Feature state
// ---------------------------------------------------------------------------------------------
export type EntitlementRow = { status?: string | null; trialEndsAt?: string | Date | null } | null | undefined;
export type CommunicationFeatureState = "ON" | "TRIAL" | "OFF" | "SUSPENDED" | "TRIAL_EXPIRED" | "UNAVAILABLE";

function time(value: string | Date | null | undefined): number {
  if (!value) return Number.NaN;
  return (value instanceof Date ? value : new Date(value)).getTime();
}

/**
 * The state of one Communications feature for a workspace from its stored row. No row = OFF (the
 * F13 rule does not apply to these keys). A TRIAL whose end has passed (or has no end) is
 * TRIAL_EXPIRED at once, before the trial job suspends it.
 */
export function communicationFeatureState(key: string, row: EntitlementRow, now: Date = new Date()): CommunicationFeatureState {
  const feature = communicationFeature(key);
  if (!feature || !feature.built) return "UNAVAILABLE";
  const status = row?.status ?? null;
  if (status === "ENABLED") return "ON";
  if (status === "TRIAL") {
    const end = time(row?.trialEndsAt);
    return Number.isFinite(end) && end > now.getTime() ? "TRIAL" : "TRIAL_EXPIRED";
  }
  if (status === "SUSPENDED") return "SUSPENDED";
  return "OFF";
}

export function isCommunicationFeatureOn(state: CommunicationFeatureState) {
  return state === "ON" || state === "TRIAL";
}

// ---------------------------------------------------------------------------------------------
// The tenant half of the spec §4 chain, as far as WP-A owns it:
//   platform safety (emergency stop) -> tenant active -> feature entitlement (missing = off,
//   inline trial expiry, unbuilt = unavailable).
// The rest of the chain (tenant config, provider, user/action permission, record/field scope,
// consent/approval/quotas) stays with the existing eligibility code and later WPs.
// ---------------------------------------------------------------------------------------------
export type CommunicationGateSnapshot = {
  /** The platform emergency stop ("CommunicationEmergencyStop".active). */
  emergencyStop: boolean;
  /** "Tenant".status, or null when the workspace doesn't exist. */
  tenantStatus: string | null;
  /** Stored rows for the Communications module keys (absent key = no row). */
  entitlements: Partial<Record<string, EntitlementRow>>;
  /** "CommunicationDomainSettings".enabled (missing row = false). */
  domainsEnabled: boolean;
  /**
   * P3 WP-3K: the ENFORCED reputation state ("CommunicationSendingState"): the workspace row and every
   * non-NORMAL sending-domain row. Absent (older callers, tests) = nothing restricted.
   */
  reputation?: { tenantState: SendingState; domainStates: Partial<Record<string, SendingState>> };
};

export type CommunicationGateCode =
  | "COMMUNICATIONS_PAUSED"
  | "TENANT_INACTIVE"
  | "FEATURE_DISABLED"
  | "TRIAL_EXPIRED"
  | "FEATURE_UNAVAILABLE"
  // P3 WP-3K (reputation, enforced state): HOLD, lifted only by a Super Admin restore.
  | "REPUTATION_PAUSED"
  | "REPUTATION_RESTRICTED"
  | "DOMAIN_REPUTATION_PAUSED"
  | "DOMAIN_REPUTATION_RESTRICTED";

/**
 * `contractCode` is the stable communications contract code to write on a message (packages/
 * communication-contracts errors.ts has no separate "paused" code); `action` follows comm-rows.ts
 * Ineligible: HOLD leaves the message queued (it continues once the cause is gone), CANCELLED
 * closes it.
 */
export type CommunicationGateDecision =
  | { ok: true }
  | { ok: false; code: CommunicationGateCode; feature?: CommunicationFeatureKey; contractCode: "FEATURE_DISABLED" | "FORBIDDEN"; action: "HOLD" | "CANCELLED" };

export function featureStateFromSnapshot(snapshot: CommunicationGateSnapshot, key: CommunicationFeatureKey, now: Date): CommunicationFeatureState {
  const feature = communicationFeature(key);
  if (feature?.storage === "DOMAIN_SETTINGS") return snapshot.domainsEnabled ? "ON" : "OFF";
  return communicationFeatureState(key, snapshot.entitlements[key], now);
}

/** Pure. The service claim path calls this through comm-gates.ts checkTenantCommunicationGate. */
export function decideTenantCommunicationGate(
  snapshot: CommunicationGateSnapshot,
  request: {
    features: readonly CommunicationFeatureKey[];
    now?: Date;
    /** P3 WP-3K: the message category. Unknown = treated as MARKETING while RESTRICTED (fail closed). */
    category?: string | null;
    /** P3 WP-3K: the sending domain ("CommunicationDomain".id). Unknown = the strictest domain state applies. */
    domainId?: string | null;
  },
): CommunicationGateDecision {
  const now = request.now ?? new Date();
  // 1. Platform safety: held, never cancelled; it continues when the stop is lifted.
  if (snapshot.emergencyStop) return { ok: false, code: "COMMUNICATIONS_PAUSED", contractCode: "FEATURE_DISABLED", action: "HOLD" };
  // 2. Tenant active (suspended workspaces are held, like the B10 worker and comm-rows.ts).
  if (snapshot.tenantStatus !== "ACTIVE") return { ok: false, code: "TENANT_INACTIVE", contractCode: "FORBIDDEN", action: "HOLD" };
  // 3. Every required feature (fail closed).
  for (const key of request.features) {
    const state = featureStateFromSnapshot(snapshot, key, now);
    if (isCommunicationFeatureOn(state)) continue;
    const code: CommunicationGateCode = state === "TRIAL_EXPIRED" ? "TRIAL_EXPIRED" : state === "UNAVAILABLE" ? "FEATURE_UNAVAILABLE" : "FEATURE_DISABLED";
    return { ok: false, code, feature: key, contractCode: "FEATURE_DISABLED", action: "CANCELLED" };
  }
  // 4. P3 WP-3K reputation (enforced state only; observe-only never reaches here). Held, never
  //    cancelled: the message continues after a Super Admin restore, or expires.
  const reputation = reputationRefusal(snapshot, request.category, request.domainId);
  if (reputation) return { ok: false, code: reputation, contractCode: "FEATURE_DISABLED", action: "HOLD" };
  return { ok: true };
}

/** P3 WP-3K: the workspace state first, then the sending domain's (or the strictest domain's when unknown). */
export function reputationRefusal(snapshot: CommunicationGateSnapshot, category?: string | null, domainId?: string | null): CommunicationGateCode | null {
  if (!snapshot.reputation) return null;
  const tenant = stateRefusal(normalizeSendingState(snapshot.reputation.tenantState), category);
  if (tenant) return tenant === "PAUSED" ? "REPUTATION_PAUSED" : "REPUTATION_RESTRICTED";
  const domains = snapshot.reputation.domainStates ?? {};
  const domainState = domainId
    ? (Object.prototype.hasOwnProperty.call(domains, domainId) ? normalizeSendingState(domains[domainId]) : "NORMAL")
    : maxState(...Object.values(domains).map(normalizeSendingState));
  const domain = stateRefusal(domainState, category);
  if (domain) return domain === "PAUSED" ? "DOMAIN_REPUTATION_PAUSED" : "DOMAIN_REPUTATION_RESTRICTED";
  return null;
}

// ---------------------------------------------------------------------------------------------
// Action permission (API half). Pure; the caller supplies the user's resolved facts.
// ---------------------------------------------------------------------------------------------
export type CommunicationActor = {
  kind: "USER" | "API_KEY" | "PLATFORM_ADMIN";
  isTenantAdmin?: boolean;
  isPartner?: boolean;
  /** Effective role module levels (lib/module-access.ts effectiveModuleLevels). */
  moduleLevels?: Record<string, "none" | "read" | "write" | "full">;
  /** API keys: the workspace's apiAccessEnabled feature. */
  apiAccessEnabled?: boolean;
  /** ROLE_RIGHT switches granted by the role or its templates (missing = not granted). */
  rights?: Partial<Record<CommunicationRoleRight, boolean>>;
};

const LEVEL_RANK = { none: 0, read: 1, write: 2, full: 3 } as const;

function levelAllows(level: "none" | "read" | "write" | "full" | undefined, need: "read" | "write" | "full") {
  // A module a role doesn't mention is allowed (lib/module-access.ts canUseModule).
  if (!level) return true;
  return LEVEL_RANK[level] >= LEVEL_RANK[need];
}

/**
 * Whether the actor's permission allows the action (not the features). Workspace admins pass every
 * tenant rule, like lib/module-access.ts. Partners never pass. A platform admin acting in a
 * workspace (support) does not send as the workspace: only PLATFORM_ADMIN rules accept them.
 */
export function communicationActionPermitted(action: CommunicationAction, actor: CommunicationActor, recordModule?: "leads" | "opportunities"): boolean {
  const rule: CommunicationPermissionRule = COMMUNICATION_ACTIONS[action].permission;
  if (rule.kind === "PLATFORM_ADMIN") return actor.kind === "PLATFORM_ADMIN";
  if (actor.kind === "PLATFORM_ADMIN" || actor.isPartner) return false;
  if (rule.kind === "API_KEY") return actor.kind === "API_KEY" && actor.apiAccessEnabled === true;
  if (actor.kind !== "USER") return false;
  if (actor.isTenantAdmin) return true;
  if (rule.kind === "TENANT_ADMIN") return false;
  if (rule.kind === "ROLE_RIGHT") return actor.rights?.[rule.right] === true;
  if (rule.kind === "MODULE") return levelAllows(actor.moduleLevels?.[rule.module], rule.need);
  // RECORD_MODULE: without a record, both record modules must allow it.
  const modules = recordModule ? [recordModule] : ["leads", "opportunities"];
  return modules.every(module => levelAllows(actor.moduleLevels?.[module], rule.need));
}
