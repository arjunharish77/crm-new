import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CALL_CAMPAIGN_PARAM, campaignRecordHref } from "@/lib/call-campaign-link";

describe("a record opened from a call campaign", () => {
  it("keeps the campaign in its address", () => {
    expect(campaignRecordHref("camp 1", { leadId: "lead-1", opportunityId: null })).toBe(`/dashboard/leads/lead-1?${CALL_CAMPAIGN_PARAM}=camp%201`);
    expect(campaignRecordHref("camp", { leadId: null, opportunityId: "opp-1" })).toBe(`/dashboard/opportunities/opp-1?${CALL_CAMPAIGN_PARAM}=camp`);
    expect(campaignRecordHref("camp", { leadId: null, opportunityId: null })).toBeNull();
  });
  it("and the record's script panel asks with it", () => {
    const panel = readFileSync("src/components/telephony/call-script-panel.tsx", "utf8");
    expect(panel).toMatch(/useUrlState<string>\(CALL_CAMPAIGN_PARAM, ""\)/);
    expect(panel).toMatch(/ownCampaignId \?\? openedFrom/);
    expect(readFileSync("src/app/dashboard/call-center/campaigns/[id]/page.tsx", "utf8")).toContain("campaignRecordHref(campaignId, current.member)");
  });
});
