import { NEWS_KINDS, type NewsKind } from "@/lib/portals/news";
import type { StaffFile, SubmissionAnswer, SubmissionStatus } from "./submissions-api";

type Tone = "neutral" | "info" | "success" | "warning" | "danger";
export const STATUS_WORDS: Record<SubmissionStatus, { label: string; tone: Tone }> = {
    IN_PROGRESS: { label: "Being filled in", tone: "neutral" }, WAITING_CONFIRM: { label: "Waits for the person", tone: "warning" }, WAITING_PAYMENT: { label: "Waits for a payment", tone: "warning" }, SUBMITTED: { label: "Sent in", tone: "info" },
    REOPENED: { label: "Opened again", tone: "warning" }, WITHDRAWN: { label: "Withdrawn", tone: "neutral" }, CLOSED: { label: "Closed", tone: "neutral" },
};
/** Where a file stands: the virus check first, then what staff said about it. */
export function fileState(file: Pick<StaffFile, "scanStatus" | "reviewStatus">): { label: string; tone: Tone } {
    if (file.scanStatus === "INFECTED") return { label: "Virus found", tone: "danger" };
    if (file.scanStatus === "FAILED") return { label: "Couldn't be checked", tone: "danger" };
    if (file.scanStatus === "WAITING") return { label: "Being checked", tone: "neutral" };
    return file.reviewStatus === "ACCEPTED" ? { label: "Accepted", tone: "success" } : file.reviewStatus === "REFUSED" ? { label: "Sent back", tone: "warning" } : { label: "To look at", tone: "info" };
}
const MONEY: Record<string, string> = { CHARGED: "New fee", PAYMENT_FAILED: "A payment failed", LATE: "Fee is late", WAIVED: "Fee waived", REFUND_ASKED: "Refund asked for", REVIEW: "A payment needs a look", NOT_CONFIGURED: "No payment company is connected" };
const text = (value: unknown) => (typeof value === "string" ? value : "");
export function eventWords({ kind, details, actorKind }: Pick<SubmissionAnswer["events"][number], "kind" | "details" | "actorKind">): { title: string; note?: string } {
    const file = text(details.fileName), named = (words: string) => (file ? `${words}: ${file}` : words);
    switch (kind) {
        case "STARTED": return { title: "Started" };
        case "SUBMITTED": return { title: "Sent in" };
        case "SUBMITTED_AGAIN": return { title: "Sent in again" };
        case "WAITING_CONFIRM": return { title: actorKind === "STAFF" ? "Filled in for the person, who has to confirm it" : "Filled in by the partner, waits for the person" };
        case "STAFF_FILLED": return { title: "Answers filled in for the person", note: Array.isArray(details.fields) ? details.fields.filter((name) => typeof name === "string").join(", ") || undefined : undefined };
        case "STAFF_LOOKED": return { title: "Looked at the portal as this person" };
        case "WAITING_PAYMENT": return { title: "Complete, goes in by itself once it is paid" };
        case "TAKEN_BACK": return { title: "Taken back to change something" };
        case "SENT_BACK": return { title: "Paid, but it couldn't be sent in by itself", note: text(details.reason) || undefined };
        case "CONFIRMED": return { title: "Confirmed by the person" };
        case "WITHDRAWN": return { title: "Withdrawn" };
        case "REOPENED": return { title: "Opened again", note: text(details.note) || undefined };
        case "CLOSED": return { title: "Closed" };
        case "STAGE": return { title: `Stage: ${text(details.name)}` };
        case "REMINDER": return { title: "Reminder sent" };
        case "FILE_UPLOADED": return { title: named("File uploaded") };
        case "FILE_REMOVED": return { title: named("File removed") };
        case "FILE_ACCEPTED": return { title: named("File accepted") };
        case "FILE_REFUSED": return { title: named("File sent back"), note: text(details.reason) || undefined };
        case "FILE_UNSAFE": return { title: named("File refused by the virus check") };
        case "PAID": return { title: `Paid ${text(details.amount)}: ${text(details.name)}` };
        case "REFUNDED": return { title: `Returned ${text(details.amount)}: ${text(details.name)}` };
        case "PAYMENT": return { title: `${MONEY[text(details.event)] ?? "Fee changed"}: ${text(details.name)}` };
        case "SYNC_FAILED": return { title: "The record in the CRM couldn't be made", note: text(details.message) || undefined };
        case "INTERVIEW_BOOKED": return { title: "Interview booked", note: text(details.note) || undefined };
        case "INTERVIEW_MOVED": return { title: "Interview moved", note: text(details.note) || undefined };
        case "INTERVIEW_CANCELLED": return { title: "Interview cancelled", note: text(details.note) || undefined };
        case "INTERVIEW_DONE": return { title: "Interview held" };
        case "INTERVIEW_MISSED": return { title: "Interview missed" };
        case "PDF_MADE": return { title: "Saved as a PDF" };
        case "NEWS": return { title: `${details.channel === "SMS" ? "SMS" : "WhatsApp message"} ${details.sent === true ? "sent" : "not sent"}: ${NEWS_KINDS[text(details.news) as NewsKind]?.label ?? "News"}`, note: text(details.reason) || undefined };
        default: return { title: "Change" };
    }
}
export const PAPER_STATES: Record<string, { label: string; tone: Tone }> = { MISSING: { label: "Not sent", tone: "neutral" }, CHECKING: { label: "Being checked", tone: "neutral" }, SENT: { label: "To look at", tone: "info" }, ACCEPTED: { label: "Accepted", tone: "success" }, REFUSED: { label: "Sent back", tone: "warning" }, EXPIRED: { label: "Expired", tone: "warning" } };
export const ACTOR_WORDS = { PERSON: "the person", PARTNER: "the partner", STAFF: "a colleague", SYSTEM: "" } as const;
