import { beforeEach, describe, expect, it, vi } from "vitest";
import { audienceCheck, campaignRecords, campaignResults, leftOutNote, leftOutReason, leftOutWords, recipientStatus, recordWord, testSendNote, WhatsAppCampaignError, type LeadFacts } from "@/lib/whatsapp/campaigns";
import { viewRecords } from "@/components/marketing/campaign-shared";

// Campaigns to opportunities (owner decision, 27 Dec 2026): an opportunity has its own phone and email, so the
// lead's access plays no part. The database side: scripts/opportunity-campaign-smoke.ts.

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), canOpenSavedView: vi.fn() }));
vi.mock("@/lib/db/query", () => ({ query: db.query, queryOne: db.queryOne, queryAsSystem: vi.fn(), execute: vi.fn(), getPool: vi.fn() }));
vi.mock("@/lib/repositories/views-postgres", () => ({ canOpenSavedView: db.canOpenSavedView }));

import { audienceRefusal, sameAudience } from "@/lib/server/campaign-audience-access";
import { leadMarketingCounts } from "@/lib/server/marketing-frequency";

const person = (modules: Record<string, string>) => ({ id: "u1", tenantId: "t1", role: { permissions: { modules } } }) as never;
beforeEach(() => { vi.clearAllMocks(); db.queryOne.mockResolvedValue({ id: "v1" }); db.canOpenSavedView.mockResolvedValue(true); });

describe("what a campaign goes to", () => {
  it("is a view's opportunities only when the campaign says so; everything else is leads, as before", () => {
    expect(campaignRecords({ audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: "v1", module: "OPPORTUNITIES" } })).toBe("OPPORTUNITIES");
    for (const campaign of [{ audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: "v1" } }, { audienceType: "LEAD_LIST", audienceConfig: { module: "OPPORTUNITIES" } }, { audienceType: "MANUAL" }, null]) expect(campaignRecords(campaign)).toBe("LEADS");
  });
  it("offers what the view has", () => {
    expect(viewRecords({ tabs: [{ module: "OPPORTUNITIES" }, { module: "TASKS" }, { module: "leads" }] })).toEqual(["LEADS", "OPPORTUNITIES"]);
    expect(viewRecords({ tabs: [{ module: "OPPORTUNITIES" }] })).toEqual(["OPPORTUNITIES"]);
    expect([viewRecords({ tabs: [{ module: "TASKS" }] }), viewRecords(null)]).toEqual([[], []]);
  });
});

describe("who may choose opportunities", () => {
  const view = { type: "SAVED_VIEW", savedViewId: "v1", module: "OPPORTUNITIES" };
  it("needs the opportunities module and never the leads one", async () => {
    expect(await audienceRefusal(person({ leads: "none", opportunities: "read" }), view)).toBeNull();
    expect(await audienceRefusal(person({ opportunities: "none" }), view)).toBe("AUDIENCE_OPPORTUNITIES_NOT_OPEN");
    // Nobody else's role stands in for it at launch.
    expect(await audienceRefusal(person({ opportunities: "none" }), view, ["u2"])).toBe("AUDIENCE_OPPORTUNITIES_NOT_OPEN");
    expect(await audienceRefusal(person({ opportunities: "none" }), { ...view, module: undefined })).toBeNull();
  });
  it("still needs the view to be open to them", async () => {
    db.canOpenSavedView.mockResolvedValue(false);
    expect(await audienceRefusal(person({ leads: "none" }), view)).toBe("AUDIENCE_VIEW_NOT_OPEN");
  });
  it("another tab of the same view is another audience", () => {
    expect(sameAudience(view, { ...view })).toBe(true);
    expect(sameAudience(view, { ...view, module: undefined })).toBe(false);
    expect(sameAudience({ ...view, module: "LEADS" }, { ...view, module: undefined })).toBe(true);
  });
});

describe("one message for each student", () => {
  const fine: LeadFacts = { phone: "+911234567890", doNotWhatsapp: false, optedOut: false, numberTaken: false, overLimit: false, emptyBlanks: 0 };
  it("leaves out another opportunity of the same lead, with its own reason", () => {
    expect(leftOutReason({ ...fine, sameStudent: true })).toBe("SAME_STUDENT");
    expect(leftOutReason({ ...fine, sameStudent: true, doNotWhatsapp: true })).toBe("DO_NOT_WHATSAPP");
    expect(leftOutReason({ ...fine, sameStudent: false })).toBeNull();
  });
  it("uses words that fit an opportunity", () => {
    expect(audienceCheck(3, 3, { SAME_STUDENT: 1, EMPTY_BLANK: 1 }, "OPPORTUNITIES").leftOut.map((item) => item.label)).toEqual(["Another opportunity of the same lead gets it", "A blank of the template is empty for this opportunity"]);
    expect([leftOutWords("SAME_NUMBER"), leftOutWords("SAME_NUMBER", "OPPORTUNITIES")]).toEqual(["Same number as another lead, who gets it", "Same number as another lead"]);
    const row = { entityType: "OPPORTUNITY", recipientStatus: "SUPPRESSED", reason: "EMPTY_BLANK", messageStatus: null, errorCode: null };
    expect(recipientStatus(row).note).toBe("A blank of the template is empty for this opportunity");
    expect(campaignResults([{ ...row, count: 2, replied: 0 }]).leftOutReasons).toEqual([{ reason: "A blank of the template is empty for this opportunity", count: 2 }]);
    expect(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_NO_PHONE", "OPPORTUNITIES").userMessage).toBe("Not sent: this opportunity has no valid phone number.");
    expect(new WhatsAppCampaignError("WHATSAPP_CAMPAIGN_TEST_LIMIT", "OPPORTUNITIES")).toMatchObject({ status: 429, userMessage: expect.stringContaining("test sends") });
    expect([recordWord("OPPORTUNITIES", true), recordWord("OPPORTUNITIES", false), recordWord("LEADS", true)]).toEqual(["opportunity", "opportunities", "lead"]);
    expect(leftOutNote("OPPORTUNITIES")).toMatch(/^An opportunity with an empty blank/);
    expect(testSendNote("OPPORTUNITIES")).not.toMatch(/\blead\b/);
  });
  it("counts the messages about a lead's opportunities in that lead's limits", async () => {
    db.query.mockResolvedValue([]);
    await leadMarketingCounts("t1", ["l1"], "SMS");
    const asked = db.query.mock.calls.map(([sql]) => String(sql));
    expect(asked[0]).toContain(`m."entityType" = 'OPPORTUNITY' and m."entityId" = o.id`);
    expect(asked[0]).toContain(`o."leadId" = any($2::text[])`);
  });
});

describe("a value for each opportunity", () => {
  it("reads two opportunities of one lead in two rounds, each with its own", async () => {
    const { readPerOpportunity } = await import("@/lib/server/campaign-opportunities");
    const rounds: string[][] = [];
    const item = (id: string, leadId: string) => ({ id, lead: { id: leadId } });
    const values = await readPerOpportunity([item("o1", "l1"), item("o2", "l1"), item("o3", "l2")], async (leads, opportunities) => {
      rounds.push(leads.map((lead) => lead.id));
      return new Map(leads.map((lead) => [lead.id, `value of ${opportunities.get(lead.id)}`]));
    });
    expect(rounds).toEqual([["l1", "l2"], ["l1"]]);
    expect(Object.fromEntries(values)).toEqual({ o1: "value of o1", o2: "value of o2", o3: "value of o3" });
  });
});

describe("whose message it is", () => {
  const reader = (fields: Record<string, Record<string, string>>) => ({ id: "u1", tenantId: "t1", role: { permissions: { modules: { leads: "none", opportunities: "read" }, fieldPermissions: fields } } }) as never;
  it("shows the student's name by the rule for names, whether or not the lead can be opened", async () => {
    const { shownLeadName, shownOpportunityTitle } = await import("@/lib/server/campaign-opportunities");
    expect(shownLeadName(reader({}), "Asha Quill")).toBe("Asha Quill");
    expect(shownLeadName(reader({}), null)).toBe("Lead without a name");
    expect(shownLeadName(reader({ leads: { name: "hidden" } }), "Asha Quill")).toBe("Name hidden");
    // A number typed into a name or a title follows the rule for numbers.
    expect(shownLeadName(reader({ leads: { phone: "hidden" } }), "Asha +911234567890")).not.toContain("1234567890");
    expect(shownOpportunityTitle(reader({ leads: { phone: "hidden" } }), { title: "Call +911234567890", typeId: null })).not.toContain("1234567890");
    expect([shownOpportunityTitle(reader({ opportunities: { title: "hidden" } }), { title: "MBA", typeId: null }), shownOpportunityTitle(reader({}), { title: "", typeId: null })]).toEqual(["Title hidden", "Opportunity without a title"]);
  });
});
