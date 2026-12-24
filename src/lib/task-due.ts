// The quick due choices of the task window. They work on the workspace's own clock, as the value of a
// date-and-time box ("2026-12-23T17:00"), so nobody's laptop time zone moves a due date.

export type DueChoice = "today" | "tomorrow" | "week" | "none";
export const DUE_CHOICES: Array<{ value: DueChoice; label: string }> = [
    { value: "today", label: "Today" }, { value: "tomorrow", label: "Tomorrow" }, { value: "week", label: "In a week" }, { value: "none", label: "No date" },
];

const DAYS: Record<Exclude<DueChoice, "none">, number> = { today: 0, tomorrow: 1, week: 7 };
const END_OF_DAY = 17;

/** 5 pm on that day; for today after 4 pm, the hour after next, so a new task isn't overdue at once. */
export function dueInputFor(choice: DueChoice, now: string): string {
    if (choice === "none") return "";
    const [day, time] = now.split("T");
    const date = new Date(`${day}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + DAYS[choice]);
    const later = Number(time.slice(0, 2)) + 2;
    const at = choice === "today" && later > END_OF_DAY ? (later > 23 ? "23:59" : `${later}:00`) : `${END_OF_DAY}:00`;
    return `${date.toISOString().slice(0, 10)}T${at}`;
}

/** The choice a date-and-time box stands on, or null when the person typed their own. */
export function dueChoiceOf(value: string, now: string): DueChoice | null {
    if (!value) return "none";
    return DUE_CHOICES.find((choice) => choice.value !== "none" && dueInputFor(choice.value, now) === value)?.value ?? null;
}
