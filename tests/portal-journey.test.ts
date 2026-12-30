import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { copyForm } from "@/components/portals/builder/forms-edit";
import { documentSchema, placesOf } from "@/lib/portals/document";
import { closedSteps, formSchema, stepsInCircle, type PortalForm } from "@/lib/portals/forms";
import { feesBeforeForm, feesBeforeSending, journeyOf, unpaidFeesOf, waitWords, type JourneyInput } from "@/lib/portals/journey";
import { FEE_ORDER_LABELS, FEE_ORDERS, feeInputSchema, feeOrder, feeWhen, ofOrder } from "@/lib/portals/payments";
import { portalProblems } from "@/lib/portals/problems";
import { SAID_WORDS, saidIn, saidKey } from "@/lib/portals/said-words";
import type { SiteCharge, SiteDocument } from "@/lib/portals/site-types";
import { starterDocument } from "@/lib/portals/starters";

const text = (key: string, required = true) => ({ id: `f-${key}`, key, type: "text" as const, label: key, required, width: "half" as const });
const file = (key: string) => ({ id: `f-${key}`, key, type: "file" as const, label: key, required: true, width: "full" as const });
const form = (steps: Array<{ id: string; fields: unknown[]; opens?: object; showIf?: object }>): PortalForm => formSchema.parse({ id: "main", name: "Main", purpose: "SUBMISSION", steps: steps.map((step) => ({ title: `Step ${step.id}`, ...step })) });
const charge = (over: Partial<SiteCharge>): SiteCharge => ({ id: "c", submissionId: "s", feeId: "fee", part: 0, opensForm: false, name: "Application fee", amountMinor: 10_000, discountMinor: 0, taxMinor: 0, payableMinor: 10_000, paidMinor: 0, currency: "INR", dueOn: null, state: "DUE", needed: true, canPay: true, receipts: [], ...over });
const paper = (over: Partial<SiteDocument>): SiteDocument => ({ key: "photo", name: "Photo", description: null, required: true, state: "MISSING", reason: null, accept: ["jpg"], maxFiles: 1, canUpload: true, files: [], waits: null, ...over });

describe("when a fee is due", () => {
  it("is one choice, and each says what it did before", () => {
    expect(FEE_ORDERS.map((order) => feeOrder(ofOrder(order)))).toEqual([...FEE_ORDERS]);
    expect(new Set(Object.values(FEE_ORDER_LABELS)).size).toBe(5);
    expect(feeOrder({ dueWhen: "BEFORE_SUBMIT", neededToSubmit: true })).toBe("NEEDED");
    expect(feeOrder({ dueWhen: "BEFORE_SUBMIT", neededToSubmit: false })).toBe("OPEN");
  });
  it("needs a fee before the form always, and one after sending in never", () => {
    const base = { portalId: null, kind: "APPLICATION", name: "Fee", amountMinor: 1000 };
    expect(feeInputSchema.parse({ ...base, dueWhen: "BEFORE_START" }).neededToSubmit).toBe(true);
    expect(feeInputSchema.safeParse({ ...base, dueWhen: "AFTER_SUBMIT", neededToSubmit: true }).success).toBe(false);
    expect(feeWhen({ dueWhen: "BEFORE_START", dueDays: 0, instalments: [] })).toBe("Before the form opens");
  });
});

describe("steps that wait", () => {
  const waiting = form([{ id: "a", fields: [text("one")] }, { id: "b", fields: [text("two")], opens: { steps: ["a"], feeIds: ["fee"] } }, { id: "c", fields: [text("three")], opens: { steps: ["b"] } }]);
  const closed = (answers: object, unpaid: string[] = [], of = waiting) => Object.fromEntries(closedSteps(of, answers as never, { unpaidFees: new Set(unpaid) }));
  it("open once their fees are settled and their steps are complete", () => {
    expect(closed({}, ["fee"])).toEqual({ b: { feeIds: ["fee"], steps: ["a"] }, c: { feeIds: [], steps: ["b"] } });
    expect(closed({ one: "x" }, ["fee"])).toEqual({ b: { feeIds: ["fee"], steps: [] }, c: { feeIds: [], steps: ["b"] } });
    expect(closed({ one: "x" })).toEqual({ c: { feeIds: [], steps: ["b"] } });
    expect(closed({ one: "x", two: "y" })).toEqual({});
  });
  it("stay closed behind a step that is closed again, though it was complete", () => { expect(Object.keys(closed({ one: "x", two: "y", three: "z" }, ["fee"]))).toEqual(["b", "c"]); });
  it("don't wait for a step that isn't shown, one that is gone, or a fee nobody owes", () => {
    const hidden = form([{ id: "a", fields: [text("one", false)] }, { id: "b", fields: [text("two")], showIf: { rules: [{ field: "one", is: "filled" }] } }, { id: "c", fields: [text("three")], opens: { steps: ["b", "gone"], feeIds: ["other"] } }]);
    expect(closed({}, ["fee"], hidden)).toEqual({});
    expect(Object.keys(closed({ one: "x" }, ["fee"], hidden))).toEqual(["c"]);
  });
  it("count files too", () => {
    const papers = form([{ id: "a", fields: [file("photo")] }, { id: "b", fields: [text("two")], opens: { steps: ["a"] } }]);
    expect([closedSteps(papers, {}, {}).size, closedSteps(papers, {}, { files: { photo: 1 } }).size]).toEqual([1, 0]);
  });
  it("never lock each other for good, even in a circle that was saved", () => {
    const circle = form([{ id: "a", fields: [text("one")], opens: { steps: ["b"] } }, { id: "b", fields: [text("two")], opens: { steps: ["a"] } }, { id: "c", fields: [text("three")] }]);
    expect([...stepsInCircle(circle)]).toEqual(["a", "b"]);
    expect(closed({}, [], circle)).not.toHaveProperty("c");
    expect(stepsInCircle(waiting).size).toBe(0);
  });
  it("say for what", () => {
    const title = (id: string) => ({ a: "About you", b: "Papers" })[id] ?? "", fees = [{ id: "fee", name: "Application fee" }, { id: "jan", name: "January fee" }];
    expect(waitWords({ feeIds: ["fee"], steps: [] }, fees, title)).toBe("Opens after you pay the application fee.");
    expect(waitWords({ feeIds: ["fee", "jan"], steps: [] }, fees, title)).toBe("Opens after you pay the application fee and January fee.");
    expect(waitWords({ feeIds: [], steps: ["a", "b"] }, fees, title)).toBe('Opens after you finish "About you" and "Papers".');
    expect(waitWords({ feeIds: ["fee"], steps: ["a"] }, fees, title)).toBe('Opens after you pay the application fee and finish "About you".');
  });
  it("keep pointing at each other in a copy of the form", () => {
    const copy = copyForm(waiting);
    expect(copy.steps[1].opens).toEqual({ steps: [copy.steps[0].id], feeIds: ["fee"] });
    expect(copy.steps[0].id).not.toBe("a");
  });
});

describe("which fees hold what", () => {
  it("lets go of what is settled in any way, and not of what is still checked", () => {
    const states = ["DUE", "LATE", "PARTLY_PAID", "CHECKING", "PAID", "WAIVED", "CANCELLED", "REFUNDED"] as const, all = states.map((state) => charge({ id: state, feeId: state, state, opensForm: true }));
    const held = ["DUE", "LATE", "PARTLY_PAID", "CHECKING"];
    expect(feesBeforeForm(all).map((entry) => entry.id)).toEqual(held);
    expect(feesBeforeSending(all).map((entry) => entry.id)).toEqual(held);
    expect(unpaidFeesOf(all).map((entry) => entry.id)).toEqual(held);
  });
  it("asks only for the first of several parts", () => { expect(unpaidFeesOf([charge({ part: 1, state: "PAID" }), charge({ part: 2 })])).toEqual([]); });
});

describe("the cards", () => {
  const steps = form([{ id: "a", fields: [text("one"), text("two")] }, { id: "b", fields: [file("photo")] }]);
  const cards = (over: Partial<JourneyInput> = {}) => { const { cards: list, send } = journeyOf({ state: "IN_PROGRESS", isPartner: false, form: steps, answers: {}, files: {}, documents: [paper({})], charges: [charge({})], editable: new Set(["a", "b"]), needsProgramme: false, formHref: "/form/1", ...over }); return { list: list.map((card) => `${card.kind} ${card.state} ${card.done}/${card.of}`), texts: list.map((card) => card.text), send }; };
  const full = { answers: { one: "x", two: "y" }, files: { photo: 1 }, documents: [paper({ state: "SENT" })] } satisfies Partial<JourneyInput>;
  it("each have their own progress, in any order", () => {
    expect(cards().list).toEqual(["FORM TODO 0/2", "DOCUMENTS TODO 0/1", "PAYMENT TODO 0/1"]);
    expect(cards({ answers: { one: "x" }, files: { photo: 1 }, documents: [paper({ state: "SENT" })] }).list).toEqual(["FORM TODO 1/2", "DOCUMENTS DONE 1/1", "PAYMENT TODO 0/1"]);
    expect(cards({ charges: [charge({ state: "PAID" })] }).list[2]).toBe("PAYMENT DONE 1/1");
  });
  it("aren't there when there is nothing for them", () => { expect(cards({ documents: [], charges: [] }).list).toEqual(["FORM TODO 0/2"]); });
  it("say everything that is missing", () => { expect(cards().send).toEqual({ state: "MISSING", missing: [{ kind: "FORM", stepId: "a", text: "Step a: some answers are missing" }, { kind: "DOCUMENT", stepId: "b", text: "Upload: photo" }, { kind: "PAYMENT", text: "Pay ₹100: Application fee" }] }); });
  it("ask for the required papers first, only when the portal wants that", () => {
    const paid = { ...full, charges: [charge({ state: "PAID" })] }, item = paper({ key: "doc:1", name: "Mark sheet" }), documents = [...full.documents, item];
    expect(cards({ ...paid, documents }).send).toEqual({ state: "READY", missing: [] });
    expect(cards({ ...paid, documents, papersFirst: true }).send).toEqual({ state: "MISSING", missing: [{ kind: "DOCUMENT", text: "Upload: Mark sheet" }] });
    expect(cards({ ...paid, documents: [...full.documents, { ...item, state: "REFUSED" }], papersFirst: true }).send?.missing).toEqual([{ kind: "DOCUMENT", text: "Upload again: Mark sheet" }]);
    // One that isn't required, is there, or can't be uploaded now asks for nothing; the form's own question is said once.
    for (const other of [{ required: false }, { state: "CHECKING" as const }, { state: "ACCEPTED" as const }, { canUpload: false }]) expect(cards({ ...paid, documents: [...full.documents, { ...item, ...other }], papersFirst: true }).send?.state, JSON.stringify(other)).toBe("READY");
    expect(cards({ papersFirst: true }).send?.missing.filter((entry) => entry.kind === "DOCUMENT")).toEqual([{ kind: "DOCUMENT", stepId: "b", text: "Upload: photo" }]);
  });
  it("offer to send it in, or to do that once it is paid", () => {
    expect(cards({ ...full, charges: [] }).send).toEqual({ state: "READY", missing: [] });
    expect(cards({ ...full, charges: [charge({ needed: false })] }).send?.state).toBe("READY");
    expect(cards(full).send?.state).toBe("WHEN_PAID");
    expect(cards({ ...full, state: "WAITING_PAYMENT", editable: new Set() }).send).toEqual({ state: "WAITING", missing: [{ kind: "PAYMENT", text: "Pay ₹100: Application fee" }] });
  });
  it("wait with a reason while a fee comes first", () => {
    const shown = cards({ charges: [charge({ opensForm: true })], documents: [paper({ canUpload: false, waits: "Opens after you pay the application fee." })] });
    expect([shown.list, shown.texts[1], shown.texts[2], shown.send?.missing.length]).toEqual([["PAYMENT TODO 0/1", "FORM WAITING 0/2", "DOCUMENTS WAITING 0/1"], "Opens after you pay the application fee.", "Opens after you pay the application fee.", 1]);
  });
  it("say of a paper that isn't part of the form that it can come later", () => {
    const papers = [paper({ state: "SENT" }), paper({ key: "doc:marks", name: "Mark sheet" })];
    expect(cards({ ...full, documents: papers }).texts[1]).toBe("Upload, now or after sending in: Mark sheet");
    expect(cards({ ...full, documents: papers, state: "SUBMITTED", editable: new Set() }).texts[1]).toBe("Upload: Mark sheet");
  });
  it("offer nothing once it is in, withdrawn or closed", () => {
    expect(cards({ ...full, state: "SUBMITTED", editable: new Set() })).toMatchObject({ list: ["FORM DONE 2/2", "DOCUMENTS DONE 1/1", "PAYMENT TODO 0/1"], send: null });
    for (const state of ["WITHDRAWN", "CLOSED"] as const) expect(cards({ state })).toEqual({ list: [], texts: [], send: null });
  });
  it("say only what can be translated", () => {
    const all = saidIn(Object.fromEntries(SAID_WORDS.map((words) => [saidKey(words), `#${words}`]))), source = readFileSync("src/lib/portals/journey.ts", "utf8"), body = source.slice(source.indexOf("export function journeyOf"));
    const fixed = [...body.matchAll(/(?:formCard|card)\("[A-Z]+", (?:[^"`]*\? )?"([^"]+)"(?: : "([^"]+)")?/g)].flatMap((match) => [match[1], match[2]]).filter(Boolean);
    expect(fixed.length).toBeGreaterThan(10);
    expect(fixed.filter((words) => !SAID_WORDS.includes(words as never))).toEqual([]);
    for (const words of ["Step a: some answers are missing", "Opens after you pay the seat fee.", 'Opens after you finish "About you".', 'Opens after you pay the seat fee and finish "About you".', 'Wishes: Opens after you finish "About you".', "Before the form opens, in 2 parts"]) expect(all(words)).toMatch(/^#/);
  });
});

describe("the page with everything", () => {
  it("is where people land in a new portal, which can still be published", () => {
    for (const packKey of ["education", "request"]) {
      const document = starterDocument({ packKey, name: "Example" }), page = document.pages.find((entry) => entry.id === placesOf(document).journey)!;
      expect([page.kind, page.param, page.path]).toEqual(["SIGNED_IN", "submission", packKey === "education" ? "my-application" : "my-request"]);
      expect(portalProblems(document).filter((problem) => problem.level === "stop").map((problem) => problem.code)).toEqual(["PRIVACY_NOT_WRITTEN"]);
      page.param = undefined;
      expect(portalProblems(document).map((problem) => problem.code)).toContain("NO_PARAM");
    }
  });
  it("isn't missed in a portal that never had it", () => {
    const document = starterDocument({ packKey: "education", name: "Example" }), id = placesOf(document).journey, older = documentSchema.parse({ ...document, pages: document.pages.filter((page) => page.id !== id) });
    expect(placesOf(older).journey).toBeNull();
    expect(portalProblems(older).filter((problem) => problem.level === "stop").length).toBe(1);
  });
  it("says what a step waits for in vain", () => {
    const document = starterDocument({ packKey: "education", name: "Example" }), main = document.forms[0], fees = [{ id: "early", name: "Early", dueWhen: "BEFORE_SUBMIT" as const }, { id: "late", name: "Late", dueWhen: "AT_STAGE" as const }];
    const codes = (opens: object) => { main.steps[2].opens = opens; return portalProblems(document, { fees }).filter((problem) => problem.code.startsWith("WAITS")).map((problem) => problem.code); };
    expect([codes({ feeIds: ["early"], steps: [main.steps[0].id] }), codes({ feeIds: ["late"] }), codes({ feeIds: ["gone"] }), codes({ steps: ["gone"] }), codes({ steps: [main.steps[2].id] })]).toEqual([[], ["WAITS_FEE_LATE"], ["WAITS_FEE"], ["WAITS_STEP"], ["WAITS_CIRCLE"]]);
  });
});
