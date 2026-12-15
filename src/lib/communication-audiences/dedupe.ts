import { AUDIENCE_MAX_ENTITIES_PER_ADDRESS, type ExclusionReason } from "@/lib/communication-audiences/definition";

// Communications P3 WP-3D (spec §14 "dedupe per run, channel and address"; plan §6.4; audit F14 / P3-F7).
// PURE planning of one expansion chunk. The server module reads the records, the existing per-address rows
// and the eligibility facts, and writes what this returns, in one fenced transaction.
//
// Rules:
//   - One recipient row per (run, channel, normalised address): WP-3A's unique key. Normalisation is P1's
//     recipient-hash (comm-suppression.ts normalizeRecipientForHash), passed in so this file stays pure.
//   - A record with no email, an address that doesn't normalize, a hidden field (opportunity type scope)
//     or a record the owner can't see is excluded with its own reason and never gets a recipient row.
//   - When several records share an address, the record with the most recent activity is linked to the
//     row; the others are excluded with DUPLICATE_ADDRESS. Ties: entity type, then entity id (stable).
//     Because chunks arrive in id order, a later chunk can bring a more recent record: the row is then
//     re-linked to it and the previous record is excluded. Each record ends in exactly ONE place: as the
//     linked record of one recipient row, or as one exclusion row (records = rows + exclusions).
//   - The address's eligibility is decided with the decisions of EVERY record seen for it (bounded): an
//     opt-out recorded on any record sharing the address blocks the address (conservative).

export type EntityType = "LEAD" | "OPPORTUNITY";

export type AudienceCandidate = {
  entityType: EntityType;
  entityId: string;
  /** The lead whose email is used (the record itself for leads; the linked lead for opportunities). */
  leadId: string | null;
  email: string | null;
  /** Most recent activity (ISO). Null sorts oldest. */
  activityAt: string | null;
  /** False when the record (or an opportunity's linked lead) is gone or outside the owner's access. */
  visible: boolean;
  /** True when the record's type hides a field the audience reads. */
  fieldBlocked?: boolean;
};

export type EntityRef = { type: EntityType; id: string; leadId: string | null; at: string | null };

export type NormalizedAddress = { normalized: string; hash: string };
export type Normalizer = (raw: unknown) => NormalizedAddress | null;

export type RecordExclusion = { entityType: EntityType; entityId: string; reason: ExclusionReason; addressHash: string | null };

export type AddressGroup = { normalized: string; hash: string; entities: EntityRef[] };

/** Splits a chunk into record-level exclusions and address groups (in first-seen order). */
export function groupChunk(candidates: readonly AudienceCandidate[], normalize: Normalizer): { exclusions: RecordExclusion[]; groups: AddressGroup[] } {
  const exclusions: RecordExclusion[] = [];
  const groups = new Map<string, AddressGroup>();
  for (const candidate of candidates) {
    const base = { entityType: candidate.entityType, entityId: candidate.entityId, addressHash: null };
    if (!candidate.visible) { exclusions.push({ ...base, reason: "NOT_VISIBLE" }); continue; }
    if (candidate.fieldBlocked) { exclusions.push({ ...base, reason: "FIELD_NOT_PERMITTED" }); continue; }
    const raw = typeof candidate.email === "string" ? candidate.email.trim() : "";
    if (!raw) { exclusions.push({ ...base, reason: "NO_EMAIL" }); continue; }
    const address = normalize(raw);
    if (!address) { exclusions.push({ ...base, reason: "INVALID_ADDRESS" }); continue; }
    const entity: EntityRef = { type: candidate.entityType, id: candidate.entityId, leadId: candidate.leadId, at: candidate.activityAt };
    const group = groups.get(address.normalized);
    if (group) group.entities.push(entity);
    else groups.set(address.normalized, { normalized: address.normalized, hash: address.hash, entities: [entity] });
  }
  return { exclusions, groups: [...groups.values()] };
}

function time(value: string | null): number {
  if (!value) return Number.NEGATIVE_INFINITY;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Negative when `a` should win over `b`: most recent activity, then entity type, then entity id. */
export function compareEntities(a: EntityRef, b: EntityRef): number {
  const ta = time(a.at), tb = time(b.at);
  if (ta !== tb) return tb > ta ? 1 : -1;
  if (a.type !== b.type) return a.type < b.type ? -1 : 1;
  if (a.id !== b.id) return a.id < b.id ? -1 : 1;
  return 0;
}

export function sameEntity(a: Pick<EntityRef, "type" | "id">, b: Pick<EntityRef, "type" | "id">) {
  return a.type === b.type && a.id === b.id;
}

export type ExistingAddressRow = {
  id: string;
  normalizedAddress: string;
  /** The linked (winning) record. */
  winner: EntityRef;
  /** Bounded list of every record seen for the address (winner included). */
  entities: EntityRef[];
  entityCount: number;
  eligible: boolean;
};

export type AddressMerge = {
  winner: EntityRef;
  /** Records newly excluded as duplicates (an earlier winner that lost included). */
  losers: EntityRef[];
  entities: EntityRef[];
  entityCount: number;
  winnerChanged: boolean;
};

/** Merges an address group into the existing row for the same address (or none). */
export function mergeAddress(existing: ExistingAddressRow | null, incoming: readonly EntityRef[]): AddressMerge {
  const pool = existing ? [existing.winner, ...incoming] : [...incoming];
  if (!pool.length) throw new Error("AUDIENCE_EMPTY_ADDRESS_GROUP");
  const sorted = [...pool].sort(compareEntities);
  const winner = sorted[0];
  const losers = sorted.slice(1);
  // Bounded memory of the entities seen: the winner first, then the most recent others.
  const all = existing ? [...existing.entities, ...incoming] : [...incoming];
  const unique: EntityRef[] = [];
  for (const entity of all.sort(compareEntities)) if (!unique.some(item => sameEntity(item, entity))) unique.push(entity);
  const entities = [winner, ...unique.filter(entity => !sameEntity(entity, winner))].slice(0, AUDIENCE_MAX_ENTITIES_PER_ADDRESS);
  return {
    winner,
    losers,
    entities,
    entityCount: (existing?.entityCount ?? 0) + incoming.length,
    winnerChanged: !existing || !sameEntity(existing.winner, winner),
  };
}

/** The consent subjects (WP-H subject keys) an address's eligibility must consider. */
export function entitySubjects(entities: readonly EntityRef[]): Array<{ entityType: EntityType; entityId: string }> {
  const out = new Map<string, { entityType: EntityType; entityId: string }>();
  for (const entity of entities) {
    if (entity.type === "OPPORTUNITY") out.set(`OPPORTUNITY:${entity.id}`, { entityType: "OPPORTUNITY", entityId: entity.id });
    const lead = entity.type === "LEAD" ? entity.id : entity.leadId;
    if (lead) out.set(`LEAD:${lead}`, { entityType: "LEAD", entityId: lead });
  }
  return [...out.values()];
}

export type EligibilityOutcome = { allowed: true } | { allowed: false; reason: ExclusionReason };

export type AddressWrite = {
  kind: "insert" | "update";
  rowId: string | null;
  normalized: string;
  hash: string;
  merge: AddressMerge;
  eligible: boolean;
  reason: ExclusionReason | null;
  /** Change to the run's eligible count caused by this write. */
  eligibleDelta: number;
};

export type ChunkPlan = {
  recordExclusions: RecordExclusion[];
  addressWrites: AddressWrite[];
  eligibleDelta: number;
  records: number;
};

/**
 * Plans a chunk: record exclusions, one write per address (insert or re-link/update), duplicate
 * exclusions, and the eligible-count delta. `decide` returns the eligibility of an address given every
 * record seen for it (the server evaluates the WP-H decision with the bulk-loaded facts).
 */
export function planChunk(input: {
  candidates: readonly AudienceCandidate[];
  normalize: Normalizer;
  existing: ReadonlyMap<string, ExistingAddressRow>;
  decide: (group: { normalized: string; hash: string; entities: EntityRef[] }) => EligibilityOutcome;
}): ChunkPlan {
  const { exclusions, groups } = groupChunk(input.candidates, input.normalize);
  const recordExclusions = [...exclusions];
  const addressWrites: AddressWrite[] = [];
  let eligibleDelta = 0;
  for (const group of groups) {
    const existing = input.existing.get(group.normalized) ?? null;
    const merge = mergeAddress(existing, group.entities);
    for (const loser of merge.losers) recordExclusions.push({ entityType: loser.type, entityId: loser.id, reason: "DUPLICATE_ADDRESS", addressHash: group.hash });
    const outcome = input.decide({ normalized: group.normalized, hash: group.hash, entities: merge.entities });
    const eligible = outcome.allowed;
    const delta = (eligible ? 1 : 0) - (existing?.eligible ? 1 : 0);
    eligibleDelta += delta;
    addressWrites.push({
      kind: existing ? "update" : "insert",
      rowId: existing?.id ?? null,
      normalized: group.normalized,
      hash: group.hash,
      merge,
      eligible,
      reason: outcome.allowed ? null : outcome.reason,
      eligibleDelta: delta,
    });
  }
  return { recordExclusions, addressWrites, eligibleDelta, records: input.candidates.length };
}

/** Running totals by reason for one chunk (record exclusions + address rows that are excluded). */
export function chunkReasonCounts(plan: ChunkPlan): Partial<Record<ExclusionReason, number>> {
  const counts: Partial<Record<ExclusionReason, number>> = {};
  for (const exclusion of plan.recordExclusions) counts[exclusion.reason] = (counts[exclusion.reason] ?? 0) + 1;
  return counts;
}
