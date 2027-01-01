import { beforeEach, describe, expect, it, vi } from "vitest";

const queryMock = vi.hoisted(() => vi.fn());
const visible = vi.hoisted(() => vi.fn());

vi.mock("@/lib/db/query", () => ({ query: queryMock, queryOne: vi.fn(async () => null), execute: vi.fn(async () => 1), jsonbParam: (v: unknown) => v }));
vi.mock("@/lib/server/crm", () => ({ assertRecordVisibleForUser: visible }));
vi.mock("@/lib/server/phone", () => ({ getTenantPhoneSettings: vi.fn(async () => ({ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" })), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/repositories/lead-statuses-postgres", () => ({ listLeadStatusesForTenant: vi.fn(async () => []) }));
vi.mock("@/lib/repositories/opportunities-postgres", () => ({ listOpportunityTypesForTenant: vi.fn(async () => []), buildWhere: () => ({ sql: `where "tenantId" = $1`, values: ["t1"] }) }));
vi.mock("@/lib/repositories/automations-postgres", () => ({ runAutomationsForEvent: vi.fn() }));
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({
  loadCustomFieldValues: vi.fn(async () => Object.assign(new Map([["act-1", { course: "mba" }]]), { labels: { course: "Course" } })),
  saveCustomFieldValues: vi.fn(),
}));
vi.mock("@/lib/repositories/activities-postgres", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/repositories/activities-postgres")>()),
  listActivityTypesForTenant: vi.fn(async () => [{ id: "type-call", name: "Call", icon: "Phone", color: "#3b82f6", isSystem: true, systemKey: "CALL" }, { id: "type-disp", name: "Call Disposition", icon: "ClipboardCheck", isSystem: true, systemKey: "CALL_DISPOSITION" }]),
}));

import { buildFeedQuery, decodeFeedCursor, encodeFeedCursor, getRecordFeedForUser, userNotes } from "@/lib/server/record-feed";

const admin = { id: "u-priya", tenantId: "t1", isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
const callActivity = {
  id: "act-1", tenantId: "t1", typeId: "type-call", leadId: "lead-1", opportunityId: null, outcome: "SUCCESS",
  notes: "Direction: OUTBOUND\nProvider call ID: c-9\nFrom: +919000000001\nTo: +919876543210\nDuration: 192s\nAsked about hostel fees",
  dueAt: null, completedAt: "2026-12-03T08:33:00.000Z", slaStatus: "MET", slaTarget: null, isRecurring: false, recurrenceRule: null, seriesId: null,
  createdAt: "2026-12-03T08:30:00.000Z", updatedAt: "2026-12-03T09:00:00.000Z", createdBy: "u-priya",
  createdSource: { kind: "TELEPHONY", label: "Plivo (call)" }, updatedBy: "u-ravi", updatedSource: null,
};

function route(pageRows: Array<{ kind: string; id: string; at: string }>) {
  queryMock.mockImplementation(async (sql: string) => {
    const text = String(sql);
    if (text.includes("union all")) return pageRows;
    if (text.includes('from "Activity"')) return [callActivity];
    if (text.includes('from "TelephonyCallLog"')) return [{ id: "call-1", activityId: "act-1", direction: "OUTBOUND", fromNumber: "+919000000001", toNumber: "+919876543210", duration: 192, recorded: true, agentId: "u-priya", status: "completed" }];
    if (text.includes('from "AuditLog"') && text.includes("'UPDATE'")) return [{ id: "au-1", action: "UPDATE", entityType: "ACTIVITY", entityId: "act-1", before: { outcome: "FOLLOW_UP_NEEDED" }, after: { outcome: "SUCCESS" }, diff: { outcome: { before: "FOLLOW_UP_NEEDED", after: "SUCCESS" } }, metadata: null, userId: "u-ravi", createdAt: "2026-12-03T09:00:00.000Z" }];
    if (text.includes('from "AuditLog"') && text.includes("id = any")) return [{ id: "del-1", action: "DELETE", entityType: "NOTE", entityId: "n9", before: { id: "n9", entityType: "LEAD", entityId: "lead-1", content: "Old note\nsecond line", authorId: "u-priya", createdAt: "2026-12-01T08:00:00.000Z" }, after: null, diff: null, metadata: null, userId: "u-ravi", createdAt: "2026-12-02T10:00:00.000Z" }];
    if (text.includes('from "User"')) return [{ id: "u-priya", name: "Priya Nair", email: "p@x" }, { id: "u-ravi", name: "Ravi K", email: "r@x" }];
    if (text.includes('from "FieldDefinition"')) return [{ object: "activity", key: "course", label: "Course", type: "DROPDOWN", options: [{ value: "mba", label: "MBA" }] }];
    return [];
  });
}

beforeEach(() => {
  queryMock.mockReset();
  visible.mockReset().mockResolvedValue(undefined);
});

describe("record feed helpers", () => {
  it("round-trips the cursor and rejects junk", () => {
    const cursor = encodeFeedCursor({ at: "2026-12-03T08:30:00.000Z", id: "act-1" });
    expect(decodeFeedCursor(cursor)).toEqual({ at: "2026-12-03T08:30:00.000Z", id: "act-1" });
    expect(decodeFeedCursor("not-a-cursor")).toBeNull();
  });

  it("keeps only what a person wrote in a call's notes", () => {
    expect(userNotes(callActivity.notes, "call")).toBe("Asked about hostel fees");
    expect(userNotes("Subject: Fees\nTo: a@x\nSent by campaign\n\nHello there\nCan you pay?", "message", { body: "Hello there\nCan you pay?" })).toBeNull();
    expect(userNotes("Plain note", null)).toBe("Plain note");
  });

  it("merges activities, notes and tombstones for the record in one ordered, paged query", () => {
    const { sql, values } = buildFeedQuery(admin, "LEAD", "lead-1", { kind: "all", cursor: { at: "2026-12-03T08:30:00.000Z", id: "x" }, since: null, limit: 25 });
    expect(sql.match(/union all/g)).toHaveLength(3);
    expect(sql).toContain('from "Activity"');
    expect(sql).toContain('"leadId" = $');
    expect(sql).toContain('from "Note"');
    expect(sql).toContain("action = 'DELETE' and \"entityType\" = 'ACTIVITY' and before->>'leadId' = $");
    expect(sql).toContain("before->>'entityType' = 'LEAD' and before->>'entityId' = $");
    expect(sql).toContain("order by at desc, id desc limit $");
    expect(values).toContain(26);
    const notesOnly = buildFeedQuery(admin, "OPPORTUNITY", "opp-1", { kind: "notes", cursor: null, since: null, limit: 25 });
    expect(notesOnly.sql).not.toContain('from "Activity"');
    const typeOnly = buildFeedQuery(admin, "OPPORTUNITY", "opp-1", { kind: "type-call", cursor: null, since: "2026-11-01T00:00:00.000Z", limit: 25 });
    expect(typeOnly.sql).not.toContain('from "Note"');
    expect(typeOnly.sql).toContain('"typeId" = $');
    expect(typeOnly.sql).toContain("before->>'typeId' = $");
  });

  it("adds a ticket's lines only for somebody who may open tickets, with the ticket list's own rule", () => {
    const options = { kind: "all", cursor: null, since: null, limit: 25 };
    const viewer = { user: { id: "u-ravi" }, id: "u-ravi", tenantId: "t1", admin: false, teamId: null, groupIds: [], categoryIds: ["c1"], namedCategoryIds: [], reportIds: [] };
    expect(buildFeedQuery(admin, "LEAD", "lead-1", options).sql).not.toContain("InternalTicket");
    const lead = buildFeedQuery(admin, "LEAD", "lead-1", { ...options, tickets: viewer });
    expect(lead.sql.match(/union all/g)).toHaveLength(5);
    expect(lead.sql.match(/"visibility" <> 'PRIVATE'/g)!.length).toBeGreaterThanOrEqual(2);
    expect(lead.values).toContain("u-ravi");
    expect(lead.sql).not.toContain(`"linkType" = 'OPPORTUNITY'`);
    expect(buildFeedQuery(admin, "OPPORTUNITY", "opp-1", { ...options, tickets: viewer }).sql).toContain(`t."linkType" = 'OPPORTUNITY'`);
  });
});

describe("messages and calls above the daily number of public entries", () => {
  it("are read only when asked for, and never under one type of activity", async () => {
    const options = { kind: "all", cursor: null, since: null, limit: 25 };
    expect(buildFeedQuery(admin, "LEAD", "lead-1", options).sql).not.toContain("HeldContact");
    const { sql } = buildFeedQuery(admin, "OPPORTUNITY", "opp-1", { ...options, held: true });
    expect(sql).toContain('h."opportunityId" = $');
    expect(sql).toContain(`h."state" <> 'RELEASED'`);
    route([]);
    await getRecordFeedForUser(admin, "LEAD", "lead-1", { held: true, kind: "type-call" });
    expect(queryMock.mock.calls.some(([text]) => String(text).includes('from "HeldContact"'))).toBe(false);
  });

  it("say that one waits, and why one never went out", async () => {
    const line = { kind: "CALL", what: "BOT_CALL", source: "FORM", place: "Open day", payload: {}, leadSource: null, automation: null, note: null, decidedBy: null, createdAt: "2026-12-03T08:30:00.000Z", expiresAt: "2026-12-06T08:30:00.000Z", decidedAt: null };
    route([{ kind: "held", id: "h1", at: "2026-12-03T08:30:00.000Z" }, { kind: "held", id: "h2", at: "2026-12-03T08:30:00.000Z" }, { kind: "held", id: "h3", at: "2026-12-03T08:30:00.000Z" }]);
    const before = queryMock.getMockImplementation()!;
    queryMock.mockImplementation(async (...args: any[]) => String(args[0]).includes('from "HeldContact" h left join') ? [
      { ...line, id: "h1", state: "WAITING" }, { ...line, id: "h2", kind: "MESSAGE", what: "STEP", payload: { step: "send_email" }, automation: "Welcome", state: "EXPIRED", decidedAt: "2026-12-06T08:30:10.000Z" },
      { ...line, id: "h3", state: "DROPPED", decidedBy: "u-ravi", decidedAt: "2026-12-04T08:30:10.000Z" }] : before(...args));
    const { items } = await getRecordFeedForUser(admin, "LEAD", "lead-1", { held: true });
    expect(items.map((item) => item.title)).toEqual(["A call waits for an admin", "A message wasn't sent", "A call wasn't made"]);
    expect(items[1]!.excerpt).toBe("Message: nobody decided within 72 hours.");
    expect(items[1]!.details.find((entry) => entry.label === "Started by")?.value).toBe("Automation: Welcome");
    expect(items[2]!.addedBy.text).toContain("Ravi K");
  });
});

describe("getRecordFeedForUser", () => {
  it("describes a call without repeating the summary in the details", async () => {
    route([{ kind: "activity", id: "act-1", at: "2026-12-03T08:30:00.000Z" }]);
    const page = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    const [item] = page.items;
    // One-line summary (23 Dec 2026): direction and talk time, then the result in words.
    expect(item).toMatchObject({ kind: "activity", title: "Outgoing call · 3 min 12 s", outcome: { label: "Successful" }, excerpt: "Asked about hostel fees", addedBy: { text: "Plivo (call)" } });
    const labels = item.details.map((field) => field.label);
    expect(labels).toEqual(["Notes", "Direction", "From", "To", "Agent", "Duration", "Completed", "SLA", "Course", "Added", "Last modified"]);
    expect(item.details.find((field) => field.label === "To")).toMatchObject({ value: "+91-9876543210" });
    // The speaker button on the card; no line in the details, and never the dialler's address.
    expect(item.recording).toEqual({ callId: "call-1", incoming: false });
    expect(item.details.find((field) => field.label === "Course")).toMatchObject({ value: "MBA" });
    expect(item.details.find((field) => field.label === "Last modified")).toMatchObject({ actor: { text: "Ravi K" }, value: "2026-12-03T09:00:00.000Z" });
    // A call keeps people's edits in its history (here Ravi changed the outcome); the dialler's own
    // updates are left out (review, 21 Dec 2026).
    expect(item.history.map((entry) => entry.by.isPerson)).toEqual([true]);
    expect(labels).not.toContain("Outcome");
  });

  it("keeps a deleted note as a tombstone with its last content", async () => {
    route([{ kind: "deleted", id: "del-1", at: "2026-12-02T10:00:00.000Z" }]);
    const page = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    expect(page.items[0]).toMatchObject({ kind: "deleted", entity: "NOTE", title: "Note deleted", excerpt: "Old note", addedBy: { text: "Ravi K" } });
    expect(page.items[0].details[0]).toMatchObject({ label: "Note", value: "Old note\nsecond line" });
  });

  it("uses the same number of queries for one item and for a full page", async () => {
    route([{ kind: "activity", id: "act-1", at: "2026-12-03T08:30:00.000Z" }]);
    await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    const one = queryMock.mock.calls.length;
    queryMock.mockClear();
    route(Array.from({ length: 26 }, (_, index) => ({ kind: "activity", id: `act-${index}`, at: new Date(Date.UTC(2026, 11, 3, 8, 30 - index)).toISOString() })));
    const page = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    expect(queryMock.mock.calls.length).toBe(one);
    expect(page.nextCursor).not.toBeNull();
  });

  it("hides call numbers and hidden notes from a person who can't see those fields", async () => {
    route([{ kind: "activity", id: "act-1", at: "2026-12-03T08:30:00.000Z" }]);
    const restricted = { ...admin, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden" }, activities: { notes: "hidden", outcome: "hidden" } } } } };
    const page = await getRecordFeedForUser(restricted, "LEAD", "lead-1", {});
    const text = JSON.stringify(page);
    expect(text).not.toContain("9876543210");
    expect(text).not.toContain("919000000001");
    expect(text).not.toContain("hostel fees");
    expect(text).not.toContain("Follow-up needed");
    expect(page.items[0].details.map((field) => field.label)).not.toContain("To");
  });

  it("returns notes only when the role has no Activities access", async () => {
    route([]);
    const noActivities = { ...admin, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", modules: { activities: "none" } } } };
    await getRecordFeedForUser(noActivities, "LEAD", "lead-1", { kind: "all" });
    const feedSql = String(queryMock.mock.calls.find(([sql]) => String(sql).includes("union all"))![0]);
    expect(feedSql).not.toContain('from "Activity"');
    expect(feedSql).not.toContain("'ACTIVITY'");
    expect(feedSql).toContain('from "Note"');
    queryMock.mockClear();
    await getRecordFeedForUser({ ...noActivities, role: { permissions: { recordAccess: "ALL", modules: { activities: "read" } } } }, "LEAD", "lead-1", { kind: "all" });
    expect(String(queryMock.mock.calls.find(([sql]) => String(sql).includes("union all"))![0])).toContain('from "Activity"');
  });

  it("shows phone numbers in the workspace's display format", async () => {
    const { getTenantPhoneSettings } = await import("@/lib/server/phone");
    vi.mocked(getTenantPhoneSettings).mockResolvedValueOnce({ defaultPhoneCountry: "IN", phoneDisplayFormat: "E164" } as any);
    route([{ kind: "activity", id: "act-1", at: "2026-12-03T08:30:00.000Z" }]);
    const page = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    expect(page.items[0].details.find((field) => field.label === "To")).toMatchObject({ value: "+919876543210" });
  });

  it("answers not found when the record isn't visible", async () => {
    visible.mockRejectedValue(new Error("RECORD_NOT_FOUND"));
    await expect(getRecordFeedForUser(admin, "LEAD", "lead-1", {})).rejects.toThrow("RECORD_NOT_FOUND");
  });

  it("shows a disposition as its own entry with its outcome, apart from the call", async () => {
    const disposition = { ...callActivity, id: "act-2", typeId: "type-disp", outcome: null, notes: "Outcome: Follow up > Old name\nNotes: Call after exams", createdSource: null, slaStatus: null };
    queryMock.mockImplementation(async (sql: string) => {
      const text = String(sql);
      if (text.includes("union all")) return [{ kind: "activity", id: "act-2", at: "2026-12-03T08:40:00.000Z" }, { kind: "activity", id: "act-1", at: "2026-12-03T08:30:00.000Z" }];
      if (text.includes('from "Activity"')) return [callActivity, disposition];
      if (text.includes('from "TelephonyCallLog"')) return [{ id: "call-1", activityId: "act-1", direction: "OUTBOUND", duration: 91, recorded: true, agentId: "u-priya", status: "no-answer" }];
      if (text.includes('from "CallDisposition"')) return [{ activityId: "act-2", name: "Call back later", parentName: "Follow up" }];
      return [];
    });
    const page = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    expect(page.items.map((item) => [item.title, item.outcome?.label, item.excerpt])).toEqual([
      ["Disposition", "Follow up › Call back later", "Notes: Call after exams"],
      ["Outgoing call · 1 min 31 s", "Successful", "Asked about hostel fees"],
    ]);
    const hidden = { ...admin, isTenantAdmin: false, role: { permissions: { recordAccess: "ALL", fieldPermissions: { activities: { outcome: "hidden", notes: "hidden" } } } } };
    expect(JSON.stringify(await getRecordFeedForUser(hidden, "LEAD", "lead-1", {}))).not.toContain("Call back later");
  });

  it("puts pinned notes on the unfiltered first page and says who may edit each note", async () => {
    const note = (id: string, authorId: string) => ({ id, tenantId: "t1", entityType: "LEAD", entityId: "lead-1", content: `Text ${id}`, authorId, isPinned: true, createdAt: "2026-12-01T08:00:00.000Z", updatedAt: "2026-12-01T08:00:00.000Z", updatedBy: null, updatedSource: null });
    queryMock.mockImplementation(async (sql: string) => (String(sql).includes('"isPinned" order by') ? [note("n1", "u-priya"), note("n2", "u-ravi")] : []));
    const first = await getRecordFeedForUser(admin, "LEAD", "lead-1", {});
    expect(first.pinned?.map((item) => item.note)).toEqual([
      { content: "Text n1", isPinned: true, canEdit: true }, { content: "Text n2", isPinned: true, canEdit: false },
    ]);
    const cursor = encodeFeedCursor({ at: "2026-12-03T08:30:00.000Z", id: "x" });
    for (const options of [{ cursor }, { kind: "type-call" }, { since: "2026-12-01T00:00:00.000Z" }]) expect(await getRecordFeedForUser(admin, "LEAD", "lead-1", options)).not.toHaveProperty("pinned");
  });
});
