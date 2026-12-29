import { describe, expect, it } from "vitest";
import { DEFAULT_WORKING_HOURS, workingHoursSchema, type WorkingHours } from "@/lib/internal-tickets/category";
import { addWorkingMinutes, workingMinutesBetween } from "@/lib/server/internal-tickets/working-time";

const KOLKATA = "Asia/Kolkata";
// Monday to Friday, 10:00 to 18:00: 480 working minutes a day.
const week: WorkingHours = { workingDays: [1, 2, 3, 4, 5], dayStart: "10:00", dayEnd: "18:00", holidays: [] };
/** A wall clock time in India. 4 Jan 2027 is a Monday. */
const india = (day: string, clock: string) => new Date(`${day}T${clock}:00+05:30`);
const add = (from: Date, minutes: number, hours: WorkingHours | null = week, zone = KOLKATA) => addWorkingMinutes(from, minutes, hours, zone).toISOString();
const iso = (day: string, clock: string) => india(day, clock).toISOString();

describe("a deadline in working time", () => {
  it("ends the same day when there is time, and goes on the next working day when there isn't", () => {
    expect(add(india("2027-01-04", "11:00"), 120)).toBe(iso("2027-01-04", "13:00"));
    expect(add(india("2027-01-04", "17:00"), 240)).toBe(iso("2027-01-05", "13:00"));
    expect(add(india("2027-01-04", "10:00"), 480)).toBe(iso("2027-01-04", "18:00"));
  });
  it("starts with the working day when it was raised before or after it", () => {
    expect(add(india("2027-01-04", "07:30"), 30)).toBe(iso("2027-01-04", "10:30"));
    expect(add(india("2027-01-04", "21:00"), 30)).toBe(iso("2027-01-05", "10:30"));
  });
  it("passes over the weekend and holidays", () => {
    expect(add(india("2027-01-08", "17:00"), 120)).toBe(iso("2027-01-11", "11:00"));
    expect(add(india("2027-01-08", "17:00"), 120, { ...week, holidays: ["2027-01-11", "2027-01-12"] })).toBe(iso("2027-01-13", "11:00"));
    expect(add(india("2027-01-09", "12:00"), 60)).toBe(iso("2027-01-11", "11:00"));
  });
  it("goes by the workspace's own time zone", () => {
    // 05:00 UTC on Monday: half past ten in India, midnight in New York.
    const from = new Date("2027-01-04T05:00:00.000Z");
    expect(add(from, 60)).toBe("2027-01-04T06:00:00.000Z");
    expect(add(from, 60, week, "America/New_York")).toBe("2027-01-04T16:00:00.000Z");
  });
  it("keeps to the wall clock when the clocks change", () => {
    // Clocks go forward in New York on Sunday 14 March 2027.
    expect(add(new Date("2027-03-12T22:30:00.000Z"), 60, week, "America/New_York")).toBe("2027-03-15T14:30:00.000Z");
  });
  it("takes no time for zero minutes, and never goes back", () => {
    expect(add(india("2027-01-04", "11:00"), 0)).toBe(iso("2027-01-04", "11:00"));
    expect(add(india("2027-01-04", "20:00"), 0)).toBe(iso("2027-01-05", "10:00"));
    expect(add(india("2027-01-04", "11:00"), -90)).toBe(iso("2027-01-04", "11:00"));
  });
  it("counts day and night without working hours, or when no day is a working day", () => {
    expect(add(india("2027-01-08", "17:00"), 24 * 60, null)).toBe(iso("2027-01-09", "17:00"));
    expect(add(india("2027-01-08", "17:00"), 60, { ...week, workingDays: [] })).toBe(iso("2027-01-08", "18:00"));
  });
});

describe("working minutes between two moments", () => {
  const between = (from: Date, to: Date, hours: WorkingHours | null = week) => workingMinutesBetween(from, to, hours, KOLKATA);
  it("leaves out nights, weekends and holidays", () => {
    expect(between(india("2027-01-04", "17:00"), india("2027-01-05", "11:00"))).toBe(120);
    expect(between(india("2027-01-08", "17:00"), india("2027-01-11", "11:00"))).toBe(120);
    expect(between(india("2027-01-08", "17:00"), india("2027-01-12", "11:00"), { ...week, holidays: ["2027-01-11"] })).toBe(120);
    expect(between(india("2027-01-09", "09:00"), india("2027-01-10", "20:00"))).toBe(0);
  });
  it("is zero for the same moment and negative once the time has passed", () => {
    const now = india("2027-01-04", "12:00");
    expect(between(now, now)).toBe(0);
    expect(between(now, india("2027-01-04", "11:30"))).toBe(-30);
    expect(between(india("2027-01-11", "11:00"), india("2027-01-08", "17:00"))).toBe(-120);
  });
  it("is the other way round of adding them", () => {
    for (const minutes of [5, 60, 479, 480, 481, 2_000, 9_999]) {
      const from = india("2027-01-06", "15:20");
      expect(between(from, addWorkingMinutes(from, minutes, week, KOLKATA))).toBe(minutes);
    }
  });
  it("counts every minute without working hours", () => expect(between(india("2027-01-09", "00:00"), india("2027-01-10", "00:00"), null)).toBe(1440));
});

describe("the working hours an admin saves", () => {
  it("accepts the starting ones, and sorts days and holidays without doubles", () => {
    expect(workingHoursSchema.parse(DEFAULT_WORKING_HOURS)).toEqual(DEFAULT_WORKING_HOURS);
    expect(workingHoursSchema.parse({ ...week, workingDays: [5, 1, 5], holidays: ["2027-03-02", "2027-01-26", "2027-03-02"] })).toMatchObject({ workingDays: [1, 5], holidays: ["2027-01-26", "2027-03-02"] });
  });
  it.each([[{ workingDays: [] }], [{ dayEnd: "10:00" }], [{ dayStart: "19:00" }], [{ dayStart: "25:00" }], [{ workingDays: [7] }], [{ holidays: ["26/01/2027"] }]])("refuses %j", (change) => {
    expect(workingHoursSchema.safeParse({ ...week, ...change }).success).toBe(false);
  });
});
