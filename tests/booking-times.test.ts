import { describe, expect, it } from "vitest";
import { BOOKING_START } from "../src/lib/booking/settings";
import { byDay, changeRules, clockText, dayIn, freeStarts, freeTimes, momentOf, pickHost, teamHours, whenText, type Busy, type Host } from "../src/lib/booking/times";

const INDIA = "Asia/Kolkata", LONDON = "Europe/London";
const at = (text: string) => Date.parse(text);
const rules = { gapMinutes: 0, noticeMinutes: 0, daysAhead: 1, everyMinutes: 60, mostADay: null };
const host = (userId = "a", more: Partial<Host> = {}): Host => ({ userId, hours: null, daysOff: [], ...more });
/** Monday 4 January 2027, midnight in India. */
const now = at("2027-01-04T00:00:00+05:30");
type Given = Partial<Parameters<typeof freeTimes>[0]>;
const free = ({ rules: own, ...more }: Omit<Given, "rules"> & { rules?: Partial<typeof BOOKING_START> } = {}) => freeTimes({ hosts: [host()], busy: [], now, zone: INDIA, minutes: 30, ...more, rules: { ...rules, ...own } });
const clocks = (slots: ReturnType<typeof free>, day = "2027-01-04", zone = INDIA) => slots.filter((slot) => dayIn(slot.startsAt, zone) === day).map((slot) => clockText(slot.startsAt, zone));
const busy = (from: string, to: string, more: Partial<Busy> = {}): Busy => ({ userId: "a", startsAt: at(from), endsAt: at(to), isBooking: true, ...more });

describe("free times", () => {
  it("are 9:00 to 18:00 when nobody set hours, and the last one ends in time", () => {
    const day = clocks(free());
    expect(day[0]).toBe("9:00 am"); expect(day.at(-1)).toBe("5:00 pm"); expect(day).toHaveLength(9);
    expect(clocks(free({ minutes: 60 })).at(-1)).toBe("5:00 pm"); expect(clocks(free({ minutes: 61 })).at(-1)).toBe("4:00 pm");
  });
  it("are none on Sunday, unless the team works then", () => {
    const sunday = at("2027-01-03T00:00:00+05:30");
    expect(clocks(free({ now: sunday }), "2027-01-03")).toEqual([]);
    expect(clocks(free({ now: sunday, team: { days: ["SUN"], start: "10:00", end: "12:00" } }), "2027-01-03")).toEqual(["10:00 am", "11:00 am"]);
    expect(clocks(free({ now: sunday, team: { days: ["SUN"], start: "10:00", end: "12:00" } }), "2027-01-04")).toEqual([]);
  });
  it("take the person's hours and the team's together", () => {
    const hours = { enabled: true, start: "11:00", end: "20:00" };
    expect(clocks(free({ hosts: [host("a", { hours })], team: { start: "08:00", end: "13:00" } }))).toEqual(["11:00 am", "12:00 pm"]);
    expect(clocks(free({ hosts: [host("a", { hours: { ...hours, enabled: false } })] }))[0]).toBe("9:00 am");
    expect(teamHours({})).toBeNull(); expect(teamHours(null)).toBeNull();
  });
  it("go on after midnight for somebody who works at night", () => {
    const hosts = [host("a", { hours: { enabled: true, start: "22:00", end: "02:00" } })];
    expect(clocks(free({ hosts }), "2027-01-05")).toEqual(["12:00 am", "1:00 am", "10:00 pm", "11:00 pm"]);
    // The night before began on a Sunday, which isn't worked.
    expect(clocks(free({ hosts }))).toEqual(["10:00 pm", "11:00 pm"]);
  });
  it("leave out bookings and portal interviews, with the break around them", () => {
    const taken = [busy("2027-01-04T11:00:00+05:30", "2027-01-04T11:30:00+05:30"), busy("2027-01-04T14:30:00+05:30", "2027-01-04T15:00:00+05:30", { isBooking: false })];
    const day = clocks(free({ busy: taken }));
    expect(day).not.toContain("11:00 am"); expect(day).toEqual(expect.arrayContaining(["10:00 am", "12:00 pm", "2:00 pm", "3:00 pm"]));
    const withBreak = clocks(free({ busy: taken, rules: { gapMinutes: 15 } }));
    expect(withBreak).not.toContain("2:00 pm"); expect(withBreak).not.toContain("3:00 pm"); expect(withBreak).toContain("10:00 am");
    // Somebody else's booking takes nothing.
    expect(clocks(free({ busy: taken.map((entry) => ({ ...entry, userId: "b" })) }))).toHaveLength(9);
  });
  it("leave out days off, with the first and the last of them", () => {
    const hosts = [host("a", { daysOff: [{ from: "2027-01-04", until: "2027-01-05", note: "" }] })], slots = free({ hosts, rules: { daysAhead: 3 } });
    expect(clocks(slots)).toEqual([]); expect(clocks(slots, "2027-01-05")).toEqual([]); expect(clocks(slots, "2027-01-06")).toHaveLength(9);
  });
  it("begin after the notice and end with the days ahead", () => {
    const noon = at("2027-01-04T12:10:00+05:30");
    expect(clocks(free({ now: noon, rules: { noticeMinutes: 120 } }))).toEqual(["3:00 pm", "4:00 pm", "5:00 pm"]);
    const slots = free({ now: noon, rules: { daysAhead: 2 } });
    expect(dayIn(slots.at(-1)!.startsAt, INDIA)).toBe("2027-01-06");
  });
  it("stop at the most for a day; interviews don't count", () => {
    const one = busy("2027-01-04T09:00:00+05:30", "2027-01-04T09:30:00+05:30");
    expect(clocks(free({ busy: [one], rules: { mostADay: 1 } }))).toEqual([]);
    expect(clocks(free({ busy: [one], rules: { mostADay: 1 } }), "2027-01-05")).toHaveLength(9);
    expect(clocks(free({ busy: [{ ...one, isBooking: false }], rules: { mostADay: 1 } }))).toHaveLength(8);
  });
  it("say who is free, and the one with the fewest bookings coming gets it", () => {
    const later = busy("2027-01-06T09:00:00+05:30", "2027-01-06T09:30:00+05:30"), slots = free({ hosts: [host("a"), host("b")], busy: [busy("2027-01-04T10:00:00+05:30", "2027-01-04T10:30:00+05:30"), later] });
    expect(slots.find((slot) => slot.startsAt === at("2027-01-04T10:00:00+05:30"))?.userIds).toEqual(["b"]);
    expect(slots.find((slot) => slot.startsAt === at("2027-01-04T11:00:00+05:30"))?.userIds).toEqual(["a", "b"]);
    expect(pickHost(["a", "b"], [later], now)).toBe("b"); expect(pickHost(["b", "a"], [], now)).toBe("a"); expect(pickHost(["a"], [], now)).toBe("a"); expect(pickHost([], [], now)).toBeNull();
    // What is over no longer counts.
    expect(pickHost(["a", "b"], [later], at("2027-02-01T00:00:00Z"))).toBe("a");
  });
});

describe("clocks that change", () => {
  it("keep the hours of the day when summer time begins and ends", () => {
    for (const [day, first] of [["2027-03-29", "2027-03-29T08:00:00Z"], ["2027-10-30", "2027-10-30T08:00:00Z"], ["2027-11-01", "2027-11-01T09:00:00Z"]]) {
      const slots = free({ zone: LONDON, now: at(`${day}T00:00:00Z`) - 3_600_000 });
      expect(slots.find((slot) => dayIn(slot.startsAt, LONDON) === day)?.startsAt, day).toBe(at(first));
      expect(clocks(slots, day, LONDON), day).toHaveLength(9);
    }
  });
  it("never give one time twice on the day of the change", () => {
    const hosts = [host("a", { hours: { enabled: true, start: "00:00", end: "06:00" } })], team = { days: ["SUN", "SAT"], start: "00:00", end: "06:00" };
    for (const day of ["2027-03-28", "2027-10-31"]) {
      const slots = free({ hosts, team, zone: LONDON, now: at(`${day}T00:00:00Z`) - 7_200_000, rules: { everyMinutes: 30 } }), starts = slots.map((slot) => slot.startsAt);
      expect(new Set(starts).size, day).toBe(starts.length); expect([...starts].sort((a, b) => a - b)).toEqual(starts);
    }
    expect(momentOf("2027-01-04", 540, INDIA)).toBe(at("2027-01-04T03:30:00Z"));
  });
  it("group the days as the visitor's own zone counts them", () => {
    const late = at("2027-01-04T17:00:00+05:30"), early = at("2027-01-04T09:00:00+05:30");
    expect(byDay([early, late], INDIA).map((day) => [day.day, day.times.length])).toEqual([["2027-01-04", 2]]);
    expect(byDay([early, late], "America/Los_Angeles").map((day) => day.day)).toEqual(["2027-01-03", "2027-01-04"]);
    expect(whenText(early, INDIA)).toBe("Monday 4 January 2027 at 9:00 am (India Standard Time)");
  });
});

describe("moving and cancelling", () => {
  const changes = { move: true, cancel: true, untilMinutes: 120, most: 2 }, startsAt = at("2027-01-04T12:00:00Z"), booking = { startsAt, changes: 0, status: "BOOKED" };
  it("works until the time that is set", () => {
    expect(changeRules(booking, changes, startsAt - 7_200_000)).toMatchObject({ canMove: true, canCancel: true, why: null });
    expect(changeRules(booking, changes, startsAt - 7_199_999)).toMatchObject({ canMove: false, canCancel: false, why: "It can be changed until 2 hours before it begins." });
    expect(changeRules(booking, { ...changes, untilMinutes: 0 }, startsAt + 1)).toMatchObject({ canMove: false, canCancel: false });
  });
  it("counts the moves; cancelling stays possible", () => {
    expect(changeRules({ ...booking, changes: 1 }, changes, now).canMove).toBe(true);
    expect(changeRules({ ...booking, changes: 2 }, changes, now)).toMatchObject({ canMove: false, canCancel: true });
  });
  it("is off when the page says so, or when it has ended", () => {
    expect(changeRules(booking, { ...changes, move: false, cancel: false }, now)).toMatchObject({ canMove: false, canCancel: false, why: "It can't be changed here." });
    for (const status of ["CANCELLED", "DONE", "MISSED"]) expect(changeRules({ ...booking, status }, changes, now)).toMatchObject({ canMove: false, canCancel: false });
  });
});

describe("the clock on a day it changes", () => {
  const YORK = "America/New_York", iso = (day: string, minute: number, zone: string) => new Date(momentOf(day, minute, zone)).toISOString();
  it("moves a time it jumps over on, and takes the first of one it shows twice", () => {
    expect(iso("2027-03-14", 150, YORK)).toBe("2027-03-14T07:30:00.000Z"); expect(clockText(momentOf("2027-03-14", 150, YORK), YORK)).toBe("3:30 am");
    expect(iso("2027-03-14", 119, YORK)).toBe("2027-03-14T06:59:00.000Z"); expect(iso("2027-03-14", 180, YORK)).toBe("2027-03-14T07:00:00.000Z"); expect(iso("2027-11-07", 90, YORK)).toBe("2027-11-07T05:30:00.000Z");
    expect(iso("2027-03-28", 90, LONDON)).toBe("2027-03-28T01:30:00.000Z"); expect(iso("2027-07-01", 0, INDIA)).toBe("2027-06-30T18:30:00.000Z");
  });
  it("offers every time once, in order", () => {
    const night = [host("a", { hours: { enabled: true, start: "00:00", end: "06:00" } })], team = { days: ["SUN"], start: "00:00", end: "06:00" };
    const slots = free({ hosts: night, team, zone: YORK, now: at("2027-03-13T12:00:00Z"), rules: { everyMinutes: 30, daysAhead: 2 } });
    expect(clocks(slots, "2027-03-14", YORK)).toEqual(["12:00 am", "12:30 am", "1:00 am", "1:30 am", "3:00 am", "3:30 am", "4:00 am", "4:30 am", "5:00 am", "5:30 am"]);
  });
});
describe("the quick way", () => {
  /** The same worked out the long way, time by time and person by person. */
  const slow = ({ hosts, busy: taken, now: from, zone, minutes, rules: own, team }: Parameters<typeof freeTimes>[0]) => {
    const found: Array<{ startsAt: number; userIds: string[] }> = [], length = minutes * 60_000, gap = own.gapMinutes * 60_000, seen = new Set<number>(), today = dayIn(from, zone), days = [...Array(own.daysAhead + 1).keys()].map((n) => new Date(Date.parse(today) + n * 86_400_000).toISOString().slice(0, 10));
    const clock = new Intl.DateTimeFormat("en-GB", { timeZone: zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }), minute = (moment: number) => { const [hours, rest] = clock.format(moment).split(":").map(Number); return hours * 60 + rest; };
    const works = (day: string) => (teamHours(team)?.days ?? [1, 2, 3, 4, 5, 6]).includes(new Date(day).getUTCDay());
    const span = (text: string) => Number(text.slice(0, 2)) * 60 + Number(text.slice(3));
    for (const day of days) for (let at = 0; at < 1440; at += own.everyMinutes) {
      const startsAt = momentOf(day, at, zone), end = startsAt + length;
      if (startsAt < from + own.noticeMinutes * 60_000 || seen.has(startsAt)) continue;
      seen.add(startsAt);
      const userIds = hosts.filter((entry) => {
        const hours = entry.hours as { start: string; end: string }, inside = (start: number, stop: number) => { for (const step of [startsAt, end - 60_000]) { const now = minute(step), on = dayIn(step, zone); if (!(works(on) && now >= start && now < stop)) return false; } return true; };
        if (!inside(span(hours.start), span(hours.end))) return false;
        if (team && !inside(span((team as { start: string }).start), span((team as { end: string }).end))) return false;
        if (entry.daysOff.some((off) => [startsAt, end - 1].some((moment) => dayIn(moment, zone) >= off.from && dayIn(moment, zone) <= off.until))) return false;
        if (taken.some((block) => block.userId === entry.userId && block.startsAt - gap < end && block.endsAt + gap > startsAt)) return false;
        return own.mostADay === null || taken.filter((block) => block.userId === entry.userId && block.isBooking && dayIn(block.startsAt, zone) === dayIn(startsAt, zone)).length < own.mostADay;
      }).map((entry) => entry.userId);
      if (userIds.length) found.push({ startsAt, userIds });
    }
    return found;
  };
  // Always the same numbers, so that a failure can be looked at.
  let seed = 7; const upTo = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); }, pick = <T,>(list: T[]) => list[upTo(list.length)];
  it("finds what the long way finds, whoever asks and for one time as well", () => {
    for (let turn = 0; turn < 30; turn += 1) {
      const zone = pick([INDIA, LONDON, "America/New_York"]), from = at(pick(["2027-01-04T03:20:00Z", "2027-03-12T10:00:00Z", "2027-03-27T00:05:00Z", "2027-11-05T22:45:00Z"])), today = dayIn(from, zone), day = (n: number) => new Date(Date.parse(today) + n * 86_400_000).toISOString().slice(0, 10);
      const hosts = ["a", "b", "c"].map((userId) => host(userId, { hours: { enabled: true, start: pick(["00:00", "08:30", "11:00"]), end: pick(["13:00", "18:00", "23:00"]) }, daysOff: upTo(3) ? [] : [{ from: day(upTo(3)), until: day(2 + upTo(2)), note: "" }] }));
      const taken = [...Array(upTo(25))].map((): Busy => { const startsAt = from + upTo(5 * 24 * 12) * 300_000; return { userId: pick(["a", "b", "c"]), startsAt, endsAt: startsAt + (1 + upTo(12)) * 600_000, isBooking: upTo(4) > 0 }; });
      const input = { hosts, busy: taken, now: from, zone, minutes: pick([10, 15, 45, 60]), team: pick([undefined, { days: ["MON", "SUN", "SAT"], start: "09:00", end: "17:30" }]), rules: { gapMinutes: pick([0, 10, 30]), noticeMinutes: pick([0, 90, 1500]), daysAhead: 1 + upTo(4), everyMinutes: pick([10, 30, 60]), mostADay: pick([null, 1, 3]) } };
      const slots = freeTimes(input), label = `turn ${turn}`;
      expect(slots, label).toEqual(slow(input)); expect(freeStarts(input), label).toEqual(slots.map((slot) => slot.startsAt));
      for (const slot of [...slots.slice(0, 2), ...slots.slice(-2)]) expect(freeTimes({ ...input, only: slot.startsAt }), label).toEqual([slot]);
      const free = new Set(slots.map((slot) => slot.startsAt)); for (const other of [from - 86_400_000, taken[0]?.startsAt ?? 0, from + 40 * 86_400_000]) if (!free.has(other)) expect(freeTimes({ ...input, only: other }), label).toEqual([]);
    }
  });
  it("finds one time that goes on after midnight", () => {
    const hosts = [host("a", { hours: { enabled: true, start: "22:00", end: "06:00" } })], late = at("2027-01-04T23:45:00+05:30"), given = { hosts, busy: [], now, zone: INDIA, minutes: 30, rules: { ...rules, everyMinutes: 15, daysAhead: 3 } };
    expect(freeStarts(given)).toContain(late); expect(freeTimes({ ...given, only: late })).toEqual([{ startsAt: late, userIds: ["a"] }]);
  });
  it("is quick for a hundred people, ninety days and every ten minutes", () => {
    const hosts = [...Array(100)].map((_, n) => host(`u${n}`)), taken = hosts.flatMap(({ userId }, n) => [...Array(60)].map((_, k): Busy => { const startsAt = now + (k * 1.5 * 24 + 4 + (n % 9)) * 3_600_000; return { userId, startsAt, endsAt: startsAt + 1_800_000, isBooking: true }; }));
    const input = { hosts, busy: taken, now, zone: INDIA, minutes: 15, rules: { ...rules, everyMinutes: 10, daysAhead: 90, gapMinutes: 10, mostADay: 8 } };
    const begin = performance.now(), starts = freeStarts(input), took = performance.now() - begin;
    // It takes about 20 ms; the way before took more than a second.
    expect(starts.length).toBeGreaterThan(3000); expect(took).toBeLessThan(400);
  });
});
