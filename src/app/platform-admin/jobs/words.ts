import { humanizeEnum } from "@/lib/display/status";

// Super Admin › Failed jobs (UI review 23 Dec 2026, K7): job names ("communications.reconcileCredits")
// and error codes ("CUSTOM_REPORT_NOT_FOUND") in plain words. The stored name and code stay on screen
// as small secondary text, because support searches the logs for them.

const ACRONYMS: Record<string, string> = { sla: "SLA", sms: "SMS", api: "API", ai: "AI", ml: "ML", csv: "CSV", pdf: "PDF", id: "ID", ses: "SES", otp: "OTP", sso: "SSO" };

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
