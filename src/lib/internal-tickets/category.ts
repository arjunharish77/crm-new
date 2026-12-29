import { z } from "zod";

// What an admin sets for one category of internal tickets (Settings › Internal tickets), shared by the
// server and the settings page. Owner decisions 2 to 10, docs/crm/INTERNAL_TICKETS_PLAN.md. Every setting
// starts with the safer option.

export const TICKET_VISIBILITIES = ["PEOPLE", "EVERYONE", "PRIVATE"] as const;
export type TicketVisibility = (typeof TICKET_VISIBILITIES)[number];
export const VISIBILITY_LABELS: Record<TicketVisibility, { label: string; description: string }> = {
    PEOPLE: { label: "People involved", description: "Whoever raised it, the person handling it, that team, followers, managers above them, and admins." },
    EVERYONE: { label: "Everyone", description: "Everyone who can use Internal Tickets can open them." },
    PRIVATE: { label: "Private", description: "Only whoever raised it, the person handling it and the people named here. Admins who aren't named can't open them." },
};
/** Higher is stricter. Making a category stricter takes its old tickets along; making it more open doesn't. */
export const VISIBILITY_STRICTNESS: Record<TicketVisibility, number> = { EVERYONE: 0, PEOPLE: 1, PRIVATE: 2 };

export const SHARE_METHODS = ["TURNS", "FEWEST_OPEN", "WEIGHTED", "SKILL", "NONE"] as const;
export type ShareMethod = (typeof SHARE_METHODS)[number];
export const SHARE_METHOD_LABELS: Record<ShareMethod, { label: string; description: string }> = {
    TURNS: { label: "Take turns", description: "Each new ticket goes to whoever has waited longest." },
    FEWEST_OPEN: { label: "Fewest open tickets", description: "Each new ticket goes to whoever has the fewest open ones." },
    WEIGHTED: { label: "Bigger share for some", description: "People take turns, and a higher number means more tickets." },
    SKILL: { label: "By skill", description: "Only people with the skill below take turns. Skills are set on each person." },
    NONE: { label: "Nobody, the team picks them up", description: "New tickets wait in the team's list until someone takes one." },
};

export const TARGET_KINDS = ["USER", "TEAM", "GROUP"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export const QUESTION_TYPES = ["TEXT", "NUMBER", "DATE", "CHOICE", "YES_NO", "FILE"] as const;
export type QuestionType = (typeof QUESTION_TYPES)[number];
export const QUESTION_TYPE_LABELS: Record<QuestionType, string> = { TEXT: "Text", NUMBER: "Number", DATE: "Date", CHOICE: "Dropdown", YES_NO: "Yes or no", FILE: "File" };

export const TICKET_PRIORITIES = ["LOW", "NORMAL", "HIGH", "URGENT"] as const;
export type TicketPriority = (typeof TICKET_PRIORITIES)[number];
export const PRIORITY_LABELS: Record<TicketPriority, string> = { LOW: "Low", NORMAL: "Normal", HIGH: "High", URGENT: "Urgent" };

const id = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
export const questionSchema = z.object({
    id,
    label: z.string().trim().min(1, "Write the question.").max(200),
    type: z.enum(QUESTION_TYPES),
    required: z.boolean().default(false),
    options: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
    /** The lead's field it is filled in from, as far as the raiser may see it. */
    leadField: z.string().max(100).nullable().default(null),
}).superRefine((question, context) => {
    if (question.type !== "CHOICE") return;
    if (!question.options.length) context.addIssue({ code: "custom", path: ["options"], message: "Add at least one choice." });
    if (new Set(question.options.map((option) => option.toLowerCase())).size !== question.options.length) context.addIssue({ code: "custom", path: ["options"], message: "Two choices are the same." });
});
export type TicketQuestion = z.infer<typeof questionSchema>;

const minutes = z.number().int().min(5, "At least 5 minutes.").max(60 * 24 * 60).nullable().default(null);
const percent = z.number().int().min(5).max(100);

const empty = <T extends z.ZodTypeAny>(schema: T) => z.preprocess((value) => value ?? {}, schema);

export const categoryConfigSchema = z.object({
    sharing: empty(z.object({
        method: z.enum(SHARE_METHODS).default("TURNS"),
        onlyAvailable: z.boolean().default(true),
        skill: z.string().trim().max(100).nullable().default(null),
    })),
    /** The raiser may pick the person, from the category's own people. */
    raiserChooses: z.boolean().default(false),
    teamNotes: z.boolean().default(true),
    /** What someone who can't open the linked lead still sees of it. */
    leadCardFields: z.array(z.string().max(100)).max(12).default(["name", "status"]),
    deadlines: empty(z.object({
        firstReplyMinutes: minutes,
        solveMinutes: minutes,
        /** Counts only the workspace's working hours; otherwise day and night. */
        workingHours: z.boolean().default(true),
        warnMinutes: z.number().int().min(5).max(60 * 24 * 7).default(60),
        /** How much of the time a more urgent ticket gets. */
        highPercent: percent.default(50),
        urgentPercent: percent.default(25),
    })),
    approval: empty(z.object({
        mode: z.enum(["OFF", "MANAGER", "PEOPLE"]).default("OFF"),
        remindAfterHours: z.number().int().min(1).max(24 * 14).default(24),
    })),
    closeAfterDays: z.number().int().min(1).max(60).default(3),
    reopenDays: z.number().int().min(0).max(180).default(7),
    questions: z.array(questionSchema).max(20).default([]),
});
export type CategoryConfig = z.infer<typeof categoryConfigSchema>;

const target = z.object({ kind: z.enum(TARGET_KINDS), targetId: z.string().min(1).max(100), weight: z.number().int().min(1).max(100).default(1) });
export type CategoryTarget = z.infer<typeof target>;

/** What the settings page sends for one category. */
export const categoryInputSchema = z.object({
    name: z.string().trim().min(1, "Give the category a name.").max(80),
    description: z.string().trim().max(300).nullable().default(null),
    isActive: z.boolean().default(true),
    visibility: z.enum(TICKET_VISIBILITIES).default("PEOPLE"),
    config: categoryConfigSchema,
    targets: z.array(target).max(200).default([]),
    namedUserIds: z.array(z.string().min(1).max(100)).max(100).default([]),
    approverIds: z.array(z.string().min(1).max(100)).max(50).default([]),
}).superRefine((category, context) => {
    const { config } = category;
    if (config.sharing.method === "SKILL" && !config.sharing.skill) context.addIssue({ code: "custom", path: ["config", "sharing", "skill"], message: "Choose the skill." });
    if (config.approval.mode === "PEOPLE" && !category.approverIds.length) context.addIssue({ code: "custom", path: ["approverIds"], message: "Choose at least one person who may approve." });
    if (category.visibility === "PRIVATE" && !category.namedUserIds.length && !category.targets.length) context.addIssue({ code: "custom", path: ["namedUserIds"], message: "Name at least one person, or nobody could open an unassigned ticket." });
    if (new Set(config.questions.map((question) => question.id)).size !== config.questions.length) context.addIssue({ code: "custom", path: ["config", "questions"], message: "Two questions have the same id." });
});
export type CategoryInput = z.input<typeof categoryInputSchema>;

/** A stored config, with whatever is missing or damaged filled in from the starting values. */
export function readCategoryConfig(value: unknown): CategoryConfig {
    const whole = categoryConfigSchema.safeParse(value ?? {});
    if (whole.success) return whole.data;
    // One damaged part must not switch the others back to their start.
    const parts = value && typeof value === "object" ? (value as Record<string, unknown>) : {};
    const kept: Record<string, unknown> = {};
    for (const key of Object.keys(categoryConfigSchema.shape)) if (key in parts && categoryConfigSchema.safeParse({ [key]: parts[key] }).success) kept[key] = parts[key];
    return categoryConfigSchema.parse(kept);
}

/** The categories a workspace starts with; all can be changed or removed. */
export const STARTING_CATEGORIES = [
    { name: "Fees and accounts", description: "Fee corrections, receipts and refunds" },
    { name: "Documents", description: "Letters, certificates and missing papers" },
    { name: "IT problem", description: "Something on a computer, phone or the CRM doesn't work" },
    { name: "Other", description: "Anything else" },
] as const;

export const workingHoursSchema = z.object({
    workingDays: z.array(z.number().int().min(0).max(6)).min(1, "Choose at least one working day.").max(7).transform((days) => [...new Set(days)].sort()),
    dayStart: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Choose when the day starts."),
    dayEnd: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, "Choose when the day ends."),
    holidays: z.array(z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).max(200).transform((days) => [...new Set(days)].sort()),
}).refine((hours) => hours.dayStart < hours.dayEnd, { path: ["dayEnd"], message: "The day must end after it starts." });
export type WorkingHours = z.infer<typeof workingHoursSchema>;
export const DEFAULT_WORKING_HOURS: WorkingHours = { workingDays: [1, 2, 3, 4, 5, 6], dayStart: "09:30", dayEnd: "18:30", holidays: [] };

/** The time a priority leaves of a category's own. Never under 5 minutes. */
export function minutesForPriority(whole: number | null, priority: TicketPriority, deadlines: CategoryConfig["deadlines"]): number | null {
    if (whole === null) return null;
    const share = priority === "HIGH" ? deadlines.highPercent : priority === "URGENT" ? deadlines.urgentPercent : 100;
    return Math.max(5, Math.round((whole * share) / 100));
}
