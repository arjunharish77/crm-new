// Disposition form fields and per-outcome rules (owner decisions, 16 Dec 2026). Shared by the server
// (validation, history text) and the screens (the Disposition form, outcome settings).
//
// Fields: five built-in ones (stored in their own CallDisposition columns) and the ones an admin adds
// ("DispositionField", values in CallDisposition."fieldValues"). Per outcome and sub-outcome each field
// is HIDDEN, SHOWN or REQUIRED ("fieldSettings"). A top-level outcome without settings keeps the old
// behaviour (built-ins shown, its "requiredFields" mandatory, added fields hidden); a sub-outcome
// without settings uses its outcome's. Mapping (lead status, opportunity stage per type) works the same
// way: a sub-outcome's null means "same as the outcome", '' means "don't change".

export type DispositionFieldMode = "HIDDEN" | "SHOWN" | "REQUIRED";
export type DispositionFieldType = "TEXT" | "LONG_TEXT" | "NUMBER" | "DATE" | "DATETIME" | "DROPDOWN" | "MULTI_SELECT" | "BOOLEAN";

export const DISPOSITION_FIELD_TYPES: { value: DispositionFieldType; label: string }[] = [
    { value: "TEXT", label: "Short text" },
    { value: "LONG_TEXT", label: "Long text" },
    { value: "NUMBER", label: "Number" },
    { value: "DATE", label: "Date" },
    { value: "DATETIME", label: "Date and time" },
    { value: "DROPDOWN", label: "Dropdown" },
    { value: "MULTI_SELECT", label: "Multi-select" },
    { value: "BOOLEAN", label: "Yes / no" },
];

export type DispositionFieldDef = {
    key: string;
    label: string;
    type: DispositionFieldType;
    options: string[];
    builtIn: boolean;
    targetEntity?: "LEAD" | "OPPORTUNITY" | null;
    targetField?: string | null;
    isActive?: boolean;
    order?: number;
    id?: string;
};

export const INTEREST_LEVELS = ["HOT", "WARM", "COLD"] as const;

// The built-in fields, in form order (Notes is always last).
export const BUILT_IN_DISPOSITION_FIELDS: DispositionFieldDef[] = [
    { key: "interestLevel", label: "Interest level", type: "DROPDOWN", options: [...INTEREST_LEVELS], builtIn: true },
    { key: "nextAction", label: "Next action", type: "TEXT", options: [], builtIn: true },
    { key: "callbackAt", label: "Callback date and time", type: "DATETIME", options: [], builtIn: true },
    { key: "reasonLost", label: "Reason lost", type: "TEXT", options: [], builtIn: true },
    { key: "notes", label: "Notes", type: "LONG_TEXT", options: [], builtIn: true },
];
export const BUILT_IN_KEYS = new Set(BUILT_IN_DISPOSITION_FIELDS.map((field) => field.key));

export type OutcomeRules = {
    id: string;
    parentOutcomeId?: string | null;
    requiredFields?: string[] | null;
    fieldSettings?: Record<string, DispositionFieldMode> | null;
    leadStatusKey?: string | null;
    opportunityStages?: Record<string, string> | null;
    subOutcomeRequired?: boolean | null;
};

/** All form fields, built-in first (Notes last), then the added active ones by order. */
export function dispositionFormFields(added: DispositionFieldDef[]): DispositionFieldDef[] {
    const extra = added.filter((field) => field.isActive !== false).sort((a, b) => (a.order ?? 0) - (b.order ?? 0)).map((field) => ({ ...field, builtIn: false }));
    const notes = BUILT_IN_DISPOSITION_FIELDS.find((field) => field.key === "notes")!;
    return [...BUILT_IN_DISPOSITION_FIELDS.filter((field) => field.key !== "notes"), ...extra, notes];
}

function isMode(value: unknown): value is DispositionFieldMode {
    return value === "HIDDEN" || value === "SHOWN" || value === "REQUIRED";
}

/** The mode of every field for a top-level outcome (its own settings, or the old behaviour). */
function outcomeModes(outcome: OutcomeRules, keys: string[]): Record<string, DispositionFieldMode> {
    const modes: Record<string, DispositionFieldMode> = {};
    if (outcome.fieldSettings && typeof outcome.fieldSettings === "object") {
        for (const key of keys) modes[key] = isMode(outcome.fieldSettings[key]) ? outcome.fieldSettings[key] : "HIDDEN";
        return modes;
    }
    const required = new Set(Array.isArray(outcome.requiredFields) ? outcome.requiredFields : []);
    for (const key of keys) modes[key] = BUILT_IN_KEYS.has(key) ? (required.has(key) ? "REQUIRED" : "SHOWN") : "HIDDEN";
    return modes;
}

/** Field modes for the chosen outcome and sub-outcome (the sub-outcome's own settings, else the outcome's). */
export function effectiveFieldModes(outcome: OutcomeRules, subOutcome: OutcomeRules | null, keys: string[]): Record<string, DispositionFieldMode> {
    if (subOutcome?.fieldSettings && typeof subOutcome.fieldSettings === "object") return outcomeModes(subOutcome, keys);
    return outcomeModes(outcome, keys);
}

/** The lead status to set, or null for "don't change". */
export function effectiveLeadStatus(outcome: OutcomeRules, subOutcome: OutcomeRules | null): string | null {
    const value = subOutcome && subOutcome.leadStatusKey !== null && subOutcome.leadStatusKey !== undefined ? subOutcome.leadStatusKey : outcome.leadStatusKey;
    return value ? String(value) : null;
}

/** The stage to move an opportunity of this type to, or null for "don't change". */
export function effectiveOpportunityStage(outcome: OutcomeRules, subOutcome: OutcomeRules | null, opportunityTypeId: string | null | undefined): string | null {
    if (!opportunityTypeId) return null;
    const stages = subOutcome && subOutcome.opportunityStages && typeof subOutcome.opportunityStages === "object" ? subOutcome.opportunityStages : outcome.opportunityStages;
    const value = stages && typeof stages === "object" ? stages[opportunityTypeId] : null;
    return value ? String(value) : null;
}

function isBlank(value: unknown) {
    return value === null || value === undefined || (typeof value === "string" && value.trim() === "") || (Array.isArray(value) && value.length === 0);
}

/**
 * A field's value as stored, or an error message. Blank is null. Dates are ISO strings.
 */
export function normalizeDispositionValue(field: DispositionFieldDef, value: unknown): { value: unknown } | { error: string } {
    if (isBlank(value)) return { value: null };
    switch (field.type) {
        case "TEXT":
        case "LONG_TEXT": {
            const text = String(value).trim();
            const max = field.type === "TEXT" ? 500 : 5000;
            return text.length > max ? { error: `${field.label} is too long (at most ${max} characters).` } : { value: text };
        }
        case "NUMBER": {
            const number = typeof value === "number" ? value : Number(String(value).trim());
            return Number.isFinite(number) ? { value: number } : { error: `${field.label} must be a number.` };
        }
        case "DATE": {
            const text = String(value).trim();
            return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(Date.parse(text)) ? { value: text } : { error: `${field.label} must be a date.` };
        }
        case "DATETIME": {
            const time = Date.parse(String(value));
            return Number.isNaN(time) ? { error: `${field.label} must be a date and time.` } : { value: new Date(time).toISOString() };
        }
        case "DROPDOWN": {
            const text = String(value);
            return field.options.includes(text) ? { value: text } : { error: `Choose one of the options for ${field.label}.` };
        }
        case "MULTI_SELECT": {
            const list = Array.isArray(value) ? value.map(String) : [String(value)];
            return list.every((item) => field.options.includes(item)) ? { value: [...new Set(list)] } : { error: `Choose from the options for ${field.label}.` };
        }
        case "BOOLEAN":
            if (typeof value === "boolean") return { value };
            if (value === "true" || value === "yes") return { value: true };
            if (value === "false" || value === "no") return { value: false };
            return { error: `${field.label} must be yes or no.` };
    }
}

export function displayDispositionValue(field: DispositionFieldDef, value: unknown, formatDateTime?: (iso: string) => string): string {
    if (isBlank(value)) return "";
    if (field.type === "BOOLEAN") return value ? "Yes" : "No";
    if (field.type === "MULTI_SELECT" && Array.isArray(value)) return value.join(", ");
    if (field.type === "DATETIME" && formatDateTime) return formatDateTime(String(value));
    // HOT, WARM and COLD are stored in capitals but read as Hot, Warm and Cold.
    if (field.key === "interestLevel") return plainInterestLevel(String(value));
    return String(value);
}

/** "Interest level: WARM" (older entries) and "WARM" read as "Interest level: Warm" and "Warm". */
export function plainInterestLevel(text: string): string {
    return text.replace(/^(Interest level: )?(HOT|WARM|COLD)$/gm, (_match, label = "", level: string) => `${label}${level.charAt(0)}${level.slice(1).toLowerCase()}`);
}

/** Lead and opportunity fields an added field may write into (besides their custom fields). */
export const DISPOSITION_TARGET_FIELDS: Record<"LEAD" | "OPPORTUNITY", { key: string; label: string }[]> = {
    LEAD: [
        { key: "company", label: "Company" },
        { key: "source", label: "Source" },
        { key: "email", label: "Email" },
        { key: "phone", label: "Phone" },
        { key: "name", label: "Lead name" },
    ],
    OPPORTUNITY: [
        { key: "title", label: "Opportunity title" },
        { key: "amount", label: "Amount" },
        { key: "expectedCloseDate", label: "Expected close date" },
        { key: "priority", label: "Priority" },
    ],
};
