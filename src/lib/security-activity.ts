import { exportLabel, TABLE_EXPORT_LABELS } from "@/lib/export-labels";
import type { TableExportKey } from "@/lib/table-export-keys";

// Settings › Security & compliance › Sign-in activity and Export activity (old checklist #38 and #121).
// The words and the small calculations the server and the two screens share. Nothing here reads the
// database: the queries are in src/lib/server/sign-in-activity.ts and export-activity.ts.

// ---- The date range both pages use ---------------------------------------------------------------

export const ACTIVITY_DEFAULT_DAYS = 30;
/** The longest range one request may ask for, so every query stays bounded. */
export const ACTIVITY_MAX_DAYS = 366;
export const ACTIVITY_PAGE_MAX = 100;
/** Counting the list stops here, like the audit log. */
export const ACTIVITY_COUNT_LIMIT = 10_000;

const DAY_MS = 86_400_000;
export type ActivityRange = { from: string; before: string };

/** `from` is included, `before` is not. Anything missing or wrong becomes the last 30 days. */
export function activityRange(input: { from?: string | null; before?: string | null }, now: Date = new Date()): ActivityRange {
    const parse = (value: string | null | undefined) => {
        const time = value ? Date.parse(value) : NaN;
        return Number.isFinite(time) ? time : null;
    };
    const before = parse(input.before) ?? now.getTime();
    let from = parse(input.from) ?? before - ACTIVITY_DEFAULT_DAYS * DAY_MS;
    if (from >= before) from = before - ACTIVITY_DEFAULT_DAYS * DAY_MS;
    // Too long a range keeps its newest part.
    if (before - from > ACTIVITY_MAX_DAYS * DAY_MS) from = before - ACTIVITY_MAX_DAYS * DAY_MS;
    return { from: new Date(from).toISOString(), before: new Date(before).toISOString() };
}

export function activityPaging(input: { page?: unknown; pageSize?: unknown }) {
    const pageSize = Math.min(ACTIVITY_PAGE_MAX, Math.max(1, Math.trunc(Number(input.pageSize)) || 25));
    const lastPage = Math.max(1, Math.ceil(ACTIVITY_COUNT_LIMIT / pageSize));
    const page = Math.min(lastPage, Math.max(1, Math.trunc(Number(input.page)) || 1));
    return { page, pageSize, offset: (page - 1) * pageSize };
}

// ---- Sign-in activity ----------------------------------------------------------------------------

export type SignInView = "failed" | "signed_in" | "changes" | "all";
export const SIGN_IN_VIEWS: ReadonlyArray<{ value: SignInView; label: string }> = [
    { value: "failed", label: "Failed" },
    { value: "signed_in", label: "Signed in" },
    { value: "changes", label: "Password and two-factor" },
    { value: "all", label: "Everything" },
];

/** A stored audit action, and for a failed sign-in the step it failed at. */
type SignInMatch = { action: string; stage?: string };
/** `notAFailure`: shown with the failed sign-ins, but not one itself (a lockout follows the failure that caused it). */
type SignInReason = SignInMatch & { view: "failed" | "changes"; label: string; notAFailure?: boolean };

/** The audit line written when an account is locked after too many wrong passwords (owner decision 10, 25 Dec 2026). */
export const ACCOUNT_LOCKED_ACTION = "ACCOUNT_LOCKED";

// Why a sign-in failed, and the password and two-factor changes, each in words. The key travels in
// the address as the "reason" filter. Stages come from src/app/api/auth/login/route.ts.
export const SIGN_IN_REASONS: Record<string, SignInReason> = {
    wrong_password: { view: "failed", action: "LOGIN_FAILED", stage: "password_compare", label: "Wrong password" },
    no_password: { view: "failed", action: "LOGIN_FAILED", stage: "missing_password", label: "No password set for this account" },
    account_off: { view: "failed", action: "LOGIN_FAILED", stage: "user_deactivated", label: "Account is turned off" },
    network: { view: "failed", action: "LOGIN_FAILED", stage: "network_not_allowed", label: "Not on an allowed network" },
    session_network: { view: "failed", action: "NETWORK_NOT_ALLOWED", label: "Signed-in session stopped: not on an allowed network" },
    wrong_code: { view: "failed", action: "MFA_VERIFICATION_FAILED", label: "Wrong two-factor code" },
    code_reused: { view: "failed", action: "MFA_CODE_REPLAYED", label: "Two-factor code used a second time" },
    locked: { view: "failed", action: ACCOUNT_LOCKED_ACTION, label: "Account locked: too many wrong passwords", notAFailure: true },
    reset_asked: { view: "changes", action: "PASSWORD_RESET_REQUESTED", label: "Asked for a password reset link" },
    reset_done: { view: "changes", action: "PASSWORD_RESET_COMPLETED", label: "Set a new password from a reset link" },
    password_changed: { view: "changes", action: "PASSWORD_CHANGED", label: "Changed the password" },
    expired_changed: { view: "changes", action: "PASSWORD_CHANGED_AFTER_EXPIRY", label: "Changed an expired password" },
    reset_link_made: { view: "changes", action: "PASSWORD_RESET_TOKEN_ISSUED", label: "An admin made a password reset link" },
    temporary_password: { view: "changes", action: "USER_TEMPORARY_PASSWORD_SET", label: "An admin set a temporary password" },
    unlocked: { view: "changes", action: "ACCOUNT_UNLOCKED", label: "An admin unlocked the account" },
    two_factor_on: { view: "changes", action: "MFA_ENROLLED", label: "Turned on two-factor sign-in" },
    two_factor_off: { view: "changes", action: "MFA_DISABLED", label: "Turned off two-factor sign-in" },
    two_factor_reset: { view: "changes", action: "MFA_ADMIN_RESET", label: "An admin reset two-factor sign-in" },
};

/** The audit record types these actions are saved under: the index on record type narrows to them. */
export const SIGN_IN_ENTITY_TYPES = ["AUTH", "USER"] as const;
/** Password failures: the ones that count towards a lockout (login/route.ts). */
export const LOCKOUT_STAGES = ["password_compare", "missing_password"] as const;
/** This many failed sign-ins in the range is "repeated". */
export const REPEATED_FAILURES = 3;

const actionsOf = (view: "failed" | "changes", counted = false) => [...new Set(Object.values(SIGN_IN_REASONS).filter((reason) => reason.view === view && !(counted && reason.notAFailure)).map((reason) => reason.action))];
/** What counts as a failed sign-in in the figures and the chart. A lockout is not one more failure. */
export const FAILED_SIGN_IN_ACTIONS = actionsOf("failed", true);
/** What the "Failed" view lists: the failures, and the lockouts they led to. */
export const FAILED_VIEW_ACTIONS = actionsOf("failed");
export const SIGN_IN_CHANGE_ACTIONS = actionsOf("changes");

/** The key of what happened, for a stored action and step. A step this list doesn't know is still a failed sign-in. */
export function signInReasonKey(action: string, stage?: string | null): string {
    if (action === "SIGNED_IN") return "signed_in";
    const exact = Object.entries(SIGN_IN_REASONS).find(([, reason]) => reason.action === action && (reason.stage ?? null) === (reason.stage ? stage ?? null : null));
    if (exact) return exact[0];
    return action === "LOGIN_FAILED" ? "other_failed" : "other";
}

export function signInReasonLabel(key: string, options: { newAddress?: boolean } = {}): string {
    if (key === "signed_in") return options.newAddress ? "Signed in from a new address" : "Signed in";
    if (key === "other_failed") return "Sign-in failed";
    return SIGN_IN_REASONS[key]?.label ?? "Other";
}

export function signInKind(key: string): "failed" | "signed_in" | "changes" {
    if (key === "signed_in") return "signed_in";
    if (key === "other_failed") return "failed";
    return SIGN_IN_REASONS[key]?.view ?? "changes";
}

/** The reasons a person can filter by in a view. */
export function signInReasonOptions(view: SignInView): Array<{ value: string; label: string }> {
    return Object.entries(SIGN_IN_REASONS).filter(([, reason]) => view === "all" || reason.view === view).map(([value, reason]) => ({ value, label: reason.label }));
}

/**
 * What the audit part of the list must match for a view and an optional reason: whole actions, and
 * failed sign-ins at one step. `null` when the view has no audit part (plain sign-ins come from sessions).
 */
export function signInAuditMatch(view: SignInView, reason?: string | null): { actions: string[]; stage: string | null } | null {
    const chosen = reason ? SIGN_IN_REASONS[reason] : undefined;
    if (chosen) {
        if (view !== "all" && chosen.view !== view) return null;
        return { actions: [chosen.action], stage: chosen.stage ?? null };
    }
    if (view === "signed_in") return null;
    if (view === "failed") return { actions: FAILED_VIEW_ACTIONS, stage: null };
    if (view === "changes") return { actions: SIGN_IN_CHANGE_ACTIONS, stage: null };
    return { actions: [...FAILED_VIEW_ACTIONS, ...SIGN_IN_CHANGE_ACTIONS], stage: null };
}

/** Whether the list includes plain sign-ins (sessions). A reason always narrows to audit entries. */
export function signInIncludesSessions(view: SignInView, reason?: string | null): boolean {
    return !(reason && SIGN_IN_REASONS[reason]) && (view === "signed_in" || view === "all");
}

/**
 * The moments an account reached the lockout limit, worked out from its recorded password failures.
 * This is how lockouts were counted before they were saved (a lockout is its own audit line since the
 * release of 25 Dec 2026), and it still covers the days before a workspace's first saved lockout. The
 * count is kept for `windowMinutes` from the first failure, and at `maxAttempts` the account is locked
 * until that time is up (rate-limit.ts). While locked nothing more is recorded, so a window never holds
 * more failures than the limit.
 */
export function lockoutMoments(failures: ReadonlyArray<{ userId: string; at: string | Date }>, maxAttempts: number, windowMinutes: number): Array<{ userId: string; at: string }> {
    if (!(maxAttempts > 0) || !(windowMinutes > 0)) return [];
    const windowMs = windowMinutes * 60_000;
    const times = new Map<string, number[]>();
    for (const failure of failures) {
        const time = new Date(failure.at).getTime();
        if (!Number.isFinite(time)) continue;
        times.set(failure.userId, [...(times.get(failure.userId) ?? []), time]);
    }
    const moments: Array<{ userId: string; at: string }> = [];
    for (const [userId, list] of times) {
        list.sort((a, b) => a - b);
        let start = -Infinity;
        let count = 0;
        for (const time of list) {
            if (time >= start + windowMs) { start = time; count = 0; }
            count++;
            if (count === maxAttempts) moments.push({ userId, at: new Date(time).toISOString() });
        }
    }
    return moments;
}

/** Lockouts as a total and for each account, from a list of moments (saved, worked out, or both). */
export function tallyLockouts(moments: ReadonlyArray<{ userId: string; at: string | Date }>): { total: number; byUser: Map<string, { count: number; last: string }> } {
    const byUser = new Map<string, { count: number; last: string }>();
    for (const moment of moments) {
        const at = new Date(moment.at).toISOString();
        const seen = byUser.get(moment.userId);
        byUser.set(moment.userId, { count: (seen?.count ?? 0) + 1, last: seen && seen.last > at ? seen.last : at });
    }
    return { total: moments.length, byUser };
}

export function countLockouts(failures: ReadonlyArray<{ userId: string; at: string | Date }>, maxAttempts: number, windowMinutes: number): { total: number; byUser: Map<string, { count: number; last: string }> } {
    return tallyLockouts(lockoutMoments(failures, maxAttempts, windowMinutes));
}

/**
 * Where the Lockouts figure comes from, for the line under the figures: exact where lockouts are saved,
 * worked out for the days before the workspace's first saved one. `since` is already written the workspace's way.
 */
export function lockoutSourceNote(since: string | null, savedForWholeRange: boolean): string {
    if (!since) return "Each lockout is recorded when it happens. None has been recorded yet, so for these dates the figure is worked out from the failed sign-ins and that limit.";
    if (savedForWholeRange) return "Each lockout is recorded when it happens, so the figure is exact.";
    return `Each lockout is recorded when it happens: the figure is exact from ${since}. Before that it is worked out from the failed sign-ins and that limit.`;
}

/** A lockout worked out from the failures and the saved line of that same lockout are this close together. */
const SAME_LOCKOUT_MS = 60_000;

/**
 * Saved lockouts, plus the worked-out ones that have no saved line. The failures that led to a saved
 * lockout are recorded just before its line, so working them out would count that lockout twice.
 */
export function mergeLockouts(saved: ReadonlyArray<{ userId: string; at: string | Date }>, workedOut: ReadonlyArray<{ userId: string; at: string }>): Array<{ userId: string; at: string }> {
    const savedTimes = new Map<string, number[]>();
    for (const line of saved) savedTimes.set(line.userId, [...(savedTimes.get(line.userId) ?? []), new Date(line.at).getTime()]);
    const extra = workedOut.filter((moment) => {
        const time = new Date(moment.at).getTime();
        return !(savedTimes.get(moment.userId) ?? []).some((savedAt) => savedAt >= time - 1000 && savedAt <= time + SAME_LOCKOUT_MS);
    });
    return [...saved.map((line) => ({ userId: line.userId, at: new Date(line.at).toISOString() })), ...extra];
}

// ---- Export activity -----------------------------------------------------------------------------

/** Where an export is recorded: a queued export, a privacy request, or ("direct") a file sent to the browser at once. */
export type ExportSource = "export" | "privacy" | "direct";
export const PRIVACY_EXPORT_KEY = "PRIVACY";
export const EMAIL_ANALYTICS_KEY = "EMAIL_ANALYTICS";
/**
 * The audit lines that are a download in themselves: the record type and action each kind is saved under,
 * the file's format, what the page calls it and what it holds. The writer (src/lib/server/download-audit.ts)
 * and the Export activity page both read this one list.
 *
 * Owner decisions, 25 Dec 2026: (10) the five downloads that left no audit line get one: a dashboard tab as
 * PDF, a payout statement, a partner invoice, an import's report and an app's delivery log; (11) a
 * downloaded call recording is NOT on this page (its audit line, DOWNLOAD of TELEPHONY_RECORDING, is still
 * written and still in the audit log).
 */
export type DirectDownload = { entityType: string; action: string; format: string; label: string; holds: string | null };
export const DIRECT_DOWNLOADS = {
    [EMAIL_ANALYTICS_KEY]: { entityType: "COMMUNICATION_ANALYTICS", action: "EXPORT", format: "CSV", label: "Email campaign figures", holds: null },
    DASHBOARD_PDF: { entityType: "DASHBOARD_TAB", action: "EXPORT", format: "PDF", label: "Dashboards (PDF)", holds: "One dashboard tab" },
    PAYOUT_STATEMENT: { entityType: "PAYOUT", action: "DOWNLOAD", format: "CSV", label: "Payout statements", holds: "One payout's statement" },
    PARTNER_INVOICE: { entityType: "PARTNER_INVOICE", action: "DOWNLOAD", format: "PDF", label: "Partner invoices", holds: "One partner invoice" },
    IMPORT_REPORT: { entityType: "IMPORT_JOB", action: "DOWNLOAD", format: "CSV", label: "Import reports", holds: "One import's report, row by row" },
    APP_DELIVERIES: { entityType: "MARKETPLACE_APP", action: "EXPORT", format: "CSV", label: "App delivery logs", holds: "One app's delivery log" },
    MCP_ACTIVITY: { entityType: "MCP_ACTIVITY", action: "EXPORT", format: "CSV", label: "AI app activity", holds: null },
} as const satisfies Record<string, DirectDownload>;
export type DirectDownloadKey = keyof typeof DIRECT_DOWNLOADS;
const directDownload = (key: string): DirectDownload | undefined => (Object.prototype.hasOwnProperty.call(DIRECT_DOWNLOADS, key) ? DIRECT_DOWNLOADS[key as DirectDownloadKey] : undefined);
/** What one such download holds, in words ("One payout's statement"); null when the kind has dates instead. */
export const directDownloadHolds = (key: string): string | null => directDownload(key)?.holds ?? null;
const TABLE_PREFIX = "TABLE:";
const STORED_EXPORT_MODULES = ["LEADS", "OPPORTUNITIES", "ACTIVITIES", "TASKS", "PARTNERS", "PAYOUTS", "REPORTS", "FORMS", "AUDIT_LOGS", "USERS"] as const;

/** "What was exported" as one key: the export's module, a list exported as a table, or one of the two other sources. */
export function exportModuleKey(moduleName: string, filters?: Record<string, unknown> | null): string {
    if (moduleName === "REPORTS" && filters?.reportKind === "TABLE") return `${TABLE_PREFIX}${String(filters.table ?? "")}`;
    return moduleName;
}

export function exportModuleLabel(key: string): string {
    if (key === PRIVACY_EXPORT_KEY) return "One person's data (privacy request)";
    const direct = directDownload(key);
    if (direct) return direct.label;
    if (key.startsWith(TABLE_PREFIX)) return TABLE_EXPORT_LABELS[key.slice(TABLE_PREFIX.length) as TableExportKey] ?? "Other lists";
    return exportLabel(key);
}

/** The choices of the "What" filter. */
export const EXPORT_MODULE_OPTIONS: ReadonlyArray<{ value: string; label: string }> = [
    ...STORED_EXPORT_MODULES.map((value) => ({ value, label: exportModuleLabel(value) })),
    ...Object.keys(TABLE_EXPORT_LABELS).map((table) => ({ value: `${TABLE_PREFIX}${table}`, label: exportModuleLabel(`${TABLE_PREFIX}${table}`) })),
    { value: PRIVACY_EXPORT_KEY, label: exportModuleLabel(PRIVACY_EXPORT_KEY) },
    ...Object.keys(DIRECT_DOWNLOADS).map((value) => ({ value, label: exportModuleLabel(value) })),
];

/** How a "What" choice narrows the queued exports; `null` when it isn't a queued export at all. */
export function exportModuleFilter(key: string | null | undefined): { source: ExportSource | null; moduleName?: string; table?: string | null } {
    if (!key) return { source: null };
    if (key === PRIVACY_EXPORT_KEY) return { source: "privacy" };
    if (directDownload(key)) return { source: "direct", moduleName: key };
    if (key.startsWith(TABLE_PREFIX)) return { source: "export", moduleName: "REPORTS", table: key.slice(TABLE_PREFIX.length) };
    // Reports proper: without the lists that travel as a report table.
    return { source: "export", moduleName: key, table: key === "REPORTS" ? null : undefined };
}

export const EXPORT_STATUS_WORDS: Record<string, { label: string; tone: "neutral" | "info" | "success" | "warning" | "danger" }> = {
    PENDING_APPROVAL: { label: "Waiting for approval", tone: "warning" },
    QUEUED: { label: "Queued", tone: "neutral" },
    RUNNING: { label: "Running", tone: "info" },
    COMPLETED: { label: "Ready", tone: "success" },
    FAILED: { label: "Failed", tone: "danger" },
    CANCELLED: { label: "Cancelled", tone: "neutral" },
    REJECTED: { label: "Rejected", tone: "danger" },
    EXPIRED: { label: "File removed", tone: "neutral" },
    // A privacy request's own states.
    PENDING: { label: "Queued", tone: "neutral" },
    PROCESSING: { label: "Running", tone: "info" },
    PARTIAL: { label: "Partly done", tone: "warning" },
    // Email campaign figures, a dashboard PDF, a statement and the like: no export file is kept, the browser gets it at once.
    DOWNLOADED: { label: "Downloaded at once", tone: "success" },
};

/** One filter of an export, in words. A date is sent apart so the screen shows it the workspace's way. */
export type ExportFilterPart = { text: string; date?: string };
