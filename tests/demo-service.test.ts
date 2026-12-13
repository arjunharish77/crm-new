import { describe, expect, it } from "vitest";
import { applicationTarget, casePlan, documentStates } from "../scripts/demo/service";
import { makeRng } from "../scripts/demo/data";

const checklist = [{ isRequired: true }, { isRequired: true }, { isRequired: true }, { isRequired: false }];

describe("demo applications and cases", () => {
  it("an application exists from the 'Application started' stage of the pipeline", () => {
    expect([0, 1, 2, 3, 4, 5, 6].map(applicationTarget)).toEqual([null, null, "Application started", "Documents submitted", "Offer issued", "Fee paid", null]);
  });
  it("documents match how far the application is", () => {
    expect(documentStates("Offer issued", checklist, makeRng(1)).slice(0, 3)).toEqual(["VERIFIED", "VERIFIED", "VERIFIED"]);
    expect(documentStates("Fee paid", checklist, makeRng(1)).slice(0, 3)).toEqual(["VERIFIED", "VERIFIED", "VERIFIED"]);
    const submitted = documentStates("Documents submitted", checklist, makeRng(1));
    expect(submitted.slice(0, 3).every((state) => state !== "MISSING")).toBe(true);
    expect(submitted).toContain("PENDING");
    expect(documentStates("Application started", checklist, makeRng(1))).toContain("MISSING");
  });
  it("cases cover every SLA state", () => {
    const plan = casePlan(24);
    expect(plan).toHaveLength(24);
    expect(new Set(plan)).toEqual(new Set(["breached", "at-risk", "in-progress", "resolved"]));
    expect(casePlan(4)).toEqual(["breached", "at-risk", "in-progress", "resolved"]);
  });
});
