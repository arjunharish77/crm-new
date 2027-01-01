import { describe, expect, it } from "vitest";
import { cleanLine } from "@/lib/clean-text";
import { leadCreate, tidySentLead } from "@/lib/record-input";

describe("one line of text", () => {
  it("loses what nobody can see and the spaces around it, and keeps its own spaces", () => {
    expect(cleanLine("  Asha\u202e\u0007 Rao ")).toBe("Asha Rao");
    expect(cleanLine("Asha  \r\n\t Rao")).toBe("Asha Rao");
    expect(cleanLine("Asha  Rao")).toBe("Asha  Rao");
    expect(cleanLine("one\u0000two\u2028three")).toBe("onetwo three");
    expect(cleanLine(" \n ")).toBe("");
  });
  // Found in review: a long run of spaces took time that grew with the square of its length, and stopped the server.
  it("takes no longer for a very long run of spaces", () => {
    const spaces = `a${" ".repeat(200_000)}b`, tabs = `a${" \t".repeat(100_000)}b`, start = performance.now();
    cleanLine(spaces); cleanLine(tabs);
    leadCreate.safeParse({ name: spaces, company: spaces });
    tidySentLead({ name: spaces, email: spaces, company: spaces, source: spaces });
    expect(performance.now() - start).toBeLessThan(1000);
  }, 20_000);
  it("is refused when it is far too long, and a lead that came by itself is shortened", () => {
    expect(leadCreate.safeParse({ name: "a".repeat(300_000) }).success).toBe(false);
    expect(tidySentLead({ name: "a".repeat(300_000) }).values.name).toHaveLength(200);
  });
});
