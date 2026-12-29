import type { AnswerValue, AnswerValues } from "@/components/internal-tickets/ticket-questions";
import type { TicketPriority, TicketQuestion, TicketVisibility } from "@/lib/internal-tickets/category";
import type { RaiseCategory } from "@/lib/internal-tickets/types";

// The rules of the "Raise ticket" window, apart from the screen. The server checks everything again.

export const VISIBILITY_NOTE: Record<TicketVisibility, string> = {
    PEOPLE: "You, the team that handles it, managers and admins can open it.",
    EVERYONE: "Everyone who can use Internal Tickets can open it.",
    PRIVATE: "Private: only you, the person who handles it and a few named people can open it.",
};

export const isBlank = (value: unknown) => value === undefined || value === null || (typeof value === "string" && !value.trim()) || (Array.isArray(value) && !value.length);

/** What each question shows: what was typed, also when it was emptied, and otherwise what is known from the record. */
export function shownAnswers(questions: readonly TicketQuestion[], known: Record<string, unknown> | undefined, typed: AnswerValues | undefined): AnswerValues {
    return Object.fromEntries(questions.map((question): [string, AnswerValue] => {
        if (typed && Object.hasOwn(typed, question.id)) return [question.id, typed[question.id]];
        const value = (known?.[question.id] ?? null) as AnswerValue;
        // The lead's own value may not be one of the choices.
        return [question.id, question.type === "CHOICE" && !question.options.includes(String(value)) ? null : value];
    }));
}

/** Only what is answered is sent. */
export const answersToSend = (shown: AnswerValues): AnswerValues => Object.fromEntries(Object.entries(shown).filter(([, value]) => !isBlank(value)));

/** What is still missing, by the names the server uses. */
export function missingFields(input: { category: RaiseCategory | null; subject: string; answers: AnswerValues; messageEmpty: boolean; messageFiles: number }): Record<string, string> {
    const errors: Record<string, string> = {};
    if (!input.category) errors.categoryId = "Choose a category.";
    if (!input.subject.trim()) errors.subject = "Write what it's about.";
    const questions = input.category?.questions ?? [];
    for (const question of questions) if (question.required && isBlank(input.answers[question.id])) errors[`answers.${question.id}`] = question.type === "FILE" ? "Attach a file." : "This is needed.";
    if (input.category && !questions.length && input.messageEmpty && !input.messageFiles) errors.body = "Write what you need.";
    return errors;
}

const count = (value: number, word: string) => `${value} ${word}${value === 1 ? "" : "s"}`;

/** "8 working hours", "1 hour 30 minutes", "3 days". Working time stays in hours: how long a working day is differs. */
export function timeWords(minutes: number, workingHours: boolean): string {
    if (!workingHours && minutes >= 2880 && minutes % 1440 === 0) return count(minutes / 1440, "day");
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    const kind = workingHours ? "working " : "";
    if (!hours) return count(rest, `${kind}minute`);
    return `${count(hours, `${kind}hour`)}${rest ? ` ${count(rest, "minute")}` : ""}`;
}

export function solveNote(category: RaiseCategory | null, priority: TicketPriority): string | null {
    const minutes = category?.solveMinutes[priority] ?? null;
    return minutes === null ? null : `Usually solved within ${timeWords(minutes, category!.workingHours)}`;
}
