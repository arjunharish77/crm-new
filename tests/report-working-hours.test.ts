import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", async (original) => ({ ...(await original<typeof import("@/lib/db/query")>()), ...db }));

import { CallReportSettingsError, mergeCallReportSettings, readCallReportSettings } from "@/lib/call-report-settings";
import { followUpCutoff } from "@/lib/server/reports/calls/definitions";
import { isLateResponse, loadWorkingHoursByUser, measureFirstResponses } from "@/lib/server/reports/first-response";

// The workspace's working hours for reports (owner decision, 23 Dec 2026): the owner's team's hours,
// else these, else clock hours. Times below are written in India's time.
const at = (text: string) => new Date(`${text}:00+05:30`);
const EVERY_DAY_BUT_SUNDAY = { days: [1, 2, 3, 4, 5, 6], start: "09:30", end: "18:30" };
let saved: unknown = null;

beforeEach(() => {
  saved = null;
  db.query.mockReset().mockImplementation(async (sql: string) =>
    sql.includes('from "Team"') ? [{ id: "early", workingHours: { days: ["MON", "TUE", "WED", "THU", "FRI"], start: "08:00", end: "12:00" }, timezone: "Asia/Kolkata" }] : sql.includes("callReports") ? [{ settings: { workingHours: saved } }] : []);
  db.queryOne.mockReset().mockResolvedValue({ featureFlags: { timezone: "Asia/Kolkata" } });
});

async function wait(ownerId: string | null, created: string, answered: string) {
  const hours = await loadWorkingHoursByUser("t", [{ id: "team-person", teamId: "early" }, { id: "no-hours", teamId: "other" }, { id: "no-team", teamId: null }]);
  const { waits, info } = measureFirstResponses([{ id: "lead", ownerId, createdAt: at(created) }], { responses: new Map([["lead", { at: at(answered), kind: "CALL" }]]), hoursByUser: hours }, at("2026-12-31T00:00"));
  return { minutes: waits.get("lead")!.minutes, basis: info.basis, workspace: info.workspaceHours };
}

describe("whose hours a first response is measured in", () => {
  it("a night lead at 23:00, answered at 09:45 with opening at 09:30, waited 15 minutes", async () => {
    saved = EVERY_DAY_BUT_SUNDAY;
    const night = await wait("no-team", "2026-12-21T23:00", "2026-12-22T09:45");
    expect(night).toEqual({ minutes: 15, basis: "WORKING_HOURS", workspace: true });
    expect(isLateResponse(night.minutes, 120)).toBe(false);
  });
  it("the team's own hours win", async () => {
    saved = EVERY_DAY_BUT_SUNDAY;
    expect(await wait("team-person", "2026-12-21T23:00", "2026-12-22T09:45")).toEqual({ minutes: 105, basis: "WORKING_HOURS", workspace: false });
  });
  it("a team without hours, no team, no owner and an owner who has left use the workspace's", async () => {
    saved = EVERY_DAY_BUT_SUNDAY;
    for (const owner of ["no-hours", "no-team", null, "removed-person"]) expect(await wait(owner, "2026-12-21T23:00", "2026-12-22T09:45"), String(owner)).toMatchObject({ minutes: 15, workspace: true });
  });
  it("with neither, day and night both count", async () => {
    for (const owner of ["no-hours", "no-team", null]) expect(await wait(owner, "2026-12-21T23:00", "2026-12-22T09:45")).toEqual({ minutes: 645, basis: "CLOCK_HOURS", workspace: false });
  });
  it("a day off doesn't count", async () => {
    saved = EVERY_DAY_BUT_SUNDAY; // 19 Dec 2026 is a Saturday
    expect((await wait("no-team", "2026-12-19T18:00", "2026-12-21T10:00")).minutes).toBe(60);
  });
  it("hours can run past midnight, and the night belongs to the day it began", async () => {
    saved = { days: [1], start: "20:00", end: "02:00" };
    expect((await wait("no-team", "2026-12-21T23:00", "2026-12-22T10:00")).minutes).toBe(180);
    expect((await wait("no-team", "2026-12-22T21:00", "2026-12-23T10:00")).minutes).toBe(0);
  });
  it("with no leads it still says what would apply", async () => {
    const basis = async () => measureFirstResponses([], { responses: new Map(), hoursByUser: await loadWorkingHoursByUser("t", []) }, new Date()).info.basis;
    expect(await basis()).toBe("CLOCK_HOURS");
    saved = EVERY_DAY_BUT_SUNDAY;
    expect(await basis()).toBe("WORKING_HOURS");
  });
});

describe("follow-up limits count working days", () => {
  const MON_TO_SAT = [1, 2, 3, 4, 5, 6];
  // 19 Dec 2026 is a Saturday.
  const late = (last: string, today: string, limit: number, days: number[]) => last < followUpCutoff(today, limit, days);
  it("a lead last called on Saturday isn't late on Monday, but is on Tuesday", () => {
    expect(["2026-12-20", "2026-12-21", "2026-12-22"].map((today) => late("2026-12-19", today, 1, MON_TO_SAT))).toEqual([false, false, true]);
    expect(["2026-12-20", "2026-12-21"].map((today) => late("2026-12-19", today, 1, []))).toEqual([false, true]);
  });
  it("nothing turns late on a day off, and a contact on a day off counts from then", () => {
    expect(followUpCutoff("2026-12-20", 1, MON_TO_SAT)).toBe(followUpCutoff("2026-12-19", 1, MON_TO_SAT));
    expect([late("2026-12-20", "2026-12-21", 1, MON_TO_SAT), late("2026-12-20", "2026-12-22", 1, MON_TO_SAT)]).toEqual([false, true]);
  });
  it("works for one working day a week and the longest limit", () => {
    expect(followUpCutoff("2026-12-23", 1, [1])).toBe("2026-12-14");
    expect(followUpCutoff("2026-12-21", 90, [1])).toBe("2025-03-31");
    expect(followUpCutoff("2026-12-23", 90, [])).toBe("2026-09-24");
  });
});

describe("saving them", () => {
  const none = readCallReportSettings(null);
  it("is off until set, keeps the other settings, and can be cleared", () => {
    expect(none.workingHours).toBeNull();
    const set = mergeCallReportSettings({ ...none, firstResponseMinutes: 90 }, { workingHours: { days: ["SAT", 1, 1], start: "09:30", end: "18:30" } });
    expect(set).toMatchObject({ firstResponseMinutes: 90, workingHours: { days: [1, 6], start: "09:30", end: "18:30" } });
    expect(mergeCallReportSettings(set, { firstResponseMinutes: 120 }).workingHours).toEqual(set.workingHours);
    expect(mergeCallReportSettings(set, { workingHours: null })).toMatchObject({ firstResponseMinutes: 90, workingHours: null });
  });
  it("refuses times and days that aren't real", () => {
    const good = { days: [1], start: "09:30", end: "18:30" };
    for (const bad of [{ ...good, start: "24:00" }, { ...good, end: "18:60" }, { ...good, start: "9:30" }, { ...good, end: "09:30" }, { ...good, days: [] }, { ...good, days: [7] }, { ...good, days: "MON" }, { days: [1] }, "always", []])
      expect(() => mergeCallReportSettings(none, { workingHours: bad }), JSON.stringify(bad)).toThrow(CallReportSettingsError);
    expect(readCallReportSettings({ workingHours: { ...good, end: "09:30" } }).workingHours).toBeNull();
  });
});

describe("only reports read them", () => {
  const files = (folder: string): string[] => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? files(join(folder, entry.name)) : /\.tsx?$/.test(entry.name) ? [join(folder, entry.name)] : []));
  it("assigning leads, availability, calling, quiet hours and SLA never do", () => {
    const readers = files("src").filter((file) => /callReports\b|server\/call-report-settings|loadWorkingHoursByUser/.test(readFileSync(file, "utf8")));
    expect(readers.filter((file) => !file.startsWith("src/lib/server/reports/")).sort()).toEqual([
      "src/app/api/settings/call-reports/route.ts",
      "src/lib/call-report-settings.ts",
      "src/lib/server/call-report-settings.ts",
      "src/lib/server/inbuilt-reports.ts",
      "src/lib/server/mcp/brief.ts", // the first response goal, for the reports' count of leads nobody contacted
      "src/lib/server/mcp/marketing.ts", // the days a campaign gets credit for, as in the report on campaigns
      "src/lib/server/whatsapp/reports.ts", // the WhatsApp reply times report (owner's answer of 26 Dec 2026)
    ]);
    // Lead assignment reads no workspace settings at all, and none of the report code.
    expect(readFileSync("src/lib/server/distribution-engine.ts", "utf8")).not.toMatch(/featureFlags|from "[^"]*(server\/reports|call-report|inbuilt-reports)/);
  });
});
