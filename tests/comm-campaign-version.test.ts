import { describe, expect, it } from "vitest";
import { campaignContentHash, campaignVersionContent, stableJson, type CampaignDraft } from "@/lib/communication-campaigns/version";

// Communications P3 WP-3A: what a campaign version freezes and its SHA-256 content hash (P3_PLAN §6.1):
// stable across key order, Date vs ISO string and a JSONB round trip; sensitive to every material field;
// blind to name and description.

const DRAFT: CampaignDraft = {
  channel: "EMAIL",
  category: "MARKETING",
  subject: "Spring intake",
  body: "Hello {{name}}",
  templateId: null,
  senderIdentityId: "sender-1",
  audienceType: "LEAD_LIST",
  audienceConfig: { leadListId: "list-1" },
  audiencePolicy: "SNAPSHOT",
  maxRecipients: 500,
  budgetCredits: 1000,
  scheduledAt: "2027-01-20T09:00:00.000Z",
  scheduleTimezone: "Asia/Kolkata",
  recurrence: null,
  missedRunPolicy: null,
  trackingMode: "ON",
  utmDefaults: { utm_source: "crm", utm_campaign: "spring" },
  tokens: {},
  quietHours: { enabled: true, start: "21:00", end: "09:00" },
  throttlePerMinute: 60,
};

const hashOf = (draft: CampaignDraft) => campaignContentHash(campaignVersionContent(draft));

describe("stableJson", () => {
  it("sorts object keys at every depth, keeps array order, treats undefined as null", () => {
    expect(stableJson({ b: 1, a: { d: [3, 1], c: undefined } })).toBe('{"a":{"c":null,"d":[3,1]},"b":1}');
    expect(stableJson({ a: { c: null, d: [3, 1] }, b: 1 })).toBe(stableJson({ b: 1, a: { d: [3, 1], c: undefined } }));
    expect(stableJson([1, 2])).not.toBe(stableJson([2, 1]));
    expect(stableJson(new Date("2027-01-01T00:00:00Z"))).toBe('"2027-01-01T00:00:00.000Z"');
  });
});

describe("campaign content hash", () => {
  it("is a 64-character lowercase SHA-256 hex and is pinned (a canonicaliser change must be deliberate)", () => {
    const hash = hashOf(DRAFT);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(hashOf({ ...DRAFT }));
    expect(hash).toMatchInlineSnapshot(`"3f9e64783c6b99a82583d87c0ca2596a9ed40444ec48bb1db74500de9f2f1896"`);
  });

  it("is stable across key order, Date vs ISO string, numeric strings from bigint columns and a JSONB round trip", () => {
    const reordered = Object.fromEntries(Object.entries(DRAFT).reverse()) as CampaignDraft;
    expect(hashOf(reordered)).toBe(hashOf(DRAFT));
    expect(hashOf({ ...DRAFT, scheduledAt: new Date("2027-01-20T09:00:00Z") })).toBe(hashOf(DRAFT));
    expect(hashOf({ ...DRAFT, budgetCredits: "1000" })).toBe(hashOf(DRAFT)); // pg returns bigint as a string
    expect(hashOf({ ...DRAFT, utmDefaults: { utm_campaign: "spring", utm_source: "crm" } })).toBe(hashOf(DRAFT));
    const content = campaignVersionContent(DRAFT);
    expect(campaignContentHash(JSON.parse(JSON.stringify(content)))).toBe(campaignContentHash(content));
  });

  it("changes with every material field", () => {
    const base = hashOf(DRAFT);
    const changes: Array<Partial<CampaignDraft>> = [
      { subject: "Spring intake!" }, { body: "Hi {{name}}" }, { templateId: "tpl-1" }, { senderIdentityId: "sender-2" },
      { audienceType: "SAVED_VIEW", audienceConfig: { savedViewId: "view-1" } }, { audienceConfig: { leadListId: "list-2" } },
      { audiencePolicy: "DYNAMIC" }, { maxRecipients: 501 }, { maxRecipients: null }, { budgetCredits: 999 },
      { scheduledAt: "2027-01-20T09:01:00.000Z" }, { scheduledAt: null }, { scheduleTimezone: "Europe/London" },
      { recurrence: { kind: "DAILY" } }, { missedRunPolicy: { graceMinutes: 30 } }, { trackingMode: "OFF" },
      { utmDefaults: { utm_source: "crm" } }, { tokens: { x: "1" } }, { quietHours: null }, { throttlePerMinute: 30 },
      { category: "BUSINESS_COMMUNICATION" },
    ];
    const seen = new Set([base]);
    for (const change of changes) {
      const hash = hashOf({ ...DRAFT, ...change });
      expect(hash, JSON.stringify(change)).not.toBe(base);
      seen.add(hash);
    }
    expect(seen.size).toBe(changes.length + 1);
  });

  it("ignores name and description (not material): they are not part of the content at all", () => {
    const content = campaignVersionContent({ ...DRAFT, ...({ name: "Renamed", description: "New text" } as object) });
    expect(JSON.stringify(content)).not.toMatch(/Renamed|New text/);
    expect(campaignContentHash(content)).toBe(hashOf(DRAFT));
  });

  it("freezes one variant A (A/B is WP-3I) and always says EMAIL", () => {
    const content = campaignVersionContent(DRAFT);
    expect(content.variants).toEqual([{ key: "A", weight: 100, subject: "Spring intake", templateId: null, senderIdentityId: "sender-1" }]);
    expect(content.channel).toBe("EMAIL");
    expect(content.schemaVersion).toBe(1);
  });
});
