import { describe, expect, it } from "vitest";
import { normalizeEmailAddress, recipientHash } from "@comm/contracts/recipient-hash";
import {
  compareEntities,
  entitySubjects,
  groupChunk,
  mergeAddress,
  planChunk,
  type AudienceCandidate,
  type ExistingAddressRow,
  type NormalizedAddress,
} from "@/lib/communication-audiences/dedupe";
import { AUDIENCE_MAX_ENTITIES_PER_ADDRESS } from "@/lib/communication-audiences/definition";

// Communications P3 WP-3D: per-run address dedupe and the record-level reasons (spec §14; P3-F7), with
// P1's normaliser (packages/communication-contracts recipient-hash), the same one the server uses.

const normalize = (raw: unknown): NormalizedAddress | null => {
  const parsed = normalizeEmailAddress(raw);
  return parsed ? { normalized: parsed.normalized, hash: recipientHash(parsed.normalized) } : null;
};
const lead = (id: string, email: string | null, at: string | null = null, extra: Partial<AudienceCandidate> = {}): AudienceCandidate =>
  ({ entityType: "LEAD", entityId: id, leadId: id, email, activityAt: at, visible: true, ...extra });
const allow = () => ({ allowed: true as const });

describe("record-level reasons", () => {
  it("no email, invalid, not visible and field-permission records get their own reason and no address row", () => {
    const { exclusions, groups } = groupChunk([
      lead("a", null), lead("b", "   "), lead("c", "not-an-address"), lead("d", "x@y.example", null, { visible: false }),
      lead("e", "e@y.example", null, { fieldBlocked: true }), lead("f", "f@y.example"),
    ], normalize);
    expect(exclusions.map(item => [item.entityId, item.reason])).toEqual([
      ["a", "NO_EMAIL"], ["b", "NO_EMAIL"], ["c", "INVALID_ADDRESS"], ["d", "NOT_VISIBLE"], ["e", "FIELD_NOT_PERMITTED"],
    ]);
    expect(groups.map(group => group.normalized)).toEqual(["f@y.example"]);
  });
});

describe("dedupe per run, channel and normalised address", () => {
  it("normalises with P1's rules (case, display name, IDN) so variants collapse to one row", () => {
    const { groups } = groupChunk([lead("1", "Ann <ANN@Example.COM>"), lead("2", "ann@example.com"), lead("3", " ann@EXAMPLE.com ")], normalize);
    expect(groups).toHaveLength(1);
    expect(groups[0].entities.map(entity => entity.id)).toEqual(["1", "2", "3"]);
    expect(groups[0].hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("links the record with the most recent activity; the others are DUPLICATE_ADDRESS with the address hash", () => {
    const plan = planChunk({
      candidates: [lead("1", "a@x.example", "2026-01-01T00:00:00Z"), lead("2", "A@x.example", "2026-03-01T00:00:00Z"), lead("3", "a@x.example", null)],
      normalize, existing: new Map(), decide: allow,
    });
    expect(plan.addressWrites).toHaveLength(1);
    expect(plan.addressWrites[0].merge.winner.id).toBe("2");
    expect(plan.recordExclusions.map(item => [item.entityId, item.reason])).toEqual([["1", "DUPLICATE_ADDRESS"], ["3", "DUPLICATE_ADDRESS"]]);
    expect(plan.recordExclusions.every(item => item.addressHash === plan.addressWrites[0].hash)).toBe(true);
    expect(plan.eligibleDelta).toBe(1);
  });

  it("ties go to entity type then id (stable)", () => {
    expect(compareEntities({ type: "LEAD", id: "b", leadId: "b", at: null }, { type: "LEAD", id: "a", leadId: "a", at: null })).toBeGreaterThan(0);
    expect(compareEntities({ type: "LEAD", id: "z", leadId: "z", at: "2026-01-02T00:00:00Z" }, { type: "LEAD", id: "a", leadId: "a", at: "2026-01-01T00:00:00Z" })).toBeLessThan(0);
  });

  it("a later chunk with a more recent record re-links the row and excludes the earlier winner", () => {
    const existing: ExistingAddressRow = {
      id: "row1", normalizedAddress: "a@x.example", winner: { type: "LEAD", id: "1", leadId: "1", at: "2026-01-01T00:00:00Z" },
      entities: [{ type: "LEAD", id: "1", leadId: "1", at: "2026-01-01T00:00:00Z" }], entityCount: 1, eligible: true,
    };
    const plan = planChunk({ candidates: [lead("9", "a@x.example", "2026-05-01T00:00:00Z")], normalize, existing: new Map([["a@x.example", existing]]), decide: allow });
    expect(plan.addressWrites[0]).toMatchObject({ kind: "update", rowId: "row1", eligibleDelta: 0 });
    expect(plan.addressWrites[0].merge.winner.id).toBe("9");
    expect(plan.recordExclusions).toEqual([{ entityType: "LEAD", entityId: "1", reason: "DUPLICATE_ADDRESS", addressHash: plan.addressWrites[0].hash }]);
  });

  it("an older record in a later chunk is the one excluded; the eligible count changes with the address decision", () => {
    const existing: ExistingAddressRow = {
      id: "row1", normalizedAddress: "a@x.example", winner: { type: "LEAD", id: "1", leadId: "1", at: "2026-05-01T00:00:00Z" },
      entities: [{ type: "LEAD", id: "1", leadId: "1", at: "2026-05-01T00:00:00Z" }], entityCount: 1, eligible: true,
    };
    const seen: string[][] = [];
    const plan = planChunk({
      candidates: [lead("2", "a@x.example", "2026-01-01T00:00:00Z")], normalize, existing: new Map([["a@x.example", existing]]),
      // An opt-out recorded on the newly seen record blocks the whole address (conservative).
      decide: group => { seen.push(group.entities.map(entity => entity.id)); return { allowed: false, reason: "OPTED_OUT" }; },
    });
    expect(plan.addressWrites[0].merge.winner.id).toBe("1");
    expect(plan.recordExclusions.map(item => item.entityId)).toEqual(["2"]);
    expect(seen).toEqual([["1", "2"]]);
    expect(plan.addressWrites[0]).toMatchObject({ eligible: false, reason: "OPTED_OUT", eligibleDelta: -1 });
    expect(plan.eligibleDelta).toBe(-1);
  });

  it("keeps the entity memory bounded and the winner first", () => {
    const incoming = Array.from({ length: AUDIENCE_MAX_ENTITIES_PER_ADDRESS + 20 }, (_, i) => ({ type: "LEAD" as const, id: `l${String(i).padStart(3, "0")}`, leadId: null, at: `2026-01-01T00:00:${String(i % 60).padStart(2, "0")}Z` }));
    const merge = mergeAddress(null, incoming);
    expect(merge.entities).toHaveLength(AUDIENCE_MAX_ENTITIES_PER_ADDRESS);
    expect(merge.entities[0]).toEqual(merge.winner);
    expect(merge.entityCount).toBe(incoming.length);
    expect(merge.losers).toHaveLength(incoming.length - 1);
  });

  it("consent subjects cover each lead and each opportunity sharing the address", () => {
    expect(entitySubjects([
      { type: "LEAD", id: "l1", leadId: "l1", at: null },
      { type: "OPPORTUNITY", id: "o1", leadId: "l2", at: null },
      { type: "OPPORTUNITY", id: "o2", leadId: "l1", at: null },
    ])).toEqual([
      { entityType: "LEAD", entityId: "l1" }, { entityType: "OPPORTUNITY", entityId: "o1" }, { entityType: "LEAD", entityId: "l2" }, { entityType: "OPPORTUNITY", entityId: "o2" },
    ]);
  });
});

describe("chunked expansion equals a single pass (any chunk size)", () => {
  // 600 records over 150 addresses, some without email or invalid, random activity times (seeded).
  let seed = 7;
  const rand = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  const records: AudienceCandidate[] = Array.from({ length: 600 }, (_, i) => {
    const r = rand();
    const email = r < 0.05 ? null : r < 0.08 ? "broken@@" : `user${Math.floor(rand() * 150)}@${rand() < 0.5 ? "Example.com" : "example.com"}`;
    return lead(`id${String(i).padStart(4, "0")}`, email, new Date(Date.UTC(2026, 0, 1) + Math.floor(rand() * 1e9)).toISOString());
  });
  const optedOut = new Set(["user3@example.com", "user77@example.com"]);
  const decide = (group: { normalized: string }) => (optedOut.has(group.normalized) ? { allowed: false as const, reason: "OPTED_OUT" as const } : { allowed: true as const });

  function simulate(chunk: number) {
    const rows = new Map<string, ExistingAddressRow & { reason: string | null }>();
    const exclusions = new Map<string, string>();
    let eligible = 0, chunks = 0;
    for (let i = 0; i < records.length; i += chunk) {
      const page = records.slice(i, i + chunk);
      expect(page.length).toBeLessThanOrEqual(chunk);
      chunks += 1;
      const plan = planChunk({ candidates: page, normalize, existing: rows, decide });
      for (const exclusion of plan.recordExclusions) {
        expect(exclusions.has(exclusion.entityId)).toBe(false);
        exclusions.set(exclusion.entityId, exclusion.reason);
      }
      for (const write of plan.addressWrites) {
        rows.set(write.normalized, { id: write.rowId ?? write.normalized, normalizedAddress: write.normalized, winner: write.merge.winner, entities: write.merge.entities, entityCount: write.merge.entityCount, eligible: write.eligible, reason: write.reason });
      }
      eligible += plan.eligibleDelta;
    }
    return { rows, exclusions, eligible, chunks };
  }

  it("same winners, reasons and counts for chunk sizes 1, 7, 64 and 600; records = rows + exclusions", () => {
    const reference = simulate(600);
    for (const size of [1, 7, 64]) {
      const result = simulate(size);
      expect(result.chunks).toBe(Math.ceil(records.length / size));
      expect([...result.rows.entries()].map(([address, row]) => [address, row.winner.id, row.eligible, row.reason]).sort())
        .toEqual([...reference.rows.entries()].map(([address, row]) => [address, row.winner.id, row.eligible, row.reason]).sort());
      expect(new Map([...result.exclusions].sort())).toEqual(new Map([...reference.exclusions].sort()));
      expect(result.eligible).toBe(reference.eligible);
      expect(result.rows.size + result.exclusions.size).toBe(records.length);
    }
    expect(reference.eligible).toBe([...reference.rows.values()].filter(row => row.eligible).length);
    expect([...reference.exclusions.values()]).toEqual(expect.arrayContaining(["NO_EMAIL", "INVALID_ADDRESS", "DUPLICATE_ADDRESS"]));
    expect([...reference.rows.values()].filter(row => row.reason === "OPTED_OUT")).toHaveLength(optedOut.size);
  });
});
