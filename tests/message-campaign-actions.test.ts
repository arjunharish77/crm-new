import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { movedCampaignAddress, marketingTabs } from "@/components/marketing/marketing-area";
import { isOwnReview, messageCampaignActions, messageCampaignLocked } from "@/components/marketing/message-campaign-actions";
import { campaignFigures, isEngineMismatch } from "@/components/marketing/message-campaign-page";

// UI review 23 Dec 2026, S4, B7 and Q3: a message campaign shows only what its state allows.
const source = readFileSync("src/lib/server/marketing-communications.ts", "utf8");
const block = source.match(/const CAMPAIGN_ALLOWED_TRANSITIONS[^=]*= \{([\s\S]*?)\n\};/)![1];
const allowed = Object.fromEntries([...block.matchAll(/(\w+): \[([^\]]*)\]/g)].map(([, from, to]) => [from, [...to.matchAll(/"(\w+)"/g)].map((match) => match[1])]));

describe("message campaign actions", () => {
  it("the server's rule was found", () => {
    expect(Object.keys(allowed)).toEqual(["DRAFT", "PENDING_APPROVAL", "APPROVED", "SCHEDULED", "RUNNING", "PAUSED", "COMPLETED", "CANCELLED"]);
  });

  it.each(["DRAFT", "PENDING_APPROVAL", "APPROVED", "SCHEDULED", "RUNNING", "PAUSED", "COMPLETED", "CANCELLED"])("%s offers only moves the server accepts", (status) => {
    const options = messageCampaignActions({ status }, "someone");
    for (const option of options) expect(allowed[status], `${status}: ${option.action}`).toContain(option.status);
    expect(options.length > 0).toBe(allowed[status].length > 0);
    expect(options.filter((option) => option.primary).length).toBeLessThanOrEqual(1);
  });

  it("the author can't approve or reject their own, only take it back", () => {
    const campaign = { status: "PENDING_APPROVAL", createdBy: "u1", submittedBy: "u2" };
    expect(isOwnReview(campaign, "u2")).toBe(true);
    expect(messageCampaignActions(campaign, "u1").map((option) => option.action)).toEqual(["withdraw"]);
    expect(messageCampaignActions(campaign, "u3").map((option) => option.action)).toContain("approve");
  });

  it("a campaign stopped by a rejected template can only be cancelled; other stops can be resumed", () => {
    const actions = (reason: string) => messageCampaignActions({ status: "PAUSED", launchState: { hold: { reason } } }, "u1").map((option) => option.action);
    expect(actions("TEMPLATE_REJECTED")).toEqual(["cancel"]);
    expect(actions("TEMPLATE_NOT_APPROVED")).toEqual(["cancel", "resume"]);
  });

  it("a started campaign is locked; zero figures are left out", () => {
    expect(["DRAFT", "RUNNING", "COMPLETED"].map(messageCampaignLocked)).toEqual([false, true, true]);
    expect(campaignFigures(undefined)).toEqual([]);
    expect(campaignFigures({ sent: 0, failed: 0 }).every((figure) => figure.value > 0)).toBe(true);
  });
});

describe("old addresses", () => {
  it("campaign links from before open the campaign or the one list", () => {
    expect(movedCampaignAddress("?campaignId=c%201")).toBe("/dashboard/marketing/campaigns/c%201");
    expect(movedCampaignAddress("?tab=campaigns")).toBe("/dashboard/communications/campaigns");
    expect(movedCampaignAddress("?tab=journeys")).toBeNull();
  });

  it("a newer email campaign is recognised by the server's answer", () => {
    expect(isEngineMismatch({ body: { errorCode: "CAMPAIGN_ENGINE_MISMATCH" } })).toBe(true);
    expect(isEngineMismatch(new Error("x"))).toBe(false);
  });

  it("the page keeps journeys and costs, each under its own right", () => {
    expect(marketingTabs({ journeys: true, messages: false }).map((tab) => tab.value)).toEqual(["journeys"]);
    expect(marketingTabs({ journeys: true, messages: true }).map((tab) => tab.value)).toEqual(["journeys", "costs", "compliance", "analytics"]);
  });
});
