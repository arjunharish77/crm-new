import { describe, expect, it } from "vitest";
import { askedByPerson, blockedReasonLabel, isBlockedChannel } from "@/lib/blocked-numbers";
import { PRIVACY_DO_NOT_CONTACT_REASON } from "@/lib/privacy-requests";

describe("blocked numbers", () => {
  it("says in plain words why a number is on the list", () => {
    expect(blockedReasonLabel(null)).toBe("Added by an admin");
    expect(blockedReasonLabel("MANUAL")).toBe("Added by an admin");
    expect(blockedReasonLabel("STOP")).toBe("They replied STOP");
    expect(blockedReasonLabel(PRIVACY_DO_NOT_CONTACT_REASON)).toBe("Kept after a privacy request");
    expect(blockedReasonLabel("Wrong number, asked by phone")).toBe("Wrong number, asked by phone");
  });
  it("knows which blocks the person asked for", () => {
    expect(["STOP", "stop reply", "OPT_OUT", PRIVACY_DO_NOT_CONTACT_REASON].every(askedByPerson)).toBe(true);
    expect([null, "MANUAL", "Wrong number", "Ended the contract"].some(askedByPerson)).toBe(false);
  });
  it("has a list for calls, SMS and WhatsApp only", () => {
    expect(["PHONE", "SMS", "WHATSAPP"].every(isBlockedChannel)).toBe(true);
    expect(isBlockedChannel("EMAIL")).toBe(false);
  });
});
