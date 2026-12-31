import { describe, expect, it } from "vitest";
import { isAway } from "@/lib/first-call/people";
import { FIRST_RULE, fillMessage, readCallSettings, readRuleSettings, ruleInput, tryText, type MessageValues } from "@/lib/first-call/rules";

const rule = (more: object = {}, settings: object = {}) => ({ name: "New leads", module: "LEAD", starts: ["NEW"], settings: { ...FIRST_RULE, ...settings }, ...more });
const problems = (input: unknown) => { const parsed = ruleInput.safeParse(input); return parsed.success ? [] : parsed.error.issues.map((issue) => issue.path.join(".")); };

describe("a first call rule", () => {
  it("starts switched off, with every start value filled in", () => {
    const parsed = ruleInput.parse({ name: " New leads ", module: "LEAD", starts: ["NEW"], settings: {} });
    expect([parsed.name, parsed.isActive, parsed.conditions]).toEqual(["New leads", false, []]);
    expect(parsed.settings).toEqual(FIRST_RULE);
  });

  it("keeps its starts in one order, each once", () => {
    expect(ruleInput.parse(rule({ starts: ["MISSED_CALL", "NEW", "NEW"] })).starts).toEqual(["NEW", "MISSED_CALL"]);
  });

  it("says at which field something is missing", () => {
    expect(problems(rule({ name: " ", starts: [] }))).toEqual(["name", "starts"]);
    expect(problems(rule({ module: "OPPORTUNITY" }))).toEqual(["opportunityTypeId"]);
    expect(problems(rule({ module: "OPPORTUNITY", opportunityTypeId: "t", starts: ["MISSED_CALL"] }))).toEqual(["starts"]);
    expect(problems(rule({}, { people: { from: "TEAM", teamId: null, userIds: [], ownerFirst: true } }))).toEqual(["settings.people.teamId"]);
    expect(problems(rule({}, { people: { from: "PEOPLE", teamId: null, userIds: [], ownerFirst: true } }))).toEqual(["settings.people.userIds"]);
    expect(problems(rule({}, { how: "BOT" }))).toEqual(["settings.bot.id"]);
    expect(problems(rule({}, { hours: { days: [1], start: "19:00", end: "09:00", skipHolidays: true } }))).toEqual(["settings.hours"]);
    expect(problems(rule({}, { hours: { days: [], start: "09:60", end: "19:00", skipHolidays: true } }))).toEqual(["settings.hours.days", "settings.hours.start"]);
  });

  it("never rings everybody's phone at once", () => {
    expect(problems(rule({}, { how: "RING", order: "ALL" }))).toEqual(["settings.order"]);
    expect(problems(rule({}, { how: "RING", order: "TURNS" }))).toEqual([]);
  });

  it("refuses what it doesn't know, and falls back to the start values when a stored one can't be read", () => {
    expect(problems(rule({}, { loud: true }))).toEqual(["settings"]);
    expect(readRuleSettings({ seconds: 1 })).toEqual(FIRST_RULE);
    expect(readRuleSettings(null)).toEqual(FIRST_RULE);
    expect(readCallSettings({ awayAfter: -1 })).toEqual({ awayAfter: 10, nameOnAlert: false });
    expect(readCallSettings({ awayAfter: 0 })).toEqual({ awayAfter: 0, nameOnAlert: false });
  });
});

describe("a message to the student", () => {
  const values: MessageValues = { firstName: "Asha", name: "Asha Rao", agent: "", when: "tomorrow at 9:00 am", link: "https://example.com/book/a?k=1", linkEnd: "a?k=1" };
  it("fills each blank on one line and names the empty ones", () => {
    const blanks = { one: { from: "firstName" as const }, two: { from: "text" as const, text: " Call\n us  back " }, three: { from: "agent" as const } };
    expect(fillMessage(["one", "two", "three", "four"], { blanks }, values)).toEqual({ filled: { one: "Asha", two: "Call us back", three: "", four: "" }, empty: ["three", "four"] });
  });
});

describe("a try in words", () => {
  it("uses the largest whole unit", () => {
    expect([{ minutes: 1 }, { minutes: 90 }, { minutes: 120 }, { minutes: 1440 }].map(tryText)).toEqual(["after 1 minute", "after 90 minutes", "after 2 hours", "after 1 day"]);
    expect([tryText({ day: "SAME", at: "18:00" }), tryText({ day: "NEXT", at: "10:00" })]).toEqual(["the same day at 18:00", "the next day at 10:00"]);
  });
});

describe("Away", () => {
  const now = new Date("2026-12-31T10:00:00Z"), ago = (minutes: number) => new Date(now.getTime() - minutes * 60_000);
  it("counts from when they last used the CRM", () => {
    expect([isAway(ago(10), 10, now), isAway(ago(11), 10, now), isAway(ago(11).toISOString(), 10, now)]).toEqual([false, true, true]);
  });
  it("is off at 0, and for somebody the CRM has not seen yet", () => {
    expect([isAway(ago(600), 0, now), isAway(null, 10, now)]).toEqual([false, false]);
  });
});
