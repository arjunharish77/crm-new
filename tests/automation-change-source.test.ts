import { beforeEach, describe, expect, it, vi } from "vitest";

const queryOneMock = vi.hoisted(() => vi.fn());
const executeMock = vi.hoisted(() => vi.fn());
const customValues = vi.hoisted(() => ({ load: vi.fn(), save: vi.fn() }));

vi.mock("@/lib/db/query", () => ({ query: vi.fn(async () => []), queryOne: queryOneMock, execute: executeMock, jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  loadCustomFieldValues: customValues.load,
  saveCustomFieldValues: customValues.save,
}));

import { auditedRecordUpdate } from "@/lib/repositories/automations-postgres";
import { automationChangeSource } from "@/lib/server/change-source-lookup";

const runUser = { id: "system", tenantId: "t1", changeSource: { kind: "AUTOMATION" as const, id: "auto-1", label: "Welcome flow" } };
const lead = { id: "lead-1", tenantId: "t1", status: "NEW", ownerId: "u1", name: "Asha" };
const audits = () => executeMock.mock.calls.filter((call) => String(call[0]).includes('insert into "AuditLog"'));
const map = (values: Record<string, unknown>) => Object.assign(new Map([["lead-1", values]]), { labels: {} });

beforeEach(() => {
  queryOneMock.mockReset();
  executeMock.mockReset().mockResolvedValue(1);
  customValues.load.mockReset();
  customValues.save.mockReset().mockResolvedValue(["course"]);
});

describe("auditedRecordUpdate", () => {
  it("locks the row and audits old and new values under the resolved actor with the automation as source", async () => {
    let reads = 0;
    queryOneMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("coalesce(")) return { id: "author-1" }; // resolveAutomationActor
      if (text.includes('from "LeadStatus"')) return { key: "CONTACTED" };
      if (text.includes('from "Lead"')) return reads++ === 0 ? lead : { ...lead, status: "CONTACTED" };
      return null;
    });
    customValues.load.mockResolvedValueOnce(map({ course: "BBA" })).mockResolvedValueOnce(map({ course: "MBA" }));

    const saved = await auditedRecordUpdate({ user: runUser, automationId: "auto-1", client: { tx: true } as any }, "Lead", "lead-1", { status: "CONTACTED" }, { values: { course: "MBA" }, typeId: null });

    expect(saved).toEqual(["course"]);
    expect(String(queryOneMock.mock.calls.find((call) => String(call[0]).includes('from "Lead"'))![0])).toContain("for no key update");
    const [audit] = audits();
    expect(audit[1][2]).toBe("author-1");
    expect(audit[1][3]).toBe("UPDATE");
    expect(audit[1][4]).toBe("LEAD");
    expect(audit[1][8]).toEqual({ status: { before: "NEW", after: "CONTACTED" }, "customFields.course": { before: "BBA", after: "MBA" } });
    expect(audit[1][9]).toEqual({ source: { kind: "AUTOMATION", id: "auto-1", label: "Welcome flow" } });
  });

  it("writes no audit row when nothing changed", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('from "Lead"') ? lead : null));
    await auditedRecordUpdate({ user: runUser, automationId: "auto-1" }, "Lead", "lead-1", { ownerId: "u1" });
    expect(audits()).toHaveLength(0);
  });

  it("records who changed an activity", async () => {
    queryOneMock.mockImplementation(async (sql: string) => (String(sql).includes('from "Activity"') ? { id: "lead-1", tenantId: "t1", outcome: "SENT" } : null));
    await auditedRecordUpdate({ user: runUser, automationId: "auto-1" }, "Activity", "lead-1", { outcome: "SUCCESS" });
    const update = executeMock.mock.calls.find((call) => String(call[0]).startsWith('update "Activity"'))!;
    expect(String(update[0])).toContain('"updatedSource"');
    expect(update[1]).toContainEqual({ kind: "AUTOMATION", id: "auto-1", label: "Welcome flow" });
  });
});

describe("automationChangeSource", () => {
  it("names a journey's automation as the journey", async () => {
    queryOneMock.mockResolvedValueOnce({ id: "j1", name: "Admissions nurture" });
    expect(await automationChangeSource("t1", { id: "auto-1", name: "Journey automation" })).toEqual({ kind: "JOURNEY", id: "j1", label: "Admissions nurture" });
  });

  it("names any other automation by its own name", async () => {
    queryOneMock.mockResolvedValueOnce(null);
    expect(await automationChangeSource("t1", { id: "auto-1", name: "Welcome flow" })).toEqual({ kind: "AUTOMATION", id: "auto-1", label: "Welcome flow" });
    expect(await automationChangeSource("t1", { id: null })).toBeNull();
  });
});
