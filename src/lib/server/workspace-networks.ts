import { BlockList, isIP } from "node:net";
import { randomUUID } from "crypto";
import { execute, executeAsSystem, jsonbParam, queryOne, queryOneAsSystem, type Queryable } from "@/lib/db/query";
import { getEffectiveSecurityPolicy } from "@/lib/server/security-policy";
import { NetworkNotAllowedError, type NetworkRefusalReason } from "@/lib/server/network-not-allowed-error";

// A workspace can limit sign-in, and every signed-in request, to approved networks. Stored on the
// workspace's own "SecurityPolicy" row (enforceIpRestrictions, allowedIpRanges, blockedIpRanges,
// ipRestrictionsApplyToPartners). The global row's IP fields are never used: an allowlist only
// makes sense per workspace. Platform admins and impersonation sessions are exempt (auth.ts);
// partner users are exempt when the workspace turns "apply to partners" off; API keys keep their
// own per-key list.

export type WorkspaceNetworkPolicy = { enforce: boolean; allowed: string[]; blocked: string[] };
type CompiledPolicy = WorkspaceNetworkPolicy & { applyToPartners: boolean; allowList: BlockList; blockList: BlockList };
export type NetworkDecision = { allowed: true } | { allowed: false; reason: NetworkRefusalReason };
export type ParsedRange = { network: string; prefix: number; family: "ipv4" | "ipv6"; text: string };

export const MAX_RANGES_PER_LIST = 100;
const POLICY_CACHE_MS = 60_000;
const REFUSAL_AUDIT_EVERY_MS = 10 * 60_000;

/** An address as it is compared: no brackets, port or zone; IPv4-mapped IPv6 as plain IPv4. */
export function normalizeIp(raw: string | null | undefined): string | null {
  if (!raw) return null;
  let ip = raw.trim();
  const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(ip);
  if (bracketed) ip = bracketed[1]!;
  const v4WithPort = /^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/.exec(ip);
  if (v4WithPort) ip = v4WithPort[1]!;
  const zone = ip.indexOf("%");
  if (zone >= 0) ip = ip.slice(0, zone);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(ip);
  if (mapped) ip = mapped[1]!;
  return isIP(ip) ? ip.toLowerCase() : null;
}

/** "203.0.113.0/24", "2001:db8::/32" or one address (stored as /32 or /128). Null when invalid. */
export function parseCidr(input: unknown): ParsedRange | null {
  if (typeof input !== "string") return null;
  const parts = input.trim().split("/");
  if (parts.length > 2) return null;
  const address = parts[0]!.trim();
  const version = isIP(address);
  if (!version) return null;
  const max = version === 4 ? 32 : 128;
  const prefixText = parts[1]?.trim();
  if (prefixText !== undefined && !/^\d{1,3}$/.test(prefixText)) return null;
  const prefix = prefixText === undefined ? max : Number(prefixText);
  if (prefix > max) return null;
  const network = address.toLowerCase();
  return { network, prefix, family: version === 4 ? "ipv4" : "ipv6", text: `${network}/${prefix}` };
}

function compileRanges(ranges: string[]) {
  const list = new BlockList();
  for (const range of ranges) {
    const parsed = parseCidr(range);
    if (parsed) list.addSubnet(parsed.network, parsed.prefix, parsed.family);
  }
  return list;
}

function compilePolicy(policy: WorkspaceNetworkPolicy, applyToPartners = true): CompiledPolicy {
  return { ...policy, applyToPartners, allowList: compileRanges(policy.allowed), blockList: compileRanges(policy.blocked) };
}

function asRangeList(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && !!parseCidr(item)) : [];
}

/** The rule. Blocked ranges win; with an approved list, only addresses inside it pass. */
export function networkDecision(policy: WorkspaceNetworkPolicy, rawIp: string | null | undefined): NetworkDecision {
  if (!policy.enforce) return { allowed: true };
  const compiled = "allowList" in policy ? (policy as CompiledPolicy) : compilePolicy(policy);
  const ip = normalizeIp(rawIp);
  if (!ip) return { allowed: false, reason: "UNKNOWN_IP" };
  const family = isIP(ip) === 4 ? "ipv4" : "ipv6";
  if (compiled.blocked.length && compiled.blockList.check(ip, family)) return { allowed: false, reason: "BLOCKED" };
  if (compiled.allowed.length && !compiled.allowList.check(ip, family)) return { allowed: false, reason: "NOT_ALLOWED" };
  return { allowed: true };
}

// Per-process cache: the check runs on every signed-in request, the policy changes rarely.
const policyCache = new Map<string, { loadedAt: number; policy: CompiledPolicy }>();

export async function getWorkspaceNetworkPolicy(tenantId: string): Promise<CompiledPolicy> {
  const cached = policyCache.get(tenantId);
  if (cached && Date.now() - cached.loadedAt < POLICY_CACHE_MS) return cached.policy;
  // Pre-auth read: runs before the request's tenant context exists, so the system pool.
  const row = await queryOneAsSystem<{
    enforceIpRestrictions: boolean;
    allowedIpRanges: unknown;
    blockedIpRanges: unknown;
    ipRestrictionsApplyToPartners: boolean | null;
  }>(
    `select "enforceIpRestrictions", "allowedIpRanges", "blockedIpRanges", "ipRestrictionsApplyToPartners" from "SecurityPolicy" where "tenantId" = $1 limit 1`,
    [tenantId],
  );
  const policy = compilePolicy(
    { enforce: !!row?.enforceIpRestrictions, allowed: asRangeList(row?.allowedIpRanges), blocked: asRangeList(row?.blockedIpRanges) },
    row?.ipRestrictionsApplyToPartners !== false,
  );
  policyCache.set(tenantId, { loadedAt: Date.now(), policy });
  return policy;
}

export function forgetWorkspaceNetworkPolicy(tenantId: string) {
  policyCache.delete(tenantId);
}

// The sign-in routes only have a role id; read it only when the answer can matter (restrictions
// on and partners exempt).
async function roleIsPartner(roleId: string | null | undefined) {
  if (!roleId) return false;
  const row = await queryOneAsSystem<{ isPartner: string | null }>(
    `select permissions->>'isPartnerRole' as "isPartner" from "Role" where id::text = $1 limit 1`,
    [roleId],
  );
  return row?.isPartner === "true";
}

/** Sign-in routes: may this address sign in to this workspace? */
export async function isNetworkAllowedForWorkspace(
  tenantId: string,
  ip: string | null,
  user?: { roleId?: string | null; isPartner?: boolean },
) {
  const policy = await getWorkspaceNetworkPolicy(tenantId);
  if (!policy.enforce) return true;
  if (networkDecision(policy, ip).allowed) return true;
  if (!policy.applyToPartners && (user?.isPartner ?? (await roleIsPartner(user?.roleId)))) return true;
  return false;
}

// One audit row per person and address every 10 minutes per process: a browser polling from the
// wrong network must not flood the audit log.
const lastRefusalAudit = new Map<string, number>();
// And at most one per person per minute whatever the address: a session hopping across a /64 would
// otherwise make a new person+address key every request.
const lastRefusalAuditByUser = new Map<string, number>();
const REFUSAL_AUDIT_PER_USER_MS = 60_000;

export function resetNetworkRefusalAuditForTests() {
  lastRefusalAudit.clear();
  lastRefusalAuditByUser.clear();
}

async function auditRefusal(user: { id: string; tenantId: string }, ip: string | null, reason: NetworkRefusalReason) {
  const key = `${user.id}|${ip ?? "unknown"}`;
  const now = Date.now();
  if (now - (lastRefusalAudit.get(key) ?? 0) < REFUSAL_AUDIT_EVERY_MS) return;
  if (now - (lastRefusalAuditByUser.get(user.id) ?? 0) < REFUSAL_AUDIT_PER_USER_MS) return;
  if (lastRefusalAudit.size > 10_000) lastRefusalAudit.clear();
  if (lastRefusalAuditByUser.size > 10_000) lastRefusalAuditByUser.clear();
  lastRefusalAudit.set(key, now);
  lastRefusalAuditByUser.set(user.id, now);
  await executeAsSystem(
    `insert into "AuditLog" (id, "tenantId", "userId", action, "entityType", "entityId", before, after, diff, metadata, "createdAt")
     values ($1, $2, $3, 'NETWORK_NOT_ALLOWED', 'AUTH', $3, null, null, $4, null, $5)`,
    [randomUUID(), user.tenantId, user.id, { ip, reason, stage: "request" }, new Date(now).toISOString()],
  ).catch(() => undefined);
}

/** Every signed-in request (auth.ts). Throws NetworkNotAllowedError when refused. */
export async function assertWorkspaceNetworkAllowed(user: { id: string; tenantId: string; isPartner?: boolean }, ip: string | null) {
  const policy = await getWorkspaceNetworkPolicy(user.tenantId);
  const decision = networkDecision(policy, ip);
  if (decision.allowed) return;
  if (user.isPartner && !policy.applyToPartners) return;
  await auditRefusal(user, ip, decision.reason);
  throw new NetworkNotAllowedError(decision.reason);
}

export type NetworkPolicyInput = {
  enforceIpRestrictions: boolean;
  allowedIpRanges: string[];
  blockedIpRanges: string[];
  ipRestrictionsApplyToPartners: boolean;
};

export class NetworkPolicyValidationError extends Error {
  constructor(public readonly errors: string[]) {
    super("NETWORK_POLICY_INVALID");
    this.name = "NetworkPolicyValidationError";
  }
}

function cleanList(value: unknown, label: string, errors: string[]): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    errors.push(`${label} must be a list.`);
    return [];
  }
  const out: string[] = [];
  for (const entry of value) {
    const text = typeof entry === "string" ? entry.trim() : "";
    if (!text) continue;
    const parsed = parseCidr(text);
    if (!parsed) {
      errors.push(`"${text.slice(0, 60)}" isn't an IP address or range. Use a form like 203.0.113.0/24, 203.0.113.7 or 2001:db8::/32.`);
      continue;
    }
    if (!out.includes(parsed.text)) out.push(parsed.text);
  }
  if (out.length > MAX_RANGES_PER_LIST) errors.push(`${label} can hold at most ${MAX_RANGES_PER_LIST} entries.`);
  return out;
}

/**
 * Checks a save. With `protectSaver` (a workspace admin saving their own workspace) a policy that
 * would refuse `savingIp` is rejected, so nobody locks themselves out. Turning it off always passes.
 * `ipRestrictionsApplyToPartners` defaults to on when the request leaves it out.
 */
export function validateNetworkPolicyInput(raw: unknown, opts: { savingIp: string | null; protectSaver: boolean }): NetworkPolicyInput {
  const body = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const errors: string[] = [];
  const allowedIpRanges = cleanList(body.allowedIpRanges, "Approved networks", errors);
  const blockedIpRanges = cleanList(body.blockedIpRanges, "Blocked networks", errors);
  const enforceIpRestrictions = body.enforceIpRestrictions === true;
  const ipRestrictionsApplyToPartners = body.ipRestrictionsApplyToPartners !== false;
  if (enforceIpRestrictions && allowedIpRanges.length === 0 && blockedIpRanges.length === 0) {
    errors.push("Add at least one approved network before turning restrictions on.");
  }
  if (!errors.length && enforceIpRestrictions && opts.protectSaver) {
    const ip = normalizeIp(opts.savingIp);
    if (!ip) {
      errors.push("Your current IP address couldn't be read, so restrictions can't be turned on from this connection.");
    } else if (!networkDecision({ enforce: true, allowed: allowedIpRanges, blocked: blockedIpRanges }, ip).allowed) {
      errors.push(`This would block your own connection (your current IP address is ${ip}). Add it to the approved networks, or take it off the blocked ones, before saving.`);
    }
  }
  if (errors.length) throw new NetworkPolicyValidationError(errors);
  return { enforceIpRestrictions, allowedIpRanges, blockedIpRanges, ipRestrictionsApplyToPartners };
}

export type StoredNetworkPolicy = NetworkPolicyInput & { id: string | null };

export async function readWorkspaceNetworkPolicy(tenantId: string, client?: Queryable): Promise<StoredNetworkPolicy> {
  const row = await queryOne<{
    id: string;
    enforceIpRestrictions: boolean;
    allowedIpRanges: unknown;
    blockedIpRanges: unknown;
    ipRestrictionsApplyToPartners: boolean | null;
  }>(
    `select id, "enforceIpRestrictions", "allowedIpRanges", "blockedIpRanges", "ipRestrictionsApplyToPartners" from "SecurityPolicy" where "tenantId" = $1 limit 1`,
    [tenantId],
    client,
  );
  return {
    id: row?.id ?? null,
    enforceIpRestrictions: !!row?.enforceIpRestrictions,
    allowedIpRanges: asRangeList(row?.allowedIpRanges),
    blockedIpRanges: asRangeList(row?.blockedIpRanges),
    ipRestrictionsApplyToPartners: row?.ipRestrictionsApplyToPartners !== false,
  };
}

// A workspace row replaces the global row for EVERY setting (getEffectiveSecurityPolicy), and
// getOrCreateSecurityPolicy inserts column defaults. So a workspace's first network save copies
// the rules it uses today; otherwise its password, session and two-factor rules would silently
// change to the defaults.
const COPIED_ON_CREATE = [
  "minPasswordLength", "requireUppercase", "requireLowercase", "requireNumbers", "requireSpecialChars",
  "passwordExpiryDays", "preventPasswordReuse", "sessionTimeoutMinutes", "maxConcurrentSessions",
  "enforceSessionTimeout", "maxLoginAttempts", "lockoutDurationMinutes", "mfaEnforcementMode",
  "mfaEnforcedSince", "mfaGracePeriodDays", "privilegedActionApprovalRequired",
  "reassignmentApprovalRequired", "reassignmentLimitCount", "reassignmentLimitWindowDays",
] as const;

// `client`: run inside the caller's transaction (the platform admin route, B21).
export async function saveWorkspaceNetworkPolicy(tenantId: string, input: NetworkPolicyInput, client?: Queryable) {
  const before = await readWorkspaceNetworkPolicy(tenantId, client);
  if (!before.id) {
    const effective = await getEffectiveSecurityPolicy(tenantId, client);
    const columns = COPIED_ON_CREATE.map((key) => `"${key}"`).join(", ");
    const placeholders = COPIED_ON_CREATE.map((_, index) => `$${index + 3}`).join(", ");
    await execute(
      `insert into "SecurityPolicy" (id, "tenantId", ${columns}, "createdAt", "updatedAt")
       values ($1, $2, ${placeholders}, now(), now()) on conflict ("tenantId") do nothing`,
      [randomUUID(), tenantId, ...COPIED_ON_CREATE.map((key) => effective[key])],
      client,
    );
  }
  // jsonb arrays go through jsonbParam (node-postgres misserializes a raw array); an empty list is
  // stored as SQL null, like the column's default.
  const row = await queryOne<{ id: string }>(
    `update "SecurityPolicy" set "enforceIpRestrictions" = $1, "allowedIpRanges" = $2, "blockedIpRanges" = $3,
       "ipRestrictionsApplyToPartners" = $4, "updatedAt" = now()
     where "tenantId" = $5 returning id`,
    [
      input.enforceIpRestrictions,
      input.allowedIpRanges.length ? jsonbParam(input.allowedIpRanges) : null,
      input.blockedIpRanges.length ? jsonbParam(input.blockedIpRanges) : null,
      input.ipRestrictionsApplyToPartners,
      tenantId,
    ],
    client,
  );
  if (!row) throw new Error("SECURITY_POLICY_UPDATE_FAILED");
  forgetWorkspaceNetworkPolicy(tenantId);
  return { before, after: { id: row.id, ...input } as StoredNetworkPolicy };
}
