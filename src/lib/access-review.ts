// The access check (Settings > Users & access > Access check, old checklist item #120): what one
// person can see and do, and which setting decides it. This file holds only words and explanations.
// Every yes or no is asked of the functions the server enforces with (lib/server/access-review.ts);
// nothing here decides access.

import { PERMISSION_MODULES, ROLE_MODULE_PARTLY_OFF, workspaceModulesOf, type ModuleLevel } from "@/lib/module-access";
import type { TemplateAction, TemplateRecordModule } from "@/lib/template-actions";

// ---------------------------------------------------------------------------------------------
// What the page shows
// ---------------------------------------------------------------------------------------------

/** ok: allowed in full. limited: allowed in part. off: not allowed. info: a fact, neither. */
export type ReviewTone = "ok" | "limited" | "off" | "info";

/** One line of the page: what, the answer in words, and the setting it comes from. */
/** `level`: on a module's line, the highest level the server's checks allow. */
/** `roleLevel`: only on a module's line that is off for the whole workspace: what the role would give, in words. */
export type ReviewLine = { key: string; label: string; value: string; detail?: string; from: string; tone: ReviewTone; level?: ModuleLevel; roleLevel?: string };

/** null: the CRM has no such action for this kind of record. */
export type ActionCell = { allowed: boolean; from: string } | null;
export type TypeRow = { key: string; group: string; label: string; cells: Record<TemplateAction, ActionCell> };

export type FieldLine = { key: string; label: string; access: "hidden" | "readonly"; from: string };
export type FieldGroup = { key: string; label: string; fields: FieldLine[] };

/** `label` is the plural in lower case ("leads"), `one` the singular. */
export type RecordCount = { key: string; label: string; one: string; visible: number; total: number };
export type RecordsReview = {
    level: "OWN" | "TEAM" | "ALL";
    value: string;
    from: string;
    teamName: string | null;
    /** The reporting line adds the records of the people below them. */
    lineApplies: boolean;
    lineCount: number;
    /** How many people's records they see, themselves included. Null: everyone's. */
    peopleCount: number | null;
    counts: RecordCount[];
};

export type AccessReview = {
    person: { id: string; name: string; email: string; roleName: string | null; teamName: string | null; managerName: string | null; canSignIn: boolean };
    /** The role and the permission templates, in the order the server applies them (a later one wins). */
    layers: Array<{ label: string; detail: string }>;
    account: ReviewLine[];
    parts: ReviewLine[];
    /** Modules that are off for the whole workspace and have no line of their own in `parts` (Telephony, say). */
    workspaceOff: string[];
    records: RecordsReview;
    types: TypeRow[];
    fields: FieldGroup[];
    fieldNotes: string[];
    rights: ReviewLine[];
};

export type PeoplePage = {
    total: number;
    /** They see everyone's records, so this is the whole workspace. */
    everyone: boolean;
    people: Array<{ id: string; name: string; email: string; teamName: string | null; active: boolean; why: string }>;
};

export type WhyAnswer = { answer: "yes" | "no" | "partly"; headline: string; reasons: string[]; counts: RecordCount[]; can: ReviewLine[] };

// ---------------------------------------------------------------------------------------------
// Words
// ---------------------------------------------------------------------------------------------

// The words of the role window (settings/access/roles/role-dialog.tsx); a test keeps them the same.
export const LEVEL_WORDS: Record<ModuleLevel | "unset", { label: string; description: string }> = {
    unset: { label: "Not limited", description: "Not set for this role, so it isn't limited" },
    none: { label: "No access", description: "Hidden, and its data can't be read or changed" },
    read: { label: "View only", description: "Can see but not change" },
    write: { label: "Create and edit", description: "Can add and change, not delete" },
    full: { label: "Full", description: "Everything, including delete" },
};

export const RECORD_ACCESS_WORDS: Record<RecordsReview["level"], string> = {
    OWN: "Own records only",
    TEAM: "Team records",
    ALL: "All records",
};

export const ACTION_WORDS: Record<TemplateAction, string> = { view: "View", create: "Create", edit: "Edit", delete: "Delete", import: "Import", export: "Export" };
export const TEMPLATE_ACTIONS: TemplateAction[] = ["view", "create", "edit", "delete", "import", "export"];

export const FIELD_ACCESS_WORDS: Record<FieldLine["access"], string> = { hidden: "Hidden", readonly: "Read only" };

/** The highest level the server's three checks allow. */
export function levelFromChecks(checks: { read: boolean; write: boolean; full: boolean }): ModuleLevel {
    if (checks.full) return "full";
    if (checks.write) return "write";
    return checks.read ? "read" : "none";
}

const TONE: Record<ModuleLevel, ReviewTone> = { none: "off", read: "limited", write: "limited", full: "ok" };

export const OFF_FOR_WORKSPACE = "Off for this workspace";

/**
 * A part of the CRM whose module is switched off for the whole workspace says so on its own line, with the
 * role's level beside it (owner decision 26, 25 Dec 2026): nobody can use it, whatever the role says, so a
 * line reading "Full" was not the truth. Which workspace modules a part needs is the one list in
 * module-access.ts, the list the export rules refuse by. `offName` answers a workspace module's name when
 * it is off and null when it is on. Returns the lines, and the workspace modules now said on a line.
 * Reports is marked too, with what stays on beside it (owner's answer of 26 Dec 2026; ROLE_MODULE_PARTLY_OFF).
 */
export function markWorkspaceOff(lines: ReviewLine[], offName: (workspaceModule: string) => string | null): { lines: ReviewLine[]; shown: string[] } {
    const shown = new Set<string>();
    const marked = lines.map((line): ReviewLine => {
        const partly = Object.hasOwn(ROLE_MODULE_PARTLY_OFF, line.key) ? ROLE_MODULE_PARTLY_OFF[line.key] : null;
        const off = [...workspaceModulesOf(line.key), ...(partly ? [partly.module] : [])].map((key) => ({ key, name: offName(key) })).filter((entry): entry is { key: string; name: string } => entry.name !== null);
        if (!off.length) return line;
        for (const entry of off) shown.add(entry.key);
        const names = off.map((entry) => entry.name);
        return {
            key: line.key, label: line.label, value: partly ? `${OFF_FOR_WORKSPACE} (${partly.stays})` : OFF_FOR_WORKSPACE, detail: `Role level: ${line.value}`, roleLevel: line.value, tone: "off",
            from: `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} switched off in Settings › Workspace › Modules`,
            ...(line.level ? { level: "none" as const } : {}),
        };
    });
    return { lines: marked, shown: [...shown] };
}

/** The workspace module a right on the Special rights tab can't be used without. Reports and exports filed under other parts aren't here. */
export const RIGHT_NEEDS_MODULE: Record<string, string[]> = {
    "delete-opportunities": ["OPPORTUNITIES"],
    "owner-opportunity": ["OPPORTUNITIES"],
    "message-campaigns": ["MARKETING"],
    journeys: ["JOURNEY_ORCHESTRATION"],
    "voice-bot-bulk": ["VOICE_BOT"],
    cases: ["SERVICE_DESK"],
    "internal-tickets": ["INTERNAL_TICKETS"],
    "portal-submissions": ["PORTALS"],
    "portal-publish": ["PORTALS"],
    "reports-manager": ["REPORTS"],
    "reports-workspace": ["REPORTS"],
    "reports-payouts": ["REPORTS", "PAYOUTS"],
    "reports-save": ["REPORTS"],
};

/** The same truth for a right: a "Yes" that nobody in the workspace can use says why. A "No" keeps its own reason. */
export function markRightsOff(lines: ReviewLine[], offName: (workspaceModule: string) => string | null): ReviewLine[] {
    return lines.map((line) => {
        if (line.tone === "off") return line;
        const names = (RIGHT_NEEDS_MODULE[line.key] ?? []).map(offName).filter((name): name is string => name !== null);
        if (!names.length) return line;
        return { ...line, value: OFF_FOR_WORKSPACE, detail: `Otherwise: ${line.value}`, tone: "off", from: `${names.join(" and ")} ${names.length > 1 ? "are" : "is"} switched off in Settings › Workspace › Modules` };
    });
}

/** What to say under the table about a marked line where not everything stops. */
export function partlyOffNotes(lines: ReviewLine[]): string[] {
    return lines.filter((line) => line.roleLevel !== undefined && Object.hasOwn(ROLE_MODULE_PARTLY_OFF, line.key)).map((line) => ROLE_MODULE_PARTLY_OFF[line.key].note);
}

/** A line's answer as one cell of a downloaded file. */
export function lineExportText(line: Pick<ReviewLine, "value" | "detail" | "roleLevel">): string {
    // One pair of brackets: "Off for this workspace (dashboard counts stay on; role level: Full)".
    if (line.roleLevel) return line.value.endsWith(")") ? `${line.value.slice(0, -1)}; role level: ${line.roleLevel})` : `${line.value} (role level: ${line.roleLevel})`;
    return line.detail ? `${line.value}: ${line.detail}` : line.value;
}

/**
 * One part of the CRM as a line. `set` is what the role and templates say (undefined: nothing),
 * `level` what the server's checks allow. A module can word its levels itself (Voice bots).
 */
export function partLine(moduleKey: string, set: ModuleLevel | undefined, level: ModuleLevel, from: string): ReviewLine {
    const known = PERMISSION_MODULES.find((entry) => entry.key === moduleKey);
    const words = (known?.levelLabels?.[set ?? "unset"] ?? LEVEL_WORDS[set ?? "unset"]);
    // Nothing set and everything allowed reads "Not limited"; anything else is said by its level.
    const shown = set === undefined && level !== "full" ? (known?.levelLabels?.[level] ?? LEVEL_WORDS[level]) : words;
    return { key: moduleKey, label: known?.label ?? moduleKey, value: shown.label, detail: shown.description, from, tone: TONE[level], level };
}

/**
 * Which setting a value comes from: the last one, in the order the server applies them, that by
 * itself gives the final value. Null when no single setting does (they only add up to it together).
 * Each `value` is what the server's own function answers for that setting alone.
 */
export function lastAgreeing<T>(probes: Array<{ from: string; value: T | null | undefined }>, final: T): string | null {
    for (let index = probes.length - 1; index >= 0; index--) if (probes[index].value === final) return probes[index].from;
    return null;
}

export const TOGETHER = "The role and permission templates together";

export function countText(count: number, one: string, many: string) {
    return `${count.toLocaleString("en-IN")} ${count === 1 ? one : many}`;
}

function listed(items: string[]) {
    return items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

// ---------------------------------------------------------------------------------------------
// The routes behind each action on a record, so the page asks the same check the route makes.
// tests/access-review.test.ts reads each file and fails when a route stops making that check.
// ---------------------------------------------------------------------------------------------
export type ActionRoute = { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string; file: string; asserts: string | null };

export const RECORD_ACTION_ROUTES: Record<Exclude<TemplateRecordModule, "applications">, Partial<Record<TemplateAction, ActionRoute>>> = {
    leads: {
        view: { method: "GET", path: "/api/leads", file: "src/app/api/leads/route.ts", asserts: null },
        create: { method: "POST", path: "/api/leads", file: "src/app/api/leads/route.ts", asserts: 'assertLeadAction(user, "create")' },
        edit: { method: "PATCH", path: "/api/leads/record", file: "src/app/api/leads/[id]/route.ts", asserts: 'assertLeadAction(user, "edit")' },
        delete: { method: "DELETE", path: "/api/leads/bulk", file: "src/app/api/leads/bulk/route.ts", asserts: 'assertLeadAction(user, "delete")' },
    },
    opportunities: {
        view: { method: "GET", path: "/api/opportunities", file: "src/app/api/opportunities/route.ts", asserts: null },
        create: { method: "POST", path: "/api/opportunities", file: "src/app/api/opportunities/route.ts", asserts: 'assertTypedAction(user, "opportunities", "create"' },
        edit: { method: "PATCH", path: "/api/opportunities/record", file: "src/app/api/opportunities/[id]/route.ts", asserts: 'assertOpportunityRecordsAction(user, "edit"' },
        delete: { method: "DELETE", path: "/api/opportunities/record", file: "src/app/api/opportunities/[id]/route.ts", asserts: 'assertOpportunityRecordsAction(user, "delete"' },
    },
    // Activities can't be deleted through the CRM, so there is no delete line.
    activities: {
        view: { method: "GET", path: "/api/activities", file: "src/app/api/activities/route.ts", asserts: null },
        create: { method: "POST", path: "/api/activities", file: "src/app/api/activities/route.ts", asserts: 'assertTypedAction(user, "activities", "create"' },
        edit: { method: "PATCH", path: "/api/activities/record", file: "src/app/api/activities/[id]/route.ts", asserts: 'assertActivityRecordAction(user, "edit"' },
    },
};

/** Routes only a workspace admin may call, named by the right the page shows for them. */
export const ADMIN_ONLY_ROUTES: Array<{ right: string; file: string; method: string }> = [
    { right: "import", file: "src/app/api/integrations/csv/preview/route.ts", method: "POST" },
    { right: "import", file: "src/app/api/integrations/csv/jobs/route.ts", method: "POST" },
    { right: "approve-exports", file: "src/app/api/exports/[id]/approve/route.ts", method: "POST" },
];

/** Other routes whose check the page repeats by calling the same function. */
export const RIGHT_ROUTES: Array<{ right: string; file: string; asserts: string }> = [
    { right: "bulk-status", file: "src/app/api/leads/bulk/status/route.ts", asserts: 'assertLeadAction(user, "edit")' },
    { right: "change-owner", file: "src/app/api/assignment/reassign/route.ts", asserts: "assertCanChangeOwner(user" },
    { right: "change-owner-bulk", file: "src/app/api/assignment/reassign/bulk/route.ts", asserts: "assertCanChangeOwner(user" },
];

// ---------------------------------------------------------------------------------------------
// "Can Priya see Rahul's records?"
// ---------------------------------------------------------------------------------------------
export type SeeingFacts = {
    viewerName: string;
    ownerName: string;
    /** The viewer can't sign in (switched off, removed, or the workspace is suspended): the server refuses everything. */
    blocked: string | null;
    same: boolean;
    level: RecordsReview["level"];
    /** The server's list of people whose records the viewer sees came back as "everyone". */
    everyone: boolean;
    /** The owner is in that list. */
    inVisiblePeople: boolean;
    /** The owner is below the viewer in the reporting line (the server's own check). */
    reportsToViewer: boolean;
    /** The reporting line counts for the viewer at all (never for a partner login). */
    lineUsed: boolean;
    teamName: string | null;
    /** Per kind of record: whether the viewer may open that part of the CRM at all, and what the real list returns. */
    kinds: Array<RecordCount & { open: boolean; from: string }>;
};

const NO_LINE = "a partner login never sees records through the reporting line";

function ruleFor(facts: Pick<SeeingFacts, "viewerName" | "ownerName" | "same" | "level" | "everyone" | "inVisiblePeople" | "reportsToViewer" | "lineUsed" | "teamName">): { sees: boolean; reason: string } {
    const { viewerName: viewer, ownerName: owner } = facts;
    if (facts.same) return { sees: true, reason: `${viewer} owns them: everyone sees their own records.` };
    if (facts.everyone) return { sees: true, reason: `${viewer}'s role sees all records.` };
    if (facts.reportsToViewer) return { sees: true, reason: `${owner} is below ${viewer} in the reporting line, and a manager sees the records of everyone below them.` };
    if (facts.inVisiblePeople) return { sees: true, reason: `${viewer}'s role sees team records, and both are in ${facts.teamName ? `the team ${facts.teamName}` : "the same team"}.` };
    if (facts.level === "TEAM") {
        return { sees: false, reason: facts.teamName
            ? `${viewer}'s role sees team records, but ${owner} is not in the team ${facts.teamName} and not below ${viewer} in the reporting line.`
            : `${viewer}'s role sees team records, but ${viewer} is in no team, and ${owner} is not below them in the reporting line.` };
    }
    return { sees: false, reason: `${viewer}'s role sees only their own records, and ${facts.lineUsed ? `${owner} is not below ${viewer} in the reporting line` : NO_LINE}.` };
}

function blockedAnswer(viewer: string, blocked: string, otherwise: WhyAnswer): WhyAnswer {
    const words = otherwise.answer === "yes" ? "they would" : otherwise.answer === "partly" ? "they would in part" : "they still would not";
    return {
        answer: "no",
        headline: `No. ${viewer} can't sign in: ${blocked}.`,
        reasons: [`If that changed, ${words}. ${otherwise.reasons[0] ?? ""}`.trim(), ...otherwise.reasons.slice(1)],
        counts: otherwise.counts,
        can: [],
    };
}

export function explainSeeing(facts: SeeingFacts): WhyAnswer {
    const { viewerName: viewer, ownerName: owner } = facts;
    const rule = ruleFor(facts);
    const reasons = [rule.reason];
    const open = facts.kinds.filter((kind) => kind.open);
    const closed = facts.kinds.filter((kind) => !kind.open);
    for (const kind of closed) reasons.push(`${viewer} has no access to ${kind.label} at all (${kind.from}).`);

    const owned = open.filter((kind) => kind.total > 0);
    const seesAll = owned.every((kind) => kind.visible >= kind.total);
    const seesNone = open.every((kind) => kind.visible === 0);
    const shared = open.filter((kind) => kind.visible > 0);
    const cut = owned.filter((kind) => kind.visible < kind.total);

    let answer: WhyAnswer["answer"];
    if (!open.length) answer = "no";
    else if (rule.sees) answer = seesAll && !closed.length ? "yes" : seesNone && owned.length ? "no" : "partly";
    else answer = seesNone ? "no" : "partly";

    if (rule.sees && cut.length) {
        reasons.push(`Not every record shows: ${listed(cut.map((kind) => `${kind.visible.toLocaleString("en-IN")} of ${kind.total.toLocaleString("en-IN")} ${kind.label}`))}. The rest are of a record type ${viewer}'s permission template doesn't let them view.`);
    }
    if (!rule.sees && shared.length) {
        reasons.push(`Still, ${listed(shared.map((kind) => countText(kind.visible, kind.one, kind.label)))} of ${owner}'s can be opened: each was shared with ${viewer} or their team one by one.`);
    }
    if (rule.sees && !facts.same && facts.kinds.every((kind) => kind.total === 0)) reasons.push(`${owner} owns no records right now.`);

    const headline = answer === "yes" ? `Yes. ${viewer} sees ${facts.same ? "their own records" : `${owner}'s records`}.`
        : answer === "no" ? `No. ${viewer} doesn't see ${owner}'s records.`
        : `Partly. ${viewer} sees some of ${owner}'s records.`;
    const result: WhyAnswer = { answer, headline, reasons, counts: facts.kinds.map(({ key, label, one, visible, total }) => ({ key, label, one, visible, total })), can: [] };
    return facts.blocked ? blockedAnswer(viewer, facts.blocked, result) : result;
}

// ---------------------------------------------------------------------------------------------
// "Can Priya open this lead?"
// ---------------------------------------------------------------------------------------------
export type RecordFacts = Pick<SeeingFacts, "viewerName" | "blocked" | "level" | "everyone" | "teamName" | "lineUsed"> & {
    kind: "lead" | "opportunity";
    recordName: string;
    /** The role and templates let the viewer open this part of the CRM. */
    open: boolean;
    openFrom: string;
    /** The server's own list query returns this record for the viewer. */
    visible: boolean;
    merged: boolean;
    /** Opportunities: the template lets them view records of this type. */
    typeViewable: boolean;
    typeName: string | null;
    ownerName: string | null;
    ownerIsViewer: boolean;
    ownerReportsToViewer: boolean;
    ownerInVisiblePeople: boolean;
};

export function explainRecord(facts: RecordFacts, can: ReviewLine[] = []): WhyAnswer {
    const viewer = facts.viewerName;
    const what = `the ${facts.kind} ${facts.recordName}`;
    const owner = facts.ownerName ?? "nobody";
    const plural = facts.kind === "lead" ? "Leads" : "Opportunities";
    let answer: WhyAnswer["answer"];
    const reasons: string[] = [];

    if (!facts.open) {
        answer = "no";
        reasons.push(`${viewer} has no access to ${plural} at all (${facts.openFrom}).`);
    } else if (facts.visible) {
        answer = "yes";
        if (facts.ownerIsViewer) reasons.push(`${viewer} owns it.`);
        else if (facts.everyone) reasons.push(`${viewer}'s role sees all records.`);
        else if (facts.ownerReportsToViewer) reasons.push(`Its owner, ${owner}, is below ${viewer} in the reporting line, and a manager sees the records of everyone below them.`);
        else if (facts.ownerInVisiblePeople) reasons.push(`${viewer}'s role sees team records, and its owner, ${owner}, is in ${facts.teamName ? `the team ${facts.teamName}` : "the same team"}.`);
        else reasons.push(`It is owned by ${owner}, who is outside ${viewer}'s own, team and reporting-line records, so it was shared with ${viewer} or their team (Share on the record).`);
    } else {
        answer = "no";
        if (facts.merged) reasons.push("This record was merged into another one, so nobody opens it any more.");
        else if (!facts.typeViewable) reasons.push(`${viewer}'s permission template doesn't allow viewing ${facts.typeName ? `${facts.typeName} opportunities` : "this type of opportunity"}.`);
        else if (facts.ownerIsViewer || facts.everyone || facts.ownerReportsToViewer || facts.ownerInVisiblePeople) reasons.push("The record's own list leaves it out for a reason this page can't name. Open the record's page as an admin to look further.");
        else {
            const scope = facts.level === "TEAM" ? (facts.teamName ? `not in their team ${facts.teamName}` : "they are in no team") : "their role sees only their own records";
            reasons.push(`It is owned by ${owner}: not ${viewer}, ${scope}, ${facts.lineUsed ? "not below them in the reporting line" : NO_LINE}, and it isn't shared with them or their team.`);
        }
    }

    const headline = answer === "yes" ? `Yes. ${viewer} can open ${what}.` : `No. ${viewer} can't open ${what}.`;
    const result: WhyAnswer = { answer, headline, reasons, counts: [], can: answer === "yes" ? can : [] };
    return facts.blocked ? blockedAnswer(viewer, facts.blocked, result) : result;
}

/** Why someone can't sign in at all, or null. The same three checks a request makes before anything else (auth.ts). */
export function signInBlock(person: { status?: string | null; deletedAt?: string | Date | null; tenantStatus?: string | null; isPlatformAdmin?: boolean | null }): string | null {
    if (person.tenantStatus === "SUSPENDED" && !person.isPlatformAdmin) return "the workspace is suspended";
    if (person.deletedAt) return "the account was removed";
    if (!person.isPlatformAdmin && person.status && person.status !== "ACTIVE") return "the account is switched off";
    return null;
}
