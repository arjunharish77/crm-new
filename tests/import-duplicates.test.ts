import { readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The import's duplicate lookup for a batch of rows at a time (26 Dec 2026). That the batched query
// gives every row the answer the single lookup gives is proven on a real database
// (scripts/import-preview-rules-smoke.ts); here: which rows are asked about, how the answers are
// given back to their rows, what happens when the batch's query fails, and the keys the preview
// and the run use for rows of the same file that share a key.

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);

import { findDuplicateForImport, findDuplicatesForImport } from "@/lib/server/import-duplicates";

const user = { tenantId: "tenant-1" };

beforeEach(() => { vi.clearAllMocks(); });

describe("findDuplicatesForImport", () => {
  it("asks once for the whole batch, only about the rows that have the key, and answers in the rows' order", async () => {
    db.query.mockResolvedValue([{ ord: 2, key: "b@x.in", id: "lead-b" }, { ord: 1, key: "a@x.in", id: null }, { ord: 3, key: "b@x.in", id: "lead-b" }]);
    const answers = await findDuplicatesForImport(user, "LEAD", [{ name: "No email" }, { email: " A@x.in " }, null, { email: "b@x.in" }, { email: "", name: "Empty" }, { email: "B@X.IN" }]);
    expect(db.query).toHaveBeenCalledTimes(1);
    expect(db.queryOne).not.toHaveBeenCalled();
    const [sql, values] = db.query.mock.calls[0];
    // The emails as the rows give them: PostgreSQL does the comparing, as in the single lookup.
    expect(values).toEqual([[" A@x.in ", "b@x.in", "B@X.IN"], "tenant-1"]);
    expect(sql).toContain("lower(btrim(l.email))");
    expect(sql).toContain('l."mergedIntoId" is null');
    expect(sql).toMatch(/order by lower\(btrim\(l\.email\)\), l\."createdAt" asc, l\.id/);
    expect(answers.map((answer) => answer.id)).toEqual([null, null, null, "lead-b", null, "lead-b"]);
    // Rows without the key have nothing to match by.
    expect(answers[0]).toEqual({ id: null, sameAs: null, touches: [] });
    expect(answers[2]).toEqual({ id: null, sameAs: null, touches: [] });
  });

  it("asks nothing when no row has the key", async () => {
    expect(await findDuplicatesForImport(user, "OPPORTUNITY", [{ leadId: "l1" }, { title: "Deal" }, {}])).toEqual([
      { id: null, sameAs: null, touches: [] }, { id: null, sameAs: null, touches: [] }, { id: null, sameAs: null, touches: [] },
    ]);
    expect(db.query).not.toHaveBeenCalled();
  });

  it("gives rows of one file that the lookup would match to each other the same key", async () => {
    db.query.mockResolvedValue([{ ord: 1, key: "asha@x.in", id: null }, { ord: 2, key: "asha@x.in", id: null }, { ord: 3, key: "asha@x.in\t", id: null }]);
    const [first, second, tabbed] = await findDuplicatesForImport(user, "LEAD", [{ email: "asha@x.in" }, { email: "  ASHA@x.in " }, { email: "asha@x.in\t" }]);
    // The exact key is the email as PostgreSQL compares it: the preview treats the second row as a duplicate of the first, not the third.
    expect(first.sameAs).toBe("email:asha@x.in");
    expect(second.sameAs).toBe(first.sameAs);
    expect(tabbed.sameAs).not.toBe(first.sameAs);
    // The run looks again more widely: a row that might match what an earlier row wrote is never missed.
    expect(second.touches.some((key) => first.touches.includes(key))).toBe(true);
    expect(tabbed.touches.some((key) => first.touches.includes(key))).toBe(true);
  });

  it("matches opportunities by exactly the lead and the title, and looks again for a title written another way", async () => {
    db.query.mockResolvedValue([{ ord: 1, id: "deal-1" }, { ord: 2, id: null }, { ord: 3, id: null }]);
    const [exact, lower, other] = await findDuplicatesForImport({ tenantId: null }, "OPPORTUNITY", [{ leadId: "l1", title: "Admission" }, { leadId: "l1", title: "admission " }, { leadId: "l2", title: "Admission" }]);
    const [sql, values] = db.query.mock.calls[0];
    expect(values).toEqual([["l1", "l1", "l2"], ["Admission", "admission ", "Admission"]]);
    expect(sql).toContain('o."tenantId" is null');
    expect(exact.id).toBe("deal-1");
    expect(lower.sameAs).not.toBe(exact.sameAs);
    expect(lower.touches).toEqual(exact.touches);
    expect(other.touches).not.toEqual(exact.touches);
  });

  it("names no exact key for activities, and looks again for any later row of the same lead and type", async () => {
    db.query.mockResolvedValue([{ ord: 1, id: "act-1" }, { ord: 2, id: null }]);
    const [first, second] = await findDuplicatesForImport(user, "ACTIVITY", [{ leadId: "l1", typeId: "t1", dueAt: "2027-01-10T10:00:00Z" }, { leadId: "l1", typeId: "t1", dueAt: "2027-01-11" }]);
    expect(db.query.mock.calls[0][0]).toContain('k."dueAt"::timestamptz');
    expect([first.id, first.sameAs, second.sameAs]).toEqual(["act-1", null, null]);
    expect(second.touches).toEqual(first.touches);
  });

  it("looks each row up by itself when the batch's query fails, so only the row with the bad value fails", async () => {
    db.query.mockRejectedValue(new Error("batch failed"));
    const bad = new Error('invalid input syntax for type timestamp with time zone: "soon"');
    db.queryOne.mockResolvedValueOnce({ id: "act-1" }).mockRejectedValueOnce(bad).mockResolvedValueOnce(null);
    const answers = await findDuplicatesForImport(user, "ACTIVITY", [
      { leadId: "l1", typeId: "t1", dueAt: "2027-01-10" }, { leadId: "l1", typeId: "t1", dueAt: "soon" }, { leadId: "l2" }, { leadId: "l2", typeId: "t1", dueAt: "2027-01-12" },
    ]);
    expect(db.queryOne).toHaveBeenCalledTimes(3);
    expect(answers.map((answer) => [answer.id, answer.error ?? null, answer.alone ?? false])).toEqual([["act-1", null, true], [null, bad, true], [null, null, false], [null, null, true]]);
  });
});

describe("findDuplicateForImport (the lookup for one row, kept)", () => {
  it("is the query it always was", async () => {
    db.queryOne.mockResolvedValue({ id: "lead-1" });
    expect(await findDuplicateForImport(user, "LEAD", { email: "A@x.in" })).toBe("lead-1");
    const [sql, values] = db.queryOne.mock.calls[0];
    expect(sql.replace(/\s+/g, " ")).toContain('where lower(btrim(email)) = lower(btrim($1)) and "tenantId" = $2 and "mergedIntoId" is null order by "createdAt" asc, id limit 1');
    expect(values).toEqual(["A@x.in", "tenant-1"]);
    expect(await findDuplicateForImport(user, "LEAD", { name: "No email" })).toBeNull();
    expect(db.queryOne).toHaveBeenCalledTimes(1);
  });
});

describe("the preview and the run use the batched lookup", () => {
  const source = readFileSync(join(process.cwd(), "src/lib/server/crm.ts"), "utf8");
  const preview = source.slice(source.indexOf("export async function previewImportForTenant"), source.indexOf("export function importFileLabel"));
  const run = source.slice(source.indexOf("async function processClaimedImportJob"), source.indexOf("export async function failStaleImportJob"));

  it("the preview asks once per batch and never row by row", () => {
    expect(preview).toMatch(/findDuplicatesForImport\(user, importModule, batchRows\.map\(\(item\) => item\.payload\)\)/);
    expect(preview).not.toMatch(/findDuplicateForImport\(/);
    // A row that repeats the key of an earlier new row is a duplicate of the record that row creates.
    expect(preview).toMatch(/createdEarlier\.get\(found\.sameAs\)/);
  });

  it("the run asks once per batch, and again by itself for a row whose key an earlier row of the batch wrote", () => {
    expect(run).toMatch(/findDuplicatesForImport\(writer, importModule, batch\)/);
    expect(run).toMatch(/answer\.alone \|\| answer\.touches\.some\(\(key\) => written\.has\(key\)\)/);
    expect(run).toMatch(/again \? await findDuplicateForImport\(writer, importModule, payload\) : answer\.id/);
    // Marked before the update or the create is tried, after a skip is ruled out.
    expect(run.indexOf("duplicate.writes();")).toBeGreaterThan(run.indexOf('duplicateId && duplicateMode === "SKIP"'));
    expect(run.indexOf("duplicate.writes();")).toBeLessThan(run.indexOf("updateImportedRecord(writer"));
  });
});
