import { describe, expect, it } from "vitest";
import {
    dayLength, draftOf, durationOf, inputOf, losesLeadFields, minutesOf, newQuestionId, plainError, sectionOf, sectionsWithErrors, SECTIONS, storedInput, timeText, visibilityChange,
} from "@/app/dashboard/settings/service/internal-tickets/category-draft";
import { categoryConfigSchema, categoryInputSchema, DEFAULT_WORKING_HOURS, questionSchema, readCategoryConfig } from "@/lib/internal-tickets/category";
import type { SettingsCategory } from "@/lib/internal-tickets/types";

const settings = { workingHours: DEFAULT_WORKING_HOURS, leadFields: [{ key: "name", label: "Name" }, { key: "status", label: "Status" }] };
const category = (patch: Partial<SettingsCategory> = {}): SettingsCategory => ({
    id: "c1", name: "Documents", description: null, position: 0, isActive: true, visibility: "PEOPLE", config: readCategoryConfig({}),
    targets: [{ kind: "USER", targetId: "u1", weight: 3, name: "Asha Verma" }], named: [], approvers: [], tickets: 0, openTickets: 0, ...patch,
});

describe("times", () => {
    it("counts a day as a working day only where working hours count", () => {
        expect([dayLength(true, DEFAULT_WORKING_HOURS), dayLength(false, DEFAULT_WORKING_HOURS)]).toEqual([540, 1440]);
    });
    it("shows stored minutes in the biggest whole unit and gives the same minutes back", () => {
        expect([durationOf(1080, 540), durationOf(120, 540), durationOf(45, 540), durationOf(null, 540)]).toEqual([
            { amount: "2", unit: "days" }, { amount: "2", unit: "hours" }, { amount: "45", unit: "minutes" }, { amount: "", unit: "hours" },
        ]);
        for (const minutes of [5, 37, 60, 90, 540, 1440, 86400]) for (const day of [540, 1440, 465]) expect(minutesOf(durationOf(minutes, day), day)).toBe(minutes);
        expect(minutesOf({ amount: "1.5", unit: "hours" }, 540)).toBe(90);
    });
    it("writes a time in words", () => {
        expect([timeText(540, 540), timeText(1080, 540), timeText(60, 540), timeText(270, 540), timeText(5, 540)]).toEqual(["1 day", "2 days", "1 hour", "4 h 30 min", "5 minutes"]);
    });
});

describe("a category's form", () => {
    it("sends back exactly what is stored when nothing was changed", () => {
        const stored = category({
            description: "Letters", visibility: "PRIVATE", named: [{ id: "u2", name: "Ravi Nair" }], approvers: [{ id: "u3", name: "Meera Iyer" }],
            config: categoryConfigSchema.parse({
                sharing: { method: "WEIGHTED", onlyAvailable: false }, raiserChooses: true, teamNotes: false, leadCardFields: ["name"], closeAfterDays: 9, reopenDays: 0,
                deadlines: { firstReplyMinutes: 45, solveMinutes: 1080, workingHours: true, warnMinutes: 1440, highPercent: 60, urgentPercent: 30 },
                approval: { mode: "PEOPLE", remindAfterHours: 12 }, questions: [{ id: "q1", label: "Which?", type: "CHOICE", required: true, options: ["A", "B"], leadField: "status" }],
            }),
        });
        const { input, errors } = inputOf(draftOf(stored, settings), settings.workingHours);
        expect(errors).toEqual({});
        expect(categoryInputSchema.parse(input)).toEqual(categoryInputSchema.parse(storedInput(stored, settings)));
        expect(input.config).toEqual(stored.config);
    });
    it("starts a new one with the safer choices and asks only for a name", () => {
        const { input, errors } = inputOf(draftOf(null, settings), settings.workingHours);
        expect(errors).toEqual({ name: "Give the category a name." });
        expect(categoryInputSchema.parse({ ...input, name: "New" }).config).toEqual(readCategoryConfig({}));
    });
    it("marks an empty or wrong number in plain words, beside its own input", () => {
        const draft = { ...draftOf(category(), settings), closeAfterDays: "", reopenDays: "181", solve: { amount: "1", unit: "minutes" as const }, urgentPercent: "2.5", method: "WEIGHTED" as const, targets: [{ kind: "USER" as const, targetId: "u1", weight: "0" }] };
        expect(inputOf(draft, settings.workingHours).errors).toEqual({
            "config.closeAfterDays": "Enter a whole number from 1 to 60.", "config.reopenDays": "Enter a whole number from 0 to 180.", "config.deadlines.solveMinutes": "At least 5 minutes.",
            "config.deadlines.urgentPercent": "Enter a whole number from 5 to 100.", "targets.0.weight": "Enter a whole number from 1 to 100.",
        });
    });
    it("never stops a save for a number that isn't on the screen", () => {
        const draft = { ...draftOf(category(), settings), remindAfterHours: "", highPercent: "900", urgentPercent: "", warn: { amount: "", unit: "hours" as const }, targets: [{ kind: "USER" as const, targetId: "u1", weight: "" }] };
        const { input, errors } = inputOf(draft, settings.workingHours);
        expect(errors).toEqual({});
        expect(input.config.deadlines).toMatchObject({ highPercent: 50, urgentPercent: 25, warnMinutes: 60 });
        expect(input.targets).toEqual([{ kind: "USER", targetId: "u1", weight: 1 }]);
    });
    it("asks for the skill, the approvers and the named people where they are needed", () => {
        const draft = { ...draftOf(category({ targets: [] }), settings), method: "SKILL" as const, approval: "PEOPLE" as const, visibility: "PRIVATE" as const };
        const { errors } = inputOf(draft, settings.workingHours);
        expect(Object.keys(errors).sort()).toEqual(["approverIds", "config.sharing.skill", "namedUserIds"]);
        expect(sectionsWithErrors(errors)).toEqual(["general", "people", "raising"]);
    });
    it("leaves out lead details that were deleted, or the server would refuse every save", () => {
        const old = category({ config: categoryConfigSchema.parse({ leadCardFields: ["name", "gone"], questions: [{ id: "q1", label: "Course", type: "TEXT", leadField: "gone" }] }) });
        expect(losesLeadFields(old, settings)).toEqual({ card: true, questions: true });
        expect(losesLeadFields(category(), settings)).toEqual({ card: false, questions: false });
        for (const input of [storedInput(old, settings, { isActive: false }), inputOf(draftOf(old, settings), settings.workingHours).input]) {
            expect(input.config).toMatchObject({ leadCardFields: ["name"], questions: [{ id: "q1", leadField: null }] });
        }
        expect(storedInput(old, settings, { isActive: false }).isActive).toBe(false);
    });
});

describe("messages and parts", () => {
    it("keeps wording written for the person and replaces the rest", () => {
        expect(plainError("name", "There is already a category with this name.")).toBe("There is already a category with this name.");
        const long = categoryInputSchema.safeParse({ name: "x".repeat(81), config: {} });
        expect(plainError("name", long.error!.issues[0].message)).toBe("Use at most 80 characters.");
        expect(plainError("somewhere", "Invalid input: expected string")).toBe("This can't be saved as it is.");
    });
    it("puts every message in a part that exists", () => {
        const ids = SECTIONS.map((section) => section.id);
        const at = { name: "general", visibility: "general", namedUserIds: "general", targets: "people", "config.sharing.skill": "people", approverIds: "raising", "config.approval.mode": "raising", "config.raiserChooses": "raising", "config.deadlines.warnMinutes": "deadlines", "config.closeAfterDays": "deadlines", "config.questions.0.label": "questions", "config.teamNotes": "chat", "config.leadCardFields": "chat" };
        for (const [path, section] of Object.entries(at)) expect(sectionOf(path), path).toBe(section);
        expect(ids).toEqual([...new Set(ids)]);
    });
    it("says what a new choice of who can see it does", () => {
        expect([visibilityChange("EVERYONE", "PRIVATE"), visibilityChange("PRIVATE", "PEOPLE"), visibilityChange("PEOPLE", "PEOPLE"), visibilityChange(null, "PRIVATE")]).toEqual(["stricter", "opener", "same", "same"]);
    });
    it("gives a new question an id the rules accept, a different one each time", () => {
        const made = Array.from({ length: 50 }, newQuestionId);
        expect(new Set(made).size).toBe(50);
        for (const id of made) expect(questionSchema.safeParse({ id, label: "Course", type: "TEXT" }).success).toBe(true);
    });
});
