import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { googleEmail, googlePhone, googleVerdict, metaEmail, metaPhone, pauseAfter, readResultSettings, resultKey, resultSettings, tooOld, type PlanResult } from "@/lib/capture/results";
import { googleMessage, googlePerson, readRefusal } from "@/lib/server/capture/results-google";
import { metaPerson, metaResult, scramble, type Ready } from "@/lib/server/capture/results-meta";
import { leftOut, whoFor, type LeadFacts } from "@/lib/server/capture/results-send";

const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const at = new Date("2026-12-31T10:00:00.000Z");
const ready = (over: Partial<Ready> = {}): Ready => ({ id: "r1", eventName: "Applied", happenedAt: at, value: null, actionId: "42", who: { kind: "NUMBER", number: "12345678901234567" }, ...over });

describe("how an email and a phone are written before they are scrambled", () => {
  it("Meta, with the examples of its documentation", () => {
    expect(scramble(metaEmail("John_Smith@gmail.com")!)).toBe("62a14e44f765419d10fea99367361a727c12365e2520f32218d505ed9aa0f62f");
    expect(scramble(metaPhone("+1 (650) 555-1212")!)).toBe("e323ec626319ca94ee8bff2e4c87cf613be6ea19919ed1364124e16807ab3176");
    expect(metaEmail("  Cloudy.San+Shopping@Gmail.com ")).toBe("cloudy.san+shopping@gmail.com");
  });
  it("Google, with the examples of its documentation", () => {
    expect(googleEmail("cloudy.sanfrancisco+shopping@gmail.com")).toBe("cloudysanfrancisco@gmail.com");
    expect(googleEmail("user.name+NYC@Example.com")).toBe("user.name+nyc@example.com");
    expect(googleEmail(" Some.One @ googlemail.com ")).toBe("someone@googlemail.com");
    expect(googlePhone("+1 (800) 555-0100")).toBe("+18005550100");
  });
  it("leaves out what can't be one", () => {
    for (const value of ["", "no", "a@b", null, 5, "+@gmail.com"]) expect(googleEmail(value)).toBeNull();
    // Without its country nobody knows whose number it is.
    for (const value of ["9811110001", "+0123456789", "+12", "+1234567890123456", "", null]) expect([metaPhone(value), googlePhone(value)]).toEqual([null, null]);
  });
});

describe("what is sent", () => {
  it("Meta: the lead number digit by digit, nothing about the person", () => {
    const text = JSON.stringify(metaResult(ready(), "INR"));
    expect(text).toContain('"lead_id":12345678901234567');
    expect(JSON.parse(text)).toMatchObject({ event_name: "Applied", event_time: 1798711200, event_id: "r1", action_source: "system_generated", custom_data: { lead_event_source: "CRM", event_source: "crm" } });
    expect(Object.keys(JSON.parse(text).user_data)).toEqual(["lead_id"]);
    expect(metaResult(ready({ value: 500 }), "INR").custom_data).toMatchObject({ value: 500, currency: "INR" });
  });
  it("Meta: a click, or scrambled email and phone", () => {
    expect(metaPerson({ kind: "CLICK", clickId: "AbCdEf", clickedAt: at })).toEqual({ fbc: `fb.1.${at.getTime()}.AbCdEf` });
    expect(metaPerson({ kind: "PERSON", email: "A@b.example", phone: "+919811110001" })).toEqual({ em: [hash("a@b.example")], ph: [hash("919811110001")] });
    expect(metaPerson({ kind: "PERSON", email: null, phone: "9811110001" })).toBeNull();
    expect(metaPerson({ kind: "NUMBER", number: "l:12" })).toBeNull();
  });
  it("Google: one message for the Data Manager", () => {
    const options = { accountId: "9998887776", currency: "INR", agreed: false };
    expect(googleMessage("1234567890", "42", [ready({ who: { kind: "CLICK", clickId: "click-1", clickedAt: at }, value: 1200 })], options)).toEqual({
      destinations: [{ operatingAccount: { accountType: "GOOGLE_ADS", accountId: "9998887776" }, loginAccount: { accountType: "GOOGLE_ADS", accountId: "1234567890" }, productDestinationId: "42" }],
      events: [{ eventTimestamp: "2026-12-31T10:00:00.000Z", eventSource: "OTHER", transactionId: "r1", adIdentifiers: { gclid: "click-1" }, conversionValue: 1200, currency: "INR" }],
      encoding: "HEX", validateOnly: false,
    });
    expect(googleMessage("1", "42", [], { ...options, agreed: true }, true)).toMatchObject({ consent: { adUserData: "CONSENT_GRANTED" }, validateOnly: true });
    expect(googlePerson({ kind: "PERSON", email: "A.b+c@gmail.com", phone: "+919811110001" })).toEqual({ userData: { userIdentifiers: [{ emailAddress: hash("ab@gmail.com") }, { phoneNumber: hash("+919811110001") }] } });
  });
});

const lead = (over: Partial<LeadFacts> = {}): LeadFacts => ({ id: "l", email: "a@b.example", phone: "+919811110001", deletedAt: null, mergedIntoId: null, isDemoData: false, anonymous: false, phoneUnsure: false, flagged: false, suppressed: false, withdrew: false, erased: false, test: false, leadNumber: null, clickId: null, clickedAt: null, facebookClick: null, facebookClickAt: null, ...over });
describe("who may be told about", () => {
  it("leaves out everybody who said no, is gone or isn't real", () => {
    expect(leftOut(lead())).toBeNull();
    expect(leftOut(undefined)).toMatch(/deleted/);
    for (const [over, words] of [[{ deletedAt: at }, /was deleted/], [{ mergedIntoId: "x" }, /merged/], [{ isDemoData: true }, /test/], [{ test: true }, /test/], [{ flagged: true }, /do not contact/], [{ suppressed: true }, /do not contact/], [{ withdrew: true }, /withdrew/], [{ erased: true }, /data was deleted/], [{ anonymous: true }, /data was deleted/]] as const) expect(leftOut(lead(over))).toMatch(words);
  });
  it("tells as little as possible about them", () => {
    expect(whoFor("META", true, lead({ leadNumber: "12345678901234567" }))).toEqual({ kind: "NUMBER", number: "12345678901234567" });
    expect(whoFor("GOOGLE_ADS", true, lead({ clickId: "StandInClick", clickedAt: at }))).toEqual({ kind: "CLICK", clickId: "StandInClick", clickedAt: at });
    expect(whoFor("META", true, lead())).toMatchObject({ kind: "PERSON" });
    expect(whoFor("META", false, lead({ leadNumber: "12345678901234567" }))).toMatchObject({ kind: "PERSON" });
    expect(whoFor("META", false, lead({ email: null, phoneUnsure: true }))).toBeNull();
  });
  it("knows what is too old", () => {
    const ago = (days: number) => new Date(at.getTime() - days * 86_400_000);
    expect(tooOld("META", { happenedAt: ago(6) }, at.getTime())).toBeNull();
    expect(tooOld("META", { happenedAt: ago(7) }, at.getTime())).toMatch(/7 days/);
    expect(tooOld("GOOGLE_ADS", { happenedAt: ago(1), clickedAt: ago(92) }, at.getTime())).toMatch(/90 days/);
    expect(tooOld("GOOGLE_ADS", { happenedAt: ago(10), clickedAt: ago(60) }, at.getTime())).toBeNull();
  });
});

describe("refusals", () => {
  it("reads which results of a message Google means", () => {
    const text = JSON.stringify({ error: { details: [{ fieldViolations: [{ field: "events.events[2].ad_identifiers", reason: "INVALID_AD_IDENTIFIER_FOR_ACCOUNT", description: "somebody@home.example" }, { field: "events.events[4].user_data", reason: "SOMETHING_NEW" }] }] } });
    const { all, one } = readRefusal(400, text);
    expect(all).toBeNull();
    expect([...one.entries()].map(([index, verdict]) => [index, verdict.kind])).toEqual([[2, "refused"], [4, "refused"]]);
    expect(JSON.stringify([...one.values()])).not.toContain("home.example");
  });
  it("tells the settings' faults from a person's", () => {
    expect(readRefusal(403, JSON.stringify({ error: { details: [{ reason: "ACCESS_TOKEN_SCOPE_INSUFFICIENT" }] } })).all).toMatchObject({ kind: "plan", words: expect.stringContaining("refresh token") });
    expect(readRefusal(403, "").all?.kind).toBe("plan");
    expect(readRefusal(429, "").all?.kind).toBe("later");
    expect(readRefusal(503, "<html>").all?.kind).toBe("later");
    expect(readRefusal(400, "{}").all).toBeNull();
    expect(googleVerdict("PROCESSING_ERROR_REASON_DUPLICATE_TRANSACTION_ID")?.kind).toBe("sent");
    expect(googleVerdict("NOBODY_KNOWS")).toBeNull();
  });
  it("waits longer each time", () => expect([1, 2, 3, 4, 5, 6, 7, 8].map(pauseAfter)).toEqual([60, 240, 960, 3840, 15360, 43200, 43200, 43200]));
});

describe("the settings", () => {
  const item = (over: Partial<PlanResult> = {}): PlanResult => ({ when: { kind: "STATUS", status: "QUALIFIED" }, name: "Good", action: null, value: { kind: "NONE" }, ...over });
  it("each status or stage once, ten at most, no amount for a status", () => {
    expect(resultSettings.safeParse({ results: [item(), item()] }).success).toBe(false);
    expect(resultSettings.safeParse({ results: Array.from({ length: 11 }, (_, index) => item({ when: { kind: "STATUS", status: `S${index}` } })) }).success).toBe(false);
    expect(resultSettings.safeParse({ results: [item({ value: { kind: "AMOUNT" } })] }).success).toBe(false);
    expect(resultSettings.safeParse({ results: [item({ value: { kind: "FIXED", amount: 0 } })] }).success).toBe(false);
  });
  it("never lets out what the worker keeps with them", () => expect(readResultSettings({ results: [], checks: [{ id: "x" }], seenTo: "2026" })).toEqual({ account: null, dataset: null, results: [] }));
  it("keys fit their column", () => {
    expect(resultKey({ kind: "STATUS", status: "A".repeat(60) })).toHaveLength(62);
    expect([resultKey({ kind: "STAGE", typeId: "t", stageId: "s" }), resultKey({ kind: "WON", typeId: null }), resultKey({ kind: "WON", typeId: "t" })]).toEqual(["g:s", "w:any", "w:t"]);
  });
});
