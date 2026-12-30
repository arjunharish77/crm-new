// What people do on a portal, as triggers of an automation: the names, the settings of each trigger and the rule that
// says whether an event fits them. Used by the builder, the engine and the AI apps' tools, so no server code here.
// The events are found and started by src/lib/server/portals/automation-events.ts.

export type PortalTriggerAbout = "form" | "fee" | "document" | "question";
export const PORTAL_TRIGGERS = [
    { value: "PORTAL_FORM_STARTED", label: "Portal form started", about: "form" },
    { value: "PORTAL_FORM_SUBMITTED", label: "Portal form sent in", about: "form" },
    { value: "PORTAL_FORM_ABANDONED", label: "Portal form not finished", about: "form" },
    { value: "PORTAL_FORM_WITHDRAWN", label: "Portal form withdrawn", about: "form" },
    { value: "PORTAL_FORM_REOPENED", label: "Portal form opened again", about: "form" },
    { value: "PORTAL_FEE_DUE", label: "Portal fee to pay", about: "fee" },
    { value: "PORTAL_FEE_PAID", label: "Portal fee paid", about: "fee" },
    { value: "PORTAL_PAYMENT_FAILED", label: "Portal payment failed", about: "fee" },
    { value: "PORTAL_FEE_LATE", label: "Portal fee late", about: "fee" },
    { value: "PORTAL_FEE_REFUNDED", label: "Portal fee refunded", about: "fee" },
    { value: "PORTAL_DOCUMENT_UPLOADED", label: "Portal document uploaded", about: "document" },
    { value: "PORTAL_DOCUMENT_ACCEPTED", label: "Portal document accepted", about: "document" },
    { value: "PORTAL_DOCUMENT_REFUSED", label: "Portal document refused", about: "document" },
    { value: "PORTAL_QUESTION_ASKED", label: "Portal question asked", about: "question" },
] as const satisfies ReadonlyArray<{ value: string; label: string; about: PortalTriggerAbout }>;
export type PortalTriggerType = (typeof PORTAL_TRIGGERS)[number]["value"];

export const portalTrigger = (type: unknown) => PORTAL_TRIGGERS.find((entry) => entry.value === type) ?? null;
export const isPortalTrigger = (type: unknown): type is PortalTriggerType => portalTrigger(type) !== null;

/** What an event of a portal brings along, under `record.portal`. Never an answer, a reason or the words of a question. */
export type PortalFacts = {
    portalId: string; name: string; submissionId: string | null; formId: string | null; formName: string; number: string; programId: string | null; formState: string | null; link: string;
    /** Sent in after it was opened again. */
    isAgain?: boolean;
    feeId?: string | null; chargeId?: string | null; feeName?: string; currency?: string;
    /** In the currency's main unit (rupees): what is still to pay, and what this payment or refund was about. */
    amountDue?: number | null; amount?: number | null; dueDate?: string | null;
    /** Only a part of the fee was paid. */
    isPart?: boolean;
    documentName?: string;
};

/** The settings a trigger may have, besides the conditions. Everything left empty means "any". */
export type PortalTriggerSettings = { portalId?: string; formId?: string; feeId?: string; programId?: string; sentIn?: "FIRST" | "AGAIN"; includePart?: boolean; after?: number; afterUnit?: "hours" | "days" };
const FILTERS = ["portalId", "formId", "programId"] as const;
export function portalSettingKeys(type: unknown): Array<keyof PortalTriggerSettings> {
    const about = portalTrigger(type)?.about;
    if (!about) return [];
    return [...FILTERS, ...(about === "fee" ? ["feeId" as const] : []), ...(type === "PORTAL_FORM_SUBMITTED" ? ["sentIn" as const] : []),
        ...(type === "PORTAL_FEE_PAID" ? ["includePart" as const] : []), ...(type === "PORTAL_FORM_ABANDONED" ? ["after" as const, "afterUnit" as const] : [])];
}

export const ABANDONED_DEFAULT = { after: 3, afterUnit: "days" } as const;
export const ABANDONED_MOST = { hours: 2160, days: 90 } as const;
/** How long nobody touched a form before it counts as not finished, in hours. */
export function abandonedHours(trigger: Record<string, unknown>): number {
    const unit = trigger.afterUnit === "hours" ? "hours" : "days", asked = Math.round(Number(trigger.after));
    const after = Number.isFinite(asked) && asked >= 1 ? Math.min(asked, ABANDONED_MOST[unit]) : trigger.after === undefined || trigger.after === null || trigger.after === "" ? ABANDONED_DEFAULT.after : 1;
    return unit === "hours" ? after : after * 24;
}

/** Only the settings that belong to this trigger, cleaned: what the builder and the AI apps save. */
export function portalSettingsOf(type: unknown, source: Record<string, unknown>): PortalTriggerSettings {
    const kept: Record<string, unknown> = {};
    for (const key of portalSettingKeys(type)) {
        const value = source[key];
        if (key === "sentIn") { if (value === "FIRST" || value === "AGAIN") kept.sentIn = value; }
        else if (key === "includePart") { if (value === true) kept.includePart = true; }
        else if (key === "after") kept.after = value === undefined || value === null || value === "" ? ABANDONED_DEFAULT.after : abandonedHours({ after: value, afterUnit: source.afterUnit }) / (source.afterUnit === "hours" ? 1 : 24);
        else if (key === "afterUnit") kept.afterUnit = value === "hours" ? "hours" : "days";
        else if (typeof value === "string" && value) kept[key] = value;
    }
    return kept as PortalTriggerSettings;
}

/** Whether an event fits the trigger's own settings. */
export function portalEventFits(trigger: Record<string, unknown>, facts: unknown): boolean {
    const portal = facts && typeof facts === "object" ? facts as Partial<PortalFacts> : null;
    if (!portal) return false;
    const settings = portalSettingsOf(trigger.type, trigger);
    for (const key of ["portalId", "formId", "programId", "feeId"] as const) if (settings[key] && portal[key] !== settings[key]) return false;
    if (settings.sentIn && (settings.sentIn === "AGAIN") !== (portal.isAgain === true)) return false;
    return !(trigger.type === "PORTAL_FEE_PAID" && portal.isPart && !settings.includePart);
}

/** The details of a portal event, for conditions and as {{tokens}} in messages. */
export const PORTAL_FIELDS = [
    { key: "portal.name", label: "Portal", type: "TEXT", token: true, about: null },
    { key: "portal.formName", label: "Form", type: "TEXT", token: true, about: null },
    { key: "portal.formState", label: "Form is now", type: "DROPDOWN", token: false, about: null },
    { key: "portal.number", label: "Number on the portal", type: "TEXT", token: true, about: null },
    { key: "portal.link", label: "Link to the person's page", type: "TEXT", token: true, about: null },
    { key: "portal.feeName", label: "Fee", type: "TEXT", token: true, about: "fee" },
    { key: "portal.amountDue", label: "Amount still to pay", type: "NUMBER", token: true, about: "fee" },
    { key: "portal.amount", label: "Amount paid or returned", type: "NUMBER", token: true, about: "fee" },
    { key: "portal.dueDate", label: "Fee due date", type: "DATE", token: true, about: "fee" },
    { key: "portal.documentName", label: "Document", type: "TEXT", token: true, about: "document" },
] as const satisfies ReadonlyArray<{ key: string; label: string; type: string; token: boolean; about: PortalTriggerAbout | null }>;
/** The details this trigger's events have. */
export const portalFieldsOf = (type: unknown) => { const about = portalTrigger(type)?.about; return about ? PORTAL_FIELDS.filter((field) => field.about === null || field.about === about) : []; };

export const PORTAL_FORM_STATES = [
    { value: "IN_PROGRESS", label: "Being filled in" }, { value: "WAITING_CONFIRM", label: "Waits for the person" }, { value: "WAITING_PAYMENT", label: "Waits for a payment" }, { value: "SUBMITTED", label: "Sent in" },
    { value: "REOPENED", label: "Opened again" }, { value: "WITHDRAWN", label: "Withdrawn" }, { value: "CLOSED", label: "Closed" },
] as const;

/** What "Application changed" can be kept to, besides the workspace's own fields ("customFields.<key>"). */
export const APPLICATION_CHANGE_FIELDS = [{ key: "stageId", label: "Stage" }, { key: "ownerId", label: "Owner" }, { key: "eligibility", label: "Eligibility check" }] as const;
export function changedFieldsOf(source: Record<string, unknown>): string[] {
    const known = new Set<string>(APPLICATION_CHANGE_FIELDS.map((field) => field.key));
    return [...new Set((Array.isArray(source.changedFields) ? source.changedFields : []).map(String))].filter((key) => known.has(key) || /^customFields\.[^.\s]+$/.test(key));
}
