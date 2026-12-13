import { describe, expect, it } from "vitest";
import { applicationPrefill, impliedForForm, pickApplicationOwner, type ApplicationForm } from "@/lib/application-defaults";

const head = { id: "head", teamId: "t1", access: "ALL" as const };
const senior = { id: "senior", teamId: "t1", access: "TEAM" as const };
const rep = { id: "rep", teamId: "t1", access: "OWN" as const };
const leadOwner = { id: "priya", teamId: "t1", eligible: true };
const oppOwner = { id: "arjun", teamId: "t2", eligible: true };

describe("pickApplicationOwner", () => {
  it("an all-records user starting it for a counsellor's student makes the counsellor the owner", () => {
    expect(pickApplicationOwner([leadOwner, oppOwner], head)).toBe("priya");
  });
  it("falls back to the opportunity owner, then the creator", () => {
    expect(pickApplicationOwner([null, oppOwner], head)).toBe("arjun");
    expect(pickApplicationOwner([null, null], head)).toBe("head");
  });
  it("skips partners and inactive users", () => {
    expect(pickApplicationOwner([{ ...leadOwner, eligible: false }, oppOwner], head)).toBe("arjun");
  });
  it("a team-records user can hand it to a teammate, not to another team", () => {
    expect(pickApplicationOwner([leadOwner], senior)).toBe("priya");
    expect(pickApplicationOwner([oppOwner], senior)).toBe("senior");
  });
  it("an own-records user stays the owner (so they can see it)", () => {
    expect(pickApplicationOwner([leadOwner, oppOwner], rep)).toBe("rep");
    expect(pickApplicationOwner([{ id: "rep", teamId: "t1", eligible: true }], rep)).toBe("rep");
  });
});

const empty: ApplicationForm = { leadId: "l1", programId: "", stageId: "", courseId: "", intakeId: "", opportunityId: "", requestKey: "k" };

describe("applicationPrefill (C5)", () => {
  it("takes the program and opportunity implied by the opportunity", () => {
    expect(applicationPrefill(empty, { programs: [{ id: "p1" }, { id: "p2" }], stages: [], courses: [], intakes: [], opportunities: [], implied: { leadId: "l1", opportunityId: "o1", programId: "p2" } }))
      .toEqual({ programId: "p2", opportunityId: "o1" });
  });
  it("auto-picks the only program, stage, course, intake and opportunity", () => {
    expect(applicationPrefill(empty, { programs: [{ id: "p1" }], stages: [{ id: "s1" }], courses: [{ id: "c1" }], intakes: [{ id: "i1" }], opportunities: [{ id: "o9" }] }))
      .toEqual({ programId: "p1", stageId: "s1", courseId: "c1", intakeId: "i1", opportunityId: "o9" });
  });
  it("leaves a choice open when there are several", () => {
    expect(applicationPrefill({ ...empty, programId: "p1" }, { programs: [{ id: "p1" }], stages: [{ id: "s1" }, { id: "s2" }], courses: [], intakes: [{ id: "i1" }, { id: "i2" }], opportunities: [] })).toEqual({});
  });
  it("never overwrites what the user chose", () => {
    expect(applicationPrefill({ ...empty, programId: "p3", stageId: "s2" }, { programs: [{ id: "p3" }], stages: [{ id: "s1" }], courses: [], intakes: [], opportunities: [{ id: "o1" }], implied: { leadId: "l1", opportunityId: "o1", programId: "p2" } }))
      .toEqual({ opportunityId: "o1" });
  });
  it("does not use an implied opportunity whose type has no program", () => {
    expect(applicationPrefill({ ...empty, programId: "p1" }, { programs: [{ id: "p1" }], stages: [], courses: [], intakes: [], opportunities: [], implied: { leadId: "l1", opportunityId: "o1", programId: null } })).toEqual({});
    expect(applicationPrefill(empty, { programs: [{ id: "p1" }], stages: [], courses: [], intakes: [], opportunities: [], implied: { leadId: "l1", opportunityId: "o1", programId: null } })).toEqual({ programId: "p1" });
  });
  it("does not use an implied opportunity whose program is inactive", () => {
    expect(applicationPrefill(empty, { programs: [{ id: "p1" }], stages: [], courses: [], intakes: [], opportunities: [], implied: { leadId: "l1", opportunityId: "o1", programId: "gone" } })).toEqual({ programId: "p1" });
  });
  it("uses the implied opportunity once the program's list contains it", () => {
    expect(applicationPrefill({ ...empty, programId: "p1" }, { programs: [{ id: "p1" }], stages: [], courses: [], intakes: [], opportunities: [{ id: "o1" }, { id: "o2" }], implied: { leadId: "l1", opportunityId: "o1", programId: "p1" } })).toEqual({ opportunityId: "o1" });
  });
  it("ignores an implied program that is not offered", () => {
    expect(applicationPrefill(empty, { programs: [{ id: "p1" }, { id: "p2" }], stages: [], courses: [], intakes: [], opportunities: [], implied: { leadId: "l1", opportunityId: null, programId: "gone" } })).toEqual({});
  });
  it("is empty once everything is filled (so the reload loop ends)", () => {
    const full = { ...empty, programId: "p1", stageId: "s1", courseId: "c1", intakeId: "i1", opportunityId: "o1" };
    expect(applicationPrefill(full, { programs: [{ id: "p1" }], stages: [{ id: "s1" }], courses: [{ id: "c1" }], intakes: [{ id: "i1" }], opportunities: [{ id: "o1" }], implied: { leadId: "l1", opportunityId: "o1", programId: "p1" } })).toEqual({});
  });
});

describe("impliedForForm", () => {
  const implied = { leadId: "l1", opportunityId: "o1", programId: "p1" };
  it("keeps the implied values while the form matches", () => {
    expect(impliedForForm({ leadId: "l1", programId: "" }, implied)).toBe(implied);
    expect(impliedForForm({ leadId: "l1", programId: "p1" }, implied)).toBe(implied);
  });
  it("drops the opportunity when the program was changed", () => {
    expect(impliedForForm({ leadId: "l1", programId: "p2" }, implied)).toEqual({ ...implied, opportunityId: null });
  });
  it("drops everything when the lead was changed", () => {
    expect(impliedForForm({ leadId: "l2", programId: "" }, implied)).toBeUndefined();
  });
});
