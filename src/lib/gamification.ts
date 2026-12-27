// What the saved levels and leaderboard settings mean. Pure and browser-safe: the server works out
// what people see with these, and the settings screen shows the same reading of what was saved.

export type Level = { name: string; minPoints: number; color: string | null };
export type LevelProgress = { current: Level | null; next: Level | null; toNext: number; /** Percent of the way from this level to the next. */ progress: number };

/** The levels that can be shown, lowest first. Settings are free JSON, so nothing in them is taken for granted. */
export function cleanLevels(value: unknown): Level[] {
  if (!Array.isArray(value)) return [];
  return value
    .map((level) => ({
      name: String(level?.name ?? "").trim(),
      minPoints: Number(level?.minPoints ?? 0),
      color: typeof level?.color === "string" && /^#[0-9a-f]{3,8}$/i.test(level.color.trim()) ? level.color.trim() : null,
    }))
    .filter((level) => level.name && Number.isFinite(level.minPoints))
    .sort((a, b) => a.minPoints - b.minPoints);
}

export function levelFor(levels: unknown, earned: number): LevelProgress | null {
  const list = cleanLevels(levels);
  if (!list.length) return null;
  const current = list.filter((level) => level.minPoints <= earned).at(-1) ?? null;
  const next = list.find((level) => level.minPoints > earned) ?? null;
  if (!next) return { current, next: null, toNext: 0, progress: 100 };
  const from = current?.minPoints ?? 0;
  return { current, next, toNext: next.minPoints - earned, progress: Math.max(0, Math.floor(((earned - from) / (next.minPoints - from)) * 100)) };
}

/** The ledger's word for a target's points that went again because the number dropped before its week or month ended. */
export const TARGET_TAKEN_BACK = "TARGET_TAKEN_BACK";
/** What a level counts: every point earned. Spending points on a reward, or getting them back, doesn't change it; a target's points that were taken back do. */
export function pointsEarned(entries: ReadonlyArray<{ points: number; entryType: string; triggerEvent?: string | null }>): number {
  return entries.reduce((sum, entry) => (entry.entryType === "EARNED" || entry.triggerEvent === TARGET_TAKEN_BACK ? sum + Number(entry.points ?? 0) : sum), 0);
}

export type LeaderboardAudience = "INTERNAL" | "PARTNER" | "ALL";
export type LeaderboardConfig = { scope?: string; period?: string; includePartners?: boolean; anonymizePartners?: boolean } | null | undefined;

/**
 * Who is ranked. "Scope" and "Include partners" were two controls that could disagree; where the saved
 * ones do, partners stay off the board until an admin chooses again.
 */
export function leaderboardAudience(config: LeaderboardConfig): LeaderboardAudience {
  if (config?.scope === "PARTNER") return "PARTNER";
  return config?.scope === "ALL" && config.includePartners === true ? "ALL" : "INTERNAL";
}

export function partnersNamedOnLeaderboard(config: LeaderboardConfig): boolean {
  return config?.anonymizePartners === false;
}

export const LEADERBOARD_RANGES = ["7", "30", "90", "all"] as const;
export type LeaderboardRange = (typeof LEADERBOARD_RANGES)[number];
export const LEADERBOARD_RANGE_LABEL: Record<LeaderboardRange, string> = { "7": "7 days", "30": "30 days", "90": "90 days", all: "All time" };
export const RANGE_OF_PERIOD: Record<string, LeaderboardRange> = { WEEKLY: "7", MONTHLY: "30", QUARTERLY: "90", ALL_TIME: "all" };

/** The period the board opens with. */
export function leaderboardRange(config: LeaderboardConfig): LeaderboardRange {
  return RANGE_OF_PERIOD[config?.period ?? ""] ?? "30";
}
