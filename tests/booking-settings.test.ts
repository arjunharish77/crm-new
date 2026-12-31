import { describe, expect, it } from "vitest";
import { BOOKING_START, bookingSettingsSchema, daysOffSchema, kindsOf, meetingUrlSchema, readBookingSettings, readDaysOff, slugFrom, slugSchema } from "../src/lib/booking/settings";

const saves = (change: object) => bookingSettingsSchema.safeParse({ ...BOOKING_START, ...change }).success;
describe("booking page settings", () => {
  it("start as the plan says", () => {
    expect(bookingSettingsSchema.parse(BOOKING_START)).toEqual(BOOKING_START);
    expect(readBookingSettings(null)).toEqual(BOOKING_START); expect(readBookingSettings({})).toEqual(BOOKING_START);
    expect(BOOKING_START).toMatchObject({ noticeMinutes: 120, daysAhead: 14, reminderMinutes: 60, prove: ["EMAIL"], opportunityTypeId: null });
    expect(BOOKING_START.kinds).toEqual({ PHONE: { on: true, minutes: 15 }, MEETING: { on: false, minutes: 30 } });
  });
  it("refuse what can't work", () => {
    const { PHONE, MEETING } = BOOKING_START.kinds;
    expect(saves({ kinds: { PHONE: { ...PHONE, on: false }, MEETING } })).toBe(false);
    expect(saves({ kinds: { PHONE: { on: true, minutes: 14 }, MEETING } })).toBe(false); expect(saves({ kinds: { PHONE: { on: true, minutes: 121 }, MEETING } })).toBe(false); expect(saves({ kinds: { PHONE: { on: true, minutes: 120 }, MEETING } })).toBe(true);
    expect(saves({ prove: [] })).toBe(false); expect(saves({ prove: ["POST"] })).toBe(false); expect(saves({ everyMinutes: 7 })).toBe(false); expect(saves({ daysAhead: Number.NaN })).toBe(false);
    expect(saves({ mostADay: null })).toBe(true); expect(saves({ mostADay: 0 })).toBe(false); expect(saves({ surprise: 1 })).toBe(false);
  });
  it("read part by part: one bad value never breaks a page", () => {
    const read = readBookingSettings({ title: "Talk to us", daysAhead: 900, kinds: { MEETING: { on: true, minutes: 45 } }, prove: ["WHATSAPP", "EMAIL", "EMAIL"], reminderMinutes: null });
    expect(read).toMatchObject({ title: "Talk to us", daysAhead: 14, prove: ["EMAIL", "WHATSAPP"], reminderMinutes: null });
    expect(kindsOf(read)).toEqual(["PHONE", "MEETING"]); expect(read.kinds.MEETING.minutes).toBe(45);
  });
  it("make an address out of a name", () => {
    expect(slugFrom("Admissions Team (North)")).toBe("admissions-team-north"); expect(slugFrom("Zoë Müller")).toBe("zoe-muller");
    for (const name of ["", "अ", "A", "manage", "API", "x".repeat(200), "-- -"]) expect(slugSchema.safeParse(slugFrom(name)).success, name).toBe(true);
    expect(slugSchema.parse("  My-Page ")).toBe("my-page");
    for (const wrong of ["manage", "ab", "-abc", "abc-", "a b c", "a/b", "x".repeat(61)]) expect(slugSchema.safeParse(wrong).success, wrong).toBe(false);
  });
  it("check links and days off", () => {
    expect(meetingUrlSchema.parse("")).toBeNull(); expect(meetingUrlSchema.parse(" https://meet.example/room ")).toBe("https://meet.example/room");
    for (const wrong of ["http://meet.example", "javascript:alert(1)", "https://a b", 'https://a"b']) expect(meetingUrlSchema.safeParse(wrong).success, wrong).toBe(false);
    expect(daysOffSchema.safeParse([{ from: "2027-01-05", until: "2027-01-04" }]).success).toBe(false); expect(daysOffSchema.safeParse([{ from: "2027-02-30", until: "2027-03-01" }]).success).toBe(false);
    expect(readDaysOff([{ from: "2027-01-05", until: "2027-01-05" }, { from: "x" }, 3])).toEqual([{ from: "2027-01-05", until: "2027-01-05", note: "" }]); expect(readDaysOff(null)).toEqual([]);
  });
});
