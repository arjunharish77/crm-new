import type { PoolClient } from "pg";
import { z } from "zod";
import { query, queryAsSystem, type Queryable } from "@/lib/db/query";
import { effectiveModuleLevels } from "@/lib/module-access";
import { campaignRoleRightsFor } from "@/lib/communication-campaigns/state-machine";
import {
  COMMUNICATION_ACTIONS,
  COMMUNICATION_ENTRY_POINTS,
  COMMUNICATION_FEATURES,
  COMMUNICATION_MODULE_KEYS,
  communicationActionPermitted,
  decideTenantCommunicationGate,
  featureStateFromSnapshot,
  isCommunicationModuleKey,
  type CommunicationAction,
  type CommunicationActor,
  type CommunicationEntryPoint,
  type CommunicationFeatureKey,
  type CommunicationGateCode,
  type CommunicationGateDecision,
  type CommunicationGateSnapshot,
  type EntitlementRow,
} from "@/lib/communication-gates/registry";
import { normalizeSendingState } from "@/lib/communication-reputation/rules";
import { ModuleDependencyError, setTenantModuleStatus, type ModuleStatus } from "@/lib/server/module-entitlements";
import { withPlatformAdminTransaction, writePlatformAuditRow } from "@/lib/server/platform-audit";

// Communications P2 WP-A (P2_PLAN §7.3; spec §4, D09, D23): the server side of the Communications
// gates. Pure rules live in src/lib/communication-gates/registry.ts.
//
// - Feature keys: five rows of the existing module catalog (migration 0179), switched per workspace
//   through setTenantModuleStatus (dependency rules, trial dates, TenantModuleAuditLog and the
//   PlatformAuditLog row TENANT_MODULE_CHANGED, all in one transaction). Missing row = OFF; a TRIAL
//   ends inline at trialEndsAt. The domain key stays in "CommunicationDomainSettings" (0173).
// - Platform emergency stop: "CommunicationEmergencyStop" (0179). Set here by a Super Admin, with a
//   typed confirmation, a reason and an optimistic version check, audited in PlatformAuditLog in the
//   same transaction. While active it holds ALL tenant communications:
//     * enqueue (API, workflows, campaigns, cases, reports): communications.ts records the message as
//       SUPPRESSED with reason COMMUNICATIONS_PAUSED instead of QUEUED (nothing is sent later);
//     * legacy B10 worker: claims nothing, and releases a claimed row back to QUEUED if the stop
//       starts between claim and send (communications.ts processCommunicationOutbox);
//     * service claim path (later, P1 WP-5 tenant scope): checkTenantCommunicationGate below HOLDs
//       the row. The exact hook is in docs/communications-p2/reports/WP-A-REPORT.md §4.
//   Platform authentication and system mail ("PlatformMessageIntent", system-email.ts) never read it.
// - These keys gate only the NEW Communications service path. Legacy tenant email/SMS/WhatsApp keep
//   working whatever the keys say (they are off for every workspace today).

// ---------------------------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------------------------
export const COMM_GATE_ERROR_STATUS = {
  TENANT_CONTEXT_REQUIRED: 400,
  INVALID_INPUT: 400,
  CONFIRMATION_MISMATCH: 400,
  FORBIDDEN: 403,
  TENANT_NOT_FOUND: 404,
  STOP_UNCHANGED: 409,
  SETTINGS_CHANGED: 409,
  FEATURE_UNAVAILABLE: 409,
  MODULE_DEPENDENCY: 409,
  // Action refusals (API half).
  COMMUNICATIONS_PAUSED: 503,
  TENANT_INACTIVE: 403,
  FEATURE_DISABLED: 403,
  TRIAL_EXPIRED: 403,
  ACTION_UNAVAILABLE: 409,
  // P3 WP-3K reputation (enforced state; only a Super Admin restores).
  REPUTATION_PAUSED: 409,
  REPUTATION_RESTRICTED: 409,
  DOMAIN_REPUTATION_PAUSED: 409,
  DOMAIN_REPUTATION_RESTRICTED: 409,
} as const;
export type CommGateErrorCode = keyof typeof COMM_GATE_ERROR_STATUS;

export class CommGateError extends Error {
  readonly status: number;
  constructor(readonly code: CommGateErrorCode, readonly explanation?: string) {
    super(code);
    this.name = "CommGateError";
    this.status = COMM_GATE_ERROR_STATUS[code];
  }
}

// ---------------------------------------------------------------------------------------------
// Snapshot and the claim-path gate
// ---------------------------------------------------------------------------------------------
type SnapshotRow = {
  stopActive: boolean | null; tenantStatus: string | null; entitlements: Record<string, EntitlementRow> | null; domainsEnabled: boolean | null;
  reputationState?: string | null; domainStates?: Record<string, string> | null;
};

const SNAPSHOT_SQL = `select
  (select s.active from "CommunicationEmergencyStop" s where s.id = 'singleton') as "stopActive",
  (select t.status from "Tenant" t where t.id = $1) as "tenantStatus",
  (select jsonb_object_agg(e."moduleKey", jsonb_build_object('status', e.status, 'trialEndsAt', e."trialEndsAt"))
     from "TenantModuleEntitlement" e where e."tenantId" = $1 and e."moduleKey" = any($2::text[])) as entitlements,
  (select d.enabled from "CommunicationDomainSettings" d where d."tenantId" = $1) as "domainsEnabled"`;

// P3 WP-3K: the same snapshot plus the ENFORCED reputation state (migration 0191). Used once the table
// exists; before 0191 no reputation state can exist, so the plain snapshot is the same answer.
const SNAPSHOT_WITH_REPUTATION_SQL = `${SNAPSHOT_SQL},
  (select r.state from "CommunicationSendingState" r where r."tenantId" = $1 and r.scope = 'TENANT' and r."scopeKey" = 'TENANT') as "reputationState",
  (select jsonb_object_agg(r."scopeKey", r.state) from "CommunicationSendingState" r
     where r."tenantId" = $1 and r.scope = 'DOMAIN' and r.state <> 'NORMAL') as "domainStates"`;

// Positive result cached for the process (a table never disappears); a database before 0191 is asked
// again on each read (one catalog lookup, no privilege needed).
let reputationTablePresent = false;
async function snapshotSqlFor(run: (text: string) => Promise<Array<{ present: boolean }>>) {
  if (!reputationTablePresent) reputationTablePresent = (await run(`select to_regclass('public."CommunicationSendingState"') is not null as present`))[0]?.present === true;
  return reputationTablePresent ? SNAPSHOT_WITH_REPUTATION_SQL : SNAPSHOT_SQL;
}

/**
 * Everything the gate needs in ONE statement on the caller's connection: the claim path's worker
 * transaction (owner or restricted, app.tenant_id = the row's tenant), or a request transaction.
 * Readable under the restricted role: the stop has a SELECT-only policy open to all, the other
 * three tables are tenant-scoped to app.tenant_id.
 */
export async function loadTenantCommunicationGateSnapshot(client: Queryable, tenantId: string): Promise<CommunicationGateSnapshot> {
  if (!tenantId) throw new CommGateError("TENANT_CONTEXT_REQUIRED");
  const sql = await snapshotSqlFor(async text => (await client.query<{ present: boolean }>(text)).rows);
  return snapshotFromRow((await client.query<SnapshotRow>(sql, [tenantId, COMMUNICATION_MODULE_KEYS])).rows[0]);
}

function snapshotFromRow(row: SnapshotRow | undefined): CommunicationGateSnapshot {
  return {
    emergencyStop: row?.stopActive === true,
    tenantStatus: row?.tenantStatus ?? null,
    entitlements: row?.entitlements ?? {},
    domainsEnabled: row?.domainsEnabled === true,
    // P3 WP-3K: missing row = NORMAL; an unknown stored value fails closed (normalizeSendingState).
    reputation: row && !("reputationState" in row) ? undefined : {
      tenantState: normalizeSendingState(row?.reputationState ?? null),
      domainStates: Object.fromEntries(Object.entries(row?.domainStates ?? {}).map(([key, value]) => [key, normalizeSendingState(value)])),
    },
  };
}

/**
 * THE function the service claim path calls (P1 WP-5 tenant scope; see the WP-A report §4 for the
 * exact place): in comm-rows.ts tenantEligibility, under the row lock, before any other check.
 * A refusal has the comm-rows.ts Ineligible shape: { ok: false, code: <contract code>, action }.
 * HOLD for the emergency stop and an inactive workspace (the row stays queued and continues later);
 * CANCELLED when a needed feature is off, its trial ended, or it is not built.
 */
export async function checkTenantCommunicationGate(
  client: Queryable,
  tenantId: string,
  entryPoint: CommunicationEntryPoint,
  now: Date = new Date(),
  // P3 WP-3K: pass the row's category and "sendingDomainId" (see docs/communications-p3/reports/
  // WP-3K-REPORT.md). Without them a RESTRICTED workspace holds every row and the strictest domain
  // state applies (fail closed).
  message: { category?: string | null; domainId?: string | null } = {},
): Promise<CommunicationGateDecision> {
  const snapshot = await loadTenantCommunicationGateSnapshot(client, tenantId);
  return decideTenantCommunicationGate(snapshot, { features: COMMUNICATION_ENTRY_POINTS[entryPoint], now, category: message.category, domainId: message.domainId });
}

// ---------------------------------------------------------------------------------------------
// API half: one call for a future Communications route (WP-G/WP-J): feature + permission + stop.
// ---------------------------------------------------------------------------------------------
type RequestUser = {
  id: string;
  tenantId?: string | null;
  isTenantAdmin?: boolean | null;
  isPlatformAdmin?: boolean | null;
  isPartner?: boolean | null;
  role?: { permissions?: unknown } | string | null;
  permissionTemplates?: Array<{ permissions?: unknown }> | null;
};

/** Actions that send. The emergency stop refuses these; setup actions stay possible during a stop. */
const SENDING_ACTIONS = new Set<CommunicationAction>(["communication.send", "communication.bulk_send", "communication.workflow_send", "communication.api_send"]);

function actorFor(user: RequestUser): CommunicationActor {
  return {
    kind: "USER",
    isTenantAdmin: user.isTenantAdmin === true,
    isPartner: user.isPartner === true,
    moduleLevels: effectiveModuleLevels(user as Parameters<typeof effectiveModuleLevels>[0]),
    // P3 WP-3A: the role switches ROLE_RIGHT actions read ("Email campaigns: Manage" / "Approve"), from
    // the role and its permission templates; missing = not granted.
    rights: campaignRoleRightsFor(user as Parameters<typeof campaignRoleRightsFor>[0]),
  };
}

export type ActionCheck = { allowed: true } | { allowed: false; code: CommGateErrorCode; feature?: CommunicationFeatureKey };

/** Pure combination used by assertCommunicationAction and the tenant read. */
export function evaluateCommunicationAction(
  action: CommunicationAction,
  snapshot: CommunicationGateSnapshot,
  actor: CommunicationActor,
  options: { recordModule?: "leads" | "opportunities"; now?: Date; category?: string | null; domainId?: string | null } = {},
): ActionCheck {
  const definition = COMMUNICATION_ACTIONS[action];
  if (!definition.built) return { allowed: false, code: "ACTION_UNAVAILABLE" };
  if (!communicationActionPermitted(action, actor, options.recordModule)) return { allowed: false, code: "FORBIDDEN" };
  if (SENDING_ACTIONS.has(action) && snapshot.emergencyStop) return { allowed: false, code: "COMMUNICATIONS_PAUSED" };
  // P3 WP-3K: the reputation state refuses sending actions only (setup stays possible while paused).
  const sending = SENDING_ACTIONS.has(action);
  const decision = decideTenantCommunicationGate(
    { ...snapshot, emergencyStop: false, reputation: sending ? snapshot.reputation : undefined },
    { features: definition.features, now: options.now, category: options.category, domainId: options.domainId },
  );
  if (decision.ok) return { allowed: true };
  const code: CommGateErrorCode = decision.code === "FEATURE_UNAVAILABLE" ? "ACTION_UNAVAILABLE" : (decision.code as Exclude<CommunicationGateCode, "FEATURE_UNAVAILABLE">);
  return { allowed: false, code, ...(decision.feature ? { feature: decision.feature } : {}) };
}

/**
 * The API-side gate for one tenant action, on the caller's transaction or a scoped read. Throws
 * CommGateError with a stable code. Platform admins are not a workspace sender (D23 / support).
 */
export async function assertCommunicationAction(
  user: RequestUser,
  action: CommunicationAction,
  options: { client?: Queryable; recordModule?: "leads" | "opportunities"; now?: Date; category?: string | null; domainId?: string | null } = {},
): Promise<void> {
  if (!user?.tenantId) throw new CommGateError("TENANT_CONTEXT_REQUIRED");
  const snapshot = options.client
    ? await loadTenantCommunicationGateSnapshot(options.client, user.tenantId)
    : await loadSnapshotScoped(user.tenantId);
  const result = evaluateCommunicationAction(action, snapshot, actorFor(user), options);
  if (!result.allowed) throw new CommGateError(result.code);
}

async function loadSnapshotScoped(tenantId: string) {
  // query() runs on the restricted pool with the request's tenant context when RLS is enforced.
  const sql = await snapshotSqlFor(text => query<{ present: boolean }>(text));
  return snapshotFromRow((await query<SnapshotRow>(sql, [tenantId, COMMUNICATION_MODULE_KEYS]))[0]);
}

// ---------------------------------------------------------------------------------------------
// Tenant-side read (any internal user of the workspace): which features it has, whether sending is
// paused, and what this user may do. No internal reason, actor or Super Admin note is returned.
// ---------------------------------------------------------------------------------------------
export async function getCommunicationEntitlementsForTenant(user: RequestUser, now: Date = new Date()) {
  if (!user?.tenantId) throw new CommGateError("TENANT_CONTEXT_REQUIRED");
  if (user.isPartner) throw new CommGateError("FORBIDDEN");
  const snapshot = await loadSnapshotScoped(user.tenantId);
  const actor = actorFor(user);
  return {
    paused: snapshot.emergencyStop,
    features: COMMUNICATION_FEATURES.map(feature => {
      const row = feature.storage === "MODULE" ? snapshot.entitlements[feature.key] : null;
      return {
        key: feature.key,
        name: feature.name,
        description: feature.description,
        state: featureStateFromSnapshot(snapshot, feature.key, now),
        trialEndsAt: row?.status === "TRIAL" && row.trialEndsAt ? new Date(row.trialEndsAt).toISOString() : null,
      };
    }),
    actions: Object.fromEntries((Object.keys(COMMUNICATION_ACTIONS) as CommunicationAction[])
      .filter(action => COMMUNICATION_ACTIONS[action].permission.kind !== "PLATFORM_ADMIN" && COMMUNICATION_ACTIONS[action].permission.kind !== "API_KEY")
      .map(action => {
        const check = evaluateCommunicationAction(action, snapshot, actor, { now });
        return [action, check.allowed ? { allowed: true } : { allowed: false, code: check.code }];
      })),
  };
}

// ---------------------------------------------------------------------------------------------
// Super Admin
// ---------------------------------------------------------------------------------------------
export type EmergencyStopStatus = {
  active: boolean;
  reason: string | null;
  startedAt: string | null;
  startedByEmail: string | null;
  liftedAt: string | null;
  liftedByEmail: string | null;
  liftReason: string | null;
  version: number;
  updatedAt: string | null;
};

type StopRow = {
  active: boolean; reason: string | null; startedAt: Date | string | null; startedByEmail: string | null; liftedAt: Date | string | null;
  liftedByEmail: string | null; liftReason: string | null; version: number; updatedAt: Date | string | null;
};

const iso = (value: Date | string | null | undefined) => (value ? new Date(value).toISOString() : null);

const STOP_STATUS_SQL = `select s.active, s.reason, s."startedAt", su.email as "startedByEmail", s."liftedAt", lu.email as "liftedByEmail",
    s."liftReason", s.version, s."updatedAt"
  from "CommunicationEmergencyStop" s
  left join "User" su on su.id = s."startedBy"
  left join "User" lu on lu.id = s."liftedBy"
  where s.id = 'singleton'`;

function stopStatus(row: StopRow | undefined): EmergencyStopStatus {
  // The row always exists after 0179 (it can't be deleted); without it the stop reads as off.
  return {
    active: row?.active === true,
    reason: row?.reason ?? null,
    startedAt: iso(row?.startedAt),
    startedByEmail: row?.startedByEmail ?? null,
    liftedAt: iso(row?.liftedAt),
    liftedByEmail: row?.liftedByEmail ?? null,
    liftReason: row?.liftReason ?? null,
    version: Number(row?.version ?? 0),
    updatedAt: iso(row?.updatedAt),
  };
}

/** Platform read (owner path): platform admins usually have no workspace. */
export async function getEmergencyStopForPlatform(client?: Queryable): Promise<EmergencyStopStatus> {
  return stopStatus((await queryAsSystem<StopRow>(STOP_STATUS_SQL, [], client))[0]);
}

export const emergencyStopSchema = z.object({
  active: z.boolean(),
  reason: z.string().trim().min(5).max(1000),
  confirmation: z.string().max(20),
  expectedVersion: z.number().int().min(0),
}).strict();
export type EmergencyStopInput = z.infer<typeof emergencyStopSchema>;

/** What the Super Admin must type: STOP to start, RESUME to lift. */
export const STOP_CONFIRMATION = { start: "STOP", lift: "RESUME" } as const;

export type GateRequestContext = { requestId?: string | null; sourceIp?: string | null };

export function parseGateInput<T>(schema: z.ZodType<T>, value: unknown): T {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new CommGateError("INVALID_INPUT");
  return parsed.data;
}

/**
 * Starts or lifts the emergency stop. Saved platform membership is rechecked on the same owner
 * connection (withPlatformAdminTransaction); the row is locked, the version compared, and the
 * PlatformAuditLog row is written in the same transaction (a failed audit rolls the change back).
 */
export async function setCommunicationEmergencyStop(admin: { id: string; isPlatformAdmin?: boolean | null }, raw: unknown, context: GateRequestContext = {}): Promise<EmergencyStopStatus> {
  if (!admin?.isPlatformAdmin) throw new CommGateError("FORBIDDEN");
  const input = parseGateInput(emergencyStopSchema, raw);
  if (input.confirmation !== (input.active ? STOP_CONFIRMATION.start : STOP_CONFIRMATION.lift)) throw new CommGateError("CONFIRMATION_MISMATCH");
  return withPlatformAdminTransaction(admin, { tenantId: null }, async (tx: PoolClient) => {
    const current = (await tx.query<{ active: boolean; version: number }>(
      `select active, version from "CommunicationEmergencyStop" where id = 'singleton' for update`)).rows[0];
    if (!current) throw new Error("COMM_EMERGENCY_STOP_ROW_MISSING");
    if (Number(current.version) !== input.expectedVersion) throw new CommGateError("SETTINGS_CHANGED");
    if (current.active === input.active) throw new CommGateError("STOP_UNCHANGED");
    const updated = input.active
      ? await tx.query<{ version: number }>(
        `update "CommunicationEmergencyStop" set active = true, reason = $1, "startedBy" = $2, "startedAt" = now(),
           "liftedBy" = null, "liftedAt" = null, "liftReason" = null, version = version + 1, "updatedAt" = now()
         where id = 'singleton' returning version`, [input.reason, admin.id])
      : await tx.query<{ version: number }>(
        `update "CommunicationEmergencyStop" set active = false, "liftedBy" = $2, "liftedAt" = now(), "liftReason" = $1,
           version = version + 1, "updatedAt" = now()
         where id = 'singleton' returning version`, [input.reason, admin.id]);
    const version = Number(updated.rows[0].version);
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id },
      action: input.active ? "COMMUNICATION_EMERGENCY_STOP_STARTED" : "COMMUNICATION_EMERGENCY_STOP_LIFTED",
      target: { type: "COMMUNICATION_EMERGENCY_STOP", id: "singleton" },
      before: { active: current.active, version: Number(current.version) },
      after: { active: input.active, version },
      reason: input.reason,
      channel: "HTTP",
      requestId: context.requestId ?? null,
      sourceIp: context.sourceIp ?? null,
    }, { authorityClient: tx });
    return stopStatus((await tx.query<StopRow>(STOP_STATUS_SQL)).rows[0]);
  });
}

export type PlatformTenantGates = {
  tenantId: string;
  tenantName: string;
  tenantStatus: string | null;
  features: Record<string, { state: ReturnType<typeof featureStateFromSnapshot>; status: string | null; trialEndsAt: string | null; reason: string | null; updatedAt: string | null }>;
};

/** Every workspace's Communications features (owner path, cross-workspace, read only; max 500). */
export async function getCommunicationGatesForPlatform(now: Date = new Date()) {
  const rows = await queryAsSystem<{ tenantId: string; tenantName: string; tenantStatus: string | null; entitlements: Record<string, { status: string; trialEndsAt: string | null; reason: string | null; updatedAt: string | null }> | null; domainsEnabled: boolean }>(
    `select t.id as "tenantId", t.name as "tenantName", t.status as "tenantStatus",
            (select jsonb_object_agg(e."moduleKey", jsonb_build_object('status', e.status, 'trialEndsAt', e."trialEndsAt", 'reason', e.reason, 'updatedAt', e."updatedAt"))
               from "TenantModuleEntitlement" e where e."tenantId" = t.id and e."moduleKey" = any($1::text[])) as entitlements,
            coalesce(d.enabled, false) as "domainsEnabled"
       from "Tenant" t left join "CommunicationDomainSettings" d on d."tenantId" = t.id
      order by t.name asc, t.id asc limit 500`,
    [COMMUNICATION_MODULE_KEYS],
  );
  const tenants: PlatformTenantGates[] = rows.map(row => {
    const entitlements = row.entitlements ?? {};
    const snapshot: CommunicationGateSnapshot = { emergencyStop: false, tenantStatus: row.tenantStatus, entitlements, domainsEnabled: row.domainsEnabled === true };
    return {
      tenantId: row.tenantId,
      tenantName: row.tenantName,
      tenantStatus: row.tenantStatus,
      features: Object.fromEntries(COMMUNICATION_FEATURES.map(feature => {
        const stored = feature.storage === "MODULE" ? entitlements[feature.key] : undefined;
        return [feature.key, {
          state: featureStateFromSnapshot(snapshot, feature.key, now),
          status: stored?.status ?? null,
          trialEndsAt: iso(stored?.trialEndsAt),
          reason: stored?.reason ?? null,
          updatedAt: iso(stored?.updatedAt),
        }];
      })),
    };
  });
  return {
    emergencyStop: await getEmergencyStopForPlatform(),
    features: COMMUNICATION_FEATURES.map(({ key, name, description, storage, requires, built, phase }) => ({ key, name, description, storage, requires, built, phase })),
    tenants,
  };
}

export const featureChangeSchema = z.object({
  featureKey: z.string().max(80),
  status: z.enum(["ENABLED", "DISABLED", "SUSPENDED", "TRIAL"]),
  reason: z.string().trim().min(5).max(1000),
  trialEndsAt: z.string().max(40).nullable().optional(),
}).strict();

/**
 * Switches one Communications feature for one workspace through the existing module path
 * (setTenantModuleStatus: saved platform membership, per-workspace module lock, dependency rules,
 * trial date, pause/restore lifecycle, TenantModuleAuditLog and PlatformAuditLog
 * TENANT_MODULE_CHANGED with the reason, one transaction). A reason is always required here.
 * The domain key is changed on the Email domains page (with its limit), not here.
 */
export async function setCommunicationFeatureForPlatform(admin: { id: string; tenantId?: string | null; isPlatformAdmin?: boolean | null }, tenantId: string, raw: unknown) {
  if (!admin?.isPlatformAdmin) throw new CommGateError("FORBIDDEN");
  const input = parseGateInput(featureChangeSchema, raw);
  if (!tenantId || typeof tenantId !== "string" || tenantId.length > 200) throw new CommGateError("INVALID_INPUT");
  if (!isCommunicationModuleKey(input.featureKey)) throw new CommGateError("INVALID_INPUT");
  try {
    const result = await setTenantModuleStatus(
      { id: admin.id, tenantId: null, isPlatformAdmin: true }, tenantId, input.featureKey, input.status as ModuleStatus, input.reason,
      { trialEndsAt: input.status === "TRIAL" ? input.trialEndsAt ?? null : null },
    );
    return { tenantId, featureKey: result.moduleKey, status: result.status, trialEndsAt: result.trialEndsAt };
  } catch (error) {
    if (error instanceof ModuleDependencyError) throw new CommGateError("MODULE_DEPENDENCY", error.explanation);
    const message = error instanceof Error ? error.message : "";
    if (message === "MODULE_NOT_AVAILABLE") throw new CommGateError("FEATURE_UNAVAILABLE");
    if (message === "TRIAL_END_DATE_REQUIRED" || message === "INVALID_MODULE_STATUS" || message === "MODULE_NOT_FOUND") throw new CommGateError("INVALID_INPUT");
    if (message === "TENANT_NOT_FOUND") throw new CommGateError("TENANT_NOT_FOUND");
    throw error;
  }
}
