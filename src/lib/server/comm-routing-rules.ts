import { randomUUID } from "crypto";
import { withTransaction, type TransactionClient } from "@/lib/db/transaction";
import { writeAuditRow } from "@/lib/server/audit-write";
import { CommGateError } from "@/lib/server/comm-gates";
import {
  currentSenderGate,
  loadSenderSnapshot,
  resolveSenderWithRoutingNow,
  routingRuleFromRow,
  type SenderUser,
} from "@/lib/server/comm-senders";
import { SENDER_CATEGORIES, SENDER_REFUSAL_MESSAGES, type SenderCategory } from "@/lib/communication-senders/constants";
import { domainBlockReason } from "@/lib/communication-senders/resolve";
import { isTenantAdminPermissions } from "@/lib/tenant-admin";
import {
  ROUTING_AUDIT,
  ROUTING_CHANNEL_HOOKS,
  ROUTING_ENTRY_POINT_OPTIONS,
  ROUTING_LIMITS,
  ROUTING_REASON_LABELS,
  parseRoutingCategories,
  parseRoutingConditions,
  routingChannelEnabled,
  type RoutingConditions,
  type RoutingRule,
} from "@/lib/communication-senders/routing";

// Communications P3 WP-3J (P3_PLAN §6.14; spec §14 "Routing"): the Tenant Admin service for email
// routing rules. Ordered (priority), versioned (the database trigger bumps the version and writes the
// append-only version row in the same statement), audited ("AuditLog", same transaction), and tested
// against a sample record with the REAL resolver (resolveSenderWithRoutingNow), so a preview shows what
// a send would do now: the first matching rule, its sender's WP-G checks, the default, or the block.
//
// Gate: routing is sender configuration, so the WP-G gate applies (communication.sender.manage: the
// COMMUNICATIONS_EMAIL feature and a workspace admin). Every statement runs inside withTransaction with
// app.tenant_id = the session's workspace (row security; restricted runtime pool when
// ENFORCE_TENANT_RLS=true). Writes take one advisory lock per workspace and channel.
//
// Nothing here sends. WhatsApp and SMS are hooks only (routing.ts ROUTING_CHANNEL_HOOKS; refused here and
// by the database).

export const ROUTING_ERROR_STATUS = {
  TENANT_CONTEXT_REQUIRED: 400,
  INVALID_INPUT: 400,
  NAME_INVALID: 400,
  DESCRIPTION_INVALID: 400,
  CATEGORIES_INVALID: 400,
  CONDITIONS_INVALID: 400,
  CHANNEL_NOT_AVAILABLE: 409,
  SENDER_NOT_FOUND: 404,
  SENDER_NOT_SHARED: 409,
  SENDER_INACTIVE: 409,
  SENDER_CATEGORY_NOT_ALLOWED: 409,
  RULE_NOT_FOUND: 404,
  RULE_ARCHIVED: 409,
  RULE_CHANGED: 409,
  RULE_LIMIT_REACHED: 409,
  ORDER_INVALID: 400,
  RECORD_NOT_FOUND: 404,
  ACTOR_NOT_FOUND: 404,
} as const;
export type RoutingErrorCode = keyof typeof ROUTING_ERROR_STATUS;

export const ROUTING_ERROR_MESSAGES: Record<RoutingErrorCode, string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  INVALID_INPUT: "Some of the details aren't valid.",
  NAME_INVALID: "Enter a rule name of up to 100 characters.",
  DESCRIPTION_INVALID: "The description can be up to 500 characters.",
  CATEGORIES_INVALID: "Choose at least one kind of message.",
  CONDITIONS_INVALID: "One of the conditions isn't valid. Check the field, the operator and the value.",
  CHANNEL_NOT_AVAILABLE: "Only email routing rules are available.",
  SENDER_NOT_FOUND: "Choose one of this workspace's shared senders.",
  SENDER_NOT_SHARED: "A rule can only choose a shared sender.",
  SENDER_INACTIVE: "That sender is turned off or archived.",
  SENDER_CATEGORY_NOT_ALLOWED: "That sender isn't allowed for every kind of message this rule covers.",
  RULE_NOT_FOUND: "Routing rule not found.",
  RULE_ARCHIVED: "This rule is archived and can't be changed.",
  RULE_CHANGED: "Someone changed this rule a moment ago. Reload and try again.",
  RULE_LIMIT_REACHED: "This workspace has reached its routing rule limit.",
  ORDER_INVALID: "The new order must list every rule exactly once.",
  RECORD_NOT_FOUND: "That record isn't in this workspace.",
  ACTOR_NOT_FOUND: "That person isn't an active member of this workspace.",
};

export class RoutingServiceError extends Error {
  readonly status: number;
  constructor(readonly code: RoutingErrorCode, readonly detail?: string) {
    super(code);
    this.name = "RoutingServiceError";
    this.status = ROUTING_ERROR_STATUS[code];
  }
}

function requireTenant(user: SenderUser): string {
  if (!user?.id || !user.tenantId) throw new RoutingServiceError("TENANT_CONTEXT_REQUIRED");
  return user.tenantId;
}
function auditor(user: SenderUser) {
  return { id: user.id, tenantId: user.tenantId, isPlatformAdmin: user.isPlatformAdmin === true, isImpersonating: user.isImpersonating ?? null, impersonatedBy: user.impersonatedBy ?? null };
}
function inTenant<T>(tenantId: string, userId: string, work: (tx: TransactionClient) => Promise<T>) {
  return withTransaction({ id: userId, tenantId }, work);
}
async function lockRouting(tx: TransactionClient, tenantId: string) {
  await tx.query("select pg_advisory_xact_lock(hashtextextended($1, 0))", [`communication-routing:${tenantId}:EMAIL`]);
}
function iso(value: unknown): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}
/** Database refusals with a stable code become service errors. */
function mapDatabaseError(error: unknown): never {
  if (error instanceof RoutingServiceError || error instanceof CommGateError) throw error;
  const message = String((error as Error)?.message ?? "");
  if (message.includes("ROUTING_SENDER_NOT_SHARED")) throw new RoutingServiceError("SENDER_NOT_SHARED");
  if (message.includes("ROUTING_RULE_ARCHIVED") || message.includes("ROUTING_RULE_IMMUTABLE")) throw new RoutingServiceError("RULE_ARCHIVED");
  if ((error as { code?: string })?.code === "23505") throw new RoutingServiceError("RULE_CHANGED");
  throw error;
}

// ---------------------------------------------------------------------------------------------
// Rows
// ---------------------------------------------------------------------------------------------
const RULE_COLUMNS = `r.id, r.channel, r.name, r.description, r.priority, r.categories, r.conditions, r."senderId", r."fallbackPolicy", r.status, r.version,
  r."createdBy", r."updatedBy", r."createdAt", r."updatedAt"`;
type RuleDbRow = {
  id: string; channel: string; name: string; description: string | null; priority: number | null; categories: string[]; conditions: unknown; senderId: string;
  fallbackPolicy: string; status: string; version: number; createdBy: string | null; updatedBy: string | null; createdAt: Date | string; updatedAt: Date | string;
};

async function loadLiveRules(tx: TransactionClient, tenantId: string): Promise<RuleDbRow[]> {
  return (await tx.query<RuleDbRow>(
    `select ${RULE_COLUMNS} from "CommunicationRoutingRule" r where r."tenantId" = $1 and r.channel = 'EMAIL' and r.status <> 'ARCHIVED' order by r.priority, r.id`, [tenantId])).rows;
}
async function loadRuleForUpdate(tx: TransactionClient, tenantId: string, id: unknown): Promise<RuleDbRow> {
  if (typeof id !== "string" || !id || id.length > 128) throw new RoutingServiceError("RULE_NOT_FOUND");
  const row = (await tx.query<RuleDbRow>(`select ${RULE_COLUMNS} from "CommunicationRoutingRule" r where r."tenantId" = $1 and r.id = $2 for update`, [tenantId, id])).rows[0];
  if (!row) throw new RoutingServiceError("RULE_NOT_FOUND");
  return row;
}
function ruleConditions(row: Pick<RuleDbRow, "conditions">): RoutingConditions {
  return routingRuleFromRow({ ...(row as RuleDbRow), version: 1, priority: 0, name: "", channel: "EMAIL", status: "ACTIVE", categories: [], senderId: "", id: "" }).conditions;
}
function auditView(row: Pick<RuleDbRow, "name" | "description" | "priority" | "categories" | "conditions" | "senderId" | "status" | "version">) {
  return { name: row.name, description: row.description, priority: row.priority, categories: row.categories, conditions: row.conditions, senderId: row.senderId, status: row.status, version: row.version };
}

// ---------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------
type RuleInput = { name: string; description: string | null; categories: SenderCategory[]; conditions: RoutingConditions; senderId: string; status: "ACTIVE" | "DISABLED" };

function parseName(value: unknown): string {
  if (typeof value !== "string") throw new RoutingServiceError("NAME_INVALID");
  const name = value.trim();
  // eslint-disable-next-line no-control-regex
  if (!name || name.length > ROUTING_LIMITS.nameLength || /[\u0000-\u001f\u007f]/.test(name)) throw new RoutingServiceError("NAME_INVALID");
  return name;
}
function parseDescription(value: unknown): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > ROUTING_LIMITS.descriptionLength) throw new RoutingServiceError("DESCRIPTION_INVALID");
  return value.trim() || null;
}
function parseCategories(value: unknown): SenderCategory[] {
  const categories = parseRoutingCategories(value);
  if (!categories) throw new RoutingServiceError("CATEGORIES_INVALID");
  return categories;
}
function parseConditions(conditions: unknown, logic: unknown): RoutingConditions {
  const parsed = parseRoutingConditions(conditions, logic);
  if (!parsed.ok) throw new RoutingServiceError("CONDITIONS_INVALID", parsed.detail);
  return parsed.value;
}
function parseStatus(value: unknown, fallback: "ACTIVE" | "DISABLED"): "ACTIVE" | "DISABLED" {
  if (value === undefined) return fallback;
  if (value !== "ACTIVE" && value !== "DISABLED") throw new RoutingServiceError("INVALID_INPUT");
  return value;
}
function assertChannel(value: unknown) {
  if (value !== undefined && value !== "EMAIL") {
    if (typeof value === "string" && !routingChannelEnabled(value)) throw new RoutingServiceError("CHANNEL_NOT_AVAILABLE");
    throw new RoutingServiceError("CHANNEL_NOT_AVAILABLE");
  }
}
const ALLOWED_KEYS = new Set(["name", "description", "categories", "conditions", "conditionLogic", "senderId", "status", "channel", "expectedVersion"]);
function assertKnownKeys(input: Record<string, unknown>) {
  // Version, priority, tenant, fallback policy and audit columns are never taken from the client.
  for (const key of Object.keys(input ?? {})) if (!ALLOWED_KEYS.has(key)) throw new RoutingServiceError("INVALID_INPUT");
}

/** The rule's sender: a live SHARED sender of this workspace that allows every category the rule covers. */
async function assertRuleSender(tx: TransactionClient, tenantId: string, senderId: unknown, categories: SenderCategory[], status: "ACTIVE" | "DISABLED") {
  if (typeof senderId !== "string" || !senderId || senderId.length > 128) throw new RoutingServiceError("SENDER_NOT_FOUND");
  const sender = (await tx.query<{ id: string; kind: string; status: string; categories: string[] }>(
    `select id, kind, status, categories from "SenderIdentity" where "tenantId" = $1 and id = $2 and kind is not null`, [tenantId, senderId])).rows[0];
  if (!sender) throw new RoutingServiceError("SENDER_NOT_FOUND");
  if (sender.kind !== "SHARED") throw new RoutingServiceError("SENDER_NOT_SHARED");
  if (sender.status === "ARCHIVED" || (status === "ACTIVE" && sender.status !== "ACTIVE")) throw new RoutingServiceError("SENDER_INACTIVE");
  if (!categories.every(category => sender.categories.includes(category))) throw new RoutingServiceError("SENDER_CATEGORY_NOT_ALLOWED");
  return sender.id;
}

// ---------------------------------------------------------------------------------------------
// Read
// ---------------------------------------------------------------------------------------------
export async function listRoutingRulesForAdmin(user: SenderUser) {
  const tenantId = requireTenant(user);
  return inTenant(tenantId, user.id, async tx => {
    await currentSenderGate().assertManage(user, tx);
    const rules = await loadLiveRules(tx, tenantId);
    const snapshot = await loadSenderSnapshot(tx, tenantId);
    const ruleSenderIds = [...new Set(rules.map(rule => rule.senderId))].filter(id => !snapshot.senders.some(sender => sender.id === id));
    // A rule may still point at a sender archived after it was turned off: read those too.
    const archived = ruleSenderIds.length ? (await loadSenderSnapshot(tx, tenantId, { senderIds: ruleSenderIds })).senders : [];
    const senders = [...snapshot.senders, ...archived].filter(sender => sender.kind === "SHARED");
    const senderView = (id: string) => {
      const sender = senders.find(row => row.id === id);
      if (!sender) return null;
      const domain = snapshot.domains.find(row => row.id === sender.domainId);
      const blockedReason = sender.status !== "ACTIVE" ? (sender.status === "DISABLED" ? "SENDER_DISABLED" : "SENDER_ARCHIVED") : domainBlockReason(domain);
      return { id: sender.id, name: sender.name, address: sender.address, status: sender.status, categories: sender.categories, blockedReason };
    };
    const defaults = Object.fromEntries(SENDER_CATEGORIES.map(category => [category, snapshot.defaults.find(row => row.category === category)?.senderId ?? null]));
    const users = (await tx.query<{ id: string; name: string }>(`select id, name from "User" where "tenantId" = $1 and "deletedAt" is null order by name limit 500`, [tenantId])).rows;
    const teams = (await tx.query<{ id: string; name: string }>(`select id::text as id, name from "Team" where "tenantId" = $1 order by name limit 200`, [tenantId])).rows;
    const roles = (await tx.query<{ id: string; name: string }>(
      `select r.id, r.name from "Role" r where r."tenantId" = $1
       union select r.id, r.name from "Role" r where r.id in (select distinct u."roleId" from "User" u where u."tenantId" = $1 and u."deletedAt" is null)
       order by 2 limit 200`, [tenantId])).rows;
    const campaigns = (await tx.query<{ id: string; name: string }>(
      `select id, name from "MarketingCampaign" where "tenantId" = $1 and channel = 'EMAIL' order by "createdAt" desc limit 200`, [tenantId])).rows;
    const automations = (await tx.query<{ id: string; name: string }>(
      `select id::text as id, name from "AutomationV2" where "tenantId" = $1 and "deletedAt" is null order by name limit 200`, [tenantId])).rows;
    return {
      rules: rules.map(rule => ({
        id: rule.id,
        name: rule.name,
        description: rule.description,
        priority: rule.priority,
        status: rule.status,
        version: rule.version,
        categories: rule.categories,
        conditions: ruleConditions(rule),
        sender: senderView(rule.senderId) ?? { id: rule.senderId, name: null, address: null, status: "MISSING", categories: [], blockedReason: "SENDER_MISSING" },
        updatedAt: iso(rule.updatedAt),
      })),
      senders: senders.filter(sender => sender.status !== "ARCHIVED").map(sender => senderView(sender.id)),
      defaults,
      options: { users, teams, roles, campaigns, automations, entryPoints: ROUTING_ENTRY_POINT_OPTIONS },
      limits: { rules: ROUTING_LIMITS.rulesPerChannel, conditions: ROUTING_LIMITS.conditionsPerRule },
      channels: ROUTING_CHANNEL_HOOKS,
    };
  });
}

export async function listRoutingRuleVersions(user: SenderUser, id: string) {
  const tenantId = requireTenant(user);
  return inTenant(tenantId, user.id, async tx => {
    await currentSenderGate().assertManage(user, tx);
    const exists = (await tx.query<{ id: string }>(`select id from "CommunicationRoutingRule" where "tenantId" = $1 and id = $2`, [tenantId, id])).rows[0];
    if (!exists) throw new RoutingServiceError("RULE_NOT_FOUND");
    const rows = (await tx.query<{ version: number; name: string; description: string | null; priority: number | null; categories: string[]; conditions: unknown; senderId: string; status: string; changedBy: string | null; createdAt: Date | string }>(
      `select version, name, description, priority, categories, conditions, "senderId", status, "changedBy", "createdAt"
         from "CommunicationRoutingRuleVersion" where "tenantId" = $1 and "ruleId" = $2 order by version desc limit 200`, [tenantId, id])).rows;
    return { ruleId: id, versions: rows.map(row => ({ ...row, conditions: ruleConditions(row), createdAt: iso(row.createdAt) })) };
  });
}

// ---------------------------------------------------------------------------------------------
// Write
// ---------------------------------------------------------------------------------------------
export async function createRoutingRule(user: SenderUser, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  assertKnownKeys(input);
  assertChannel(input.channel);
  const parsed: Omit<RuleInput, "senderId"> & { senderId: unknown } = {
    name: parseName(input.name),
    description: parseDescription(input.description),
    categories: parseCategories(input.categories),
    conditions: parseConditions(input.conditions, input.conditionLogic),
    senderId: input.senderId,
    status: parseStatus(input.status, "ACTIVE"),
  };
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await currentSenderGate().assertManage(user, tx);
      await lockRouting(tx, tenantId);
      const senderId = await assertRuleSender(tx, tenantId, parsed.senderId, parsed.categories, parsed.status);
      const live = await loadLiveRules(tx, tenantId);
      if (live.length >= ROUTING_LIMITS.rulesPerChannel) throw new RoutingServiceError("RULE_LIMIT_REACHED");
      // New rules go last; the order is changed with reorderRoutingRules.
      const priority = (live.reduce((max, rule) => Math.max(max, rule.priority ?? 0), 0)) + ROUTING_LIMITS.priorityStep;
      const id = randomUUID();
      const row = (await tx.query<RuleDbRow>(
        `insert into "CommunicationRoutingRule" (id, "tenantId", channel, name, description, priority, categories, conditions, "senderId", status, "createdBy", "updatedBy")
         values ($1, $2, 'EMAIL', $3, $4, $5, $6::text[], $7::jsonb, $8, $9, $10, $10)
         returning ${RULE_COLUMNS.replace(/r\./g, "")}`,
        [id, tenantId, parsed.name, parsed.description, priority, parsed.categories, JSON.stringify(parsed.conditions), senderId, parsed.status, user.id])).rows[0];
      await writeAuditRow(auditor(user), { action: ROUTING_AUDIT.CREATED, entityType: "CommunicationRoutingRule", entityId: id, before: null, after: auditView(row) }, tx);
      return { id, version: row.version, priority: row.priority, status: row.status };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

export async function updateRoutingRule(user: SenderUser, id: string, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  assertKnownKeys(input);
  assertChannel(input.channel);
  const expectedVersion = input.expectedVersion;
  if (!Number.isInteger(expectedVersion) || (expectedVersion as number) < 1) throw new RoutingServiceError("INVALID_INPUT");
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await currentSenderGate().assertManage(user, tx);
      await lockRouting(tx, tenantId);
      const current = await loadRuleForUpdate(tx, tenantId, id);
      if (current.status === "ARCHIVED") throw new RoutingServiceError("RULE_ARCHIVED");
      if (current.version !== expectedVersion) throw new RoutingServiceError("RULE_CHANGED");
      const next: RuleInput = {
        name: input.name === undefined ? current.name : parseName(input.name),
        description: input.description === undefined ? current.description : parseDescription(input.description),
        categories: input.categories === undefined ? parseCategories(current.categories) : parseCategories(input.categories),
        conditions: input.conditions === undefined && input.conditionLogic === undefined
          ? ruleConditions(current)
          : parseConditions(input.conditions === undefined ? ruleConditions(current).conditions : input.conditions, input.conditionLogic === undefined ? ruleConditions(current).conditionLogic : input.conditionLogic),
        senderId: typeof input.senderId === "string" ? input.senderId : current.senderId,
        status: parseStatus(input.status, current.status as "ACTIVE" | "DISABLED"),
      };
      // The sender is re-checked whenever the rule will be active or its sender / categories change.
      if (next.status === "ACTIVE" || next.senderId !== current.senderId || input.categories !== undefined) {
        next.senderId = await assertRuleSender(tx, tenantId, next.senderId, next.categories, next.status);
      }
      const row = (await tx.query<RuleDbRow>(
        `update "CommunicationRoutingRule" set name = $3, description = $4, categories = $5::text[], conditions = $6::jsonb, "senderId" = $7, status = $8,
                "updatedBy" = $9, "updatedAt" = now()
          where "tenantId" = $1 and id = $2 returning ${RULE_COLUMNS.replace(/r\./g, "")}`,
        [tenantId, current.id, next.name, next.description, next.categories, JSON.stringify(next.conditions), next.senderId, next.status, user.id])).rows[0];
      if (row.version !== current.version) {
        await writeAuditRow(auditor(user), { action: ROUTING_AUDIT.UPDATED, entityType: "CommunicationRoutingRule", entityId: current.id, before: auditView(current), after: auditView(row) }, tx);
      }
      return { id: current.id, version: row.version, priority: row.priority, status: row.status };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

export async function archiveRoutingRule(user: SenderUser, id: string) {
  const tenantId = requireTenant(user);
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await currentSenderGate().assertManage(user, tx);
      await lockRouting(tx, tenantId);
      const current = await loadRuleForUpdate(tx, tenantId, id);
      if (current.status === "ARCHIVED") throw new RoutingServiceError("RULE_ARCHIVED");
      const row = (await tx.query<RuleDbRow>(
        `update "CommunicationRoutingRule" set status = 'ARCHIVED', priority = null, "archivedAt" = now(), "updatedBy" = $3, "updatedAt" = now()
          where "tenantId" = $1 and id = $2 returning ${RULE_COLUMNS.replace(/r\./g, "")}`, [tenantId, current.id, user.id])).rows[0];
      await writeAuditRow(auditor(user), { action: ROUTING_AUDIT.ARCHIVED, entityType: "CommunicationRoutingRule", entityId: current.id, before: auditView(current), after: auditView(row) }, tx);
      return { id: current.id, version: row.version, status: "ARCHIVED" as const };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

/** The new order of every live rule (first = highest priority). Each moved rule gets a new version. */
export async function reorderRoutingRules(user: SenderUser, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  const order = input?.order;
  if (!Array.isArray(order) || !order.length || order.length > ROUTING_LIMITS.rulesPerChannel || !order.every(id => typeof id === "string" && id.length <= 128)) {
    throw new RoutingServiceError("ORDER_INVALID");
  }
  if (new Set(order).size !== order.length) throw new RoutingServiceError("ORDER_INVALID");
  try {
    return await inTenant(tenantId, user.id, async tx => {
      await currentSenderGate().assertManage(user, tx);
      await lockRouting(tx, tenantId);
      const live = await loadLiveRules(tx, tenantId);
      if (live.length !== order.length || !live.every(rule => order.includes(rule.id))) throw new RoutingServiceError("ORDER_INVALID");
      const before = live.map(rule => ({ id: rule.id, priority: rule.priority, version: rule.version }));
      const after: Array<{ id: string; priority: number; version: number }> = [];
      for (let index = 0; index < order.length; index += 1) {
        const id = order[index] as string;
        const priority = (index + 1) * ROUTING_LIMITS.priorityStep;
        const current = live.find(rule => rule.id === id)!;
        if (current.priority === priority) {
          after.push({ id, priority, version: current.version });
          continue;
        }
        // The priority key is DEFERRABLE INITIALLY DEFERRED: swaps are checked at commit.
        const row = (await tx.query<{ version: number }>(
          `update "CommunicationRoutingRule" set priority = $3, "updatedBy" = $4, "updatedAt" = now() where "tenantId" = $1 and id = $2 returning version`,
          [tenantId, id, priority, user.id])).rows[0];
        after.push({ id, priority, version: row.version });
      }
      const changed = after.some((entry, index) => before.find(row => row.id === entry.id)?.priority !== entry.priority || before[index]?.id !== entry.id);
      if (changed) {
        await writeAuditRow(auditor(user), { action: ROUTING_AUDIT.REORDERED, entityType: "CommunicationRoutingRule", entityId: `EMAIL:${tenantId}`, before: { order: before }, after: { order: after } }, tx);
      }
      return { order: after };
    });
  } catch (error) {
    mapDatabaseError(error);
  }
}

// ---------------------------------------------------------------------------------------------
// Test a message against the rules (read only; the real resolver)
// ---------------------------------------------------------------------------------------------
const PREVIEW_ENTRY_POINTS = new Set(ROUTING_ENTRY_POINT_OPTIONS.map(option => option.value as string));

export async function previewRouting(user: SenderUser, input: Record<string, unknown>) {
  const tenantId = requireTenant(user);
  const category = input?.category;
  if (typeof category !== "string" || !(SENDER_CATEGORIES as readonly string[]).includes(category)) throw new RoutingServiceError("CATEGORIES_INVALID");
  const entryPoint = input.entryPoint === undefined || input.entryPoint === null || input.entryPoint === "" ? null : input.entryPoint;
  if (entryPoint !== null && (typeof entryPoint !== "string" || !PREVIEW_ENTRY_POINTS.has(entryPoint))) throw new RoutingServiceError("INVALID_INPUT");
  const text = (value: unknown, max = 128): string | null => {
    if (value === undefined || value === null || value === "") return null;
    if (typeof value !== "string" || value.length > max) throw new RoutingServiceError("INVALID_INPUT");
    return value;
  };
  const record = input.record as { entityType?: unknown; entityId?: unknown } | undefined | null;
  if (record !== undefined && record !== null && (typeof record !== "object" || !["LEAD", "OPPORTUNITY"].includes(String(record.entityType)) || typeof record.entityId !== "string" || !record.entityId || record.entityId.length > 128)) {
    throw new RoutingServiceError("INVALID_INPUT");
  }
  const actorInput = (input.actor ?? { type: "USER", userId: user.id }) as { type?: unknown; userId?: unknown; source?: unknown };
  const requestedSenderId = text(input.senderId);
  const campaignId = text(input.campaignId);
  const automationId = text(input.automationId);
  const purposeKey = text(input.purposeKey, 40);
  // An unsaved rule can be tried at a position before saving it (`draft`); it is never stored.
  let draft: RoutingRule | null = null;
  if (input.draft !== undefined && input.draft !== null) {
    const raw = input.draft as Record<string, unknown>;
    if (typeof raw !== "object") throw new RoutingServiceError("INVALID_INPUT");
    draft = {
      id: typeof raw.id === "string" && raw.id ? raw.id : "draft",
      version: 0,
      priority: Number.isInteger(raw.position) ? (raw.position as number) : Number.MAX_SAFE_INTEGER,
      name: typeof raw.name === "string" && raw.name.trim() ? raw.name.trim().slice(0, ROUTING_LIMITS.nameLength) : "Unsaved rule",
      channel: "EMAIL",
      status: "ACTIVE",
      categories: parseCategories(raw.categories),
      conditions: parseConditions(raw.conditions, raw.conditionLogic),
      senderId: typeof raw.senderId === "string" ? raw.senderId : "",
    };
  }
  return inTenant(tenantId, user.id, async tx => {
    await currentSenderGate().assertManage(user, tx);
    let actor: { kind: "USER"; userId: string; isTenantAdmin?: boolean } | { kind: "AUTOMATION"; source: "WORKFLOW" | "API" };
    if (actorInput.type === "AUTOMATION") {
      if (actorInput.source !== "WORKFLOW" && actorInput.source !== "API") throw new RoutingServiceError("INVALID_INPUT");
      actor = { kind: "AUTOMATION", source: actorInput.source };
    } else {
      const userId = typeof actorInput.userId === "string" && actorInput.userId ? actorInput.userId : user.id;
      const member = (await tx.query<{ id: string; permissions: unknown }>(
        `select u.id, r.permissions from "User" u left join "Role" r on r.id = u."roleId" where u."tenantId" = $1 and u.id = $2 and u."deletedAt" is null`, [tenantId, userId])).rows[0];
      if (!member) throw new RoutingServiceError("ACTOR_NOT_FOUND");
      // The workspace admin rule (lib/tenant-admin.ts: "Admin & Settings" = full) decides whether a tested user passes every sender permission.
      actor = { kind: "USER", userId, isTenantAdmin: userId === user.id ? user.isTenantAdmin === true : isTenantAdminPermissions(member.permissions) };
    }
    let records: Array<{ lead: Record<string, unknown> | null; opportunity: Record<string, unknown> | null }> = [];
    if (record) {
      const table = record.entityType === "LEAD" ? `"Lead"` : `"Opportunity"`;
      const row = (await tx.query<Record<string, unknown>>(`select * from ${table} where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, record.entityId])).rows[0];
      if (!row) throw new RoutingServiceError("RECORD_NOT_FOUND");
      const lead = record.entityType === "LEAD" ? row
        : (await tx.query<Record<string, unknown>>(`select * from "Lead" where "tenantId" = $1 and id = $2 and "deletedAt" is null`, [tenantId, row.leadId])).rows[0] ?? null;
      records = [{ lead, opportunity: record.entityType === "OPPORTUNITY" ? row : null }];
    }
    let rulesOverride: RoutingRule[] | undefined;
    if (draft) {
      const saved = (await loadLiveRules(tx, tenantId)).filter(row => row.status === "ACTIVE").map(row => routingRuleFromRow({ ...row, priority: row.priority ?? 0 }));
      const position = Math.max(0, Math.min(saved.length, draft.priority === Number.MAX_SAFE_INTEGER ? saved.length : draft.priority));
      const ordered = saved.filter(rule => rule.id !== draft!.id);
      ordered.splice(Math.min(position, ordered.length), 0, draft);
      rulesOverride = ordered.map((rule, index) => ({ ...rule, priority: (index + 1) * ROUTING_LIMITS.priorityStep }));
    }
    const { resolution, decision } = await resolveSenderWithRoutingNow(tx, {
      tenantId, channel: "EMAIL", category, requestedSenderId, actor,
      routing: { entryPoint, records, campaignId, automationId, purposeKey, trace: true, ...(rulesOverride ? { rulesOverride } : {}) },
    });
    const trace = decision.evaluation?.trace ?? [];
    return {
      result: resolution.ok
        ? { ok: true as const, route: resolution.sender.route, sender: { id: resolution.sender.senderId, name: resolution.sender.fromName, address: resolution.sender.fromAddress, replyTo: resolution.sender.replyTo } }
        : { ok: false as const, code: resolution.code, reason: resolution.reason ?? null, senderId: resolution.senderId ?? null, message: SENDER_REFUSAL_MESSAGES[resolution.code] },
      decision: { reason: decision.reason, label: decision.reason ? ROUTING_REASON_LABELS[decision.reason] : null, ruleId: decision.ruleId, ruleVersion: decision.ruleVersion },
      trace,
    };
  });
}
