// Working days of a team or sales group, as 0 (Sunday) to 6 (Saturday). The settings screen saves
// numbers; seeded and imported teams may hold names ("MON", "Monday"), which used to match no day,
// so the team counted as never working. Unknown values are ignored; none left means every day.
const NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

export function workingDayNumbers(days: unknown): number[] {
  if (!Array.isArray(days)) return [];
  const numbers = days.map((day) => {
    const text = String(day ?? "").trim().toLowerCase();
    return /^[0-6]$/.test(text) ? Number(text) : NAMES.indexOf(text.slice(0, 3));
  });
  return [...new Set(numbers.filter((day) => day >= 0))];
}
