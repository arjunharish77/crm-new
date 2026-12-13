import { describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ query: vi.fn(async (..._args: unknown[]): Promise<unknown[]> => []), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
import { escapeToken, phoneTokenHelp, renderTokens, withAliases, PHONE_TOKEN_ALIASES } from "@/lib/phone-token-names";
import { phoneTokenSet, recordPhoneTokens } from "@/lib/server/phone-tokens";

// Phase A, A9-9 (owner decision 3): one token scheme for every phone, everywhere.
describe("phone tokens", () => {
  const lead = phoneTokenSet("lead.phone", "+442079460958", { country: "IN", defaultFormat: "DASHED" });

  it("builds every variant", () => {
    expect(lead).toEqual({
      "lead.phone": "+44-2079460958", "lead.phone.e164": "+442079460958", "lead.phone.dashed": "+44-2079460958",
      "lead.phone.digits": "442079460958", "lead.phone.national": "2079460958", "lead.phone.countryCode": "+44",
      "lead.phone.countryCodeDigits": "44", "lead.phone.nationalDial": "02079460958",
    });
  });

  it("blank → empty; invalid legacy → stored text for the base, no variants", () => {
    expect(Object.values(phoneTokenSet("lead.phone", null, { country: "IN", defaultFormat: "E164" })).every(v => v === "")).toBe(true);
    const legacy = phoneTokenSet("lead.phone", "12345", { country: "IN", defaultFormat: "E164" });
    expect(legacy["lead.phone"]).toBe("12345");
    expect(legacy["lead.phone.e164"]).toBe("");
  });

  it("renders with the right escaping", () => {
    expect(renderTokens("https://dial.example/?to={{lead.phone.e164}}", lead, { escape: "url" })).toBe("https://dial.example/?to=%2B442079460958");
    expect(renderTokens('{"to":"{{ lead.phone.e164 }}","n":"{{x}}"}', { ...lead, x: 'a"b\\c' }, { escape: "json" })).toBe('{"to":"+442079460958","n":"a\\"b\\\\c"}');
    expect(escapeToken("a\r\nX-Evil: 1", "header")).toBe("aX-Evil: 1");
    expect(escapeToken("<b>&", "html")).toBe("&lt;b&gt;&amp;");
    expect(renderTokens("{{lead.phone.cc|none}} {{missing}}", lead)).toBe("none ");
  });

  it("collects unresolved tokens", () => {
    const unresolved = new Set<string>();
    renderTokens("{{lead.phone}} {{lead.fax}}", lead, { unresolved });
    expect([...unresolved]).toEqual(["lead.fax"]);
  });

  it("keeps today's aliases", () => {
    const push = withAliases(lead, PHONE_TOKEN_ALIASES.externalPush);
    expect([push["lead.phoneE164"], push["lead.phoneDigits"], push["lead.phoneNational"], push["lead.phoneCountryCode"], push["lead.phoneCountryCodeDigits"], push["lead.phoneNationalDial"]])
      .toEqual(["+442079460958", "442079460958", "2079460958", "+44", "44", "02079460958"]);
    const call = withAliases({ ...lead, ...phoneTokenSet("agent.phone", "+919876543210", { country: "IN", defaultFormat: "E164" }) }, PHONE_TOKEN_ALIASES.clickToCall);
    expect([call["@leadPhone"], call["@phoneNumber"], call["@agentPhone"], call["@AgentNumberWithoutCC"], call["@phone"], call["@phoneE164"]])
      .toEqual(["+44-2079460958", "+44-2079460958", "+919876543210", "9876543210", "+44-2079460958", "+442079460958"]);
  });

  it("adds owner and custom phone fields from the record", async () => {
    db.queryOne.mockImplementation(async (sql: string) => sql.includes('from "User"') ? { phone: "+919000000001" } : { country: "IN", displayFormat: "E164" });
    db.query.mockResolvedValueOnce([{ key: "parentPhone", object: "lead" }]);
    const tokens = await recordPhoneTokens("t-1", { lead: { phone: "+919876543210", ownerId: "u-2", customFields: { parentPhone: "+447911123456" } } });
    expect(tokens["lead.phone"]).toBe("+919876543210"); // workspace display format E164
    expect(tokens["owner.phone.national"]).toBe("9000000001");
    expect(tokens["lead.parentPhone.countryCodeDigits"]).toBe("44");
  });

  it("lists help rows per context (client-safe module)", () => {
    const rows = phoneTokenHelp("clickToCall");
    expect(rows.map(row => row.token)).toEqual(expect.arrayContaining(["{{lead.phone}}", "{{lead.phone.e164}}", "{{agent.phone.national}}", "@leadPhone"]));
    expect(phoneTokenHelp("messaging").map(row => row.token)).toContain("{{recipient.countryCodeDigits}}");
  });
});
