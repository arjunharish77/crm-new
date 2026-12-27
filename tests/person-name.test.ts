import { describe, expect, it } from "vitest";
import { personName } from "@/lib/person-name";

describe("personName", () => {
  it("never answers with the email address of somebody without a name", () => {
    expect(personName({ id: "u1", name: "Asha", email: "asha@example.test" }, "Nobody")).toBe("Asha");
    for (const name of [null, undefined, "", "  "]) expect(personName({ id: "u1", name, email: "asha@example.test" }, "Nobody")).toBe("No name");
  });

  it("uses the other word when there is no such person", () => {
    expect([personName(null, "Unassigned"), personName(undefined, null), personName({ name: null, email: null }, "Unknown user")]).toEqual(["Unassigned", null, "Unknown user"]);
  });
});
