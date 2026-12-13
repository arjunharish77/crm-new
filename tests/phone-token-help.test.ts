import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";
import { readFileSync } from "node:fs";

// The repo has no DOM test environment, so this renders the open disclosure to static markup.
const html = (props: Record<string, unknown>) => renderToStaticMarkup(createElement(PhoneTokenHelp, props as never));

describe("PhoneTokenHelp", () => {
  it("is closed by default", () => {
    const out = html({ context: "clickToCall" });
    expect(out).toContain("Phone tokens");
    expect(out).toContain('aria-expanded="false"');
    expect(out).not.toContain("{{lead.phone.e164}}");
  });
  it("lists the context's tokens and older names with insert buttons", () => {
    const out = html({ context: "clickToCall", defaultOpen: true, onInsert: () => {} });
    expect(out).toContain("{{lead.phone.e164}}");
    expect(out).toContain("{{agent.phone.national}}");
    expect(out).toContain("@leadPhone");
    expect(out).toContain("Older names (still work)");
    expect(out).toContain('aria-label="Insert {{lead.phone.e164}}"');
    expect(out).toContain("escaped");
  });
  it("uses copy buttons without onInsert", () => {
    const out = html({ context: "externalPush", defaultOpen: true });
    expect(out).toContain('aria-label="Copy {{lead.phone.e164}}"');
    expect(out).not.toContain("Insert {{");
  });
  it("shows a copy button for field-name rows (webhook, marketplace)", () => {
    const out = html({ context: "webhook", defaultOpen: true });
    expect(out).toContain('aria-label="Copy phoneFormats.e164"');
    expect(html({ context: "marketplaceMapping", defaultOpen: true })).toContain('aria-label="Copy phone.e164"');
  });
  it("renders a stacked list, not a scrolling table", () => {
    const out = html({ context: "externalPush", defaultOpen: true });
    expect(out).not.toContain("<table");
    expect(out).toContain('<ul aria-label="Phone tokens"');
  });
  it("shows custom Phone fields", () => {
    const out = html({ context: "externalPush", defaultOpen: true, customPhoneFields: [{ object: "lead", key: "parentPhone", label: "Parent phone" }] });
    expect(out).toContain("{{lead.parentPhone.countryCodeDigits}}");
  });
  it("imports nothing server-side or libphonenumber-backed", () => {
    const src = readFileSync("src/components/common/phone-token-help.tsx", "utf8");
    expect(src).not.toMatch(/from "@\/lib\/(server\/|phone")/);
  });
});

describe("PhoneTokenHelp extra rows", () => {
  it("lists the click-to-call caller ID and new aliases", () => {
    const out = html({ context: "clickToCall", defaultOpen: true });
    expect(out).toContain("{{callerId.national}}");
    expect(out).toContain("@CallbackUrl");
    expect(out).toContain("@OpportunityAmount");
  });
  it("renders extra rows above the phone rows with the same insert behaviour", () => {
    const out = html({ context: "clickToCall", defaultOpen: true, onInsert: () => {}, extraRows: [{ token: "{{call.id}}", description: "CRM call log id", example: "7d9e4a20" }] });
    expect(out).toContain('aria-label="Insert {{call.id}}"');
    expect(out.indexOf("{{call.id}}")).toBeLessThan(out.indexOf("{{lead.phone.e164}}"));
  });
});
