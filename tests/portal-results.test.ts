import { describe, expect, it } from "vitest";
import { presentPortalResults } from "@/lib/portal-results-presentation";
import { groupedDays, mergedSteps, placeOf, wayThrough, type FormVersion, type StartedFact } from "@/lib/portals/results";
import { canSeeReport } from "@/lib/report-access";

const step = (id: string, title = id.toUpperCase(), showIf?: any) => ({ id, title, ...(showIf ? { showIf } : {}) });
const version = (number: number, ids: string[], formId = "f"): FormVersion => ({ key: `${formId}|${number}`, formId, formName: `Form ${formId}`, number, steps: ids.map((id) => step(id)) });
const fact = (change: Partial<StartedFact> = {}): StartedFact => ({ version: "f|1", lastStep: null, status: "IN_PROGRESS", sent: false, idle: 1, fee: false, paid: false, closedByFee: false, ...change });
const V1 = version(1, ["a", "b", "c"]);
const sent = (change: Partial<StartedFact> = {}) => fact({ lastStep: "c", status: "SUBMITTED", sent: true, ...change });

describe("where something unfinished waits", () => {
  it("is the step after the last one that was finished", () => {
    expect(placeOf(fact(), V1)).toMatchObject({ kind: "STEP", stepId: "a" });
    expect(placeOf(fact({ lastStep: "a" }), V1)).toMatchObject({ stepId: "b" });
    expect(placeOf(fact({ lastStep: "c" }), V1)).toMatchObject({ kind: "SEND" });
    expect(placeOf(fact({ lastStep: "gone" }), V1)).toMatchObject({ stepId: "a" });
  });
  it("is the fee when the form is closed until that is paid", () => {
    expect(placeOf(fact({ closedByFee: true }), V1)).toMatchObject({ kind: "FEE_FIRST" });
  });
  it("is the payment, the person's yes, or something this report doesn't know", () => {
    expect(placeOf(fact({ status: "WAITING_PAYMENT", lastStep: "c" }), V1)).toMatchObject({ kind: "PAY" });
    expect(placeOf(fact({ status: "WAITING_CONFIRM", lastStep: "c" }), V1)).toMatchObject({ kind: "CONFIRM" });
    expect(placeOf(fact({ status: "SOMETHING_NEW", lastStep: "a" }), V1)).toMatchObject({ kind: "OTHER" });
  });
  it("is nowhere once it is sent in, withdrawn or closed", () => {
    for (const one of [sent(), sent({ status: "REOPENED" }), fact({ status: "WITHDRAWN" }), fact({ status: "CLOSED" })]) expect(placeOf(one, V1)).toBeNull();
  });
  it("leaves out a step this person doesn't get", () => {
    const branching: FormVersion = { ...V1, steps: [step("a"), step("b", "B", { match: "all", rules: [{ field: "kind", is: "equals", value: "x" }] }), step("c")] };
    expect(placeOf(fact({ lastStep: "a", answers: { kind: "y" } }), branching)).toMatchObject({ stepId: "c" });
    expect(placeOf(fact({ lastStep: "a", answers: { kind: "x" } }), branching)).toMatchObject({ stepId: "b" });
  });
});

describe("the steps of a form that was changed", () => {
  it("are in the order of the newest, with an old step after the one it followed", () => {
    expect(mergedSteps([version(1, ["a", "old", "c"]), version(2, ["a", "b", "c"])]).map(({ id }) => id)).toEqual(["a", "old", "b", "c"]);
    expect(mergedSteps([version(1, ["old", "a"]), version(2, ["a"])]).map(({ id }) => id)).toEqual(["old", "a"]);
  });
});

describe("the way through", () => {
  const facts = [fact({ idle: 2 }), fact({ lastStep: "a", idle: 4 }), fact({ lastStep: "a", idle: 8 }), fact({ lastStep: "a", status: "WITHDRAWN" }), fact({ lastStep: "c", status: "WAITING_PAYMENT", idle: 3 }), sent({ fee: true, paid: true }), sent({ fee: true, idle: 6 }), sent()];
  const { bars, points } = wayThrough(facts, [V1]);
  const at = (key: string) => points.find((point) => point.key === key)!;
  it("only gets narrower", () => {
    expect(bars.map((bar) => [bar.key, bar.count])).toEqual([["STARTED", 8], ["STEP", 7], ["STEP", 4], ["STEP", 4], ["COMPLETE", 4], ["SENT", 3], ["PAID", 1]]);
    bars.reduce((before, bar) => { expect(bar.count).toBeLessThanOrEqual(before.count); return bar; });
  });
  it("says for each step who came, who went on, who waits and how long", () => {
    expect(at("f:a")).toMatchObject({ came: 8, passed: 7, waiting: 1, idleDays: 2, lost: 1 / 8 });
    // The withdrawn one stopped here too, and waits no longer.
    expect(at("f:b")).toMatchObject({ came: 7, passed: 4, waiting: 2, idleDays: 6 });
    expect(at("PAY")).toMatchObject({ came: null, lost: null, waiting: 1, idleDays: 3 });
    expect(at("PAY_AFTER")).toMatchObject({ came: 2, passed: 1, waiting: 1, idleDays: 6 });
  });
  it("counts everybody by the version they had", () => {
    const newer = version(2, ["a", "b", "extra", "c"]);
    const mixed = wayThrough([sent(), fact({ lastStep: "b" }), fact({ version: "f|2", lastStep: "b" }), fact({ version: "f|2", lastStep: "extra" })], [V1, newer]);
    expect(mixed.points.find((point) => point.key === "f:extra")).toMatchObject({ came: 2, passed: 1, waiting: 1 });
    expect(mixed.bars.map((bar) => bar.count)).toEqual([4, 4, 4, 3, 1, 1]);
  });
  it("shows steps of several forms with their form, and only in the table", () => {
    const both = wayThrough([fact(), fact({ version: "g|1" })], [V1, version(1, ["a"], "g")]);
    expect(both.bars.map((bar) => bar.key)).toEqual(["STARTED", "SENT"]);
    expect(both.points.filter((point) => point.kind === "STEP").map((point) => point.formName)).toEqual(["Form f", "Form f", "Form f", "Form g"]);
  });
  it("counts a state it doesn't know", () => {
    const odd = wayThrough([fact({ status: "SOMETHING_NEW", lastStep: "a" })], [V1]);
    expect([odd.bars[0].count, odd.points.find((point) => point.kind === "OTHER")?.waiting]).toEqual([1, 1]);
  });
  it("is empty without anything started", () => expect(wayThrough([], []).bars).toEqual([{ key: "STARTED", title: null, count: 0 }, { key: "SENT", title: null, count: 0 }]));
});

describe("many days", () => {
  const days = (count: number) => Array.from({ length: count }, (_, index) => ({ day: new Date(Date.UTC(2026, 0, 1 + index)).toISOString().slice(0, 10), started: 1, sent: 0, paid: 0, open: index }));
  it("become weeks from Monday, then months", () => {
    expect(groupedDays(days(62)).by).toBe("day");
    const weeks = groupedDays(days(70));
    expect([weeks.by, weeks.rows[0].day, weeks.rows[1]]).toEqual(["week", "2025-12-29", { day: "2026-01-05", started: 7, sent: 0, paid: 0, open: 10 }]);
    expect(groupedDays(days(420)).rows.slice(0, 2)).toMatchObject([{ day: "2026-01-01", started: 31 }, { day: "2026-02-01", started: 28 }]);
  });
});

describe("what the screen says", () => {
  const { bars, points } = wayThrough([fact({ status: "WAITING_PAYMENT", lastStep: "c" }), fact()], [{ ...V1, steps: [step("a", "About you"), step("b", "About you"), step("c", "Papers")] }]);
  const report = { reportKey: "portal_results", portal: { id: "p1", name: "Admissions" }, words: { one: "application", many: "applications" }, portals: [], forms: [], programmes: [], ways: [], chosen: { form: null, programme: null, came: null },
    totals: { visits: 40, signedUp: 5, signedUpStarted: 2, started: 2, sent: 0, paid: 0, unfinished: 2 }, bars, points, dayBy: "day", days: [], unfinished: { rows: [{ id: "s1", number: 7, person: "A person", about: "MBA", place: { kind: "PAY", title: null }, idle: 3, ownerName: null, partnerName: null }], total: 1, most: 100 } };
  const view = presentPortalResults(report);
  it("tells visits from people, and names what somebody waits for", () => {
    expect(view.figures!.map((item) => [item.label, item.value])).toEqual([["Visits", "40"], ["Signed up", "5"], ["Started", "2"], ["Sent in", "0"]]);
    expect(view.method).toMatch(/Visits are pages opened.*applications.*Tests never count/);
    expect(view.tables!.find((item) => item.key === "unfinished")!.rows[0]).toMatchObject({ cells: { place: "Payment before it goes in" }, href: "/dashboard/portals/p1?tab=submissions&submission=s1" });
    expect(view.notes).toEqual(["1 more isn't finished. You see the names of those whose lead you can open."]);
  });
  it("keeps two steps with the same title apart in the chart", () => {
    const labels = view.charts![0].rows.map((row) => row.label);
    expect(new Set(labels).size).toBe(labels.length);
  });
  it("has no names without the people", () => expect(presentPortalResults({ ...report, unfinished: null }).tables!.find((item) => item.key === "unfinished")!.rows).toEqual([]));
});

it("needs Portals as well as Reports", () => {
  const role = (modules: object) => ({ tenantId: "t", role: { permissions: { recordAccess: "OWN", modules } } });
  expect(canSeeReport(role({ reports: "read", portals: "read" }), "portal_results")).toBe(true);
  expect(canSeeReport(role({ reports: "read", portals: "none" }), "portal_results")).toBe(false);
  expect(canSeeReport(role({ reports: "none", portals: "full" }), "portal_results")).toBe(false);
  // A role that says nothing about Portals has none of it.
  expect(canSeeReport(role({ reports: "read" }), "portal_results")).toBe(false);
});
