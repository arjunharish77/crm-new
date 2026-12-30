import { describe, expect, it } from "vitest";
import { blankText, DETAIL_WORDS, endOfLink, fillNews, firstNameOf, guessBlank, NEWS_KINDS, openBlanks, phoneNewsSchema, type NewsValues } from "@/lib/portals/news";
import { portalSettingsSchema } from "@/lib/portals/settings";

const values: NewsValues = { firstName: "Asha", name: "Asha Demo", portal: "Admissions", number: "1024", title: "MBA", detail: "Interview\n at 10", link: "https://apply.example.com/status/1?a=2", linkEnd: "status/1?a=2" };

describe("news by SMS and WhatsApp", () => {
  it("fills the blanks of a template and names the ones that stay empty", () => {
    const blanks = { "body.1": { from: "firstName" as const }, "body.2": { from: "detail" as const }, "body.3": { from: "text" as const, text: "  the   team " }, "body.4": { from: "number" as const } };
    expect(fillNews(["body.1", "body.2", "body.3"], { blanks }, values)).toEqual({ filled: { "body.1": "Asha", "body.2": "Interview at 10", "body.3": "the team" }, empty: [] });
    expect(fillNews(["body.1", "body.4", "body.5"], { blanks }, { ...values, number: "" }).empty).toEqual(["body.4", "body.5"]);
    expect(openBlanks(["body.1", "body.3", "body.9"], { blanks: { ...blanks, "body.3": { from: "text", text: " " } } })).toEqual(["body.3", "body.9"]);
    expect(blankText(undefined, values)).toBe("");
  });
  it("guesses what a blank is for from its name", () => {
    expect(["first_name", "lead.name", "Application Number", "programme", "status", "portal_link"].map((field) => guessBlank(field)?.from)).toEqual(["firstName", "name", "number", "title", "detail", "link"]);
    expect(guessBlank("body.1")).toBeUndefined();
  });
  it("gives a button the end of the link, with what follows the page", () => {
    expect(endOfLink("https://apply.example.com/sign-in#invite=abc")).toBe("sign-in#invite=abc");
    expect(endOfLink("https://apply.example.com/")).toBe("");
    expect(endOfLink("")).toBe("");
    expect(firstNameOf("  Asha   Demo ")).toBe("Asha");
    expect(firstNameOf(null)).toBe("");
  });
  it("starts with nothing chosen, and keeps only what it knows", () => {
    expect(portalSettingsSchema.parse({}).messages.phone).toEqual({});
    const choice = { STATUS: { sms: { templateId: "t", blanks: { name: { from: "name" } } }, whatsapp: null } };
    expect(phoneNewsSchema.parse(choice)).toEqual(choice);
    expect(phoneNewsSchema.safeParse({ OTHER: {} }).success).toBe(false);
    expect(phoneNewsSchema.safeParse({ STATUS: { sms: { templateId: "t", blanks: { name: { from: "secret" } } } } }).success).toBe(false);
  });
  it("says for every kind what its blank tells", () => {
    expect(Object.keys(DETAIL_WORDS)).toEqual(Object.keys(NEWS_KINDS));
  });
});
