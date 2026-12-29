import type { StatusTone } from "@/lib/display/status";

type Status = { category?: string | null; isClosedStatus?: boolean } | null | undefined;

// The four stages of the settings page (Service desk, Statuses).
const CATEGORY_TONES: Record<string, StatusTone> = { OPEN: "info", PENDING: "accent", RESOLVED: "success", CLOSED: "neutral" };
/** The colour of a case's status. Its name, chosen by the workspace, is always on it. */
export const caseStatusTone = (status: Status): StatusTone => CATEGORY_TONES[String(status?.category ?? "").toUpperCase()] ?? (status?.isClosedStatus ? "success" : "neutral");

const PRIORITY_TONES: Record<string, StatusTone> = { Urgent: "danger", High: "warning", Medium: "info", Low: "neutral" };
export const casePriorityTone = (name: string | null | undefined): StatusTone => PRIORITY_TONES[name ?? ""] ?? "neutral";
