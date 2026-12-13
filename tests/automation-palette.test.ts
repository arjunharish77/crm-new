import { describe, expect, it } from "vitest";
import { NODE_TYPES } from "@/app/dashboard/automations-v2/[id]/builder-shared";

describe("automation step palette", () => {
  it("does not offer the retired lead-score step", () => {
    expect(NODE_TYPES.some((node) => node.type === "increment_score")).toBe(false);
  });
});
