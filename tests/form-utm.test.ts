import { describe, expect, it } from "vitest";
import { campaignTags, campaignTagsOfAddress, campaignWords, cleanUtmParams, PASS_TAGS_CODE } from "@/lib/form-utm";

describe("cleanUtmParams", () => {
  it("keeps the five standard utm keys and cuts values to 200 characters", () => {
    const out = cleanUtmParams({ utm_source: "x".repeat(500), utm_medium: "m", utm_campaign: "c", utm_term: "t", utm_content: "k", name: "A" });
    expect(Object.keys(out)).toEqual(["utm_source", "utm_medium", "utm_campaign", "utm_term", "utm_content"]);
    expect(out.utm_source).toHaveLength(200);
  });
  it("caps extra utm_ keys at 10 in total and drops non-strings and long keys", () => {
    const payload: Record<string, unknown> = { utm_source: "s", utm_n: 5, ["utm_" + "k".repeat(80)]: "v" };
    for (let i = 0; i < 30; i++) payload[`utm_extra${i}`] = "v";
    const out = cleanUtmParams(payload);
    expect(Object.keys(out)).toHaveLength(10);
    expect(out.utm_source).toBe("s");
    expect(out).not.toHaveProperty("utm_n");
  });
});

describe("where a form's visitor came from", () => {
  const FORM = "https://crm.example/f/enquiry";

  it.each([
    ["?utm_source=google&utm_medium=cpc&utm_campaign=mba", { utm_source: "google", utm_medium: "cpc", utm_campaign: "mba" }],
    ["?gclid=abc123", { utm_source: "google", utm_medium: "cpc" }],
    ["?gbraid=abc123&utm_campaign=mba", { utm_source: "google", utm_medium: "cpc", utm_campaign: "mba" }],
    ["?fbclid=abc123", { utm_source: "facebook" }],
    ["?msclkid=abc123&utm_medium=paid", { utm_source: "bing", utm_medium: "paid" }],
    ["?utm_source=newsletter&fbclid=abc123", { utm_source: "newsletter" }],
    ["?gclid=", {}],
    ["?name=A&email=a@b.com", {}],
  ])("%s", (query, tags) => expect(campaignTagsOfAddress(FORM + query)).toEqual(tags));

  it("the click's own id is never kept", () => {
    expect(JSON.stringify(campaignTagsOfAddress(`${FORM}?gclid=abc123&utm_campaign=x`))).not.toContain("abc123");
  });

  it("the form's own link decides, then the page the form is on, then what came with the answers", () => {
    const page = "https://example.com/mba?utm_source=facebook&utm_campaign=june";
    expect(campaignTags([`${FORM}?utm_source=qr-code`, page], { utm_source: "sent" })).toEqual({ utm_source: "qr-code" });
    expect(campaignTags([FORM, page], { utm_source: "sent" })).toEqual({ utm_source: "facebook", utm_campaign: "june" });
    expect(campaignTags([FORM, "https://example.com/mba"], { utm_source: "sent" })).toEqual({ utm_source: "sent" });
    expect(campaignTags([undefined, 5, "", "not an address", "javascript:alert(1)"])).toEqual({});
  });

  it("leaves out an email address, and characters the database would refuse", () => {
    expect(cleanUtmParams({ utm_source: " goo\u0000gle ", utm_term: "a@b.com", utm_campaign: "x\ud800y", utm_content: "   ", "utm_a b": "v" })).toEqual({ utm_source: "goo gle", utm_campaign: "x y" });
    expect(cleanUtmParams({ utm_source: "😀".repeat(300) }).utm_source).toBe("😀".repeat(200));
    expect(campaignTagsOfAddress("https://example.com/?utm_source=a%00b&utm_term=a%40b.com")).toEqual({ utm_source: "a b" });
  });

  it("in words", () => {
    expect(campaignWords({ utm_campaign: "mba", utm_source: "google", utm_medium: "cpc", utm_term: "t" })).toBe("google · cpc · mba");
    expect(campaignWords(null)).toBe("");
  });

  it("the code a website pastes hands on the advert tags of its page and nothing else", () => {
    const query = (search: string) => new Function("window", `${PASS_TAGS_CODE}; return query;`)({ location: { search } });
    expect(query("?utm_source=a%26b&name=Asha&email=a%40b.com&gclid=x1")).toBe("?utm_source=a%26b&gclid=x1");
    expect(query("?name=Asha")).toBe("");
    expect(campaignTagsOfAddress(FORM + query("?utm_source=a%26b&gclid=x1"))).toEqual({ utm_source: "a&b" });
  });
});
