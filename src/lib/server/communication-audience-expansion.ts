import { createHash, randomUUID } from "crypto";
import { hostname } from "os";
import { withTransaction } from "@/lib/db/transaction";
import { queryAsSystem, type Queryable } from "@/lib/db/query";
import { redactForLog } from "@/lib/log-redaction";
import { getCurrentUserById } from "@/lib/repositories/auth-admin-postgres";
import { loadEffectivePurposes } from "@/lib/server/comm-preferences";
import { campaignRightsFor } from "@/lib/communication-campaigns/state-machine";
import {
  AUDIENCE_DEFAULT_LEASE_MS,
  AUDIENCE_SNAPSHOT_RECORD_CEILING,
  boundedChunkSize,
  emptyReasonCounts,
  reasonForRefusal,
  refusedFields,
  EXCLUSION_REASONS,
  type AudienceHoldReason,
  type ExclusionReason,
  type FrozenAudienceDefinition,
} from "@/lib/communication-audiences/definition";
import { groupChunk, mergeAddress, planChunk, type AudienceCandidate, type ChunkPlan, type EntityRef, type ExistingAddressRow } from "@/lib/communication-audiences/dedupe";
import {
  AudienceSourceError,
  fieldAccessFor,
  hydrateCandidates,
  loadAddressEligibility,
  normalizeAddress,
  opportunityLeads,
  readLiveIds,
  sourceStillExists,
  type AudienceUser,
  type ResolvedSource,
} from "@/lib/server/communication-audience-records";

// Communications P3 WP-3D (P3_PLAN §6.4, §6.5; spec §14; P3-Q9): the two audience jobs WP-3F calls.
//
//   buildSnapshotChunk / processDueAudienceSnapshots
//       SNAPSHOT policy: expands the frozen definition into run-independent snapshot members (record ids,
//       never addresses) under the AUTHOR's record scope, one bounded keyset chunk at a time, under a lease
//       with a generation fence, with a chained membership hash. READY is frozen by the database.
//
//   expandRunChunk / processDueAudienceExpansions
//       One run: reads the audience in keyset order (DYNAMIC: the frozen filters re-evaluated now; SNAPSHOT:
//       the READY snapshot's members, each re-checked for visibility), under the EXECUTION OWNER's record
//       scope; writes one recipient row per (run, channel, normalised address) with its eligibility and
//       reason, and an exclusion row for every record without one; re-checks consent and suppression (Q9:
//       re-checked at send — WP-3F/WP-J check them again at enqueue and claim); keeps the eligible count
//       against the approved cap and HOLDS the run (AUDIENCE_CAP_EXCEEDED) instead of truncating it.
//
// Bounds: a chunk is at most 1,000 records (boundedChunkSize); every statement in a chunk is bounded by the
// chunk; nothing loads an audience or a run whole (the final counts are SQL aggregates). Restarts continue
// from the cursor. A chunk is applied in one transaction that first locks the run (or snapshot) row and
// re-checks the lease owner, the generation and the cursor, so a worker whose lease was taken over writes
// nothing (LEASE_LOST) and a chunk is never applied twice.
//
// Nothing here sends: no send intent, outbox row, credit reservation or provider call. A finished run stays
// EXPANDING with cursor.phase = 'EXPANDED'; WP-3F moves it to DISPATCHING and dispatches only after that
// (and, for a dynamic audience, only when it was not held). Jobs are NOT registered here: see the WP-3D report
// for the exact job-registry.ts / scripts/worker.ts entries.

export type AudienceJobOptions = { leaseOwner?: string; chunkSize?: number; leaseMs?: number };

const DEFAULT_OWNER = `${hostname()}:${process.pid}:${randomUUID().slice(0, 8)}`;

function leaseMsOf(value: unknown) {
  const n = Math.trunc(Number(value));
  return Number.isFinite(n) && n >= 5_000 && n <= 900_000 ? n : AUDIENCE_DEFAULT_LEASE_MS;
}

/** Error class and message only, for redactForLog (never record data or addresses). */
function failureText(error: unknown): string {
  return (error instanceof Error ? `${error.name}: ${error.message}` : String(error)).slice(0, 300);
}

// ---------------------------------------------------------------------------------------------
// Shared: definition and execution owner
// ---------------------------------------------------------------------------------------------
type DefinitionRecord = { id: string; versionId: string; createdBy: string; definition: FrozenAudienceDefinition };

async function loadDefinition(tx: Queryable, tenantId: string, where: { versionId?: string; id?: string }): Promise<DefinitionRecord | null> {
  const column = where.id ? "id" : '"versionId"';
  return (await tx.query<DefinitionRecord>(
    `select id, "versionId", "createdBy", definition from "MarketingCampaignAudienceDefinition" where "tenantId" = $1 and ${column} = $2`,
    [tenantId, where.id ?? where.versionId])).rows[0] ?? null;
}

export type AudienceOwner = AudienceUser & { status?: string | null; deletedAt?: string | null };

/**
 * The person whose record scope and field permissions an expansion uses (plan §6.1 "execution owner"):
 * active, in this workspace, and still holding "Email campaigns: Manage". Otherwise the hold reason.
 */
export async function loadExecutionOwner(tenantId: string, userId: string | null): Promise<{ owner: AudienceOwner } | { hold: AudienceHoldReason }> {
  if (!userId) return { hold: "OWNER_INACTIVE" };
  const user = (await getCurrentUserById(userId)) as AudienceOwner | null;
  if (!user || user.tenantId !== tenantId || user.deletedAt || (user.status ?? "ACTIVE") !== "ACTIVE") return { hold: "OWNER_INACTIVE" };
  if (!campaignRightsFor(user).manage) return { hold: "OWNER_FORBIDDEN" };
  return { owner: user };
}

function ownerFieldHold(owner: AudienceUser, definition: FrozenAudienceDefinition): AudienceHoldReason | null {
  return refusedFields(definition.fields ?? [], fieldAccessFor(owner)).length ? "FIELD_NOT_PERMITTED" : null;
}

function resolvedOf(definition: FrozenAudienceDefinition): ResolvedSource {
  return { module: definition.module, filters: definition.filters ?? null, staticListId: definition.staticListId ?? null };
}

// ---------------------------------------------------------------------------------------------
// Snapshots (SNAPSHOT policy)
// ---------------------------------------------------------------------------------------------
type SnapshotClaim = {
  id: string; campaignId: string; versionId: string; definitionId: string; recordModule: "LEAD" | "OPPORTUNITY";
  cursor: string | null; generation: number; chunkSize: number; chunks: number; memberCount: number; membershipHash: string | null;
};

export type SnapshotChunkResult =
  | { state: "BUILDING"; members: number; chunk: number }
  | { state: "READY"; members: number; membershipHash: string }
  | { state: "FAILED"; reason: string }
  | { state: "NOT_CLAIMED" }
  | { state: "LEASE_LOST" };

/** sha256(previous || "\n" || ids joined by "\n"): order- and chunk-sensitive, so any change shows. */
export function chainMembershipHash(previous: string | null, ids: readonly string[]): string {
  return createHash("sha256").update(`${previous ?? ""}\n${ids.join("\n")}`, "utf8").digest("hex");
}

async function claimSnapshot(tenantId: string, snapshotId: string, leaseOwner: string, leaseMs: number): Promise<SnapshotClaim | null> {
  return withTransaction({ id: "", tenantId }, async tx => (await tx.query<SnapshotClaim>(
    `update "MarketingCampaignAudienceSnapshot"
        set "leaseOwner" = $3, "leaseUntil" = now() + ($4::int * interval '1 millisecond'),
            generation = case when "leaseOwner" = $3 and "leaseUntil" > now() then generation else generation + 1 end,
            status = 'BUILDING', "startedAt" = coalesce("startedAt", now())
      where "tenantId" = $1 and id = $2 and status in ('PENDING', 'BUILDING')
        and ("leaseUntil" is null or "leaseUntil" < now() or "leaseOwner" = $3)
      returning id, "campaignId", "versionId", "definitionId", "recordModule", cursor, generation, "chunkSize", chunks, "memberCount", "membershipHash"`,
    [tenantId, snapshotId, leaseOwner, leaseMs])).rows[0] ?? null);
}

async function failSnapshot(tenantId: string, claim: SnapshotClaim, leaseOwner: string, reason: string): Promise<SnapshotChunkResult> {
  const updated = await withTransaction({ id: "", tenantId }, async tx => (await tx.query(
    `update "MarketingCampaignAudienceSnapshot" set status = 'FAILED', "statusReason" = $5, "leaseOwner" = null, "leaseUntil" = null
      where "tenantId" = $1 and id = $2 and generation = $3 and "leaseOwner" = $4 and status = 'BUILDING'`,
    [tenantId, claim.id, claim.generation, leaseOwner, reason])).rowCount);
  return updated ? { state: "FAILED", reason } : { state: "LEASE_LOST" };
}

/** Builds one bounded chunk of a snapshot (claiming or renewing its lease). */
export async function buildSnapshotChunk(input: { tenantId: string; snapshotId: string } & AudienceJobOptions): Promise<SnapshotChunkResult> {
  const leaseOwner = input.leaseOwner ?? DEFAULT_OWNER;
  const leaseMs = leaseMsOf(input.leaseMs);
  const claim = await claimSnapshot(input.tenantId, input.snapshotId, leaseOwner, leaseMs);
  if (!claim) return { state: "NOT_CLAIMED" };
  const definition = await withTransaction({ id: "", tenantId: input.tenantId }, tx => loadDefinition(tx, input.tenantId, { id: claim.definitionId }));
  if (!definition) return failSnapshot(input.tenantId, claim, leaseOwner, "AUDIENCE_DEFINITION_MISSING");
  // The snapshot is what the author (the person who froze the definition) could see.
  const loaded = await loadExecutionOwner(input.tenantId, definition.createdBy);
  if ("hold" in loaded) return failSnapshot(input.tenantId, claim, leaseOwner, loaded.hold);
  const owner = loaded.owner;
  const fieldHold = ownerFieldHold(owner, definition.definition);
  if (fieldHold) return failSnapshot(input.tenantId, claim, leaseOwner, fieldHold);
  const chunkSize = boundedChunkSize(claim.chunkSize);
  let page: { ids: string[] };
  try {
    if (!claim.cursor && !(await withTransaction({ id: owner.id, tenantId: input.tenantId }, tx => sourceStillExists(tx, input.tenantId, definition.definition.source)))) {
      return failSnapshot(input.tenantId, claim, leaseOwner, "AUDIENCE_SOURCE_UNAVAILABLE");
    }
    page = await readLiveIds(owner, resolvedOf(definition.definition), claim.cursor, chunkSize);
  } catch (error) {
    if (error instanceof AudienceSourceError) return failSnapshot(input.tenantId, claim, leaseOwner, "AUDIENCE_SOURCE_UNAVAILABLE");
    throw error;
  }
  return withTransaction({ id: owner.id, tenantId: input.tenantId, roleId: owner.roleId ?? null }, async tx => {
    const current = (await tx.query<{ generation: number; leaseOwner: string | null; live: boolean; status: string; cursor: string | null }>(
      `select generation, "leaseOwner", ("leaseUntil" > now()) as live, status, cursor from "MarketingCampaignAudienceSnapshot"
        where "tenantId" = $1 and id = $2 for update`, [input.tenantId, claim.id])).rows[0];
    if (!current || current.status !== "BUILDING" || current.leaseOwner !== leaseOwner || current.generation !== claim.generation || !current.live || (current.cursor ?? null) !== (claim.cursor ?? null)) {
      return { state: "LEASE_LOST" } as const;
    }
    const ids = page.ids;
    const leads = claim.recordModule === "OPPORTUNITY" ? await opportunityLeads(tx, input.tenantId, ids) : new Map(ids.map(id => [id, id]));
    let inserted = 0;
    if (ids.length) {
      inserted = (await tx.query(
        `insert into "MarketingCampaignAudienceSnapshotMember" (id, "tenantId", "snapshotId", "entityType", "entityId", "leadId")
         select gen_random_uuid()::text, $1, $2, $3, m."entityId", m."leadId" from unnest($4::text[], $5::text[]) as m("entityId", "leadId")
         on conflict ("snapshotId", "entityId") do nothing`,
        [input.tenantId, claim.id, claim.recordModule, ids, ids.map(id => leads.get(id) ?? null)])).rowCount ?? 0;
    }
    const members = claim.memberCount + inserted;
    const hash = ids.length ? chainMembershipHash(claim.membershipHash, ids) : (claim.membershipHash ?? chainMembershipHash(null, []));
    const done = ids.length < chunkSize;
    if (members > AUDIENCE_SNAPSHOT_RECORD_CEILING) {
      await tx.query(
        `update "MarketingCampaignAudienceSnapshot" set status = 'FAILED', "statusReason" = 'SNAPSHOT_TOO_LARGE', "leaseOwner" = null, "leaseUntil" = null
          where "tenantId" = $1 and id = $2 and generation = $3`, [input.tenantId, claim.id, claim.generation]);
      return { state: "FAILED", reason: "SNAPSHOT_TOO_LARGE" } as const;
    }
    await tx.query(
      `update "MarketingCampaignAudienceSnapshot"
          set cursor = $4, chunks = chunks + 1, "memberCount" = $5, "membershipHash" = $6,
              status = case when $7 then 'READY' else 'BUILDING' end,
              "completedAt" = case when $7 then now() else null end,
              "leaseOwner" = case when $7 then null else "leaseOwner" end,
              "leaseUntil" = case when $7 then null else now() + ($8::int * interval '1 millisecond') end
        where "tenantId" = $1 and id = $2 and generation = $3`,
      [input.tenantId, claim.id, claim.generation, ids.at(-1) ?? claim.cursor, members, hash, done, leaseMs]);
    return done ? { state: "READY", members, membershipHash: hash } as const : { state: "BUILDING", members, chunk: claim.chunks + 1 } as const;
  });
}

/** Worker job: builds due snapshots across workspaces, chunk by chunk, within a time budget. */
export async function processDueAudienceSnapshots(options: AudienceJobOptions & { limit?: number; timeBudgetMs?: number } = {}) {
  const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 5)));
  const deadline = Date.now() + Math.max(1_000, Math.min(240_000, options.timeBudgetMs ?? 45_000));
  // Cross-workspace discovery only (owner path, ids only); every chunk then runs in its workspace's transaction.
  const due = await queryAsSystem<{ id: string; tenantId: string }>(
    `select s.id, s."tenantId" from "MarketingCampaignAudienceSnapshot" s
       join "Tenant" t on t.id = s."tenantId" and t.status = 'ACTIVE'
      where s.status in ('PENDING', 'BUILDING') and (s."leaseUntil" is null or s."leaseUntil" < now())
      order by s."createdAt" limit $1`, [limit]);
  const summary = { snapshots: 0, chunks: 0, ready: 0, failed: 0 };
  for (const row of due) {
    summary.snapshots += 1;
    try {
      for (;;) {
        const result = await buildSnapshotChunk({ tenantId: row.tenantId, snapshotId: row.id, ...options });
        if (result.state === "BUILDING") { summary.chunks += 1; if (Date.now() > deadline) break; continue; }
        if (result.state === "READY") { summary.chunks += 1; summary.ready += 1; }
        if (result.state === "FAILED") summary.failed += 1;
        break;
      }
    } catch (error) {
      console.error("Audience snapshot chunk failed", { tenantId: row.tenantId, snapshotId: row.id, error: redactForLog(failureText(error)) });
    }
    if (Date.now() > deadline) break;
  }
  return summary;
}

// ---------------------------------------------------------------------------------------------
// Run expansion
// ---------------------------------------------------------------------------------------------
type RunClaim = { id: string; campaignId: string; versionId: string; executionOwnerId: string | null; generation: number; cursor: RunCursor | null };

export type RunCursor = {
  phase: "EXPANDING" | "EXPANDED" | "HELD";
  afterId: string | null;
  chunks: number;
  records: number;
  eligible: number;
  chunkSize: number;
  recordExclusions: Partial<Record<ExclusionReason, number>>;
  definitionHash?: string;
  snapshotId?: string | null;
};

export type ExpansionChunkResult =
  | { state: "EXPANDING"; chunk: number; records: number; eligible: number }
  | { state: "EXPANDED"; counts: Record<string, number>; reasons: Record<ExclusionReason, number> }
  | { state: "HELD"; reason: AudienceHoldReason }
  | { state: "WAITING"; reason: "SNAPSHOT_NOT_READY" }
  | { state: "NOT_CLAIMED" }
  | { state: "LEASE_LOST" };

async function claimRun(tenantId: string, runId: string, leaseOwner: string, leaseMs: number): Promise<RunClaim | null> {
  return withTransaction({ id: "", tenantId }, async tx => (await tx.query<RunClaim>(
    `update "MarketingCampaignRun" r
        set "leaseOwner" = $3, "leaseUntil" = now() + ($4::int * interval '1 millisecond'),
            generation = case when r."leaseOwner" = $3 and r."leaseUntil" > now() then r.generation else r.generation + 1 end,
            status = 'EXPANDING', "startedAt" = coalesce(r."startedAt", now()), "updatedAt" = now()
       from "MarketingCampaign" c
      where r."tenantId" = $1 and r.id = $2 and c."tenantId" = r."tenantId" and c.id = r."campaignId"
        and c.engine = 'COMM_V1' and c.status = 'RUNNING'
        and r.status in ('PENDING', 'EXPANDING') and coalesce(r.cursor->>'phase', '') not in ('EXPANDED', 'HELD')
        and (r."leaseUntil" is null or r."leaseUntil" < now() or r."leaseOwner" = $3)
      returning r.id, r."campaignId", r."versionId", r."executionOwnerId", r.generation, r.cursor`,
    [tenantId, runId, leaseOwner, leaseMs])).rows[0] ?? null);
}

async function holdRun(tenantId: string, claim: RunClaim, leaseOwner: string, reason: AudienceHoldReason, extra: Record<string, unknown> = {}): Promise<ExpansionChunkResult> {
  const cursor = { ...(claim.cursor ?? {}), phase: "HELD", heldReason: reason, ...extra };
  const updated = await withTransaction({ id: "", tenantId }, async tx => (await tx.query(
    `update "MarketingCampaignRun" set status = 'HELD', "statusReason" = $5, cursor = $6::jsonb, "leaseOwner" = null, "leaseUntil" = null, "updatedAt" = now()
      where "tenantId" = $1 and id = $2 and generation = $3 and "leaseOwner" = $4 and status = 'EXPANDING'`,
    [tenantId, claim.id, claim.generation, leaseOwner, reason, JSON.stringify(cursor)])).rowCount);
  return updated ? { state: "HELD", reason } : { state: "LEASE_LOST" };
}

async function releaseRun(tenantId: string, claim: RunClaim, leaseOwner: string) {
  await withTransaction({ id: "", tenantId }, tx => tx.query(
    `update "MarketingCampaignRun" set "leaseOwner" = null, "leaseUntil" = null, "updatedAt" = now()
      where "tenantId" = $1 and id = $2 and generation = $3 and "leaseOwner" = $4`, [tenantId, claim.id, claim.generation, leaseOwner]));
}

type MetadataEntity = { type: "LEAD" | "OPPORTUNITY"; id: string; leadId: string | null; at: string | null };

async function loadExistingRows(tx: Queryable, tenantId: string, runId: string, addresses: string[]): Promise<Map<string, ExistingAddressRow>> {
  if (!addresses.length) return new Map();
  const rows = (await tx.query<{ id: string; normalizedAddress: string; entityType: "LEAD" | "OPPORTUNITY"; entityId: string; eligibility: string; metadata: Record<string, any> | null }>(
    `select id, "normalizedAddress", "entityType", "entityId", eligibility, metadata from "MarketingCampaignRecipient"
      where "tenantId" = $1 and "runId" = $2 and channel = 'EMAIL' and "normalizedAddress" = any($3::text[])`, [tenantId, runId, addresses])).rows;
  return new Map(rows.map(row => {
    const metadata = row.metadata ?? {};
    const entities: EntityRef[] = Array.isArray(metadata.entities) ? (metadata.entities as MetadataEntity[]).map(item => ({ type: item.type, id: item.id, leadId: item.leadId ?? null, at: item.at ?? null })) : [];
    const winner = entities.find(entity => entity.type === row.entityType && entity.id === row.entityId)
      ?? { type: row.entityType, id: row.entityId, leadId: metadata.leadId ?? null, at: metadata.at ?? null };
    return [row.normalizedAddress, { id: row.id, normalizedAddress: row.normalizedAddress, winner, entities: entities.length ? entities : [winner], entityCount: Number(metadata.entityCount ?? 1), eligible: row.eligibility === "ELIGIBLE" }];
  }));
}

/** Writes one chunk plan (exclusions, new address rows, re-linked/updated rows). Every statement is chunk-bounded. */
async function writePlan(tx: Queryable, ctx: { tenantId: string; campaignId: string; runId: string }, plan: ChunkPlan, recipientIds: Map<string, string | null>) {
  if (plan.recordExclusions.length) {
    await tx.query(
      `insert into "MarketingCampaignAudienceExclusion" (id, "tenantId", "campaignId", "runId", channel, "entityType", "entityId", reason, "addressHash")
       select gen_random_uuid()::text, $1, $2, $3, 'EMAIL', x."entityType", x."entityId", x.reason, x."addressHash"
         from unnest($4::text[], $5::text[], $6::text[], $7::text[]) as x("entityType", "entityId", reason, "addressHash")
       on conflict ("runId", "entityType", "entityId") do nothing`,
      [ctx.tenantId, ctx.campaignId, ctx.runId, plan.recordExclusions.map(item => item.entityType), plan.recordExclusions.map(item => item.entityId),
        plan.recordExclusions.map(item => item.reason), plan.recordExclusions.map(item => item.addressHash)]);
  }
  const metadataOf = (write: ChunkPlan["addressWrites"][number]) => JSON.stringify({
    addressHash: write.hash, leadId: write.merge.winner.leadId, at: write.merge.winner.at,
    entities: write.merge.entities.map(entity => ({ type: entity.type, id: entity.id, leadId: entity.leadId, at: entity.at })),
    entityCount: write.merge.entityCount,
  });
  const inserts = plan.addressWrites.filter(write => write.kind === "insert");
  if (inserts.length) {
    const result = await tx.query(
      `insert into "MarketingCampaignRecipient" (id, "tenantId", "campaignId", "entityType", "entityId", recipient, status, metadata, "runId", channel,
                                                 "normalizedAddress", eligibility, "exclusionReason", "recipientId", "stepOrder")
       select gen_random_uuid()::text, $1, $2, x."entityType", x."entityId", x.address, x.status, x.metadata::jsonb, $3, 'EMAIL',
              x.address, x.eligibility, x.reason, x."recipientId", 1
         from unnest($4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[], $11::text[])
              as x("entityType", "entityId", address, status, eligibility, reason, metadata, "recipientId")
       on conflict ("runId", channel, "normalizedAddress") where "runId" is not null do nothing`,
      [ctx.tenantId, ctx.campaignId, ctx.runId, inserts.map(w => w.merge.winner.type), inserts.map(w => w.merge.winner.id), inserts.map(w => w.normalized),
        inserts.map(w => (w.eligible ? "READY" : "EXCLUDED")), inserts.map(w => (w.eligible ? "ELIGIBLE" : "EXCLUDED")), inserts.map(w => w.reason),
        inserts.map(metadataOf), inserts.map(w => recipientIds.get(w.hash) ?? null)]);
    // The run row is locked and the cursor fenced, so nobody else writes this run's rows concurrently.
    if ((result.rowCount ?? 0) !== inserts.length) throw new Error("AUDIENCE_RECIPIENT_ROW_CONFLICT");
  }
  const updates = plan.addressWrites.filter(write => write.kind === "update");
  if (updates.length) {
    await tx.query(
      `update "MarketingCampaignRecipient" r
          set "entityType" = x."entityType", "entityId" = x."entityId", status = x.status, eligibility = x.eligibility, "exclusionReason" = x.reason,
              metadata = x.metadata::jsonb, "recipientId" = coalesce(x."recipientId", r."recipientId"), "updatedAt" = now()
         from unnest($3::text[], $4::text[], $5::text[], $6::text[], $7::text[], $8::text[], $9::text[], $10::text[])
              as x(id, "entityType", "entityId", status, eligibility, reason, metadata, "recipientId")
        where r.id = x.id and r."tenantId" = $1 and r."runId" = $2`,
      [ctx.tenantId, ctx.runId, updates.map(w => w.rowId), updates.map(w => w.merge.winner.type), updates.map(w => w.merge.winner.id),
        updates.map(w => (w.eligible ? "READY" : "EXCLUDED")), updates.map(w => (w.eligible ? "ELIGIBLE" : "EXCLUDED")), updates.map(w => w.reason),
        updates.map(metadataOf), updates.map(w => recipientIds.get(w.hash) ?? null)]);
  }
}

/** Exact final counts for a run (SQL aggregates; nothing loaded row by row). records = rows + exclusions. */
export async function runAudienceCounts(tx: Queryable, tenantId: string, runId: string) {
  const rows = (await tx.query<{ eligibility: string; exclusionReason: string | null; n: number }>(
    `select eligibility, "exclusionReason", count(*)::int as n from "MarketingCampaignRecipient"
      where "tenantId" = $1 and "runId" = $2 group by eligibility, "exclusionReason"`, [tenantId, runId])).rows;
  const exclusions = (await tx.query<{ reason: string; n: number }>(
    `select reason, count(*)::int as n from "MarketingCampaignAudienceExclusion" where "tenantId" = $1 and "runId" = $2 group by reason`, [tenantId, runId])).rows;
  const reasons = emptyReasonCounts();
  let recipients = 0, eligible = 0;
  for (const row of rows) {
    recipients += row.n;
    if (row.eligibility === "ELIGIBLE") eligible += row.n;
    else if (row.exclusionReason && (EXCLUSION_REASONS as readonly string[]).includes(row.exclusionReason)) reasons[row.exclusionReason as ExclusionReason] += row.n;
  }
  let excludedRecords = 0;
  for (const row of exclusions) {
    excludedRecords += row.n;
    if ((EXCLUSION_REASONS as readonly string[]).includes(row.reason)) reasons[row.reason as ExclusionReason] += row.n;
  }
  const records = recipients + excludedRecords;
  return { counts: { records, recipients, eligible, excluded: records - eligible }, reasons };
}

/**
 * Expands one bounded chunk of a run (claiming or renewing its lease). The first claim moves PENDING to
 * EXPANDING. Holds the run (never truncating it) when the approved cap is exceeded, the execution owner is
 * inactive or lost the right, a field is no longer readable, the purpose is gone, the definition is missing,
 * the source can't be applied, or the snapshot failed.
 */
export async function expandRunChunk(input: { tenantId: string; runId: string } & AudienceJobOptions): Promise<ExpansionChunkResult> {
  const { tenantId } = input;
  const leaseOwner = input.leaseOwner ?? DEFAULT_OWNER;
  const leaseMs = leaseMsOf(input.leaseMs);
  const claim = await claimRun(tenantId, input.runId, leaseOwner, leaseMs);
  if (!claim) return { state: "NOT_CLAIMED" };
  const definition = await withTransaction({ id: "", tenantId }, tx => loadDefinition(tx, tenantId, { versionId: claim.versionId }));
  if (!definition) return holdRun(tenantId, claim, leaseOwner, "AUDIENCE_DEFINITION_MISSING");
  const def = definition.definition;
  // Execution owner: the run's (WP-3F sets the launcher), else the person who froze the definition.
  const loaded = await loadExecutionOwner(tenantId, claim.executionOwnerId ?? definition.createdBy);
  if ("hold" in loaded) return holdRun(tenantId, claim, leaseOwner, loaded.hold);
  const owner = loaded.owner;
  const fieldHold = ownerFieldHold(owner, def);
  if (fieldHold) return holdRun(tenantId, claim, leaseOwner, fieldHold);
  const context = { id: owner.id, tenantId, roleId: owner.roleId ?? null };
  type Pre = { kind: "hold"; hold: AudienceHoldReason } | { kind: "waiting" } | { kind: "ready"; purposes: Awaited<ReturnType<typeof loadEffectivePurposes>>; snapshotId: string | null };
  const pre = await withTransaction(context, async (tx): Promise<Pre> => {
    const purposes = await loadEffectivePurposes(tx, tenantId);
    const purpose = purposes.find(item => item.key === def.purposeKey);
    if (!purpose || !purpose.isActive) return { kind: "hold", hold: "PURPOSE_UNAVAILABLE" };
    let snapshotId: string | null = null;
    if (def.policy === "SNAPSHOT") {
      const snapshot = (await tx.query<{ id: string; status: string }>(
        `select id, status from "MarketingCampaignAudienceSnapshot" where "tenantId" = $1 and "versionId" = $2`, [tenantId, claim.versionId])).rows[0];
      if (!snapshot || snapshot.status === "FAILED") return { kind: "hold", hold: "SNAPSHOT_FAILED" };
      if (snapshot.status !== "READY") return { kind: "waiting" };
      snapshotId = snapshot.id;
    } else if (!claim.cursor && !(await sourceStillExists(tx, tenantId, def.source))) {
      return { kind: "hold", hold: "AUDIENCE_SOURCE_UNAVAILABLE" };
    }
    return { kind: "ready", purposes, snapshotId };
  });
  if (pre.kind === "hold") return holdRun(tenantId, claim, leaseOwner, pre.hold);
  if (pre.kind === "waiting") {
    await releaseRun(tenantId, claim, leaseOwner);
    return { state: "WAITING", reason: "SNAPSHOT_NOT_READY" };
  }
  const chunkSize = boundedChunkSize(input.chunkSize ?? claim.cursor?.chunkSize);
  const afterId = claim.cursor?.afterId ?? null;
  // Read the page: DYNAMIC re-evaluates the frozen filters now; SNAPSHOT reads the frozen members.
  let ids: string[];
  let knownLeads: Map<string, { email: string | null; updatedAt: unknown }> | undefined;
  try {
    if (pre.snapshotId) {
      ids = await withTransaction(context, async tx => (await tx.query<{ entityId: string }>(
        `select "entityId" from "MarketingCampaignAudienceSnapshotMember"
          where "tenantId" = $1 and "snapshotId" = $2 and ($3::text is null or "entityId" > $3) order by "entityId" limit $4`,
        [tenantId, pre.snapshotId, afterId, chunkSize])).rows.map(row => row.entityId));
    } else {
      const page = await readLiveIds(owner, resolvedOf(def), afterId, chunkSize);
      ids = page.ids;
      knownLeads = page.leads;
    }
  } catch (error) {
    if (error instanceof AudienceSourceError) return holdRun(tenantId, claim, leaseOwner, "AUDIENCE_SOURCE_UNAVAILABLE");
    throw error;
  }

  const outcome = await withTransaction(context, async tx => {
    const current = (await tx.query<{ generation: number; leaseOwner: string | null; live: boolean; status: string; cursor: RunCursor | null }>(
      `select generation, "leaseOwner", ("leaseUntil" > now()) as live, status, cursor from "MarketingCampaignRun" where "tenantId" = $1 and id = $2 for update`,
      [tenantId, claim.id])).rows[0];
    if (!current || current.status !== "EXPANDING" || current.leaseOwner !== leaseOwner || current.generation !== claim.generation || !current.live
        || (current.cursor?.afterId ?? null) !== afterId) {
      return { state: "LEASE_LOST" } as const;
    }
    const candidates: AudienceCandidate[] = await hydrateCandidates(tx, owner, def.module, ids, def.fields ?? [], knownLeads);
    const { groups } = groupChunk(candidates, normalizeAddress);
    const existing = await loadExistingRows(tx, tenantId, claim.id, groups.map(group => group.normalized));
    const merged = groups.map(group => ({ hash: group.hash, entities: mergeAddress(existing.get(group.normalized) ?? null, group.entities).entities }));
    const eligibility = await loadAddressEligibility(tx, tenantId, def.purposeKey, merged, new Date(), pre.purposes);
    const plan = planChunk({
      candidates,
      normalize: normalizeAddress,
      existing,
      decide: group => {
        const decision = eligibility.get(group.hash)?.decision;
        // No decision would mean a missing fact: fail closed.
        if (!decision) return { allowed: false, reason: "PURPOSE_UNAVAILABLE" };
        return decision.allowed ? { allowed: true } : { allowed: false, reason: reasonForRefusal(decision.code) };
      },
    });
    await writePlan(tx, { tenantId, campaignId: claim.campaignId, runId: claim.id }, plan, new Map([...eligibility].map(([hash, item]) => [hash, item.recipientId])));
    const previous: RunCursor = current.cursor ?? { phase: "EXPANDING", afterId: null, chunks: 0, records: 0, eligible: 0, chunkSize, recordExclusions: {} };
    const recordExclusions = { ...previous.recordExclusions };
    for (const exclusion of plan.recordExclusions) recordExclusions[exclusion.reason] = (recordExclusions[exclusion.reason] ?? 0) + 1;
    const cursor: RunCursor = {
      phase: "EXPANDING",
      afterId: ids.at(-1) ?? afterId,
      chunks: previous.chunks + 1,
      records: previous.records + plan.records,
      eligible: previous.eligible + plan.eligibleDelta,
      chunkSize,
      recordExclusions,
      snapshotId: pre.snapshotId,
    };
    const cap = def.maxRecipients;
    const done = ids.length < chunkSize;
    let counts: Record<string, number> | null = null;
    let reasons: Record<ExclusionReason, number> | null = null;
    let held = cap !== null && cap !== undefined && cursor.eligible > cap;
    if (done && !held) {
      const final = await runAudienceCounts(tx, tenantId, claim.id);
      counts = final.counts;
      reasons = final.reasons;
      cursor.eligible = final.counts.eligible;
      held = cap !== null && cap !== undefined && final.counts.eligible > cap;
    }
    if (held) {
      cursor.phase = "HELD";
      await tx.query(
        `update "MarketingCampaignRun" set status = 'HELD', "statusReason" = 'AUDIENCE_CAP_EXCEEDED', cursor = $4::jsonb, "leaseOwner" = null, "leaseUntil" = null, "updatedAt" = now()
          where "tenantId" = $1 and id = $2 and generation = $3`,
        [tenantId, claim.id, claim.generation, JSON.stringify({ ...cursor, heldReason: "AUDIENCE_CAP_EXCEEDED", approvedCap: cap })]);
      return { state: "HELD", reason: "AUDIENCE_CAP_EXCEEDED" } as const;
    }
    if (done) {
      cursor.phase = "EXPANDED";
      await tx.query(
        `update "MarketingCampaignRun" set cursor = $4::jsonb, counts = $5::jsonb, reasons = $6::jsonb, "leaseOwner" = null, "leaseUntil" = null, "updatedAt" = now()
          where "tenantId" = $1 and id = $2 and generation = $3`,
        [tenantId, claim.id, claim.generation, JSON.stringify(cursor), JSON.stringify(counts), JSON.stringify(reasons)]);
      return { state: "EXPANDED", counts: counts!, reasons: reasons! } as const;
    }
    await tx.query(
      `update "MarketingCampaignRun" set cursor = $4::jsonb, "leaseUntil" = now() + ($5::int * interval '1 millisecond'), "updatedAt" = now()
        where "tenantId" = $1 and id = $2 and generation = $3`,
      [tenantId, claim.id, claim.generation, JSON.stringify(cursor), leaseMs]);
    return { state: "EXPANDING", chunk: cursor.chunks, records: cursor.records, eligible: cursor.eligible } as const;
  });
  return outcome;
}

/** Worker job: expands due runs (their campaign RUNNING, their time reached) chunk by chunk within a time budget. */
export async function processDueAudienceExpansions(options: AudienceJobOptions & { limit?: number; timeBudgetMs?: number } = {}) {
  const limit = Math.max(1, Math.min(50, Math.trunc(options.limit ?? 5)));
  const deadline = Date.now() + Math.max(1_000, Math.min(240_000, options.timeBudgetMs ?? 45_000));
  const due = await queryAsSystem<{ id: string; tenantId: string }>(
    `select r.id, r."tenantId" from "MarketingCampaignRun" r
       join "MarketingCampaign" c on c."tenantId" = r."tenantId" and c.id = r."campaignId" and c.engine = 'COMM_V1' and c.status = 'RUNNING'
       join "Tenant" t on t.id = r."tenantId" and t.status = 'ACTIVE'
      where r.status in ('PENDING', 'EXPANDING') and coalesce(r.cursor->>'phase', '') not in ('EXPANDED', 'HELD')
        and (r."leaseUntil" is null or r."leaseUntil" < now()) and (r."scheduledFor" is null or r."scheduledFor" <= now())
      order by r."createdAt" limit $1`, [limit]);
  const summary = { runs: 0, chunks: 0, expanded: 0, held: 0, waiting: 0 };
  for (const row of due) {
    summary.runs += 1;
    try {
      for (;;) {
        const result = await expandRunChunk({ tenantId: row.tenantId, runId: row.id, ...options });
        if (result.state === "EXPANDING") { summary.chunks += 1; if (Date.now() > deadline) break; continue; }
        if (result.state === "EXPANDED") { summary.chunks += 1; summary.expanded += 1; }
        if (result.state === "HELD") summary.held += 1;
        if (result.state === "WAITING") summary.waiting += 1;
        break;
      }
    } catch (error) {
      console.error("Audience expansion chunk failed", { tenantId: row.tenantId, runId: row.id, error: redactForLog(failureText(error)) });
    }
    if (Date.now() > deadline) break;
  }
  return summary;
}
