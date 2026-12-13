import { describe, expect, it } from "vitest";
import { buildRecordSavePayload } from "@/components/common/record-save-payload";

const fields = [{ key: "name" }, { key: "phone" }, { key: "status" }, { key: "dateOfBirth", isCustom: true }, { key: "program", isCustom: true }];
const baseline = { name: "Asha", phone: "", status: "NEW", dateOfBirth: "2001-01-01", program: "MBA" };

describe("buildRecordSavePayload", () => {
  it("sends only the changed fields when editing a lead", () => {
    const payload = buildRecordSavePayload({
      fields, baseline, objectName: "lead", recordId: "lead-1",
      values: { ...baseline, phone: "98450 00000", program: "MBA" },
    });
    expect(payload).toEqual({ phone: "98450 00000" });
  });

  it("puts changed custom fields under data", () => {
    const payload = buildRecordSavePayload({ fields, baseline, objectName: "opportunity", recordId: "opp-1", values: { ...baseline, program: "MSc" } });
    expect(payload).toEqual({ data: { program: "MSc" } });
  });

  it("sends an empty payload when nothing changed, and never a version field", () => {
    const payload = buildRecordSavePayload({ fields, baseline, objectName: "Lead", recordId: "lead-1", values: { ...baseline } });
    expect(payload).toEqual({});
    expect(payload).not.toHaveProperty("expectedUpdatedAt");
  });

  it("sends every field when creating, and for other objects", () => {
    const create = buildRecordSavePayload({ fields, baseline, objectName: "lead", recordId: null, values: { ...baseline } });
    expect(Object.keys(create).sort()).toEqual(["data", "name", "phone", "status"]);
    const activity = buildRecordSavePayload({ fields, baseline, objectName: "activity", recordId: "act-1", values: { ...baseline } });
    expect(Object.keys(activity).sort()).toEqual(["data", "name", "phone", "status"]);
  });
});
