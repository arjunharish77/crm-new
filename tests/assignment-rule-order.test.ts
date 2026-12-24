import { describe, expect, it } from "vitest";
import { describeRuleOrder, priorityForNewRule, ruleSections, type OrderedRule } from "@/app/dashboard/settings/automation/assignment-rules/rule-order";

const rule = (id: string, patch: Partial<OrderedRule> = {}): OrderedRule => ({
  id, name: id, entityType: "LEAD", priority: 1, isActive: true, isDefault: false, type: "ROUND_ROBIN",
  config: { userPool: ["u1"], conditions: [] }, ...patch,
});
const conditions = { userPool: ["u1"], conditions: [{ field: "source", operator: "equals", value: "Website" }] };
const warnings = (rules: OrderedRule[], now?: Date) => describeRuleOrder(rules, now).map((row) => row.warning);

describe("assignment rule order", () => {
  it("numbers leads and opportunities separately from 1 and puts default rules last", () => {
    const sections = ruleSections([
      rule("everything", { isDefault: true, priority: 9 }), rule("opp", { entityType: "OPPORTUNITY", priority: 5 }),
      rule("walk-in", { priority: 2, config: conditions }), rule("website", { priority: 1, config: conditions }),
    ]);
    expect(sections.map((section) => section.title)).toEqual(["Lead rules", "Opportunity rules"]);
    expect(describeRuleOrder(sections[0].rules).map((row) => `${row.position} ${row.rule.id}`)).toEqual(["1 walk-in", "2 website", "3 everything"]);
    expect(describeRuleOrder(sections[1].rules).map((row) => row.position)).toEqual([1]);
  });

  it("warns on every rule below one without conditions, naming that rule, and says how to fix it", () => {
    const [first, second, last] = warnings([rule("Anyone"), rule("Website", { config: conditions }), rule("Rest", { isDefault: true })]);
    expect(first).toBeNull();
    expect(second).toBe("Never used: rule 1, “Anyone”, has no conditions, so it takes all leads first. Add conditions to that rule, or move this one above it.");
    expect(last).toContain("or pause it");
  });

  it("does not warn when the rule above has conditions, is paused, has nobody in it, or only applies for some dates", () => {
    const below = rule("Website", { config: conditions });
    const now = new Date("2026-12-23T00:00:00Z");
    for (const above of [
      rule("a", { config: conditions }),
      rule("a", { isActive: false }),
      rule("a", { config: { userPool: [], conditions: [] } }),
      rule("a", { config: { userPool: ["u1"], conditions: [], activeUntil: "2027-01-01" } }),
      rule("a", { config: { userPool: ["u1"], conditions: [], activeFrom: "2027-01-01" } }),
      rule("a", { type: "TERRITORY_BASED", config: { salesGroupId: "g1", conditions: [] } }),
    ]) expect(warnings([above, below], now)[1]).toBeNull();
    // A territory rule with a fallback person always finds someone.
    expect(warnings([rule("a", { type: "TERRITORY_BASED", config: { fallbackUserId: "u1", conditions: [] } }), below], now)[1]).not.toBeNull();
  });

  it("does not warn on a paused rule", () => {
    expect(warnings([rule("a"), rule("b", { isActive: false })])[1]).toBeNull();
  });

  it("warns on the second of two default rules", () => {
    const rows = describeRuleOrder(ruleSections([rule("Old default", { isDefault: true }), rule("New default", { isDefault: true })])[0].rules);
    expect(rows[0].warning).toBeNull();
    expect(rows[1].warning).toContain("“Old default”, is also a default rule");
  });

  it("places a new rule first or after the other ordinary rules, ignoring the default and the other record type", () => {
    const rules = [rule("a", { priority: 7 }), rule("b", { priority: 3 }), rule("d", { priority: 90, isDefault: true }), rule("o", { entityType: "OPPORTUNITY", priority: 50 })];
    expect(priorityForNewRule(rules, "LEAD", "first")).toBe(8);
    expect(priorityForNewRule(rules, "LEAD", "last")).toBe(2);
    expect(priorityForNewRule([], "LEAD", "last")).toBe(1);
  });
});
