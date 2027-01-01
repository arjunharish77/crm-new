// One source, however it is written: "Website", "website " and "WEBSITE" (owner, 1 Jan 2027; audit of January 2027, INT-15).
import { describe, expect, it } from "vitest";
import { applyFilterCondition, buildGroupedFilterClause } from "@/lib/query-filters";
import { automationConditionMatches as crmConditionMatches } from "@/lib/server/crm";
import { automationConditionMatches } from "@/lib/repositories/automations-postgres";
import { evaluateRuleAgainstLead } from "@/lib/server/lead-rule-score";
import { calculateFunnelBySourceCampaignReport, calculateLeadSourceRoiReport } from "@/lib/server/inbuilt-reports";
import { applySmartViewFilters } from "@/components/views/smart-view-filtering";
import { isSourceField, looseSource, oneSpelling, sameSource, sourceKey } from "@/lib/source-match";

describe("the name of a source", () => {
  it("is the same whatever its capitals and outer spaces", () => {
    expect(sourceKey("  Google Ads ")).toBe("google ads");
    expect(sameSource("Website", "website ")).toBe(true);
    expect(sameSource("Website", "Web site")).toBe(false);
    expect([sourceKey(null), sourceKey(undefined), sourceKey("  ")]).toEqual(["", "", ""]);
    // Only spaces, as btrim() in the database, so both sides agree.
    expect(sourceKey("Web\t")).toBe("web\t");
  });

  it("is asked for under these field names only", () => {
    expect(["source", "lead.source", "LEAD.source"].map(isSourceField)).toEqual([true, true, true]);
    expect(["resource", "company", "campaign.source", "", undefined].map(isSourceField)).toEqual([false, false, false, false, false]);
  });

  it("leaves every other field as it is", () => {
    expect(looseSource("company", "Acme ", "acme")).toEqual(["Acme ", "acme"]);
    expect(looseSource("source", "Website ", ["WEBSITE", "Referral"])).toEqual(["website", ["website", "referral"]]);
  });

  it("is shown in the spelling used most", () => {
    const name = oneSpelling(["website", "Website", "Website ", "Website", "referral", "Referral", null, ""]);
    expect([name("WEBSITE"), name(" website"), name("referral")]).toEqual(["Website", "Website", "Referral"]);
    expect([name(null), name(""), name("New one ")]).toEqual([null, null, "New one"]);
  });
});

describe("a list filtered by source", () => {
  const sql = (operator: string, value: unknown) => {
    const clauses: string[] = [], values: unknown[] = [];
    applyFilterCondition(clauses, values, "source", operator, value, "source");
    return [clauses[0], values];
  };
  it("compares names, not spellings", () => {
    expect(sql("equals", "Website")).toEqual([`lower(btrim("source")) = lower(btrim($1))`, ["Website"]]);
    expect(sql("not_equals", "Website")).toEqual([`lower(btrim("source")) <> lower(btrim($1))`, ["Website"]]);
    expect(sql("in", ["Website", "Referral"])).toEqual([`lower(btrim("source")) = any(array(select lower(btrim(v)) from unnest($1::text[]) v))`, [["Website", "Referral"]]]);
    expect(sql("not_in", ["Website"])).toEqual([`lower(btrim("source")) <> all(array(select lower(btrim(v)) from unnest($1::text[]) v))`, [["Website"]]]);
    expect(sql("not_equals_or_empty", "Website")).toEqual([`(lower(btrim("source")) is null or lower(btrim("source")) <> lower(btrim($1)))`, ["Website"]]);
  });
  it("does so for the leads list, inside a group too", () => {
    const clauses: string[] = [], values: unknown[] = [];
    buildGroupedFilterClause(clauses, values, [{ logic: "OR", conditions: [{ field: "source", operator: "equals", value: "web" }, { field: "source", operator: "is_empty" }] }], new Map([["source", { column: "source", kind: "source" as const }]]));
    expect(clauses[0]).toContain(`lower(btrim("source")) = lower(btrim($1))`);
  });
  it("keeps starts with, ends with and contains", () => {
    expect(sql("contains", "Web")).toEqual([`lower(btrim("source")) ilike $1`, ["%Web%"]]);
    expect(sql("ends_with", "ads")).toEqual([`lower(btrim("source")) ilike $1`, ["%ads"]]);
  });
  it("and in a view filtered in the browser", () => {
    const rows = [{ id: 1, source: "Website" }, { id: 2, source: "website " }, { id: 3, source: "Referral" }];
    const ids = (operator: string, value: unknown) => applySmartViewFilters(rows, { logic: "AND", conditions: [{ field: "source", operator, value }] } as any).map((row) => row.id);
    expect(ids("equals", "WEBSITE")).toEqual([1, 2]);
    expect(ids("in", ["website"])).toEqual([1, 2]);
    expect(ids("not_in", ["website"])).toEqual([3]);
  });
});

describe("rules that name a source", () => {
  const lead = { source: "website ", lead: { source: "website " } };
  for (const [name, matches] of [["the CRM's shared check", crmConditionMatches], ["automations", automationConditionMatches]] as const) {
    it(`${name}: one value, a list and "is not"`, () => {
      const ask = (operator: string, value: unknown, field = "source") => matches(lead, { field, operator, value });
      expect([ask("equals", "Website"), ask("equals", ["WEBSITE"]), ask("in", ["Referral", "WEBSITE"]), ask("equals", "WEBSITE", "lead.source")]).toEqual([true, true, true, true]);
      expect([ask("not_equals", "Website"), ask("not_in", ["WEBSITE"]), ask("not_equals", "Referral")]).toEqual([false, false, true]);
      expect(matches({ company: "acme" }, { field: "company", operator: "in", value: ["Acme"] })).toBe(false);
    });
  }
  it("lead scoring", () => {
    const rule = (operator: string, value: string, fieldKey = "source") => evaluateRuleAgainstLead({ fieldKey, operator, value, scoreChange: 1 }, { source: "website ", company: "acme" });
    expect([rule("EQUALS", "Website"), rule("NOT_EQUALS", "Website"), rule("EQUALS", "Acme", "company")]).toEqual([true, false, false]);
  });
});

describe("reports by source", () => {
  const lead = (id: string, source: string | null) => ({ id, source, status: "NEW", ownerId: null, createdAt: "2027-01-01T00:00:00Z" }) as any;
  const leads = [lead("1", "Website"), lead("2", "Website"), lead("3", "website "), lead("4", null)];
  it("give one row to a source, with what it cost", () => {
    const { rows } = calculateLeadSourceRoiReport(leads, [], new Date(0), [{ leadSource: "WEBSITE", amount: 50 }]);
    expect(rows.map((row) => [row.source, row.leads, row.spend])).toEqual([["Website", 3, 50], ["Unknown", 1, undefined]]);
  });
  it("and so does the funnel by source and campaign", () => {
    const { rows } = calculateFunnelBySourceCampaignReport(leads, [], new Map([["3", "May"]]), true, new Date(0));
    expect(rows.map((row) => [row.source, row.campaign, row.leads])).toEqual([["Website", "Unknown", 2], ["Unknown", "Unknown", 1], ["Website", "May", 1]]);
  });
});
