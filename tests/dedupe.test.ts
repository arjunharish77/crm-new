import { beforeEach, describe, expect, it, vi } from "vitest";

const dbMocks = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
// The transaction's own connection: every statement of a merge has to be given it.
const txMocks = vi.hoisted(() => { const tx = { query: vi.fn() }; return { tx, withTransaction: vi.fn((_user: unknown, run: (client: unknown) => unknown) => run(tx)) }; });
const crmMocks = vi.hoisted(() => ({ createAuditLog: vi.fn().mockResolvedValue(undefined), leadStatusNames: vi.fn().mockResolvedValue((key: string) => `Status ${key}`) }));

vi.mock("@/lib/db/query", () => dbMocks);
vi.mock("@/lib/db/transaction", () => ({ withTransaction: txMocks.withTransaction }));
vi.mock("@/lib/server/crm", () => crmMocks);
const automationMocks = vi.hoisted(() => ({ runAutomationsForEvent: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/repositories/automations-postgres", () => automationMocks);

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

type Row = Record<string, unknown>;
/** The two records as the merge locks them, and what each moved table answers. */
const arrangeRecords = (records: Row[], moved: (sql: string, values: unknown[]) => Row[] = () => []) =>
  dbMocks.query.mockImplementation((sql: string, values: unknown[] = []) => Promise.resolve(sql.includes("order by id for update") ? records : moved(sql, values)));
const arrangeMerge = (survivor: Row, loser: Row, moved?: (sql: string, values: unknown[]) => Row[]) => {
  const records = [mockLeadRow({ id: "lead-1", ...survivor }), mockLeadRow({ id: "lead-2", ...loser })];
  dbMocks.queryOne
    .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
    .mockResolvedValueOnce(mockLeadRow({ id: "lead-1" }));
  arrangeRecords(records, moved);
};
/** The columns and values of an update of the kept record, without its time. */
const writeOf = (call: unknown[] | undefined) => {
  const columns = [...String(call![0]).split(" where ")[0].matchAll(/"(\w+)" = \$\d+/g)].map((match) => match[1]);
  const write = Object.fromEntries(columns.map((column, index) => [column, (call![1] as unknown[])[index]]));
  delete write.updatedAt;
  return write;
};
const keptWrite = (table = "Lead") => writeOf(dbMocks.queryOne.mock.calls.find((c) => String(c[0]).startsWith(`update "${table}" set`)));
const auditRow = () => { const values = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('insert into "MergeAudit"'))![1]; return { loser: values[5], before: values[6], wrote: values[7], rows: values[8] }; };

describe("mergeRecordsForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
    txMocks.withTransaction.mockClear();
  });

  it("throws DEDUPE_MATCH_NOT_PENDING when the atomic claim fails", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" })).rejects.toThrow("DEDUPE_MATCH_NOT_PENDING");
  });

  // The transaction puts the match back when anything throws: nothing is reopened by hand.
  it("throws SURVIVOR_NOT_IN_MATCH when the survivor id isn't part of the group", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" });
    await expect(mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-999" })).rejects.toThrow("SURVIVOR_NOT_IN_MATCH");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("throws RECORD_NOT_FOUND when a matched record is gone or merged already", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" });
    arrangeRecords([mockLeadRow({ id: "lead-2" })]);
    await expect(mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" })).rejects.toThrow("RECORD_NOT_FOUND");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  // INT-08: about forty statements without a transaction; a failure left half a merge behind.
  it("runs every statement in one transaction, and the automations of a case after it", async () => {
    const order: string[] = [];
    txMocks.withTransaction.mockImplementationOnce(async (_user, run) => { const result = await run(txMocks.tx); order.push("saved"); return result; });
    automationMocks.runAutomationsForEvent.mockImplementationOnce(async () => { order.push("automations"); });
    dbMocks.queryOne.mockResolvedValueOnce({ id: "match-1", entityType: "CASE", recordIds: ["a", "b"], status: "MERGED" }).mockResolvedValueOnce({ id: "a", subject: "Fees" });
    arrangeRecords([{ id: "a", subject: "Fees", updatedAt: "2026-01-01T00:00:00.000Z" }, { id: "b", subject: "Fees", updatedAt: "2026-02-01T00:00:00.000Z" }]);
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "a" });
    expect(order).toEqual(["saved", "automations"]);
    arrangeMerge({}, { doNotCall: true });
    txMocks.tx.query.mockReset().mockResolvedValue({ rows: [] });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" });
    expect(txMocks.withTransaction).toHaveBeenCalledTimes(2);
    for (const call of [...dbMocks.query.mock.calls, ...dbMocks.queryOne.mock.calls, ...dbMocks.execute.mock.calls]) expect(call[2], String(call[0]).replace(/\s+/g, " ").slice(0, 80)).toBe(txMocks.tx);
    expect(txMocks.tx.query).toHaveBeenCalled(); // the do-not-contact flags, on the same connection
    for (const call of crmMocks.createAuditLog.mock.calls) expect(call[7]).toBe(txMocks.tx);
  });

  it("locks both records lowest id first, and marks the other one merged before it writes the kept one", async () => {
    arrangeMerge({ updatedAt: "2026-01-01T00:00:00.000Z" }, { phone: "+12025550123" });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    const lock = dbMocks.query.mock.calls.findIndex((c) => /"mergedIntoId" is null and "deletedAt" is null order by id for update$/.test(String(c[0])));
    const gone = dbMocks.execute.mock.calls.findIndex((c) => String(c[0]).includes('"mergedIntoId" = $1'));
    const written = dbMocks.queryOne.mock.calls.findIndex((c) => String(c[0]).startsWith('update "Lead" set'));
    expect(dbMocks.query.mock.invocationCallOrder[lock]).toBeLessThan(dbMocks.execute.mock.invocationCallOrder[gone]);
    expect(dbMocks.execute.mock.invocationCallOrder[gone]).toBeLessThan(dbMocks.queryOne.mock.invocationCallOrder[written]);
  });

  it("merges two leads: applies survivorship, repoints child rows, records a MergeAudit, and writes an AuditLog", async () => {
    // The loser is newer.
    arrangeMerge({ name: "Survivor Name", updatedAt: "2026-01-01T00:00:00.000Z" }, { name: "Loser Name", email: "loser@x.com", updatedAt: "2026-02-01T00:00:00.000Z" }, (sql) => {
      // Every repoint UPDATE ... RETURNING id call: simulate one row moved.
      if (sql.startsWith('update "') && sql.includes("returning id") && !sql.includes("LeadListMember") && !sql.includes("RecordScore")) return [{ id: "child-1" }];
      if (sql.includes('update "LeadListMember"')) return [{ id: "member-1" }];
      if (sql.includes('delete from "RecordScore"')) return [{ id: "score-1" }]; // survivor already had one -- dropped
      if (sql.includes('update "RecordScoreHistory"')) return [{ id: "history-1" }];
      return [];
    });

    const result = await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" });

    expect(result.mergeAuditId).toBeTruthy();
    // Loser was updated more recently, so its non-null fields win by default survivorship.
    // Nothing else is written: what somebody else saved on the kept lead meanwhile is not overwritten.
    expect(keptWrite()).toEqual({ name: "Loser Name", email: "loser@x.com" });

    const audit = auditRow();
    expect(audit.loser.id).toBe("lead-2");
    expect(audit.before.id).toBe("lead-1");
    expect(audit.wrote).toEqual({ name: "Loser Name", email: "loser@x.com" });
    expect(audit.rows.deleted).toEqual(expect.arrayContaining([expect.objectContaining({ table: "RecordScore" })]));

    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "MERGE", "LEAD", "lead-1", expect.anything(), expect.anything(), expect.objectContaining({ loserId: "lead-2" }), txMocks.tx);

    const mergedFlagCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('"mergedIntoId" = $1'));
    expect(mergedFlagCall?.[1]).toEqual(["lead-1", expect.any(String), "tenant-a", "lead-2"]);
  });

  // Review 24 Dec 2026: a disposition left on the merged-away lead kept its promised callback where
  // no later call could reach it, so the call reports counted it as missed for ever.
  it("moves the merged-away lead's dispositions to the lead that stays, and records them for un-merging", async () => {
    arrangeMerge({}, {}, (sql) => (sql.includes('update "CallDisposition"') ? [{ id: "disposition-1" }] : []));

    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" });

    const moved = dbMocks.query.mock.calls.find((c) => String(c[0]).includes('update "CallDisposition" t set "leadId" = $1'));
    expect(moved?.[1]).toEqual(["lead-1", "lead-2", "tenant-a"]);
    expect(auditRow().rows.repointed).toEqual(expect.arrayContaining([{ table: "CallDisposition", column: "leadId", ids: ["disposition-1"] }]));
  });

  it("keeps one place per call campaign, the one that has got further, and saves the other whole", async () => {
    const place = (id: string, campaignId: string, leadId: string, status: string) => ({ row: { id, campaignId, leadId, status, tenantId: "tenant-a" } });
    arrangeMerge({}, {}, (sql) => sql.includes('from "CallCampaignMember"') ? [
      place("own-1", "c1", "lead-1", "PENDING"), place("their-1", "c1", "lead-2", "CALLBACK_SCHEDULED"),
      place("own-2", "c2", "lead-1", "COMPLETED"), place("their-2", "c2", "lead-2", "PENDING"),
      place("own-3", "c3", "lead-1", "DO_NOT_CALL"), place("their-3", "c3", "lead-2", "DO_NOT_CALL"),
      place("their-4", "c4", "lead-2", "PENDING"),
    ] : sql.includes('update "VoiceBotCall"') ? [{ id: "their-2" }] : sql.includes('update "CallCampaignMember"') ? [{ id: "their-1" }, { id: "their-4" }] : []);
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1" });
    const gone = dbMocks.execute.mock.calls.find((c) => String(c[0]).startsWith('delete from "CallCampaignMember"'));
    expect(gone?.[1]).toEqual(["tenant-a", ["own-1", "their-2", "their-3"]]);
    const { rows } = auditRow();
    expect(rows.removed.map((row: Row) => [row.id, row.leadId, row.status])).toEqual([["own-1", "lead-1", "PENDING"], ["their-2", "lead-2", "PENDING"], ["their-3", "lead-2", "DO_NOT_CALL"]]);
    expect(rows.repointed).toEqual(expect.arrayContaining([{ table: "CallCampaignMember", column: "leadId", ids: ["their-1", "their-4"] }]));
  });

  it("keeps the value of the record chosen for a field, over the newer record's", async () => {
    arrangeMerge({ name: "Survivor Name", updatedAt: "2026-02-01T00:00:00.000Z" }, { name: "Loser Name", updatedAt: "2026-01-01T00:00:00.000Z" });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { name: "lead-2", email: "someone-else", mergedIntoId: "lead-2" } });
    // An id that is not one of the two records: the usual choice stands.
    expect(keptWrite()).toEqual({ name: "Loser Name" });
  });

  it("writes the phone parts of the surviving phone to the survivor", async () => {
    arrangeMerge({ phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" }, { phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123" });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    expect(keptWrite()).toEqual({ phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123", phoneReviewReason: null });
  });

  it("never returns the phone parts, but audits the raw survivor row", async () => {
    dbMocks.queryOne
      .mockResolvedValueOnce({ id: "match-1", entityType: "LEAD", recordIds: ["lead-1", "lead-2"], status: "MERGED" })
      .mockResolvedValueOnce(mockLeadRow({ id: "lead-1", phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123" }));
    arrangeRecords([mockLeadRow({ id: "lead-1" }), mockLeadRow({ id: "lead-2" })]);

    const result: any = await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });

    expect(result.survivor.phone).toBe("+12025550123");
    expect(result.survivor).not.toHaveProperty("phoneCountryCode");
    expect(result.survivor).not.toHaveProperty("phoneNational");
    expect(crmMocks.createAuditLog.mock.calls[0][5]).toHaveProperty("phoneCountryCode", "1");
  });

  it("nulls the parts when the surviving phone is a legacy value that is not E.164", async () => {
    arrangeMerge({ phone: "+919876543210" }, { phone: "555-1234" });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    expect(keptWrite()).toMatchObject({ phone: "555-1234", phoneCountryCode: null, phoneNational: null });
  });

  // Old parked minor (final-review messaging M-8): the "needs review" mark stayed with the lead, not
  // with the number, so a merge could leave an undiallable number unmarked or a good number marked.
  it("marks the kept lead for review when it takes a number that can't be dialled, with that number's reason", async () => {
    arrangeMerge({ phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210", phoneReviewReason: null }, { phone: "555-1234", phoneReviewReason: "Checked by hand: old landline" });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    expect(keptWrite()).toMatchObject({ phone: "555-1234", phoneCountryCode: null, phoneNational: null, phoneReviewReason: "Checked by hand: old landline" });
  });

  it("marks it with the standard reason when the undiallable number's own lead had none", async () => {
    arrangeMerge({ phone: "+919876543210", phoneReviewReason: null }, { phone: "555-1234", phoneReviewReason: null });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    expect(String(keptWrite().phoneReviewReason)).toMatch(/Invalid or ambiguous phone number/);
  });

  it("clears the kept lead's review mark when it takes the other lead's good number", async () => {
    arrangeMerge({ phone: "555-1234", phoneReviewReason: "Invalid or ambiguous phone number. Confirm the country and number." }, { phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123", phoneReviewReason: null });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-2" } });
    expect(keptWrite()).toMatchObject({ phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123", phoneReviewReason: null });
  });

  it("leaves the kept lead's own number and its mark alone when they stay", async () => {
    arrangeMerge({ phone: "555-1234", phoneReviewReason: "Needs a country" }, { phone: "+12025550123", phoneReviewReason: null });
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "lead-1", keepFrom: { phone: "lead-1" } });
    expect(keptWrite()).toEqual({});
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

    dbMocks.query.mockReset();
    arrangeRecords(rows);
    dbMocks.queryOne.mockReset().mockResolvedValueOnce(match("OPPORTUNITY")).mockResolvedValueOnce(rows[0]);
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "a", keepFrom: { stageId: "b" } });
    expect(keptWrite("Opportunity")).toEqual({ title: "B" });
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
    dbMocks.queryOne.mockResolvedValueOnce(match("LEAD", ["a", "b", "c"])).mockResolvedValueOnce(mockLeadRow({ id: "a" }));
    arrangeRecords([mockLeadRow({ id: "a" }), mockLeadRow({ id: "c" })]);
    await mergeRecordsForTenant(user, { matchId: "match-1", survivorId: "a", loserId: "c" });
    expect(dbMocks.query.mock.calls[0][1]).toEqual(["tenant-a", ["a", "c"]]);
    dbMocks.queryOne.mockReset().mockResolvedValue(match("LEAD"));
    await expect(compareDedupeMatchForTenant(user, { matchId: "match-1", survivorId: "a", loserId: "z" })).rejects.toThrow("SURVIVOR_NOT_IN_MATCH");
  });
});

describe("unmergeForTenant", () => {
  beforeEach(() => {
    dbMocks.query.mockReset().mockResolvedValue([]);
    dbMocks.queryOne.mockReset();
    dbMocks.execute.mockReset().mockResolvedValue(undefined);
    crmMocks.createAuditLog.mockReset().mockResolvedValue(undefined);
  });
  const MERGED_AT = "2026-06-01T10:00:00.000Z";
  /** A merge of lead-2 into lead-1, and how lead-1 is today. */
  const arrangeUnmerge = (audit: Row, today: Row, answer: (sql: string) => Row[] = () => []) => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "audit-1", entityType: "LEAD", survivorId: "lead-1", loserId: "lead-2", unmergedAt: null, createdAt: MERGED_AT, repointedRows: { repointed: [], deleted: [] }, ...audit });
    arrangeRecords([mockLeadRow({ id: "lead-1", ...today }), mockLeadRow({ id: "lead-2", mergedIntoId: "lead-1" })], (sql) => (sql.includes("with recursive onwards") ? [{ id: "lead-1" }, { id: "lead-9" }] : answer(sql)));
  };
  const keptPutBack = (table = "Lead") => writeOf(dbMocks.execute.mock.calls.find((c) => String(c[0]).startsWith(`update "${table}" set`) && !String(c[0]).includes("mergedIntoId")));

  it("throws MERGE_AUDIT_NOT_FOUND when the audit row doesn't exist", async () => {
    dbMocks.queryOne.mockResolvedValueOnce(null);
    await expect(unmergeForTenant(user, "audit-1")).rejects.toThrow("MERGE_AUDIT_NOT_FOUND");
  });

  it("throws ALREADY_UNMERGED when this merge was already undone", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "audit-1", unmergedAt: "2026-01-01T00:00:00.000Z" });
    await expect(unmergeForTenant(user, "audit-1")).rejects.toThrow("ALREADY_UNMERGED");
  });

  it("changes nothing when the record that was merged in no longer exists", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "audit-1", entityType: "LEAD", survivorId: "lead-1", loserId: "lead-2", unmergedAt: null });
    arrangeRecords([mockLeadRow({ id: "lead-1" })]);
    await expect(unmergeForTenant(user, "audit-1")).rejects.toThrow("RECORD_NOT_FOUND");
    expect(dbMocks.execute).not.toHaveBeenCalled();
  });

  it("restores the loser and every repointed child row that is still where the merge put it -- reporting what's not recoverable", async () => {
    arrangeUnmerge({
      survivorSnapshotBefore: mockLeadRow({ id: "lead-1" }), fieldChoices: {},
      repointedRows: {
        repointed: [{ table: "Activity", column: "leadId", ids: ["activity-1", "activity-2"] }],
        deleted: [{ table: "RecordScore", column: "recordId", ids: ["score-1"] }],
      },
    }, {});

    const result = await unmergeForTenant(user, "audit-1");

    expect(result.reversed).toHaveLength(1);
    expect(result.notRecoverable).toHaveLength(1);
    expect(result.notRecoverable[0].table).toBe("RecordScore");
    expect(result.kept).toEqual([]);

    const restoreLoserCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('"mergedIntoId" = null'));
    expect(restoreLoserCall?.[1]).toEqual(expect.arrayContaining(["lead-2"]));

    // Also when the kept lead was itself merged into another one (lead-9) since.
    const reverseActivityCall = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('update "Activity" set "leadId"'));
    expect(reverseActivityCall?.[1]).toEqual(["lead-2", "tenant-a", ["activity-1", "activity-2"], ["lead-1", "lead-9"]]);

    expect(crmMocks.createAuditLog).toHaveBeenCalledWith(user, "UNMERGE", "LEAD", "lead-1", null, null, expect.objectContaining({ loserId: "lead-2" }), txMocks.tx);
    for (const call of [...dbMocks.query.mock.calls, ...dbMocks.queryOne.mock.calls, ...dbMocks.execute.mock.calls]) expect(call[2]).toBe(txMocks.tx);
  });

  it("gives dispositions and calls back to the restored lead; a call's uuid ids are matched as text", async () => {
    arrangeUnmerge({
      survivorSnapshotBefore: mockLeadRow({ id: "lead-1" }), fieldChoices: {},
      repointedRows: { repointed: [{ table: "CallDisposition", column: "leadId", ids: ["disposition-1"] }, { table: "TelephonyCallLog", column: "leadId", ids: ["0b1f3c1e-0000-4000-8000-000000000001"] }], deleted: [] },
    }, {});

    await unmergeForTenant(user, "audit-1");

    const back = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('update "CallDisposition" set "leadId"'));
    expect(back?.[1].slice(0, 3)).toEqual(["lead-2", "tenant-a", ["disposition-1"]]);
    const call = dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('update "TelephonyCallLog" set "leadId"'));
    expect(String(call![0])).toContain(`id::text = any($3::text[]) and "leadId"::text = any($4::text[])`);
  });

  // INT-09: every field went back to the day of the merge, whatever people had done since.
  it("puts back only what the merge changed and nobody changed since, and names the rest without its value", async () => {
    arrangeUnmerge({
      survivorSnapshotBefore: mockLeadRow({ id: "lead-1", name: "Before", email: "before@x.com", phone: "+919876543210", status: "NEW", company: "Same" }),
      fieldChoices: { name: "Merged", email: "merged@x.com", phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123", phoneReviewReason: null },
    }, { name: "Merged", email: "typed@x.com", phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123", status: "WON", company: "Same" });
    const result = await unmergeForTenant(user, "audit-1");
    expect(keptPutBack()).toEqual({ name: "Before", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210", phoneReviewReason: null });
    expect(result.kept).toEqual([{ key: "email", label: "Email" }, { key: "status", label: "Status" }]);
    expect(JSON.stringify([result, crmMocks.createAuditLog.mock.calls[0][6]])).not.toContain("typed@x.com");
  });

  it("does not name a field that somebody put back by hand already", async () => {
    arrangeUnmerge({ survivorSnapshotBefore: mockLeadRow({ id: "lead-1", name: "Before" }), fieldChoices: { name: "Merged" } }, { name: "Before" });
    expect((await unmergeForTenant(user, "audit-1")).kept).toEqual([]);
    expect(keptPutBack()).toEqual({});
  });

  it("reads an older merge record, which holds every field and a phone without its parts", async () => {
    const before = mockLeadRow({ id: "lead-1", name: "Before", phone: "+919876543210", company: "Acme" });
    arrangeUnmerge({
      survivorSnapshotBefore: before,
      fieldChoices: { name: "Before", email: null, phone: "555-1234", company: "Other", source: null, status: "NEW", ownerId: null, tags: [], phoneCountryCode: null, phoneNational: null, phoneReviewReason: "Needs a country" },
    }, { name: "Before", phone: "555-1234", phoneReviewReason: "Needs a country", company: "Typed later", status: "NEW" });
    const result = await unmergeForTenant(user, "audit-1");
    expect(keptPutBack()).toEqual({ phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210", phoneReviewReason: null });
    expect(result.kept).toEqual([{ key: "company", label: "Company" }]);
  });

  it("knows an amount and a closing date again, though the merge record holds them as text", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "audit-1", entityType: "OPPORTUNITY", survivorId: "a", loserId: "b", unmergedAt: null, createdAt: MERGED_AT, repointedRows: { repointed: [], deleted: [] },
      survivorSnapshotBefore: { id: "a", amount: 1000, expectedCloseDate: "2026-07-01T00:00:00.000Z", title: "MBA" }, fieldChoices: { amount: 2500, expectedCloseDate: "2026-08-01T00:00:00.000Z" } });
    arrangeRecords([{ id: "a", amount: "2500.00", expectedCloseDate: new Date("2026-08-01T00:00:00.000Z"), title: "MBA" }, { id: "b" }], (sql) => (sql.includes("onwards") ? [{ id: "a" }] : []));
    const result = await unmergeForTenant(user, "audit-1");
    expect(keptPutBack("Opportunity")).toEqual({ amount: 1000, expectedCloseDate: "2026-07-01T00:00:00.000Z" });
    expect(result.kept).toEqual([]);
  });

  it("leaves a custom field that was changed since with the record it was changed on", async () => {
    arrangeUnmerge({ survivorSnapshotBefore: mockLeadRow({ id: "lead-1" }), fieldChoices: {}, repointedRows: { repointed: [{ table: "CustomFieldValue", column: "recordId", ids: ["v1", "v2"] }], deleted: [] } }, {},
      (sql) => (sql.includes('from "CustomFieldValue"') ? [{ id: "v2", key: "course", label: "Course wanted" }] : []));
    const result = await unmergeForTenant(user, "audit-1");
    expect(result.kept).toEqual([{ key: "customFields.course", label: "Course wanted" }]);
    expect(dbMocks.execute.mock.calls.find((c) => String(c[0]).includes('update "CustomFieldValue"'))?.[1]).toEqual(["lead-2", "tenant-a", ["v1"], ["lead-1", "lead-9"]]);
  });
});
