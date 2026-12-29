import {
    categoryInputSchema, readCategoryConfig, VISIBILITY_STRICTNESS,
    type CategoryConfig, type CategoryInput, type CategoryTarget, type ShareMethod, type TargetKind, type TicketQuestion, type TicketVisibility,
} from "@/lib/internal-tickets/category";
import type { SettingsCategory } from "@/lib/internal-tickets/types";
import type { TicketSettings } from "@/lib/server/internal-tickets/categories";

// One category while it is being edited: numbers stay as typed until it is saved, and a deadline keeps the unit it was
// written in. The server's own rules (lib/internal-tickets/category.ts) decide what can be saved.

export type DurationUnit = "minutes" | "hours" | "days";
export type Duration = { amount: string; unit: DurationUnit };
export type CategoryDraft = {
    name: string; description: string; isActive: boolean; visibility: TicketVisibility; namedUserIds: string[];
    targets: Array<{ kind: TargetKind; targetId: string; weight: string }>;
    method: ShareMethod; onlyAvailable: boolean; skill: string | null;
    raiserChooses: boolean; approval: CategoryConfig["approval"]["mode"]; approverIds: string[]; remindAfterHours: string;
    firstReply: Duration; solve: Duration; workingHours: boolean; warn: Duration; highPercent: string; urgentPercent: string;
    closeAfterDays: string; reopenDays: string;
    questions: TicketQuestion[];
    teamNotes: boolean; leadCardFields: string[];
};
export type FieldErrors = Record<string, string>;

export const SECTIONS = [
    { id: "general", label: "General" },
    { id: "people", label: "Who works on it" },
    { id: "raising", label: "Raising" },
    { id: "deadlines", label: "Deadlines and closing" },
    { id: "questions", label: "Questions" },
    { id: "chat", label: "Chat" },
] as const;
export type SectionId = (typeof SECTIONS)[number]["id"];

const DAY = 24 * 60;

/** How long "1 day" is: a working day where only working hours count, else day and night. */
export function dayLength(workingHours: boolean, hours: Pick<TicketSettings["workingHours"], "dayStart" | "dayEnd">): number {
    if (!workingHours) return DAY;
    const at = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3, 5));
    return Math.max(1, at(hours.dayEnd) - at(hours.dayStart));
}

/** The biggest unit that holds the minutes exactly. */
export function durationOf(minutes: number | null, day: number): Duration {
    if (minutes === null) return { amount: "", unit: "hours" };
    if (minutes % day === 0) return { amount: String(minutes / day), unit: "days" };
    if (minutes % 60 === 0) return { amount: String(minutes / 60), unit: "hours" };
    return { amount: String(minutes), unit: "minutes" };
}
/** Whole minutes; null when empty, NaN when it isn't a number. */
export function minutesOf({ amount, unit }: Duration, day: number): number | null {
    if (!amount.trim()) return null;
    return Math.round(Number(amount) * (unit === "days" ? day : unit === "hours" ? 60 : 1));
}
/** "2 days", "4 h 30 min". */
export function timeText(minutes: number, day: number): string {
    const count = (amount: number, one: string) => `${amount} ${one}${amount === 1 ? "" : "s"}`;
    if (minutes % day === 0) return count(minutes / day, "day");
    if (minutes < 60) return count(minutes, "minute");
    if (minutes % 60 === 0) return count(minutes / 60, "hour");
    return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
}

const knownFields = (config: CategoryConfig, settings: Pick<TicketSettings, "leadFields">) => {
    const known = new Set(settings.leadFields.map((field) => field.key));
    return {
        leadCardFields: config.leadCardFields.filter((field) => known.has(field)),
        questions: config.questions.map((question) => (question.leadField && !known.has(question.leadField) ? { ...question, leadField: null } : question)),
    };
};
/** True when a lead detail it used was deleted: that part is left out, or the server would refuse to save it. */
export function losesLeadFields(category: SettingsCategory, settings: Pick<TicketSettings, "leadFields">): { card: boolean; questions: boolean } {
    const { leadCardFields, questions } = knownFields(category.config, settings);
    return { card: leadCardFields.length < category.config.leadCardFields.length, questions: questions.some((question, index) => question.leadField !== category.config.questions[index].leadField) };
}

export function draftOf(category: SettingsCategory | null, settings: Pick<TicketSettings, "leadFields" | "workingHours">): CategoryDraft {
    const config = category?.config ?? readCategoryConfig({});
    const { deadlines, sharing, approval } = config;
    const day = dayLength(deadlines.workingHours, settings.workingHours);
    return {
        name: category?.name ?? "", description: category?.description ?? "", isActive: category?.isActive ?? true,
        visibility: category?.visibility ?? "PEOPLE", namedUserIds: category?.named.map((person) => person.id) ?? [],
        targets: category?.targets.map(({ kind, targetId, weight }) => ({ kind, targetId, weight: String(weight) })) ?? [],
        method: sharing.method, onlyAvailable: sharing.onlyAvailable, skill: sharing.skill,
        raiserChooses: config.raiserChooses, approval: approval.mode, approverIds: category?.approvers.map((person) => person.id) ?? [], remindAfterHours: String(approval.remindAfterHours),
        firstReply: durationOf(deadlines.firstReplyMinutes, day), solve: durationOf(deadlines.solveMinutes, day), workingHours: deadlines.workingHours,
        warn: durationOf(deadlines.warnMinutes, DAY), highPercent: String(deadlines.highPercent), urgentPercent: String(deadlines.urgentPercent),
        closeAfterDays: String(config.closeAfterDays), reopenDays: String(config.reopenDays),
        teamNotes: config.teamNotes, ...knownFields(config, settings),
    };
}

/** A category as it is stored, ready to be sent back with one thing changed (the list's on/off). */
export function storedInput(category: SettingsCategory, settings: Pick<TicketSettings, "leadFields">, patch: Partial<CategoryInput> = {}): CategoryInput {
    return {
        name: category.name, description: category.description, isActive: category.isActive, visibility: category.visibility,
        config: { ...category.config, ...knownFields(category.config, settings) },
        targets: category.targets.map(({ kind, targetId, weight }): CategoryTarget => ({ kind, targetId, weight })),
        namedUserIds: category.named.map((person) => person.id), approverIds: category.approvers.map((person) => person.id), ...patch,
    };
}

// The rules' own wording is for programs ("Too big: expected …"); these say it for the person.
const PLAIN: Array<[RegExp, string]> = [
    [/^name$/, "Use at most 80 characters."],
    [/^description$/, "Use at most 300 characters."],
    [/^targets\.\d+\.weight$/, "Enter a whole number from 1 to 100."],
    [/^targets$/, "Choose at most 200 people and teams."],
    [/^namedUserIds$/, "Choose at most 100 people."],
    [/^approverIds$/, "Choose at most 50 people."],
    [/(firstReply|solve)Minutes$/, "Enter a time from 5 minutes to 1,440 hours."],
    [/warnMinutes$/, "Enter a time from 5 minutes to 7 days."],
    [/Percent$/, "Enter a whole number from 5 to 100."],
    [/remindAfterHours$/, "Enter a whole number from 1 to 336."],
    [/closeAfterDays$/, "Enter a whole number from 1 to 60."],
    [/reopenDays$/, "Enter a whole number from 0 to 180."],
    [/leadCardFields$/, "Choose at most 12 details."],
    [/^config\.questions$/, "A category can have at most 20 questions."],
    [/questions\.\d+\.label$/, "Use at most 200 characters."],
    [/questions\.\d+\.options$/, "Use at most 50 choices."],
    [/questions\.\d+\.options\.\d+$/, "A choice can have at most 100 characters."],
];
const FOR_PROGRAMS = /^(Too (big|small)|Invalid|Required|Expected|Unrecognized)|expected/i;
export function plainError(path: string, message: string): string {
    if (!FOR_PROGRAMS.test(message)) return message;
    return PLAIN.find(([pattern]) => pattern.test(path))?.[1] ?? "This can't be saved as it is.";
}
export const plainErrors = (errors: FieldErrors): FieldErrors => Object.fromEntries(Object.entries(errors).map(([path, message]) => [path, plainError(path, message)]));

/** The parts of the form that only some choices need. */
export const shownParts = (draft: CategoryDraft) => ({
    weights: draft.method === "WEIGHTED",
    deadlines: !!draft.firstReply.amount.trim() || !!draft.solve.amount.trim(),
});

/** What is sent, and what is wrong with it by the server's own rules; keys are the server's paths. */
export function inputOf(draft: CategoryDraft, hours: TicketSettings["workingHours"]): { input: CategoryInput; errors: FieldErrors } {
    const day = dayLength(draft.workingHours, hours);
    // An empty number box is a mistake, not a zero. One that isn't on the screen can't be corrected there, so it goes back to its start.
    const start = readCategoryConfig({});
    const number = (value: string, shown = true, otherwise = Number.NaN, most = 100) => {
        const typed = value.trim() ? Number(value) : Number.NaN;
        return shown || (Number.isInteger(typed) && typed >= 1 && typed <= most) ? typed : otherwise;
    };
    const { deadlines } = shownParts(draft);
    const input: CategoryInput = {
        name: draft.name, description: draft.description.trim() || null, isActive: draft.isActive, visibility: draft.visibility,
        config: {
            sharing: { method: draft.method, onlyAvailable: draft.onlyAvailable, skill: draft.skill },
            raiserChooses: draft.raiserChooses, teamNotes: draft.teamNotes, leadCardFields: draft.leadCardFields,
            deadlines: {
                firstReplyMinutes: minutesOf(draft.firstReply, day), solveMinutes: minutesOf(draft.solve, day), workingHours: draft.workingHours,
                warnMinutes: deadlines ? minutesOf(draft.warn, DAY) ?? Number.NaN : start.deadlines.warnMinutes,
                highPercent: number(draft.highPercent, deadlines, start.deadlines.highPercent), urgentPercent: number(draft.urgentPercent, deadlines, start.deadlines.urgentPercent),
            },
            approval: { mode: draft.approval, remindAfterHours: number(draft.remindAfterHours, draft.approval !== "OFF", start.approval.remindAfterHours, 336) },
            closeAfterDays: number(draft.closeAfterDays), reopenDays: number(draft.reopenDays), questions: draft.questions,
        },
        targets: draft.targets.map((entry) => ({ kind: entry.kind, targetId: entry.targetId, weight: number(entry.weight, shownParts(draft).weights, 1) })),
        namedUserIds: draft.namedUserIds, approverIds: draft.approverIds,
    };
    const parsed = categoryInputSchema.safeParse(input);
    const errors: FieldErrors = {};
    if (!parsed.success) for (const issue of parsed.error.issues) {
        const path = issue.path.map(String).join(".");
        errors[path] ??= plainError(path, issue.message);
    }
    return { input, errors };
}

export function sectionOf(path: string): SectionId {
    if (/^(targets|config\.sharing)/.test(path)) return "people";
    if (/^(approverIds|config\.(approval|raiserChooses))/.test(path)) return "raising";
    if (/^config\.(deadlines|closeAfterDays|reopenDays)/.test(path)) return "deadlines";
    if (path.startsWith("config.questions")) return "questions";
    if (path.startsWith("config.")) return "chat";
    return "general";
}
export function sectionsWithErrors(errors: FieldErrors): SectionId[] {
    const found = new Set(Object.keys(errors).map(sectionOf));
    return SECTIONS.map((section) => section.id).filter((id) => found.has(id));
}

/** What a new choice of "Who can see it" does to the tickets there already are. */
export function visibilityChange(before: TicketVisibility | null, after: TicketVisibility): "same" | "stricter" | "opener" {
    if (!before || before === after) return "same";
    return VISIBILITY_STRICTNESS[after] > VISIBILITY_STRICTNESS[before] ? "stricter" : "opener";
}

/** An id of its own for a new question: answers are kept by it. */
export function newQuestionId(): string {
    return `q_${[...crypto.getRandomValues(new Uint8Array(8))].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}
