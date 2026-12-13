import { describe, expect, it } from "vitest";
import { initialCaseChoice, requesterFromLead } from "@/lib/case-defaults";

const lead = { name: "Aarav Sharma", email: "aarav@x.example", phone: "+919812345678" };

describe("requesterFromLead (C10)", () => {
  it("fills name, email and phone from the lead when no requester was given", () => {
    expect(requesterFromLead({ subject: "Fee receipt" }, lead)).toEqual({ subject: "Fee receipt", requesterName: "Aarav Sharma", requesterEmail: "aarav@x.example", requesterPhone: "+919812345678" });
    expect(requesterFromLead({ subject: "x", requesterName: "  " }, lead).requesterEmail).toBe("aarav@x.example");
  });
  it("copies nothing when someone else is the requester", () => {
    expect(requesterFromLead({ subject: "x", requesterName: "Mr Sharma (father)" }, lead)).toEqual({ subject: "x", requesterName: "Mr Sharma (father)" });
  });
  it("leaves masked or missing lead values empty", () => {
    expect(requesterFromLead({ subject: "x" }, { name: "Diya", email: null, phone: null })).toEqual({ subject: "x", requesterName: "Diya", requesterEmail: null, requesterPhone: null });
    expect(requesterFromLead({ subject: "x" }, null)).toEqual({ subject: "x" });
  });
});

describe("initialCaseChoice", () => {
  it("starts on the workspace defaults", () => {
    expect(initialCaseChoice({ types: [{ id: "t1", name: "General" }], priorities: [{ id: "p2", name: "Medium", level: 2 }], statuses: [], queues: [], defaultTypeId: "t1", defaultPriorityId: "p2" })).toEqual({ typeId: "t1", priorityId: "p2" });
    expect(initialCaseChoice(null)).toEqual({ typeId: "", priorityId: "" });
  });
  it("leaves a choice empty when the workspace has no default", () => {
    expect(initialCaseChoice({ types: [], priorities: [], statuses: [], queues: [], defaultTypeId: null, defaultPriorityId: null })).toEqual({ typeId: "", priorityId: "" });
  });
});
