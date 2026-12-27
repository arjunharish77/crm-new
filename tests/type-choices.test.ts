import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { pickableTypes } from "@/lib/type-choices";

const types = [{ id: "open", isActive: true }, { id: "closed", isActive: false }, { id: "older" }];

describe("types offered in a list", () => {
  it("leave out the closed ones for something new", () => {
    expect(pickableTypes(types).map((type) => type.id)).toEqual(["open", "older"]);
  });
  it("keep the closed one a record already has", () => {
    expect(pickableTypes(types, "closed").map((type) => type.id)).toEqual(["open", "closed", "older"]);
    expect(pickableTypes(types, "open").map((type) => type.id)).toEqual(["open", "older"]);
  });
  it("in the opportunity and activity windows, where a record's own type is kept only when it is edited", () => {
    const opportunity = readFileSync("src/app/dashboard/opportunities/opportunity-form.tsx", "utf8");
    expect(opportunity).toContain("const own = initialData?.id ? initialData.opportunityTypeId : null;");
    expect(opportunity).toContain("pickableTypes(allTypes, own)");
    const activity = readFileSync("src/app/dashboard/activities/activity-form.tsx", "utf8");
    expect(activity).toContain("const own = initialData?.id ? initialData.typeId : null;");
    expect(activity).toContain("pickableTypes(loadedActivityTypes, own)");
  });
});
