import { readFileSync } from "node:fs";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { bulkValueText } from "@/components/records/bulk-field-words";
import { auditSentenceText } from "@/lib/display/audit";
import {
  BULK_FIELD_TYPED_ABOVE, BULK_QUIET_NOTE, bulkTypedConfirmation, bulkUndoState, bulkUndoSummary, decideChange, decideUndo, groupRefusals, mergeRefusals, sameFieldValue,
  type BulkRecordFacts,
} from "@/lib/bulk-field-update";

// The routes are tried with the service stood in for (the last block of this file).
const service = vi.hoisted(() => ({ applyBulkFieldUpdate: vi.fn(), listBulkChanges: vi.fn(), listBulkFieldChoices: vi.fn(), previewBulkFieldUpdate: vi.fn(), undoBulkChange: vi.fn(), mayRunQuietly: vi.fn() }));
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
const gates = vi.hoisted(() => ({ assertFeatureEnabled: vi.fn() }));
vi.mock("@/lib/server/auth", () => auth);
vi.mock("@/lib/server/entitlements", () => gates);
vi.mock("@/lib/server/bulk-field-update", () => {
  class BulkFieldError extends Error { constructor(public status: number, message: string) { super(message); } }
  return { ...service, BulkFieldError };
});

// Change one field on many records, with a preview and an undo (#275). The decisions the preview, the
// change and the undo make for one record; the database side is scripts/bulk-field-update-smoke.ts.

const facts = (over: Partial<BulkRecordFacts> = {}): BulkRecordFacts => ({
  visible: true, exists: true, mayEdit: true, fieldAccess: "editable", onType: true, stageFits: true, current: "NEW", ruleProblem: null, ...over,
});
const read = (path: string) => readFileSync(path, "utf8");

describe("the same value", () => {
  it("empty is empty, whatever it is written as", () => {
    for (const kind of ["text", "number", "date", "json"] as const) {
      expect(sameFieldValue(kind, null, "")).toBe(true);
      expect(sameFieldValue(kind, undefined, [])).toBe(true);
      expect(sameFieldValue(kind, null, "x")).toBe(false);
    }
  });
  it("numbers compare as numbers, so the database's 100.00 is 100, and 0 is not empty", () => {
    expect(sameFieldValue("number", "100.00", 100)).toBe(true);
    expect(sameFieldValue("number", "100.50", 100)).toBe(false);
    expect(sameFieldValue("number", 0, null)).toBe(false);
    expect(sameFieldValue("number", 0, "0")).toBe(true);
  });
  it("dates compare as moments, in whatever form each side has", () => {
    expect(sameFieldValue("date", new Date("2027-01-31T18:30:00.000Z"), "2027-01-31T18:30:00.000Z")).toBe(true);
    expect(sameFieldValue("date", "2027-02-01T00:00:00+05:30", "2027-01-31T18:30:00.000Z")).toBe(true);
    expect(sameFieldValue("date", "2027-01-31T18:30:00.000Z", "2027-02-01T18:30:00.000Z")).toBe(false);
  });
  it("text is exact, false is a value, and a list keeps its order", () => {
    expect(sameFieldValue("text", "MBA", "mba")).toBe(false);
    expect(sameFieldValue("text", false, null)).toBe(false);
    expect(sameFieldValue("text", false, false)).toBe(true);
    expect(sameFieldValue("json", ["a", "b"], ["a", "b"])).toBe(true);
    expect(sameFieldValue("json", ["a", "b"], ["b", "a"])).toBe(false);
  });
});

describe("what happens to one record", () => {
  it("changes a record that is theirs, open and holds something else", () => {
    expect(decideChange("text", "CONTACTED", facts())).toEqual({ outcome: "change" });
  });
  it("leaves a record that already has the value, even where a rule would refuse it", () => {
    expect(decideChange("text", "NEW", facts({ ruleProblem: { kind: "rule", message: "Too short." } }))).toEqual({ outcome: "same" });
  });
  it("a record outside their access is not theirs; one that is gone is gone", () => {
    expect(decideChange("text", "X", facts({ visible: false, exists: true }))).toEqual({ outcome: "refused", reason: "NOT_YOURS" });
    expect(decideChange("text", "X", facts({ visible: false, exists: false }))).toEqual({ outcome: "refused", reason: "GONE" });
  });
  it("the template's Edit, the field permission, the type's own fields and its stages each refuse", () => {
    expect(decideChange("text", "X", facts({ mayEdit: false }))).toMatchObject({ reason: "NOT_YOURS" });
    expect(decideChange("text", "X", facts({ fieldAccess: "readonly" }))).toMatchObject({ reason: "FIELD_LOCKED" });
    expect(decideChange("text", "X", facts({ fieldAccess: "hidden" }))).toMatchObject({ reason: "FIELD_LOCKED" });
    expect(decideChange("text", "X", facts({ onType: false }))).toMatchObject({ reason: "NOT_ON_TYPE" });
    expect(decideChange("text", "X", facts({ stageFits: false }))).toMatchObject({ reason: "STAGE_OF_OTHER_TYPE" });
  });
  it("a hidden field is refused before anything is said about its value", () => {
    // The record holds the new value already; the answer must not give that away.
    expect(decideChange("text", "NEW", facts({ fieldAccess: "hidden" }))).toEqual({ outcome: "refused", reason: "FIELD_LOCKED" });
  });
  it("a field rule and a dependent dropdown refuse with the workspace's own message", () => {
    expect(decideChange("text", "12", facts({ ruleProblem: { kind: "rule", message: "Roll number must be at least 4 characters." } })))
      .toEqual({ outcome: "refused", reason: "FIELD_RULE", detail: "Roll number must be at least 4 characters." });
    expect(decideChange("text", "MBA", facts({ ruleProblem: { kind: "parent", message: "“MBA” isn't a choice for Course when University is “Amity”." } })))
      .toMatchObject({ reason: "PARENT_CHOICE" });
  });
});

describe("what an undo does to one record", () => {
  const given = { before: "NEW", after: "CONTACTED" };
  it("puts the old value back while the record still holds the value the change gave it", () => {
    expect(decideUndo("text", facts({ current: "CONTACTED" }), given)).toEqual({ outcome: "restore", to: "NEW" });
  });
  it("an emptied or once-empty field goes back to empty", () => {
    expect(decideUndo("text", facts({ current: "Fair" }), { before: null, after: "Fair" })).toEqual({ outcome: "restore", to: null });
    expect(decideUndo("text", facts({ current: null }), { before: "Website", after: null })).toEqual({ outcome: "restore", to: "Website" });
    expect(decideUndo("number", facts({ current: "0.00" }), { before: 5000, after: 0 })).toEqual({ outcome: "restore", to: 5000 });
  });
  it("leaves a record someone has changed since, whoever asks", () => {
    expect(decideUndo("text", facts({ current: "QUALIFIED" }), given)).toEqual({ outcome: "changed_since" });
    expect(decideUndo("text", facts({ current: "NEW" }), given)).toEqual({ outcome: "changed_since" });
    expect(decideUndo("text", facts({ current: "QUALIFIED", mayEdit: false }), given)).toEqual({ outcome: "changed_since" });
  });
  it("a record that is gone is counted as gone; one out of reach, or a field now locked, is not touched", () => {
    expect(decideUndo("text", facts({ visible: false, exists: false }), given)).toEqual({ outcome: "gone" });
    expect(decideUndo("text", facts({ visible: false, exists: true }), given)).toEqual({ outcome: "refused", reason: "NOT_YOURS" });
    expect(decideUndo("text", facts({ current: "CONTACTED", mayEdit: false }), given)).toEqual({ outcome: "refused", reason: "NOT_YOURS" });
    expect(decideUndo("text", facts({ current: "CONTACTED", fieldAccess: "readonly" }), given)).toEqual({ outcome: "refused", reason: "FIELD_LOCKED" });
  });
  it("without the record's own line of the change there is no old value to put back", () => {
    expect(decideUndo("text", facts({ current: "CONTACTED" }), null)).toEqual({ outcome: "refused", reason: "OLD_VALUE_UNKNOWN" });
  });
});

describe("counts and words", () => {
  it("groups the refused by reason, the largest first, with the first message and three names", () => {
    const groups = groupRefusals([
      { reason: "FIELD_RULE", name: "Asha", detail: "Too short." },
      { reason: "NOT_YOURS", name: null },
      { reason: "FIELD_RULE", name: "Ravi", detail: "Too short." },
      { reason: "FIELD_RULE", name: "Meera" },
      { reason: "FIELD_RULE", name: "Kiran" },
    ]);
    expect(groups).toEqual([
      { reason: "FIELD_RULE", label: "The value breaks a rule set for this field in Settings", detail: "Too short.", count: 4, examples: ["Asha", "Ravi", "Meera"] },
      { reason: "NOT_YOURS", label: "Not yours to change", detail: null, count: 1, examples: [] },
    ]);
  });
  it("adds the batches of a run together", () => {
    const first = groupRefusals([{ reason: "GONE", name: "A" }]);
    const second = groupRefusals([{ reason: "GONE", name: "B" }, { reason: "FAILED", name: "C" }, { reason: "FAILED", name: "D" }, { reason: "FAILED", name: "E" }]);
    const total = mergeRefusals(first, second);
    expect(total.map((group) => [group.reason, group.count, group.examples])).toEqual([["FAILED", 3, ["C", "D", "E"]], ["GONE", 2, ["A", "B"]]]);
    expect(first[0].count).toBe(1);
  });
  it("asks for a typed word above 25 records, as the other bulk actions do", () => {
    expect(BULK_FIELD_TYPED_ABOVE).toBe(25);
    expect(bulkTypedConfirmation(25)).toBeUndefined();
    expect(bulkTypedConfirmation(26)).toBe("UPDATE 26");
  });
  it("an undo is not started, part way, or finished: finished can't be undone again", () => {
    expect(bulkUndoState(40, 0)).toBe("none");
    expect(bulkUndoState(40, 25)).toBe("partial");
    expect(bulkUndoState(40, 40)).toBe("done");
  });
  it("says what an undo put back and what it left alone", () => {
    expect(bulkUndoSummary(["lead", "leads"], { restored: 12, changedSince: 0, gone: 0, refused: [] })).toEqual({ message: "12 leads put back", description: undefined, clean: true });
    expect(bulkUndoSummary(["lead", "leads"], { restored: 1, changedSince: 1, gone: 2, refused: groupRefusals([{ reason: "STATUS_GONE" }]) }))
      .toEqual({ message: "1 lead put back", description: "1 changed since, left as it is; 2 no longer there; 1 couldn't be put back (the status is no longer in use)", clean: false });
  });
});

describe("the new value in words", () => {
  it("an emptied field reads as empty, a hidden one as Hidden, a choice by its label", () => {
    expect(bulkValueText("TEXT", null, "")).toBe("empty");
    expect(bulkValueText(null, null, "Hidden")).toBe("Hidden");
    expect(bulkValueText("STAGE", "stage-id-1", "Enrolled")).toBe("Enrolled");
    expect(bulkValueText("NUMBER", 0, "0")).toBe("0");
    expect(bulkValueText("DATE", "2027-03-01T00:00:00.000Z", "2027-03-01T00:00:00.000Z")).not.toContain("T00:00");
  });
});

describe("in the audit log", () => {
  it("a run and its undo read as sentences", () => {
    const row = { entityType: "LEAD_FIELD", entityId: "run-1", recordName: "Status: Contacted" };
    expect(auditSentenceText("Anu", { ...row, action: "BULK_UPDATE" })).toBe("Anu changed in bulk lead field Status: Contacted");
    expect(auditSentenceText("Anu", { ...row, entityType: "OPPORTUNITY_FIELD", action: "BULK_UNDO" })).toBe("Anu undid the bulk change of opportunity field Status: Contacted");
    // A run made without automations and webhooks says so in its name (owner's answer 20).
    expect(auditSentenceText("Anu", { ...row, recordName: "Status: Contacted (automations and webhooks not run)", action: "BULK_UPDATE" })).toBe("Anu changed in bulk lead field Status: Contacted (automations and webhooks not run)");
  });
});

describe("where it is wired", () => {
  it("both lists offer the action to people who may edit, and the list of recent changes", () => {
    for (const [page, module] of [["src/app/dashboard/leads/page.tsx", "LEAD"], ["src/app/dashboard/opportunities/page.tsx", "OPPORTUNITY"]] as const) {
      const source = read(page);
      expect(source).toMatch(/label: "Update a field"/);
      expect(source).toMatch(/label: "Recent bulk changes"/);
      expect(source).toContain(`module="${module}"`);
      // "Select all matching" sends the list's filters, not the ids of every record.
      expect(source).toMatch(/isAllSelected \? \{ all: true, filters: /);
    }
  });
  it("every record goes through its normal update, and nothing is written by hand", () => {
    const source = read("src/lib/server/bulk-field-update.ts");
    expect(source).toMatch(/updateLeadForTenant\(user as never, id, payload, options\)/);
    expect(source).toMatch(/updateOpportunityForTenant\(user as never, id, payload, options\)/);
    // Held to answer 32 (a parent dropdown changed alone) and, for a stage, to its rules; quiet only when the run is.
    // An undo of a stage is never held by a portal's fee.
    expect(source).toMatch(/const options = \{ holdPairs: true, \.\.\.\(quiet \? \{ quiet: true \} : \{\}\), \.\.\.\(undo \? \{ asItWas: true \} : \{\}\), \.\.\.\(ref\.input !== "STAGE" \? \{\} : undo \? \{ feeHold: false \} : \{ stageRules: true \}\) \}/);
    expect(source).not.toMatch(/update "(Lead|Opportunity)"|insert into "CustomFieldValue"|delete from/i);
  });
});

describe("a dropdown other dropdowns depend on (owner's answer 32)", () => {
  it("is refused on a record whose dependent choice wouldn't belong to the new value, with a reason of its own", () => {
    const problem = { kind: "child" as const, message: "Its Course wouldn't belong to the new University. Change or empty Course on these records first." };
    expect(decideChange("text", "Jain", facts({ current: "Manipal", ruleProblem: problem }))).toEqual({ outcome: "refused", reason: "CHILD_LEFT_BEHIND", detail: problem.message });
    // A record that already has the value is not looked at for it.
    expect(decideChange("text", "Jain", facts({ current: "Jain", ruleProblem: problem }))).toEqual({ outcome: "same" });
    const [group] = groupRefusals([{ reason: "CHILD_LEFT_BEHIND", name: "Asha", detail: problem.message }, { reason: "CHILD_LEFT_BEHIND", name: "Ravi", detail: "another" }]);
    expect(group).toMatchObject({ label: "A dropdown that depends on this field holds a choice that wouldn't belong to the new value", count: 2, detail: problem.message, examples: ["Asha", "Ravi"] });
  });
  it("the preview looks for it on every record, an emptied parent included, and the update is asked to hold the pair", () => {
    const source = read("src/lib/server/bulk-field-update.ts");
    expect(source).toMatch(/ruleProblem: change && open \? stageProblem\(row\) \?\? await types\.ruleProblem/);
    expect(source).toMatch(/leftBehindChoices\(\{ fields: type\.fields, next: \{ \[name\]: blank\(value\) \? null : value \}/);
    expect(source).toMatch(/error\.leftBehind\.length \? "CHILD_LEFT_BEHIND" : ref\.input === "STAGE" \? "STAGE_FIELDS" : "FIELD_RULE"/);
  });
});

describe("\"Don't run automations and webhooks for this change\" (owner's answer 20)", () => {
  it("the updates tell nothing when asked to be quiet, and still write the audit line and refresh what must stay right", () => {
    const leads = read("src/lib/repositories/leads-postgres.ts");
    expect(leads).toMatch(/if \(!options\.quiet\) await enqueueWebhookEvent\(user\.tenantId, "LEAD_UPDATED", updated, client\);/);
    expect(leads).toMatch(/if \(!options\.quiet\) \{\s+await runAutomationsForEvent\(user, "LEAD_UPDATED", "LEAD", rawUpdated\.id, rawUpdated\)[^\n]+\s+await enqueueAppEvent\(user\.tenantId, "LEAD_UPDATED", rawUpdated\)[^\n]+\s+\}\s+await refreshNextBestActionsForRecord\(user, "LEAD", rawUpdated\.id\);\s+await invalidateReportRollupsForTenant/);
    const opportunities = read("src/lib/repositories/opportunities-postgres.ts");
    expect(opportunities).toMatch(/\n  await createAuditLog\(user, "UPDATE", updated\.id, before, updated, /);
    expect(opportunities).toMatch(/if \(stageChangedPayload \|\| options\.quiet \|\| !stageChanged\) return;/);
    expect(opportunities).toMatch(/if \(unit && !options\.quiet\) \{\s+await enqueueWebhookEvent\(user\.tenantId, "OPPORTUNITY_UPDATED"/);
    expect(opportunities).toMatch(/const complete = async \(\) => \{\s+if \(!options\.quiet\) \{\s+await runAutomationsForEvent\(user, "OPPORTUNITY_UPDATED"[\s\S]+?\n    \}\n[\s\S]+?await refreshNextBestActionsForRecord\(user, "OPPORTUNITY", updated\.id\);/);
  });
  it("only an admin's request counts, the run and its undo say so, and a run is quiet all the way or not at all", () => {
    const source = read("src/lib/server/bulk-field-update.ts");
    expect(source).toMatch(/if \(asked !== true\) return false;\s+if \(!mayRunQuietly\(user\)\) throw new BulkFieldError\(403,/);
    expect(source).toMatch(/\(row\.after\?\.quiet === true\) === quiet/);
    expect(source).toMatch(/const quiet = updates\.some\(\(line\) => line\.after\?\.quiet === true\);/);
    expect(source).toMatch(/quiet: first\.after\?\.quiet === true/);
    expect(source).toMatch(/name: `\$\{ref\.label\}: \$\{change\.valueLabel \|\| "emptied"\}\$\{quiet \? ` \(\$\{BULK_QUIET_NOTE\}\)` : ""\}`/);
    expect(BULK_QUIET_NOTE).toBe("automations and webhooks not run");
  });
  it("the window offers the tick box only when the server says so, off by default, and the preview and the list of runs say it was used", () => {
    const window = read("src/components/records/bulk-field-update-dialog.tsx");
    expect(window).toMatch(/canRunQuietly && field \?/);
    expect(window).toMatch(/setQuiet\(false\); setCanRunQuietly\(false\);/);
    expect(window).toContain("Automations and webhooks will not run for this change");
    expect(read("src/lib/bulk-field-update.ts")).toContain(`BULK_QUIET_LABEL = "Don't run automations and webhooks for this change"`);
    expect(read("src/components/records/bulk-changes-dialog.tsx")).toContain("Automations and webhooks not run");
  });
});

describe("the routes", () => {
  const post = (path: string, body: unknown) => new Request(`https://x/api/${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const editor = { id: "u1", tenantId: "t1", permissionTemplates: [] };

  beforeEach(() => {
    for (const mock of Object.values(service)) mock.mockReset().mockResolvedValue({ ok: true });
    auth.requireCurrentUser.mockReset().mockResolvedValue(editor);
    gates.assertFeatureEnabled.mockReset().mockResolvedValue(undefined);
  });

  it("pass the request on for the right kind of record", async () => {
    const leads = await import("@/app/api/leads/bulk/field/route");
    const preview = await import("@/app/api/opportunities/bulk/field/preview/route");
    const undo = await import("@/app/api/opportunities/bulk/field/changes/[id]/undo/route");
    expect((await leads.POST(post("leads/bulk/field", { field: "status", value: "NEW", ids: ["a"], runId: "r" }))).status).toBe(200);
    expect(service.applyBulkFieldUpdate).toHaveBeenCalledWith(editor, { module: "LEAD", field: "status", value: "NEW", ids: ["a"], runId: "r", note: undefined, quiet: undefined });
    expect((await preview.POST(post("opportunities/bulk/field/preview", { field: "priority", value: "HIGH", selection: { all: true } }))).status).toBe(200);
    expect(service.previewBulkFieldUpdate).toHaveBeenCalledWith(editor, { module: "OPPORTUNITY", field: "priority", value: "HIGH", selection: { all: true }, quiet: undefined });
    expect(gates.assertFeatureEnabled).toHaveBeenCalledWith("t1", "opportunityEnabled", expect.anything());
    expect((await undo.POST(post("opportunities/bulk/field/changes/run-1/undo", {}), { params: Promise.resolve({ id: "run-1" }) })).status).toBe(200);
    expect(service.undoBulkChange).toHaveBeenCalledWith(editor, "OPPORTUNITY", "run-1");
  });
  it("someone whose template doesn't allow editing leads is refused before anything is read", async () => {
    auth.requireCurrentUser.mockResolvedValue({ id: "u2", tenantId: "t1", permissionTemplates: [{ permissions: { actions: { lead: { view: true, edit: false } } } }] });
    const { POST } = await import("@/app/api/leads/bulk/field/preview/route");
    const response = await POST(post("leads/bulk/field/preview", { field: "status", value: "NEW", selection: { ids: ["a"] } }));
    expect(response.status).toBe(403);
    expect(service.previewBulkFieldUpdate).not.toHaveBeenCalled();
  });
  it("pass on the tick box, say who may tick it, and answer a non-admin's request for it with 403", async () => {
    const { BulkFieldError } = await import("@/lib/server/bulk-field-update");
    const leads = await import("@/app/api/leads/bulk/field/route");
    const preview = await import("@/app/api/leads/bulk/field/preview/route");
    await leads.POST(post("leads/bulk/field", { field: "source", value: "Fair", ids: ["a"], quiet: true }));
    expect(service.applyBulkFieldUpdate).toHaveBeenCalledWith(editor, expect.objectContaining({ quiet: true }));
    await preview.POST(post("leads/bulk/field/preview", { field: "source", value: "Fair", selection: { ids: ["a"] }, quiet: true }));
    expect(service.previewBulkFieldUpdate).toHaveBeenCalledWith(editor, expect.objectContaining({ quiet: true }));
    service.mayRunQuietly.mockReturnValue(false);
    service.listBulkFieldChoices.mockResolvedValue([]);
    expect((await (await leads.GET(new Request("https://x/api/leads/bulk/field"))).json()).canRunQuietly).toBe(false);
    service.mayRunQuietly.mockReturnValue(true);
    expect((await (await leads.GET(new Request("https://x/api/leads/bulk/field"))).json()).canRunQuietly).toBe(true);
    service.applyBulkFieldUpdate.mockRejectedValue(new BulkFieldError(403, "Only a workspace admin can change records without running automations and webhooks."));
    const refused = await leads.POST(post("leads/bulk/field", { field: "source", value: "Fair", ids: ["a"], quiet: true }));
    expect([refused.status, (await refused.json()).message]).toEqual([403, "Only a workspace admin can change records without running automations and webhooks."]);
  });
  it("answer a refusal in words with its status, and a signed-out caller with 401", async () => {
    const { BulkFieldError } = await import("@/lib/server/bulk-field-update");
    const { POST } = await import("@/app/api/leads/bulk/field/changes/[id]/undo/route");
    service.undoBulkChange.mockRejectedValue(new BulkFieldError(409, "This change has already been undone."));
    const refused = await POST(post("leads/bulk/field/changes/r/undo", {}), { params: Promise.resolve({ id: "r" }) });
    expect([refused.status, await refused.json()]).toEqual([409, { code: "USER_MESSAGE", message: "This change has already been undone." }]);
    auth.requireCurrentUser.mockRejectedValue(new Error("UNAUTHORIZED"));
    expect((await POST(post("leads/bulk/field/changes/r/undo", {}), { params: Promise.resolve({ id: "r" }) })).status).toBe(401);
  });
});
