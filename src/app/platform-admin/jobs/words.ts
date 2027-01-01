import { humanizeEnum } from "@/lib/display/status";

// Super Admin › Failed jobs (UI review 23 Dec 2026, K7): job names ("communications.reconcileCredits")
// and error codes ("CUSTOM_REPORT_NOT_FOUND") in plain words. The stored name and code stay on screen
// as small secondary text, because support searches the logs for them.

const ACRONYMS: Record<string, string> = { sla: "SLA", sms: "SMS", api: "API", ai: "AI", ml: "ML", csv: "CSV", pdf: "PDF", id: "ID", ses: "SES", otp: "OTP", sso: "SSO", mcp: "MCP" };

function words(value: string) {
    return value
        .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
        .replace(/[_\-\s]+/g, " ")
        .trim()
        .toLowerCase()
        .split(" ")
        .filter(Boolean)
        .map((word) => ACRONYMS[word] ?? word)
        .join(" ");
}

const capitalise = (value: string) => (value ? value.charAt(0).toUpperCase() + value.slice(1) : value);

/** "communications.reconcileCredits" -> "Communications: reconcile credits". */
export function jobLabel(name: string | null | undefined): string {
    const parts = String(name ?? "").trim().split(/[.:/]+/).filter(Boolean);
    if (!parts.length) return "Background job";
    const area = capitalise(words(parts[0]));
    const task = words(parts.slice(1).join(" "));
    return task ? `${area}: ${task}` : area;
}

const CODE = /^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/;

/** The error in words, and the code it came from when the stored message is (or starts with) a code. */
export function errorWords(message: string | null | undefined): { text: string; code: string | null } {
    const raw = String(message ?? "").trim();
    if (!raw) return { text: "No error message was recorded", code: null };
    if (CODE.test(raw)) return { text: humanizeEnum(raw), code: raw };
    const match = /^([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)\s*[:\-–]\s*([\s\S]+)$/.exec(raw);
    if (match) return { text: capitalise(match[2].trim()), code: match[1] };
    return { text: raw, code: null };
}

// Pausing a queue (job-queue-pause.ts): what waits while it is paused, in plain words. Worked out from
// the names of the jobs on the queue ("communications.processDue" -> its first part), so a new job shows
// up here by itself; a part with no entry is shown in its own words.
const AREA_WORDS: Record<string, string> = {
    communications: "workspace email and messages (sending, bounces, campaigns, clean-up)",
    whatsapp: "WhatsApp",
    webhooks: "webhooks",
    tasks: "task reminders and deadlines",
    nba: "next best actions",
    voiceBots: "voice bots",
    firstCalls: "first calls to new leads",
    notifications: "alerts to platform admins",
    applications: "application reminders",
    automation: "automations",
    journeys: "journeys",
    marketing: "campaign launches",
    dataQuality: "data quality scans",
    marketplace: "connected apps",
    telephony: "call recording clean-up",
    retention: "data retention",
    archive: "the recycle bin and archive clean-up",
    housekeeping: "clean-up",
    mcp: "clean-up and reminders for AI apps",
    transfers: "recovery of stuck imports and exports",
    cases: "case deadlines, surveys and alerts",
    internalTickets: "deadlines and closing of internal tickets",
    portals: "portals (records, file checks, reminders, web addresses)",
    portalPayments: "portal payments (checks with the gateways, refunds, late fees, news)",
    modules: "module trials and health checks",
    metrics: "metric snapshots",
    reports: "scheduled reports",
    exports: "exports",
    imports: "imports",
    entries: "messages and calls after form entries: what waits, and limits of a day",
    leadSources: "leads and ad costs from Meta, Google and agencies",
    bookings: "booking pages: reminders and booked calls",
    adResults: "results told to Meta and Google",
    scoring: "lead scoring",
    targets: "progress on targets",
    workspaceLinks: "the daily check that records stay in their own workspace",
};

/** The first parts of job names that have words above (a test checks every job in the registry has one). */
export const QUEUE_WORK_AREAS: readonly string[] = Object.keys(AREA_WORDS);

/** "communications.processDue", "tasks.processReminders" -> ["workspace email and messages (...)", "task reminders and deadlines"]. */
export function queueWork(jobNames: readonly string[]): string[] {
    const areas = [...new Set(jobNames.map((name) => String(name).split(".")[0]).filter(Boolean))];
    return areas.map((area) => AREA_WORDS[area] ?? words(area));
}

// What is special about pausing this queue, beyond "its jobs wait".
const QUEUE_CAUTION: Record<string, string> = {
    realtime: "Bounces and complaints are not handled while it is paused, but email already handed over for sending keeps going out: for more than a short pause, also use the Communications emergency stop.",
    operational: "The email reputation guard and alerts to platform admins don't run while it is paused.",
};

/** The text of the question before a pause. */
export function pauseQuestion(queue: string, jobNames: readonly string[]): string {
    const work = queueWork(jobNames);
    return [
        "Jobs that are running finish. Nothing new starts until someone resumes the queue; scheduled jobs run once when it is resumed.",
        work.length ? `Waits meanwhile: ${work.join(", ")}.` : "",
        QUEUE_CAUTION[queue] ?? "",
        "Sign-in, password and security emails are not affected. Monitoring reports the pause until the queue is resumed.",
    ].filter(Boolean).join(" ");
}

const PAUSE_ERRORS: Record<string, string> = {
    INVALID_INPUT: "Give a reason of at least 5 characters.",
    CONFIRMATION_MISMATCH: "The confirmation text didn't match.",
    QUEUE_UNCHANGED: "The queue is already in that state. The list has been refreshed.",
    QUEUE_STORE_UNAVAILABLE: "Redis isn't answering, so the queue couldn't be changed. Nothing was changed; try again.",
    RATE_LIMITED: "Too many changes in a short time. Wait a few minutes.",
    FORBIDDEN: "Only active platform admins can do this.",
};

export function pauseErrorText(caught: unknown): string {
    const code = (caught as { body?: { code?: string } })?.body?.code;
    return (code && PAUSE_ERRORS[code]) || "Something went wrong. Try again.";
}
