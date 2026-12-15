import { randomBytes, randomUUID } from "crypto";
import type { PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import { query, queryAsSystem, queryOne, type Queryable } from "@/lib/db/query";
import { assertCommitted } from "@/lib/db/transaction-safety";
import { writeAuditRow } from "@/lib/server/audit-write";
import { withPlatformAdminTransaction, writePlatformAuditRow, writePlatformTenantCopy } from "@/lib/server/platform-audit";
import { sesTenantNameFor } from "@comm/contracts/provisioning";
import { COMM_SES_ACCOUNT_ID, COMM_SES_REGION, DEFAULT_DOMAIN_LIMIT, DOMAIN_AUDIT, MAX_DOMAIN_LIMIT } from "@/lib/communication-domains/constants";
import { mailFromDomainFor, normalizeMailFromPrefix, normalizeSendingDomain, parentDomains } from "@/lib/communication-domains/normalize";
import { checkDomainClaim, claimCodeFromDatabaseError, type OwnershipRow } from "@/lib/communication-domains/ownership";
import { buildDnsRecords, recordStatus, type DnsAdvisory } from "@/lib/communication-domains/records";
import { decideDkimRestart, decideManualCheck, DKIM_RESTART_MIN_INTERVAL_MS } from "@/lib/communication-domains/schedule";
import { lastDkimRestartAt, tenantRestartJobKey, type DkimRestartHistory } from "@/lib/server/comm-domain-dkim-restart";
import { createSystemResolver, runDnsAdvisory, type DnsResolverLike } from "@/lib/server/comm-domain-dns";

// P2 domain-setup slice (P2_PLAN §6; p2-1 tasks 1.1-1.3, 1.6-1.9; owner decisions Q1-Q6): the CRM
// side of client email domains. Tenant Admins add a domain, see the DNS records, re-check and ask for
// removal; a Super Admin turns the feature on per workspace, sets the domain limit and sees a
// read-only list. Every human write is audited; provisioner changes are recorded in the append-only
// "CommunicationDomainCheck" history.
//
// What this never does: send, mark any "SenderIdentity" verified, delete anything in AWS, or change a
// client's apex MX/SPF/DMARC. AWS calls happen only in the provisioner role.
//
// Pools: tenant reads use query() with an explicit tenant predicate (RLS-compatible). Writes run in
// one owner-pool transaction scoped with app.tenant_id, because the ownership registry is a
// platform table shared by all workspaces (a deliberate, commented cross-tenant path, like
// platform-audit.ts's owner transactions).
//
// DKIM verification restart (owner approval 14 Dec 2026, G-W6): "Check again" on a
// VERIFICATION_TIMED_OUT domain also queues a restart job (CHECK, key "dkim-restart:...") for the
// provisioner, at most once per 6 hours per domain (schedule.ts). It is recorded in the append-only
// history (observed.dkimRestart) and audited (COMMUNICATION_DOMAIN_DKIM_RESTART_REQUESTED). A pending
// scheduled check is cancelled in its favour; a check already running means "try again shortly".

export type DomainActor = { id: string; tenantId: string | null; isPlatformAdmin?: boolean; isTenantAdmin?: boolean; isImpersonating?: boolean | null; impersonatedBy?: string | null };

export const DOMAIN_ERROR_STATUS = {
  TENANT_CONTEXT_REQUIRED: 400,
  FEATURE_DISABLED: 403,
  FORBIDDEN: 403,
  QUOTA_EXCEEDED: 409,
  DOMAIN_INVALID: 400,
  DOMAIN_PUBLIC_SUFFIX: 400,
  DOMAIN_RESERVED: 400,
  DOMAIN_PLATFORM_RESERVED: 409,
  DOMAIN_OWNED_ELSEWHERE: 409,
  DOMAIN_OVERLAP_ELSEWHERE: 409,
  DOMAIN_ALREADY_ADDED: 409,
  MAIL_FROM_PREFIX_INVALID: 400,
  DOMAIN_NOT_FOUND: 404,
  DOMAIN_RECORDS_NOT_READY: 409,
  DOMAIN_NOT_CHECKABLE: 409,
  DOMAIN_REMOVAL_ALREADY_REQUESTED: 409,
  DOMAIN_NOT_RETRYABLE: 409,
  SETUP_IN_PROGRESS: 409,
  RETRY_TOO_SOON: 429,
  CHECK_TOO_SOON: 429,
  CHECK_LIMIT_REACHED: 429,
  INVALID_SETTINGS: 400,
  TENANT_NOT_FOUND: 404,
} as const;
export type DomainErrorCode = keyof typeof DOMAIN_ERROR_STATUS;

/** Plain-language messages. They never say which workspace owns a domain. */
export const DOMAIN_ERROR_MESSAGES: Record<DomainErrorCode, string> = {
  TENANT_CONTEXT_REQUIRED: "Open a workspace first.",
  FEATURE_DISABLED: "Email domains aren't turned on for this workspace. Ask Unnatify support.",
  FORBIDDEN: "Only workspace admins can manage email domains.",
  QUOTA_EXCEEDED: "This workspace has reached its email domain limit.",
  DOMAIN_INVALID: "Enter a domain name such as acme.com or mail.acme.com, without http:// or an email address.",
  DOMAIN_PUBLIC_SUFFIX: "That's a public suffix, not a domain you own. Enter your own domain, such as acme.co.in.",
  DOMAIN_RESERVED: "That domain can't be used for sending.",
  DOMAIN_PLATFORM_RESERVED: "That domain is reserved and can't be added.",
  DOMAIN_OWNED_ELSEWHERE: "This domain is already in use by another workspace. Contact Unnatify support if it belongs to you.",
  DOMAIN_OVERLAP_ELSEWHERE: "A parent or subdomain of this domain is already in use by another workspace. Contact Unnatify support if it belongs to you.",
  DOMAIN_ALREADY_ADDED: "This domain is already added to your workspace.",
  MAIL_FROM_PREFIX_INVALID: "The bounce prefix must be a single word of letters, digits or hyphens, such as bounce or mailer.",
  DOMAIN_NOT_FOUND: "Domain not found.",
  DOMAIN_RECORDS_NOT_READY: "The DNS records aren't ready yet. Try again in a few minutes.",
  DOMAIN_NOT_CHECKABLE: "This domain isn't being checked any more.",
  DOMAIN_REMOVAL_ALREADY_REQUESTED: "Removal has already been requested for this domain.",
  DOMAIN_NOT_RETRYABLE: "Only a domain whose setup failed can be set up again.",
  SETUP_IN_PROGRESS: "Setup is already running for this domain. Wait a few minutes.",
  RETRY_TOO_SOON: "Setup was retried a moment ago. Try again in a few minutes.",
  CHECK_TOO_SOON: "This domain was checked a moment ago. Try again in a minute.",
  CHECK_LIMIT_REACHED: "Too many checks this hour. Automatic checks continue in the background.",
  INVALID_SETTINGS: "Choose on or off and, optionally, a domain limit between 0 and 50.",
  TENANT_NOT_FOUND: "Workspace not found.",
};

export class DomainServiceError extends Error {
  constructor(public readonly code: DomainErrorCode, public readonly retryAfterSeconds?: number) {
    super(code);
    this.name = "DomainServiceError";
  }
}

const LIVE = `"state" <> 'REMOVED'`;
const CHECKABLE_STATES = new Set(["AWAITING_DNS", "VERIFIED", "DRIFTED", "VERIFICATION_TIMED_OUT"]);
const SCHEDULED_STATES = new Set(["AWAITING_DNS", "VERIFIED", "DRIFTED"]);

type DomainRow = {
  id: string;
  tenantId: string;
  domain: string;
  displayDomain: string;
  mailFromDomain: string;
  state: string;
  identityArn: string | null;
  dkimStatus: string | null;
  dkimTokens: string[];
  dkimSigningHostedZone: string | null;
  mailFromStatus: string | null;
  associationPresent: boolean | null;
  verifiedForSending: boolean;
  driftCodes: string[];
  dnsAdvisory: DnsAdvisory | null;
  dnsAdvisoryAt: string | null;
  lastCheckedAt: string | null;
  lastManualCheckAt: string | null;
  nextCheckAt: string | null;
  lastErrorCode: string | null;
  verificationStartedAt: string | null;
  verifiedAt: string | null;
  createdAt: string;
  removalRequestedAt: string | null;
};

const DOMAIN_COLUMNS = `d.id, d."tenantId", d.domain, d."displayDomain", d."mailFromDomain", d.state, d."identityArn", d."dkimStatus",
  d."dkimTokens", d."dkimSigningHostedZone", d."mailFromStatus", d."associationPresent", d."verifiedForSending", d."driftCodes",
  d."dnsAdvisory", d."dnsAdvisoryAt", d."lastCheckedAt", d."lastManualCheckAt", d."nextCheckAt", d."lastErrorCode",
  d."verificationStartedAt", d."verifiedAt", d."createdAt", d."removalRequestedAt"`;

function requireTenant(actor: DomainActor): string {
  if (!actor?.id || !actor.tenantId) throw new DomainServiceError("TENANT_CONTEXT_REQUIRED");
  return actor.tenantId;
}

/** One owner-pool transaction scoped to the workspace (app.tenant_id), for the audit copy and RLS. */
async function withTenantOwnerTransaction<T>(tenantId: string, userId: string, work: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getPool().connect();
  try {
    await client.query("begin");
    try {
      await client.query("select set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.role_id', '', true)", [tenantId, userId]);
      const result = await work(client);
      assertCommitted(await client.query("commit"));
      return result;
    } catch (error) {
      await client.query("rollback").catch(() => undefined);
      throw error;
    }
  } finally {
    client.release();
  }
}

export type DomainSettings = { enabled: boolean; domainLimit: number };

export async function getDomainSettings(tenantId: string, client?: Queryable): Promise<DomainSettings> {
  const row = await queryOne<{ enabled: boolean; domainLimit: number }>(
    `select enabled, "domainLimit" from "CommunicationDomainSettings" where "tenantId" = $1`, [tenantId], client);
  // Missing row = disabled (WP-A: Communications keys default OFF); the limit defaults to 3 (I2).
  return { enabled: row?.enabled === true, domainLimit: row?.domainLimit ?? DEFAULT_DOMAIN_LIMIT };
}

/** The feature gate every Tenant Admin domain route applies after requireTenantAdmin. */
export async function assertDomainFeature(actor: DomainActor, client?: Queryable): Promise<{ tenantId: string; settings: DomainSettings }> {
  const tenantId = requireTenant(actor);
  if (!actor.isTenantAdmin && !actor.isPlatformAdmin) throw new DomainServiceError("FORBIDDEN");
  const settings = await getDomainSettings(tenantId, client);
  if (!settings.enabled) throw new DomainServiceError("FEATURE_DISABLED");
  return { tenantId, settings };
}

function iso(value: unknown): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

export function serializeDomainSummary(row: DomainRow) {
  return {
    id: row.id,
    domain: row.domain,
    displayDomain: row.displayDomain,
    mailFromDomain: row.mailFromDomain,
    state: row.state,
    dkimStatus: row.dkimStatus,
    mailFromStatus: row.mailFromStatus,
    verifiedAt: iso(row.verifiedAt),
    lastCheckedAt: iso(row.lastCheckedAt),
    nextCheckAt: iso(row.nextCheckAt),
    driftCodes: row.driftCodes ?? [],
    createdAt: iso(row.createdAt),
    // Always false in this slice: verification never enables sending (P2_PLAN §6).
    sendingAvailable: false,
  };
}

export async function getDomainSettingsForTenantAdmin(actor: DomainActor) {
  const tenantId = requireTenant(actor);
  if (!actor.isTenantAdmin && !actor.isPlatformAdmin) throw new DomainServiceError("FORBIDDEN");
  const settings = await getDomainSettings(tenantId);
  if (!settings.enabled) return { enabled: false };
  const used = await queryOne<{ count: number }>(`select count(*)::int as count from "CommunicationDomain" where "tenantId" = $1 and ${LIVE}`, [tenantId]);
  return { enabled: true, domainLimit: settings.domainLimit, used: used?.count ?? 0 };
}

export async function listDomainsForTenant(actor: DomainActor) {
  const { tenantId, settings } = await assertDomainFeature(actor);
  const rows = await query<DomainRow>(
    `select ${DOMAIN_COLUMNS} from "CommunicationDomain" d where d."tenantId" = $1 and d.${LIVE} order by d."createdAt" desc limit 100`, [tenantId]);
  return { enabled: true, domainLimit: settings.domainLimit, used: rows.length, domains: rows.map(serializeDomainSummary) };
}

async function loadDomain(tenantId: string, id: string, client?: Queryable): Promise<DomainRow> {
  if (typeof id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(id)) throw new DomainServiceError("DOMAIN_NOT_FOUND");
  const row = await queryOne<DomainRow>(`select ${DOMAIN_COLUMNS} from "CommunicationDomain" d where d."tenantId" = $1 and d.id = $2 and d.${LIVE}`, [tenantId, id], client);
  if (!row) throw new DomainServiceError("DOMAIN_NOT_FOUND");
  return row;
}

/** What the wizard shows about DKIM restarts (timed-out domains); `requested`/`code` only on a "Check again" reply. */
export type DkimRestartView = {
  lastRestartAt: string | null;
  nextAllowedAt: string | null;
  requested?: boolean;
  code?: string | null;
  retryAfterSeconds?: number | null;
};

function restartView(lastRestartAt: Date | null, now: Date, extra: Partial<DkimRestartView> = {}): DkimRestartView {
  const next = lastRestartAt ? new Date(lastRestartAt.getTime() + DKIM_RESTART_MIN_INTERVAL_MS) : null;
  return { lastRestartAt: lastRestartAt ? lastRestartAt.toISOString() : null, nextAllowedAt: next && next.getTime() > now.getTime() ? next.toISOString() : null, ...extra };
}

export function domainDetail(row: DomainRow, history: Array<Record<string, unknown>> = [], dkimRestart: DkimRestartView | null = null) {
  const tokens = Array.isArray(row.dkimTokens) ? row.dkimTokens : [];
  const records = tokens.length ? buildDnsRecords({ domain: row.domain, mailFromDomain: row.mailFromDomain, dkimTokens: tokens, dkimSigningHostedZone: row.dkimSigningHostedZone }) : [];
  return {
    ...serializeDomainSummary(row),
    recordsReady: records.length > 0,
    records: records.map(record => ({ ...record, status: recordStatus(record, row, row.dnsAdvisory) })),
    advisory: row.dnsAdvisory,
    advisoryAt: iso(row.dnsAdvisoryAt),
    lastErrorCode: row.lastErrorCode,
    verificationStartedAt: iso(row.verificationStartedAt),
    removalRequestedAt: iso(row.removalRequestedAt),
    history,
    dkimRestart,
  };
}

export async function getDomainForTenant(actor: DomainActor, id: string) {
  const { tenantId } = await assertDomainFeature(actor);
  const row = await loadDomain(tenantId, id);
  const history = await query<Record<string, unknown>>(
    `select kind, outcome, "errorCode", "fromState", "toState", "recordedAt" from "CommunicationDomainCheck"
     where "tenantId" = $1 and "domainId" = $2 order by "recordedAt" desc limit 20`, [tenantId, row.id]);
  const restart = row.state === "VERIFICATION_TIMED_OUT" ? restartView(await lastDkimRestartAt(tenantId, row.id), new Date()) : null;
  return domainDetail(row, history.map(entry => ({ ...entry, recordedAt: iso(entry.recordedAt) })), restart);
}

function newOpaqueId() {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  const bytes = randomBytes(12);
  return Array.from(bytes, byte => alphabet[byte % alphabet.length]).join("");
}

async function ensureSesTenant(client: Queryable, tenantId: string): Promise<{ id: string; sesTenantName: string }> {
  const existing = await client.query<{ id: string; sesTenantName: string }>(
    `select id, "sesTenantName" from "CommunicationSesTenant" where "tenantId" = $1 and "awsAccountId" = $2 and region = $3`, [tenantId, COMM_SES_ACCOUNT_ID, COMM_SES_REGION]);
  if (existing.rows[0]) return existing.rows[0];
  const opaqueId = newOpaqueId();
  const inserted = await client.query<{ id: string; sesTenantName: string }>(
    `insert into "CommunicationSesTenant" (id, "tenantId", "awsAccountId", region, "opaqueId", "sesTenantName")
     values ($1, $2, $3, $4, $5, $6) returning id, "sesTenantName"`,
    [randomUUID(), tenantId, COMM_SES_ACCOUNT_ID, COMM_SES_REGION, opaqueId, sesTenantNameFor(opaqueId)]);
  return inserted.rows[0];
}

/** Add a domain (Q4, Q5): normalized, limited, ownership-checked, audited, queued for the provisioner. */
export async function addDomainForTenant(actor: DomainActor, input: { domain?: unknown; mailFromPrefix?: unknown }) {
  const tenantId = requireTenant(actor);
  if (!actor.isTenantAdmin && !actor.isPlatformAdmin) throw new DomainServiceError("FORBIDDEN");
  const normalized = normalizeSendingDomain(input?.domain);
  if (!normalized.ok) throw new DomainServiceError(normalized.code);
  const prefix = normalizeMailFromPrefix(input?.mailFromPrefix);
  if (!prefix) throw new DomainServiceError("MAIL_FROM_PREFIX_INVALID");
  const { domain, displayDomain } = normalized.value;
  const mailFromDomain = mailFromDomainFor(domain, prefix);
  if (mailFromDomain.length > 253) throw new DomainServiceError("DOMAIN_INVALID");

  try {
    return await withTenantOwnerTransaction(tenantId, actor.id, async client => {
      // One add at a time per workspace, so the limit can't be passed by parallel requests.
      await client.query("select pg_advisory_xact_lock(hashtext($1))", [`comm-domain-tenant:${tenantId}`]);
      const settings = await getDomainSettings(tenantId, client);
      if (!settings.enabled) throw new DomainServiceError("FEATURE_DISABLED");
      const used = (await client.query<{ count: number }>(`select count(*)::int as count from "CommunicationDomain" where "tenantId" = $1 and ${LIVE}`, [tenantId])).rows[0]?.count ?? 0;
      if (used >= settings.domainLimit) throw new DomainServiceError("QUOTA_EXCEEDED");

      // Cross-workspace ownership read: the registry is platform scope (owner path). Only the stable
      // code leaves this function, never the owner.
      const candidates = [domain, ...parentDomains(domain)];
      const rows = (await client.query<OwnershipRow>(
        `select domain, scope, "tenantId" from "CommunicationDomainOwnership"
         where "awsAccountId" = $1 and region = $2 and (domain = any($3::text[]) or right(domain, length($4) + 1) = '.' || $4)`,
        [COMM_SES_ACCOUNT_ID, COMM_SES_REGION, candidates, domain])).rows;
      const claim = checkDomainClaim({ domain, tenantId, rows });
      if (claim !== "OK") throw new DomainServiceError(claim);

      const sesTenant = await ensureSesTenant(client, tenantId);
      const id = randomUUID();
      await client.query(
        `insert into "CommunicationDomain" (id, "tenantId", "sesTenantId", "awsAccountId", region, domain, "displayDomain", "mailFromDomain", state, "createdBy")
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'REQUESTED', $9)`,
        [id, tenantId, sesTenant.id, COMM_SES_ACCOUNT_ID, COMM_SES_REGION, domain, displayDomain, mailFromDomain, actor.id]);
      await client.query(
        `insert into "CommunicationDomainOwnership" ("awsAccountId", region, domain, scope, "tenantId", "domainId", "createdBy")
         values ($1, $2, $3, 'TENANT', $4, $5, $6)`,
        [COMM_SES_ACCOUNT_ID, COMM_SES_REGION, domain, tenantId, id, actor.id]);
      await client.query(
        `insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, "idempotencyKey", "createdBy")
         values ($1, $2, $3, 'PROVISION', $4, $5)`,
        [randomUUID(), tenantId, id, `provision:${id}`, actor.id]);
      await client.query(
        `insert into "CommunicationDomainCheck" (id, "tenantId", "domainId", kind, outcome, "toState", "actorUserId", observed)
         values ($1, $2, $3, 'PROVISION', 'REQUESTED', 'REQUESTED', $4, '{}'::jsonb)`,
        [randomUUID(), tenantId, id, actor.id]);
      await writeAuditRow(actor, {
        action: DOMAIN_AUDIT.ADDED,
        entityType: "CommunicationDomain",
        entityId: id,
        after: { domain, mailFromDomain, sesTenantName: sesTenant.sesTenantName },
      }, client);
      const row = await loadDomain(tenantId, id, client);
      return domainDetail(row);
    });
  } catch (error) {
    if (error instanceof DomainServiceError) throw error;
    const code = claimCodeFromDatabaseError(error);
    if (code && code !== "OK" && code !== "DOMAIN_ALREADY_ADDED") throw new DomainServiceError(code);
    // The live unique index: a parallel add of the same name in this workspace.
    if ((error as { code?: string; cause?: { error?: { code?: string } } })?.code === "23505" || String((error as Error)?.message ?? "").includes("CommunicationDomain_tenant_domain_live")) {
      throw new DomainServiceError("DOMAIN_ALREADY_ADDED");
    }
    throw error;
  }
}

/**
 * "Check now": live advisory DNS lookups (answered at once) plus moving the next SES check forward
 * (never a parallel check). Limited to once a minute per domain and 20 an hour per workspace.
 * On a VERIFICATION_TIMED_OUT domain ("Check again") it also queues a DKIM verification restart,
 * at most once per 6 hours per domain (DKIM_RESTART_MIN_INTERVAL_MS).
 */
export async function recheckDomainForTenant(actor: DomainActor, id: string, options: { resolver?: DnsResolverLike; now?: Date } = {}) {
  const { tenantId } = await assertDomainFeature(actor);
  const now = options.now ?? new Date();
  const row = await loadDomain(tenantId, id);
  if (!CHECKABLE_STATES.has(row.state)) {
    throw new DomainServiceError(row.state === "REQUESTED" || row.state === "PROVISIONING" ? "DOMAIN_RECORDS_NOT_READY" : "DOMAIN_NOT_CHECKABLE");
  }
  const tokens = Array.isArray(row.dkimTokens) ? row.dkimTokens : [];
  if (!tokens.length) throw new DomainServiceError("DOMAIN_RECORDS_NOT_READY");
  const usage = await queryOne<{ count: number; oldest: string | null }>(
    `select count(*)::int as count, min("recordedAt") as oldest from "CommunicationDomainCheck"
     where "tenantId" = $1 and kind = 'MANUAL_RECHECK' and "recordedAt" > $2`, [tenantId, new Date(now.getTime() - 3_600_000).toISOString()]);
  const decision = decideManualCheck({
    lastManualCheckAt: row.lastManualCheckAt ? new Date(row.lastManualCheckAt) : null,
    tenantChecksLastHour: usage?.count ?? 0,
    oldestTenantCheckInHour: usage?.oldest ? new Date(usage.oldest) : null,
    now,
  });
  if (!decision.allowed) throw new DomainServiceError(decision.code, decision.retryAfterSeconds);

  const records = buildDnsRecords({ domain: row.domain, mailFromDomain: row.mailFromDomain, dkimTokens: tokens, dkimSigningHostedZone: row.dkimSigningHostedZone });
  const advisory = await runDnsAdvisory({ domain: row.domain, records, resolver: options.resolver ?? createSystemResolver(), now });

  return withTenantOwnerTransaction(tenantId, actor.id, async client => {
    const locked = await client.query<{ state: string; lastManualCheckAt: string | null }>(
      `select state, "lastManualCheckAt" from "CommunicationDomain" where "tenantId" = $1 and id = $2 for update`, [tenantId, row.id]);
    const current = locked.rows[0];
    if (!current || !CHECKABLE_STATES.has(current.state)) throw new DomainServiceError("DOMAIN_NOT_CHECKABLE");
    // Re-decided under the row lock: two parallel "Check now" clicks make one check.
    const again = decideManualCheck({ lastManualCheckAt: current.lastManualCheckAt ? new Date(current.lastManualCheckAt) : null, tenantChecksLastHour: 0, now });
    if (!again.allowed) throw new DomainServiceError(again.code, again.retryAfterSeconds);
    let scheduled = false;
    if (SCHEDULED_STATES.has(current.state)) {
      const moved = await client.query(
        `update "CommunicationProvisioningJob" set "nextRunAt" = $3, "updatedAt" = $3
         where "tenantId" = $1 and "domainId" = $2 and state = 'PENDING' and kind = 'CHECK' and "nextRunAt" > $3`,
        [tenantId, row.id, now.toISOString()]);
      scheduled = (moved.rowCount ?? 0) > 0;
      if (!scheduled) {
        const open = await client.query(`select 1 from "CommunicationProvisioningJob" where "tenantId" = $1 and "domainId" = $2 and state in ('PENDING', 'CLAIMED')`, [tenantId, row.id]);
        if (!open.rowCount) {
          await client.query(
            `insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, "nextRunAt", "idempotencyKey", "createdBy")
             values ($1, $2, $3, 'CHECK', $4, $5, $6)`,
            [randomUUID(), tenantId, row.id, now.toISOString(), `manual-check:${row.id}:${now.getTime()}`, actor.id]);
        }
        scheduled = true;
      }
      await client.query(`update "CommunicationDomain" set "nextCheckAt" = least(coalesce("nextCheckAt", $3), $3) where "tenantId" = $1 and id = $2`, [tenantId, row.id, now.toISOString()]);
    }
    // DKIM verification restart ("Check again" after a timeout): bounded, recorded and audited.
    let dkimRestart: DkimRestartView | null = null;
    let restartHistory: DkimRestartHistory | null = null;
    if (current.state === "VERIFICATION_TIMED_OUT") {
      const nowIso = now.toISOString();
      const last = await lastDkimRestartAt(tenantId, row.id, client);
      const decision = decideDkimRestart({ lastRestartAt: last, now });
      if (!decision.allowed) {
        dkimRestart = restartView(last, now, { requested: false, code: decision.code, retryAfterSeconds: decision.retryAfterSeconds });
        restartHistory = { trigger: "TENANT", outcome: "NOT_REQUESTED", code: decision.code, at: nowIso };
      } else {
        const open = await client.query<{ id: string; state: string; kind: string }>(
          `select id, state, kind from "CommunicationProvisioningJob" where "tenantId" = $1 and "domainId" = $2 and state in ('PENDING', 'CLAIMED') for update`,
          [tenantId, row.id]);
        if (open.rows.some(job => job.state === "CLAIMED" || job.kind !== "CHECK")) {
          dkimRestart = restartView(last, now, { requested: false, code: "CHECK_IN_PROGRESS", retryAfterSeconds: 60 });
          restartHistory = { trigger: "TENANT", outcome: "NOT_REQUESTED", code: "CHECK_IN_PROGRESS", at: nowIso };
        } else {
          // A pending scheduled check gives way (one open job per domain).
          if (open.rowCount) {
            await client.query(
              `update "CommunicationProvisioningJob" set state = 'CANCELLED', "lastErrorCode" = 'SUPERSEDED_BY_DKIM_RESTART', "finishedAt" = $3, "updatedAt" = $3, "leaseExpiresAt" = null
               where "tenantId" = $1 and "domainId" = $2 and state = 'PENDING'`, [tenantId, row.id, nowIso]);
          }
          const jobId = randomUUID();
          await client.query(
            `insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, "nextRunAt", "idempotencyKey", "createdBy")
             values ($1, $2, $3, 'CHECK', $4, $5, $6)`,
            [jobId, tenantId, row.id, nowIso, tenantRestartJobKey(row.id, now), actor.id]);
          await client.query(`update "CommunicationDomain" set "nextCheckAt" = $3 where "tenantId" = $1 and id = $2`, [tenantId, row.id, nowIso]);
          scheduled = true;
          dkimRestart = restartView(now, now, { requested: true, code: null, retryAfterSeconds: null });
          restartHistory = { trigger: "TENANT", outcome: "REQUESTED", at: nowIso, jobId };
          await writeAuditRow(actor, {
            action: DOMAIN_AUDIT.DKIM_RESTART_REQUESTED, entityType: "CommunicationDomain", entityId: row.id,
            before: { state: current.state, dkimStatus: row.dkimStatus, lastRestartAt: last ? last.toISOString() : null },
            after: { domain: row.domain, jobId },
          }, client);
        }
      }
    }
    await client.query(
      `update "CommunicationDomain" set "dnsAdvisory" = $3::jsonb, "dnsAdvisoryAt" = $4, "lastManualCheckAt" = $4, "updatedAt" = $4
       where "tenantId" = $1 and id = $2`,
      [tenantId, row.id, JSON.stringify(advisory), now.toISOString()]);
    await client.query(
      `insert into "CommunicationDomainCheck" (id, "tenantId", "domainId", kind, outcome, "fromState", "toState", observed, "observedAt", "actorUserId")
       values ($1, $2, $3, 'MANUAL_RECHECK', 'REQUESTED', $4, $4, $5::jsonb, $6, $7)`,
      [randomUUID(), tenantId, row.id, current.state, JSON.stringify({
        advisory: { records: advisory.records.map(r => ({ key: r.key, status: r.status })), hints: advisory.hints },
        ...(restartHistory ? { dkimRestart: restartHistory } : {}),
      }), now.toISOString(), actor.id]);
    await writeAuditRow(actor, {
      action: DOMAIN_AUDIT.RECHECKED, entityType: "CommunicationDomain", entityId: row.id,
      after: { domain: row.domain, sesCheckScheduled: scheduled, ...(restartHistory ? { dkimRestart: restartHistory.outcome } : {}) },
    }, client);
    const updated = await loadDomain(tenantId, row.id, client);
    return { ...domainDetail(updated, [], dkimRestart), sesCheckScheduled: scheduled };
  });
}

/** At most one "Retry setup" per domain in this window (each retry makes a few AWS calls). */
export const DOMAIN_SETUP_RETRY_MIN_INTERVAL_MS = 5 * 60_000;

/**
 * "Retry setup" on a domain whose setup failed (state FAILED), for example after the provisioner's
 * AWS permissions were fixed (15 Dec 2026: SES authorises GetTenant for a tenant that doesn't exist
 * yet against "*", which the first A2 policy didn't allow, so the first real setup failed
 * SES_ACCESS_DENIED). Before this, a FAILED domain could not be retried, re-added (it still counts as
 * live) or removed by the workspace.
 *
 * It queues a fresh PROVISION job and moves the domain back to REQUESTED. The provisioner's steps are
 * idempotent: they reuse what already exists in SES (only when its tags say it is ours, else
 * REVIEW_REQUIRED) and create what is missing. Bounded: only FAILED domains, never while a job is
 * open (one open job per domain), at most one retry per DOMAIN_SETUP_RETRY_MIN_INTERVAL_MS (the first retry is never delayed). Recorded in
 * the append-only history and audited (COMMUNICATION_DOMAIN_SETUP_RETRIED).
 */
export async function retryDomainSetupForTenant(actor: DomainActor, id: string, options: { now?: Date } = {}) {
  const { tenantId } = await assertDomainFeature(actor);
  if (!actor.isTenantAdmin && !actor.isPlatformAdmin) throw new DomainServiceError("FORBIDDEN");
  const now = options.now ?? new Date();
  const nowIso = now.toISOString();
  return withTenantOwnerTransaction(tenantId, actor.id, async client => {
    const locked = await client.query<{ state: string; lastErrorCode: string | null; domain: string }>(
      `select state, "lastErrorCode", domain from "CommunicationDomain" where "tenantId" = $1 and id = $2 and ${LIVE} for update`, [tenantId, id]);
    const current = locked.rows[0];
    if (!current) throw new DomainServiceError("DOMAIN_NOT_FOUND");
    if (current.state !== "FAILED") throw new DomainServiceError("DOMAIN_NOT_RETRYABLE");
    const open = await client.query(
      `select 1 from "CommunicationProvisioningJob" where "tenantId" = $1 and "domainId" = $2 and state in ('PENDING', 'CLAIMED')`, [tenantId, id]);
    if (open.rowCount) throw new DomainServiceError("SETUP_IN_PROGRESS");
    const last = await client.query<{ createdAt: string | Date | null }>(
      `select max("createdAt") as "createdAt" from "CommunicationProvisioningJob"
       where "tenantId" = $1 and "domainId" = $2 and kind = 'PROVISION' and "idempotencyKey" like 'provision-retry:%'`, [tenantId, id]);
    const lastAt = last.rows[0]?.createdAt ? new Date(last.rows[0].createdAt) : null;
    if (lastAt && now.getTime() - lastAt.getTime() < DOMAIN_SETUP_RETRY_MIN_INTERVAL_MS) {
      throw new DomainServiceError("RETRY_TOO_SOON", Math.max(1, Math.ceil((lastAt.getTime() + DOMAIN_SETUP_RETRY_MIN_INTERVAL_MS - now.getTime()) / 1000)));
    }
    const jobId = randomUUID();
    await client.query(
      `insert into "CommunicationProvisioningJob" (id, "tenantId", "domainId", kind, "nextRunAt", "idempotencyKey", "createdBy", "createdAt", "updatedAt")
       values ($1, $2, $3, 'PROVISION', $4, $5, $6, $4, $4)`,
      [jobId, tenantId, id, nowIso, `provision-retry:${id}:${now.getTime()}`, actor.id]);
    await client.query(
      `update "CommunicationDomain" set state = 'REQUESTED', "lastErrorCode" = null, "nextCheckAt" = null, "updatedAt" = $3 where "tenantId" = $1 and id = $2`,
      [tenantId, id, nowIso]);
    await client.query(
      `insert into "CommunicationDomainCheck" (id, "tenantId", "domainId", kind, outcome, "fromState", "toState", "actorUserId", observed)
       values ($1, $2, $3, 'PROVISION', 'REQUESTED', 'FAILED', 'REQUESTED', $4, $5::jsonb)`,
      [randomUUID(), tenantId, id, actor.id, JSON.stringify({ retry: true, previousErrorCode: current.lastErrorCode, jobId })]);
    await writeAuditRow(actor, {
      action: DOMAIN_AUDIT.SETUP_RETRIED, entityType: "CommunicationDomain", entityId: id,
      before: { state: "FAILED", lastErrorCode: current.lastErrorCode },
      after: { state: "REQUESTED", domain: current.domain, jobId },
    }, client);
    const row = await loadDomain(tenantId, id, client);
    return domainDetail(row);
  });
}

/** Removal is a manual admin step (Q3): this only records the request and stops checks. */
export async function requestDomainRemovalForTenant(actor: DomainActor, id: string, input: { reason?: unknown } = {}) {
  const { tenantId } = await assertDomainFeature(actor);
  const reason = typeof input.reason === "string" ? input.reason.trim().slice(0, 500) : "";
  return withTenantOwnerTransaction(tenantId, actor.id, async client => {
    const locked = await client.query<{ id: string; state: string; domain: string }>(
      `select id, state, domain from "CommunicationDomain" where "tenantId" = $1 and id = $2 and ${LIVE} for update`, [tenantId, id]);
    const current = locked.rows[0];
    if (!current) throw new DomainServiceError("DOMAIN_NOT_FOUND");
    if (current.state === "REMOVAL_REQUESTED") throw new DomainServiceError("DOMAIN_REMOVAL_ALREADY_REQUESTED");
    const now = new Date().toISOString();
    await client.query(
      `update "CommunicationDomain" set state = 'REMOVAL_REQUESTED', "removalRequestedAt" = $3, "removalRequestedBy" = $4, "nextCheckAt" = null, "updatedAt" = $3
       where "tenantId" = $1 and id = $2`, [tenantId, id, now, actor.id]);
    await client.query(
      `update "CommunicationProvisioningJob" set state = 'CANCELLED', "lastErrorCode" = 'DOMAIN_REMOVAL_REQUESTED', "finishedAt" = $3, "updatedAt" = $3, "leaseExpiresAt" = null
       where "tenantId" = $1 and "domainId" = $2 and state in ('PENDING', 'CLAIMED')`, [tenantId, id, now]);
    await client.query(
      `insert into "CommunicationDomainCheck" (id, "tenantId", "domainId", kind, outcome, "fromState", "toState", observed, "actorUserId")
       values ($1, $2, $3, 'MANUAL_RECHECK', 'REQUESTED', $4, 'REMOVAL_REQUESTED', '{"removalRequested":true}'::jsonb, $5)`,
      [randomUUID(), tenantId, id, current.state, actor.id]);
    await writeAuditRow(actor, {
      action: DOMAIN_AUDIT.REMOVAL_REQUESTED, entityType: "CommunicationDomain", entityId: id,
      before: { state: current.state }, after: { state: "REMOVAL_REQUESTED", domain: current.domain, reason: reason || null },
    }, client);
    const row = await loadDomain(tenantId, id, client);
    return domainDetail(row);
  });
}

// ---------------------------------------------------------------------------------------------
// Super Admin: read-only list and the per-workspace switch and limit (Q4).
// ---------------------------------------------------------------------------------------------

/** Read-only, cross-workspace (owner path). No AWS credentials or secrets exist to leak here. */
export async function listDomainsForPlatform() {
  const tenants = await queryAsSystem<{ tenantId: string; tenantName: string; enabled: boolean; domainLimit: number; domainCount: number; sesTenantName: string | null }>(
    `select t.id as "tenantId", t.name as "tenantName", coalesce(s.enabled, false) as enabled, coalesce(s."domainLimit", 3) as "domainLimit",
            (select count(*)::int from "CommunicationDomain" d where d."tenantId" = t.id and d.state <> 'REMOVED') as "domainCount",
            (select st."sesTenantName" from "CommunicationSesTenant" st where st."tenantId" = t.id limit 1) as "sesTenantName"
       from "Tenant" t left join "CommunicationDomainSettings" s on s."tenantId" = t.id
      order by coalesce(s.enabled, false) desc, t.name asc limit 500`);
  const domains = await queryAsSystem<{ id: string; tenantId: string; tenantName: string; domain: string; state: string } & Record<string, unknown>>(
    `select d.id, d."tenantId", t.name as "tenantName", d.domain, d."displayDomain", d."mailFromDomain", d.state, d."dkimStatus", d."mailFromStatus",
            d."verifiedAt", d."lastCheckedAt", d."nextCheckAt", d."driftCodes", d."lastErrorCode", d."createdAt", d."removalRequestedAt",
            st."sesTenantName", st.state as "sesTenantState"
       from "CommunicationDomain" d join "Tenant" t on t.id = d."tenantId"
       join "CommunicationSesTenant" st on st."tenantId" = d."tenantId" and st.id = d."sesTenantId"
      where d.state <> 'REMOVED' order by d."createdAt" desc limit 500`);
  return {
    tenants,
    domains: domains.map(row => ({ ...row, verifiedAt: iso(row.verifiedAt), lastCheckedAt: iso(row.lastCheckedAt), nextCheckAt: iso(row.nextCheckAt), createdAt: iso(row.createdAt), removalRequestedAt: iso(row.removalRequestedAt) })),
  };
}

export async function setDomainSettingsForPlatform(admin: { id: string; isPlatformAdmin?: boolean }, input: { tenantId?: unknown; enabled?: unknown; domainLimit?: unknown }, context: { requestId?: string | null; sourceIp?: string | null } = {}) {
  if (!admin?.isPlatformAdmin) throw new DomainServiceError("FORBIDDEN");
  const tenantId = typeof input.tenantId === "string" ? input.tenantId.trim() : "";
  // The limit is optional: when left out it stays as it is (3 for a workspace never set, input I2).
  const given = input.domainLimit === undefined || input.domainLimit === null ? null : input.domainLimit;
  if (given !== null && (typeof given !== "number" || !Number.isInteger(given) || given < 0 || given > MAX_DOMAIN_LIMIT)) throw new DomainServiceError("INVALID_SETTINGS");
  if (!tenantId || typeof input.enabled !== "boolean") throw new DomainServiceError("INVALID_SETTINGS");
  const enabled = input.enabled;
  return withPlatformAdminTransaction(admin, { tenantId }, async tx => {
    const tenant = await tx.query(`select id from "Tenant" where id = $1`, [tenantId]);
    if (!tenant.rowCount) throw new DomainServiceError("TENANT_NOT_FOUND");
    const before = await getDomainSettings(tenantId, tx);
    const limit = given ?? before.domainLimit;
    await tx.query(
      `insert into "CommunicationDomainSettings" ("tenantId", enabled, "domainLimit", "updatedBy", "updatedAt")
       values ($1, $2, $3, $4, now())
       on conflict ("tenantId") do update set enabled = excluded.enabled, "domainLimit" = excluded."domainLimit", "updatedBy" = excluded."updatedBy", "updatedAt" = now()`,
      [tenantId, enabled, limit, admin.id]);
    const after = { enabled, domainLimit: limit };
    await writePlatformAuditRow(tx, {
      actor: { kind: "PLATFORM_ADMIN", userId: admin.id },
      action: DOMAIN_AUDIT.SETTINGS_CHANGED,
      target: { type: "TENANT", id: tenantId, tenantId },
      before, after, channel: "HTTP", requestId: context.requestId ?? null, sourceIp: context.sourceIp ?? null,
    }, { authorityClient: tx });
    await writePlatformTenantCopy(tx, admin.id, tenantId, { action: DOMAIN_AUDIT.SETTINGS_CHANGED, entityType: "CommunicationDomainSettings", entityId: tenantId, before, after });
    return { tenantId, ...after };
  });
}
