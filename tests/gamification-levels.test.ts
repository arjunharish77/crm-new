import { describe, expect, it } from "vitest";
import { cleanLevels, leaderboardAudience, leaderboardRange, levelFor, partnersNamedOnLeaderboard, pointsEarned } from "@/lib/gamification";

const LEVELS = [
  { name: "Closer", minPoints: 1500, color: "#16a34a" },
  { name: "Rookie", minPoints: 0, color: "#64748b" },
  { name: "Builder", minPoints: 500, color: "#2563eb" },
];

describe("levels", () => {
  it("gives the highest level reached and how far the next one is, whatever order they were saved in", () => {
    expect(levelFor(LEVELS, 0)).toEqual({ current: { name: "Rookie", minPoints: 0, color: "#64748b" }, next: { name: "Builder", minPoints: 500, color: "#2563eb" }, toNext: 500, progress: 0 });
    expect(levelFor(LEVELS, 499)).toMatchObject({ current: { name: "Rookie" }, toNext: 1 });
    expect(levelFor(LEVELS, 500)).toMatchObject({ current: { name: "Builder" }, next: { name: "Closer" }, toNext: 1000, progress: 0 });
    expect(levelFor(LEVELS, 1000)).toMatchObject({ progress: 50 });
    expect(levelFor(LEVELS, 9000)).toEqual({ current: { name: "Closer", minPoints: 1500, color: "#16a34a" }, next: null, toNext: 0, progress: 100 });
  });

  it("below the first level there is only a next one", () => {
    expect(levelFor([{ name: "Starter", minPoints: 100 }], 40)).toEqual({ current: null, next: { name: "Starter", minPoints: 100, color: null }, toNext: 60, progress: 40 });
  });

  it("no levels, or levels that can't be read, show nothing", () => {
    expect(levelFor([], 100)).toBeNull();
    expect(levelFor(null, 100)).toBeNull();
    expect(cleanLevels([{ name: " ", minPoints: 5 }, { name: "Odd", minPoints: "many" }, { name: "Fine", minPoints: "20", color: "url(x)" }, null])).toEqual([{ name: "Fine", minPoints: 20, color: null }]);
  });

  it("counts points earned: a reward, and the refund of a declined one, change nothing", () => {
    expect(pointsEarned([
      { points: 700, entryType: "EARNED" }, { points: -500, entryType: "REDEEMED" }, { points: 500, entryType: "MANUAL_ADJUSTMENT" }, { points: 25, entryType: "EARNED" },
    ])).toBe(725);
  });
});

describe("leaderboard settings", () => {
  it("ranks partners only when nothing that was saved says no", () => {
    expect(leaderboardAudience({ scope: "INTERNAL", includePartners: false })).toBe("INTERNAL");
    expect(leaderboardAudience({ scope: "ALL", includePartners: true })).toBe("ALL");
    expect(leaderboardAudience({ scope: "PARTNER", includePartners: false })).toBe("PARTNER");
    // The old screen had two controls that could disagree.
    expect(leaderboardAudience({ scope: "ALL", includePartners: false })).toBe("INTERNAL");
    expect(leaderboardAudience({ scope: "INTERNAL", includePartners: true })).toBe("INTERNAL");
    for (const empty of [{}, null, undefined, { scope: "SOMETHING" }]) expect(leaderboardAudience(empty)).toBe("INTERNAL");
  });

  it("hides partner names unless that was switched off", () => {
    expect(partnersNamedOnLeaderboard({ anonymizePartners: false })).toBe(true);
    for (const config of [{ anonymizePartners: true }, {}, null]) expect(partnersNamedOnLeaderboard(config)).toBe(false);
  });

  it("turns the saved period into the board's own choices", () => {
    expect(["WEEKLY", "MONTHLY", "QUARTERLY", "ALL_TIME"].map((period) => leaderboardRange({ period }))).toEqual(["7", "30", "90", "all"]);
    expect(leaderboardRange({})).toBe("30");
  });
});
