import { apiFetch } from "@/lib/api";
import type { SiteCharge, SiteProgramme } from "@/lib/portals/site-types";

// The calls behind what people sent in on a portal, and their questions (src/app/api/portals/submissions, messages).

export type SubmissionStatus = "IN_PROGRESS" | "WAITING_CONFIRM" | "WAITING_PAYMENT" | "SUBMITTED" | "REOPENED" | "WITHDRAWN" | "CLOSED";
export type ListState = "OPEN" | "IN_PROGRESS" | "WAITING_CONFIRM" | "WAITING_PAYMENT" | "SUBMITTED" | "REOPENED" | "WITHDRAWN" | "CLOSED" | "FILES" | "QUESTIONS" | "TROUBLE" | "ALL";
type Person = { id: string; name: string; email: string | null; phone: string | null };
export type SubmissionListRow = {
    id: string; number: number; portalId: string; portalName: string; packKey: string; title: string; formName: string; person: Person; status: SubmissionStatus; stage: string | null; progress: number; isTest: boolean;
    leadId: string | null; recordHref: string | null; ownerName: string | null; partnerName: string | null; newFiles: number; questions: number; hasTrouble: boolean; submittedAt: string | null; createdAt: string; updatedAt: string;
};
export type SubmissionsAnswer = { submissions: SubmissionListRow[]; counts: Partial<Record<ListState, number>>; total: number; page: number; pageSize: number; can: { manage: boolean; fill: boolean; signInLink: boolean } };
export type StaffFile = {
    id: string; fieldKey: string; fileName: string; label: string; byteSize: number; contentType: string; createdAt: string; reason: string | null; canOpen: boolean; inRecord: boolean;
    scanStatus: "WAITING" | "CLEAN" | "INFECTED" | "FAILED" | "NOT_SCANNED"; reviewStatus: "NEW" | "ACCEPTED" | "REFUSED";
};
export type SubmissionAnswer = {
    submission: {
        id: string; number: number; title: string; formName: string; packKey: string; words: { one: string; many: string }; portal: { id: string; name: string }; isTest: boolean; status: SubmissionStatus; stage: string | null; progress: number;
        submittedAt: string | null; createdAt: string; updatedAt: string; openSections: string[]; reopenNote: string | null; /** Paid, but it couldn't be sent in by itself: why. */ backNote: string | null; partnerName: string | null; confirmedAt: string | null;
        lead: { id: string; name: string | null; ownerName: string | null } | null; recordHref: string | null; trouble: { message: string } | null; waiting: boolean;
    };
    person: Person & { emailVerified: boolean; phoneVerified: boolean; status: "ACTIVE" | "BLOCKED"; createdAt: string };
    sections: Array<{ id: string; title: string; fields: Array<{ key: string; label: string; type: string; text: string | null; isHidden: boolean; /** Staff who filled it in for the person. */ filledBy: string | null }> }>;
    steps: Array<{ id: string; title: string }>;
    files: StaffFile[]; papers: Array<{ key: string; name: string; required: boolean; state: string; reason: string | null; hasFile: boolean }>; charges: SiteCharge[];
    events: Array<{ id: string; kind: string; actorKind: "PERSON" | "PARTNER" | "STAFF" | "SYSTEM"; actorName: string | null; details: Record<string, unknown>; createdAt: string }>;
    interviews: { shown: boolean; canBook: boolean }; can: { manage: boolean; fill: boolean; signInLink: boolean; export: boolean }; /** Why they can't look at the portal as this person; null: they can. */ noView: string | null;
};
export type ConversationRow = { accountId: string; submissionId: string | null; portalId: string; portalName: string; from: "PERSON" | "STAFF"; body: string; createdAt: string; caseId: string | null; number: number | null; title: string | null; unread: number; person: Omit<Person, "id"> };
export type ConversationAnswer = { portalId: string; person: Omit<Person, "id">; caseId: string | null; messages: Array<{ id: string; from: "PERSON" | "STAFF"; authorName: string | null; body: string; createdAt: string }> };
/** A link that still works, without the link itself. */
export type SignInLinkState = { link: { createdAt: string; createdByName: string; expiresAt: string } | null; hours: number };
export type MadeLink = { url: string; expiresAt: string; accountId: string };
export type FillChoices = { words: { one: string }; forms: Array<{ id: string; name: string }>; programmes: SiteProgramme[] | null };

const json = (method: string, body: unknown = {}): RequestInit => ({ method, body: JSON.stringify(body) });
const at = (id: string, rest = "") => `/portals/submissions/${encodeURIComponent(id)}${rest}`;
export const submissionPath = at;
const listOf = (path: string) => (params: Record<string, string | null>) => { const search = new URLSearchParams(Object.entries(params).filter((entry): entry is [string, string] => !!entry[1])).toString(); return `/portals/${path}${search ? `?${search}` : ""}`; };
export const submissionsPath = listOf("submissions"), conversationsPath = listOf("messages");
export const conversationPath = (accountId: string, submissionId: string | null) => `/portals/messages?accountId=${encodeURIComponent(accountId)}${submissionId ? `&submissionId=${encodeURIComponent(submissionId)}` : ""}`;
export const fileHref = (id: string, fileId: string) => `/api${at(id, `/files/${encodeURIComponent(fileId)}`)}`;
/** Saves a submission as a PDF; a refusal shows as a message. */
export async function savePdf(id: string) {
    const response = await fetch(`/api${at(id, "/pdf")}`);
    if (!response.ok) throw new Error((await response.json().catch(() => null))?.message || "The PDF couldn't be made. Try again.");
    const url = URL.createObjectURL(await response.blob()), anchor = document.createElement("a");
    anchor.href = url; anchor.download = /filename="([^"]+)"/.exec(response.headers.get("Content-Disposition") ?? "")?.[1] ?? "submission.pdf"; anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
export const signInLinkPath = (accountId: string) => `/portals/accounts/${encodeURIComponent(accountId)}/sign-in-link`;
export const fillPath = (portalId: string) => `/portals/${encodeURIComponent(portalId)}/fill`;
export const submissionsApi = {
    reopen: (id: string, input: { sections: string[]; note: string }) => apiFetch<SubmissionAnswer>(at(id, "/reopen"), json("POST", input)),
    review: (id: string, fileId: string, input: { accept: boolean; reason?: string }) => apiFetch<SubmissionAnswer>(at(id, `/files/${encodeURIComponent(fileId)}`), json("POST", input)),
    retry: (id: string) => apiFetch<SubmissionAnswer>(at(id, "/retry"), json("POST")),
    close: (id: string, closed: boolean) => apiFetch<SubmissionAnswer>(at(id), json("PATCH", { closed })),
    block: (accountId: string, blocked: boolean) => apiFetch(`/portals/accounts/${encodeURIComponent(accountId)}`, json("PATCH", { blocked })),
    makeLink: (accountId: string) => apiFetch<MadeLink>(signInLinkPath(accountId), json("POST")),
    makeLinkForLead: (portalId: string, leadId: string) => apiFetch<MadeLink>(`/portals/${encodeURIComponent(portalId)}/sign-in-link`, json("POST", { leadId })),
    cancelLink: (accountId: string) => apiFetch(signInLinkPath(accountId), { method: "DELETE" }),
    /** Both answer with an address on the portal that works once, for two minutes. */
    view: (id: string) => apiFetch<{ url: string }>(at(id, "/view"), json("POST")),
    fill: (id: string) => apiFetch<{ url: string }>(at(id, "/fill"), json("POST")),
    startFor: (portalId: string, input: Record<string, string | null>) => apiFetch<{ url: string }>(fillPath(portalId), json("POST", input)),
    answer: (input: { accountId: string; submissionId: string | null; body: string; requestKey: string }) => apiFetch<ConversationAnswer>("/portals/messages", json("POST", input)),
};
