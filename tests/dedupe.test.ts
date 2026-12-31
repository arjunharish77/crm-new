import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined), leadStatusNames: vi.fn().mockResolvedValue((key: string) => `Status ${key}`) }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/server/crm", () => crmMocks);

import {
  listDedupeMatchRulesForTenant,
  updateDedupeMatchRuleForTenant,
  runDedupeScanForTenant,
  listDedupeMatchesForTenant,
  dismissDedupeMatchForTenant,
  mergeRecordsForTenant,
  compareDedupeMatchForTenant,
  unmergeForTenant,
} from "@/lib/repositories/dedupe-postgres";

const user = { id: "user-1", tenantId: "tenant-a" };

describe("dedupe match rules", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
  });

  it("auto-provisions default rules (3 for LEAD, 1 for OPPORTUNITY, 1 for CASE) when none exist yet", async () => {
    dbMocks.query
      .mockResolvedValueOnce([]) // existing LEAD rules
      .mockResolvedValueOnce([]) // existing OPPORTUNITY rules
      .mockResolvedValueOnce([]) // existing CASE rules
      .mockResolvedValueOnce([
        { id: "r1", entityType: "LEAD", ruleType: "EXACT_EMAIL", threshold: null, isActive: true },
        { id: "r2", entityType: "LEAD", ruleType: "EXACT_PHONE", threshold: null, isActive: true },
        { id: "r3", entityType: "LEAD", ruleType: "FUZZY_NAME", threshold: 0.85, isActive: false },
        { id: "r4", entityType: "OPPORTUNITY", ruleType: "FUZZY_NAME", threshold: 0.85, isActive: false },
        { id: "r5", entityType: "CASE", ruleType: "SAME_REQUESTER_EMAIL_OPEN", threshold: null, isActive: true },
      ]);

    const rules = await listDedupeMatchRulesForTenant(user);

    expect(rules).toHaveLength(5);
    // 3 inserts for LEAD (EXACT_EMAIL, EXACT_PHONE, FUZZY_NAME) + 1 for OPPORTUNITY (FUZZY_NAME only) + 1 for CASE (SAME_REQUESTER_EMAIL_OPEN)
    const insertCalls = dbMocks.execute.mock.calls.filter((c) => String(c[0]).includes('insert into "DedupeMatchRule"'));
    expect(insertCalls).toHaveLength(5);
    expect(insertCalls.some((c) => c[1].includes("EXACT_EMAIL") && c[1].includes("OPPORTUNITY"))).toBe(false);
    expect(insertCalls.some((c) => c[1].includes("SAME_REQUESTER_EMAIL_OPEN") && c[1].includes("CASE"))).toBe(true);
  });

  it("does not re-provision rules that already exist", async () => {
    dbMocks.query
      .mockResolvedValueOnce([{ ruleType: "EXACT_EMAIL" }, { ruleType: "EXACT_PHONE" }, { ruleType: "FUZZY_NAME" }])
      .mockResolvedValueOnce([{ ruleType: "FUZZY_NAME" }])
      .mockResolvedValueOnce([{ ruleType: "SAME_REQUESTER_EMAIL_OPEN" }])
      .mockResolvedValueOnce([]);

    await listDedupeMatchRulesForTenant(user);

    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  describe("updateDedupeMatchRuleForTenant", () => {
    it("throws INVALID_THRESHOLD outside (0,1]", async () => {
      await expect(updateDedupeMatchRuleForTenant(user, "r1", { threshold: 1.5 })).rejects.toThrow("INVALID_THRESHOLD");
      await expect(updateDedupeMatchRuleForTenant(user, "r1", { threshold: 0 })).rejects.toThrow("INVALID_THRESHOLD");
    });

    it("throws DEDUPE_MATCH_RULE_NOT_FOUND when the row doesn't exist", async () => {
      dbMocks.queryOne.mockResolvedValueOnce(null);
      await expect(updateDedupeMatchRuleForTenant(user, "missing", { isActive: true })).rejects.toThrow("DEDUPE_MATCH_RULE_NOT_FOUND");
    });

    it("updates isActive and threshold", async () => {
      dbMocks.queryOne.mockResolvedValueOnce({ id: "r1", isActive: true, threshold: 0.9 });
      const rule = await updateDedupeMatchRuleForTenant(user, "r1", { isActive: true, threshold: 0.9 });
      expect((rule as any).isActive).toBe(true);
      expect((rule as any).threshold).toBe(0.9);
    });
  });
});

describe("runDedupeScanForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset().mockResolvedValue({ id: "new" });
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
  });

  it("upserts a DedupeMatch for each exact-email and exact-phone group found", async () => {
    dbMocks.query.mockImplementation((sql: string) => {
      if (sql.includes('select "ruleType", threshold from "DedupeMatchRule"')) {
        return Promise.resolve([
          { ruleType: "EXACT_EMAIL", threshold: null },
          { ruleType: "EXACT_PHONE", threshold: null },
        ]);
      }
      if (sql.includes("group by lower(trim(email))")) return Promise.resolve([{ ids: ["lead-1", "lead-2"] }]);
      if (sql.includes("group by regexp_replace(phone")) return Promise.resolve([{ ids: ["lead-3", "lead-4"] }]);
      return Promise.resolve([]);
    });

    const result = await runDedupeScanForTenant(user, "LEAD");

    expect(result.candidatesFound).toBe(2);
    const upsertCalls = dbMocks.queryOne.mock.calls.filter((c) => String(c[0]).includes('insert into "DedupeMatch"'));
    expect(upsertCalls).toHaveLength(2);
    expect(upsertCalls[0][1]).toContain("EXACT_EMAIL");
    expect(upsertCalls[1][1]).toContain("EXACT_PHONE");
  });

  it("finds fuzzy-name Lead duplicates within the same company, respecting the threshold", async () => {
    dbMocks.query.mockImplementation((sql: string) => {
      if (sql.includes('select "ruleType", threshold from "DedupeMatchRule"')) {
        return Promise.resolve([{ ruleType: "FUZZY_NAME", threshold: 0.8 }]);
      }
      if (sql.includes('as "group" from (')) {
        return Promise.resolve([
          { id: "lead-1", name: "Jonathan Smith", group: "acme inc" },
          { id: "lead-2", name: "Jonathon Smith", group: "acme inc" }, // near-identical, same company
          { id: "lead-3", name: "Totally Different Person", group: "acme inc" },
        ]);
      }
      return Promise.resolve([]);
    });

    const result = await runDedupeScanForTenant(user, "LEAD");

    expect(result.candidatesFound).toBe(1);
    const upsertCall = dbMocks.queryOne.mock.calls.find((c) => String(c[0]).includes('insert into "DedupeMatch"'));
    expect(upsertCall?.[1][3]).toEqual(expect.arrayContaining(["lead-1", "lead-2"]));
  });

  it("finds fuzzy-name Opportunity duplicates scoped to the same lead", async () => {
    dbMocks.query.mockImplementation((sql: string) => {
      if (sql.includes('select "ruleType", threshold from "DedupeMatchRule"')) {
        return Promise.resolve([{ ruleType: "FUZZY_NAME", threshold: 0.8 }]);
      }
      if (sql.includes('as "group" from (')) {
        return Promise.resolve([
          { id: "opp-1", name: "Enterprise Deal", group: "lead-1" },
          { id: "opp-2", name: "Enterprise Deall", group: "lead-1" },
          { id: "opp-3", name: "Enterprise Deal", group: "lead-2" }, // different lead -- not compared
        ]);
      }
      return Promise.resolve([]);
    });

    const result = await runDedupeScanForTenant(user, "OPPORTUNITY");

    expect(result.candidatesFound).toBe(1);
  });

  it("counts only what is new, and says when there is more to find", async () => {
    dbMocks.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('from "DedupeMatchRule"') ? [{ ruleType: "EXACT_EMAIL", threshold: null }] : [{ ids: ["a", "b"] }, { ids: ["c", "d"] }, { ids: ["e", "f"] }]));
    expect(await runDedupeScanForTenant(user, "LEAD", 2)).toEqual({ candidatesFound: 2, more: true });
    dbMocks.queryOne.mockResolvedValue(null); // in the queue already
    expect(await runDedupeScanForTenant(user, "LEAD", 5)).toEqual({ candidatesFound: 0, more: false });
  });
});

describe("listDedupeMatchesForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
  });

  it("enriches each match with the matched records' display fields", async () => {
    dbMocks.query
      .mockResolvedValueOnce([{ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "PENDING" }])
      .mockResolvedValueOnce([
        { id: "lead-1", name: "A", email: "a@x.com" },
        { id: "lead-2", name: "B", email: "b@x.com" },
      ]);

    const matches = await listDedupeMatchesForTenant(user, "LEAD");

    expect(matches[0].records).toHaveLength(2);
  });

  it("returns an empty records array without a second query when there are no matches", async () => {
    dbMocks.query.mockResolvedValueOnce([]);
    const matches = await listDedupeMatchesForTenant(user, "LEAD");
    expect(matches).toEqual([]);
    expect(dbMocks.query).toHaveBeenCalledTimes(1);
  });
});

describe("dismissDedupeMatchForTenant", () => {
  beforeEach(() => {
    dbMocks.queryOne.mockReset();
  });

  it("throws DEDUPE_MATCH_NOT_PENDING when the atomic claim finds no row", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(dismissDedupeMatchForTenant(user, "match-1")).rejects.toThrow("DEDUPE_MATCH_NOT_PENDING");
  });

  it("marks the match DISMISSED", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "match-1", status: "DISMISSED" });
    const match = await dismissDedupeMatchForTenant(user, "match-1");
    expect((match as any).status).toBe("DISMISSED");
  });
});

function mockLeadRow(overrides: Record<string, unknown> = {}) {
  return {
    id: "lead-1",
    name: "Old Name",
    email: "old@x.com",
    phone: "5551234567",
    company: "Acme",
    source: "WEB",
    status: "NEW",
    ownerId: "user-2",
    tags: [],
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("mergeRecordsForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  });

  it("throws DEDUPE_MATCH_NOT_PENDING when the atomic claim fails", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" })).rejects.toThrow("DEDUPE_MATCH_NOT_PENDING");
  });

  it("throws SURVIVOR_NOT_IN_MATCH and reopens the match when the survivor id isn't part of the group", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" });
    await expect(mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-999" })).rejects.toThrow("SURVIVOR_NOT_IN_MATCH");
    expect(dbMocks.execute).toHaveBeenCalledWith(expect.stringContaining("status = 'PENDING'"), expect.arrayContaining(["match-1"]));
  });

  it("throws RECORD_NOT_FOUND and reopens the match when a matched record no longer exists", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(null); // survivor lookup fails
    await expect(mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" })).rejects.toThrow("RECORD_NOT_FOUND");
  });

  it("merges two leads: applies survivorship, repoints child rows, records a MergeAudit, and writes an AuditLog", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1", name: "Survivor Name", updatedAt: "2026-01-01T00:00:00.000Z" })) // survivor
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-2", name: "Loser Name", email: "loser@x.com", updatedAt: "2026-02-01T00:00:00.000Z" })) // loser (newer!)
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1", name: "Loser Name", email: "loser@x.com" })); // updated survivor returned by the field-write

    dbMocks.query.mockImplementation((sql: string) => {
      // Every repoint UPDATE ... RETURNING id call: simulate one row moved.
      if (sql.startsWith('update "') && sql.includes("returning id") && !sql.includes("LeadListMember") && !sql.includes("RecordScore")) {
        return Promise.resolve([{ id: "child-1" }]);
      }
      if (sql.includes('update "LeadListMember"')) return Promise.resolve([{ id: "member-1" }]);
      if (sql.includes('delete from "LeadListMember"')) return Promise.resolve([]);
      if (sql.includes('update "RecordScore"')) return Promise.resolve([]);
      if (sql.includes('delete from "RecordScore"')) return Promise.resolve([{ id: "score-1" }]); // survivor already had one -- dropped
      if (sql.includes('update "RecordScoreHistory"')) return Promise.resolve([{ id: "history-1" }]);
      return Promise.resolve([]);
    });

    const result = await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" });

    expect(result.mergeAuditId).toBeTruthy();
    // Loser was updated more recently, so its non-null fields win by default survivorship.
    const survivorUpdateCall = dbMocks.queryOne.mock.calls.find((c) => String(c[0]).startsWith('update "Lead" set "name"'));
    expect(survivorUpdateCall?.[1]).toContain("Loser Name");
    expect(survivorUpdateCall?.[1]).toContain("loser@x.com");

    const mergeAuditInsert = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('insert into "MergeAudit"'));
    expect(mergeAuditInsert).toBeTruthy();
    const auditParams = mergeAuditInsert![1];
    const loserSnapshot = auditParams[5];
    const survivorBefore = auditParams[6];
    const repointedRows = auditParams[8];
    expect(loserSnapshot.id).toBe("lead-2");
    expect(survivorBefore.id).toBe("lead-1");
    expect(repointedRows.deleted).toEqual(expect.arrayContaining([expect.objectContaining({ table: "RecordScore" })]));

    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "MERGE", "LEAD", "lead-1", expect.anything(), expect.anything(), expect.objectContaining({ loserId: "lead-2" }));

    const mergedFlagCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('"mergedIntoId" = $1'));
    expect(mergedFlagCall?.[1]).toEqual(["lead-1", expect.any(String), "tenant-a", "lead-2"]);
  });

  // Review 24 Dec 2026: a disposition left on the merged-away lead kept its promised callback where
  // no later call could reach it, so the call reports counted it as missed for ever.
  it("moves the merged-away lead's dispositions to the lead that stays, and records them for un-merging", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-2" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1" }));
    dbMocks.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('update "CallDisposition"') ? [{ id: "disposition-1" }] : []));

    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" });

    const moved = dbMocks.query.mock.calls.find((c) => String(c[0]).includes('update "CallDisposition" t set "leadId" = $1'));
    expect(moved?.[1]).toEqual(["lead-1", "lead-2", "tenant-a"]);
    const audit = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('insert into "MergeAudit"'));
    expect(audit![1][8].repointed).toEqual(expect.arrayContaining([{ table: "CallDisposition", column: "leadId", ids: ["disposition-1"] }]));
  });

  it("keeps the value of the record chosen for a field, over the newer record's", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1", name: "Survivor Name", updatedAt: "2026-02-01T00:00:00.000Z" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-2", name: "Loser Name", updatedAt: "2026-01-01T00:00:00.000Z" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1", name: "Loser Name" }));
    dbMocks.query.mockResolvedValue([]);

    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { name: "lead-2", email: "someone-else", mergedIntoId: "lead-2" } });

    const survivorUpdateCall = dbMocks.queryOne.mock.calls.find((c) => String(c[0]).startsWith('update "Lead" set "name"'));
    expect(survivorUpdateCall?.[1]).toContain("Loser Name");
    expect(survivorUpdateCall?.[1]).not.toContain("someone-else"); // not one of the two records: the usual choice stands
    expect(String(survivorUpdateCall?.[0])).not.toContain("mergedIntoId");
  });

  it("writes the phone parts of the surviving phone to the survivor", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-2", phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1" }));
    dbMocks.query.mockResolvedValue([]);

    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });

    const call = dbMocks.queryOne.mock.calls.find((c) => String(c[0]).startsWith('update "Lead" set "name"'));
    expect(String(call![0])).toMatch(/"phoneCountryCode" = \$\d+, "phoneNational" = \$\d+/);
    expect(call![1]).toEqual(expect.arrayContaining(["+12025550123", "1", "2025550123"]));
  });

  it("never returns the phone parts, but audits the raw survivor row", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-2" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1", phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123" }));
    dbMocks.query.mockResolvedValue([]);

    const result: any = await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });

    expect(result.survivor.phone).toBe("+12025550123");
    expect(result.survivor).not.toHaveProperty("phoneCountryCode");
    expect(result.survivor).not.toHaveProperty("phoneNational");
    expect(crmMocks.createAuditLog.mock.calls[0][5]).toHaveProperty("phoneCountryCode", "1");
  });

  it("nulls the parts when the surviving phone is a legacy value that is not E.164", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-2", phone: "555-1234" }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1" }));
    dbMocks.query.mockResolvedValue([]);

    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });

    const call = dbMocks.queryOne.mock.calls.find((c) => String(c[0]).startsWith('update "Lead" set "name"'));
    expect(call![1]).toEqual(expect.arrayContaining(["555-1234", null, null]));
  });

  // Old parked minor (final-review messaging M-8): the "needs review" mark stayed with the lead, not
  // with the number, so a merge could leave an undiallable number unmarked or a good number marked.
  const mergedLeadWrite = () => {
    const call = dbMocks.queryOne.mock.calls.find((c) => String(c[0]).startsWith('update "Lead" set "name"'))!;
    const columns = [...String(call[0]).matchAll(/"(\w+)" = \$\d+/g)].map((match) => match[1]);
    return Object.fromEntries(columns.map((column, index) => [column, (call[1] as unknown[])[index]]));
  };
  const arrangeMerge = (survivor: Record<string, unknown>, loser: Record<string, unknown>) => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1", ...survivor }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-2", ...loser }))
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1" }));
    dbMocks.query.mockResolvedValue([]);
  };

  it("marks the kept lead for review when it takes a number that can't be dialled, with that number's reason", async () => {
    arrangeMerge({ phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210", phoneReviewReason: null }, { phone: "555-1234", phoneReviewReason: "Checked by hand: old landline" });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    expect(mergedLeadWrite()).toMatchObject({ phone: "555-1234", phoneCountryCode: null, phoneNational: null, phoneReviewReason: "Checked by hand: old landline" });
  });

  it("marks it with the standard reason when the undiallable number's own lead had none", async () => {
    arrangeMerge({ phone: "+919876543210", phoneReviewReason: null }, { phone: "555-1234", phoneReviewReason: null });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    expect(String(mergedLeadWrite().phoneReviewReason)).toMatch(/Invalid or ambiguous phone number/);
  });

  it("clears the kept lead's review mark when it takes the other lead's good number", async () => {
    arrangeMerge({ phone: "555-1234", phoneReviewReason: "Invalid or ambiguous phone number. Confirm the country and number." }, { phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123", phoneReviewReason: null });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    expect(mergedLeadWrite()).toMatchObject({ phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123", phoneReviewReason: null });
  });

  it("keeps the kept lead's own mark when its own undiallable number stays", async () => {
    arrangeMerge({ phone: "555-1234", phoneReviewReason: "Needs a country" }, { phone: "+12025550123", phoneReviewReason: null });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-1" } });
    expect(mergedLeadWrite()).toMatchObject({ phone: "555-1234", phoneReviewReason: "Needs a country" });
  });

  it("a lead left without a phone has no review mark", async () => {
    arrangeMerge({ phone: null, phoneReviewReason: null }, { phone: null, phoneReviewReason: null });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" });
    expect(mergedLeadWrite()).toMatchObject({ phone: null, phoneReviewReason: null });
  });
});

describe("comparing two duplicates before a merge", () => {
  const OLD = "2026-01-01T00:00:00.000Z", NEW = "2026-02-01T00:00:00.000Z";
  const match = (entityType: string, ids = ["a", "b"]) => ({ id: "match-1", entityType, recordIds: ids, status: "PENDING" });
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset().mockResolvedValue(null);
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
  });

  it("shows the differing fields, suggests the newer value or the only one there is, and says what moves", async () => {
    dbMocks.queryOne.mockImplementation((sql: string) => Promise.resolve(sql.includes('"DedupeMatch"') ? match("LEAD") : sql.includes('from "Task"') ? { count: 1 } : sql.includes('from "Activity"') ? { count: 3 } : { count: 0 }));
    dbMocks.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('from "User"') ? [{ id: "u1", name: "Asha" }] : sql.includes('from "Lead"') ? [
      mockLeadRow({ id: "a", name: "Old", email: "old@x.com", company: "Acme", status: "NEW", ownerId: "u1", updatedAt: OLD }),
      mockLeadRow({ id: "b", name: "New", email: "", company: "Acme", status: "LOST", ownerId: "gone", updatedAt: NEW }),
    ] : []));
    const result = await compareDedupeMatchForTenant(user, { matchId: "match-1", survivorId: "a", loserId: "b" });
    const by = Object.fromEntries(result.fields.map((field) => [field.key, field]));
    expect(result.records.map((record) => record.label)).toEqual(["Old", "New"]);
    expect(by.name).toMatchObject({ keep: "b", values: { a: "Old", b: "New" }, hidden: false, fixed: false });
    expect(by.email).toMatchObject({ keep: "a", values: { a: "old@x.com", b: null } });
    expect(by.status.values).toEqual({ a: "Status NEW", b: "Status LOST" });
    expect(by.ownerId.values).toEqual({ a: "Asha", b: "No longer there" });
    expect(by.company).toBeUndefined();
    expect(result.sameFields).toContain("Company");
    expect(result.moves).toEqual(["3 activities", "1 task"]);
  });

  it("keeps the stage of the record that stays when the two are of different types, also in the merge", async () => {
    const rows = [{ id: "a", title: "A", opportunityTypeId: "t1", stageId: "s1", updatedAt: OLD }, { id: "b", title: "B", opportunityTypeId: "t2", stageId: "s2", updatedAt: NEW }];
    dbMocks.queryOne.mockImplementation((sql: string) => Promise.resolve(sql.includes('"DedupeMatch"') ? match("OPPORTUNITY") : { count: 0 }));
    dbMocks.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('from "Opportunity"') ? rows : []));
    const result = await compareDedupeMatchForTenant(user, { matchId: "match-1", survivorId: "a", loserId: "b" });
    expect(result.fields.find((field) => field.key === "stageId")).toMatchObject({ fixed: true, keep: "a" });

    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset().mockResolvedValueOnce(match("OPPORTUNITY")).mockResolvedValueOnce(rows[0]).mockResolvedValueOnce(rows[1]).mockResolvedValueOnce(rows[0]);
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "a", keepFrom: { stageId: "b" } });
    const written = dbMocks.queryOne.mock.calls.find((call) => String(call[0]).startsWith('update "Opportunity"'))![1];
    expect(written).toContain("s1");
    expect(written).not.toContain("s2");
  });

  it("never shows or lets them choose a field that is hidden from them", async () => {
    const limited = { ...user, permissionTemplates: [{ permissions: { fieldPermissions: { lead: { email: "hidden" } } } }] } as any;
    const rows = [mockLeadRow({ id: "a", email: "secret@x.com", updatedAt: OLD }), mockLeadRow({ id: "b", email: "other@x.com", updatedAt: NEW })];
    dbMocks.queryOne.mockImplementation((sql: string) => Promise.resolve(sql.includes('"DedupeMatch"') ? match("LEAD") : { count: 0 }));
    dbMocks.query.mockImplementation((sql: string) => Promise.resolve(sql.includes('from "Lead"') ? rows : []));
    const result = await compareDedupeMatchForTenant(limited, { matchId: "match-1", survivorId: "a", loserId: "b" });
    expect(result.fields.find((field) => field.key === "email")).toMatchObject({ hidden: true, values: { a: null, b: null } });
    expect(JSON.stringify(result)).not.toContain("x.com");
  });

  it("merges the pair that was compared in a group of three, and refuses a record outside it", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(match("LEAD", ["a", "b", "c"])).mockResolvedValueOnce(mockLeadRow({ id: "a" })).mockResolvedValueOnce(mockLeadRow({ id: "c" })).mockResolvedValueOnce(mockLeadRow({ id: "a" }));
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "a", loserId: "c" });
    expect(dbMocks.queryOne.mock.calls[2][1]).toEqual(["tenant-a", "c"]);
    dbMocks.queryOne.mockReset().mockResolvedValue(match("LEAD"));
    await expect(compareDedupeMatchForTenant(user, { matchId: "match-1", survivorId: "a", loserId: "z" })).rejects.toThrow("SURVIVOR_NOT_IN_MATCH");
  });
});

describe("unmergeForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset();
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  });

  it("throws MERGE_AUDIT_NOT_FOUND when the audit row doesn't exist", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(unmergeForTenant(user, "audit-1")).rejects.toThrow("MERGE_AUDIT_NOT_FOUND");
  });

  it("throws ALREADY_UNMERGED when this merge was already undone", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "audit-1", unmergedAt: "2026-01-01T00:00:00.000Z" });
    await expect(unmergeForTenant(user, "audit-1")).rejects.toThrow("ALREADY_UNMERGED");
  });

  it("restores the loser, restores the survivor's pre-merge fields, and reverses every repointed child row -- reporting what's not recoverable", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({
      id: "audit-1",
      entityType: "LEAD",
      survivorId: "lead-1",
      loserId: "lead-2",
      unmergedAt: null,
      survivorSnapshotBefore: mockLeadRow({ id: "lead-1", name: "Survivor Name" }),
      repointedRows: {
        repointed: [{ table: "Activity", column: "leadId", ids: ["activity-1", "activity-2"] }],
        deleted: [{ table: "RecordScore", column: "recordId", ids: ["score-1"] }],
      },
    });

    const result = await unmergeForTenant(user, "audit-1");

    expect(result.reversed).toHaveLength(1);
    expect(result.notRecoverable).toHaveLength(1);
    expect(result.notRecoverable[0].table).toBe("RecordScore");

    const restoreLoserCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('"mergedIntoId" = null'));
    expect(restoreLoserCall?.[1]).toEqual(expect.arrayContaining(["lead-2"]));

    const reverseActivityCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('update "Activity" set "leadId"'));
    expect(reverseActivityCall?.[1]).toEqual(["lead-2", "tenant-a", ["activity-1", "activity-2"]]);

    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "UNMERGE", "LEAD", "lead-1", null, null, expect.objectContaining({ loserId: "lead-2" }));
  });

  it("gives dispositions and calls back to the restored lead; a call's uuid id is matched as text", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({
      id: "audit-1", entityType: "LEAD", survivorId: "lead-1", loserId: "lead-2", unmergedAt: null,
      survivorSnapshotBefore: mockLeadRow({ id: "lead-1" }),
      repointedRows: { repointed: [{ table: "CallDisposition", column: "leadId", ids: ["disposition-1"] }, { table: "TelephonyCallLog", column: "leadId", ids: ["0b1f3c1e-0000-4000-8000-000000000001"] }], deleted: [] },
    });

    await unmergeForTenant(user, "audit-1");

    const back = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('update "CallDisposition" set "leadId"'));
    expect(back?.[1]).toEqual(["lead-2", "tenant-a", ["disposition-1"]]);
    const call = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('update "TelephonyCallLog" set "leadId"'));
    expect(String(call![0])).toContain("id::text = any($3::text[])");
  });

  it("restores the survivor's phone parts from its restored phone, even from an older snapshot without them", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({
      id: "audit-1", entityType: "LEAD", survivorId: "lead-1", loserId: "lead-2", unmergedAt: null,
      survivorSnapshotBefore: mockLeadRow({ id: "lead-1", phone: "+919876543210" }),
      repointedRows: { repointed: [], deleted: [] },
    });

    await unmergeForTenant(user, "audit-1");

    const call = dbMocks.execute.mock.calls.find((c) => String(c[0]).startsWith('update "Lead" set "name"'));
    expect(String(call![0])).toMatch(/"phoneCountryCode" = \$\d+, "phoneNational" = \$\d+/);
    expect(call![1]).toEqual(expect.arrayContaining(["+919876543210", "91", "9876543210"]));
  });
});
