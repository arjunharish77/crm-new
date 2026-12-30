import { apiFetch } from "@/lib/api";
import type { DocumentIssue, PortalDocument } from "@/lib/portals/document";
import type { DueWhen } from "@/lib/portals/payments";
import type { PortalProblem } from "@/lib/portals/problems";
import type { PortalSettings } from "@/lib/portals/settings";

// The calls behind the Portals screens (src/app/api/portals). Problems come back as errors with `.status` and `.body`.

export type PortalCan = { build: boolean; manage: boolean; publishLive: boolean };
export type PortalStatus = "ACTIVE" | "PAUSED" | "ARCHIVED";
export type PortalRow = {
    id: string; name: string; packKey: string; status: PortalStatus; draftUpdatedAt: string; draftUpdatedBy: string | null;
    liveVersion: number | null; stagingVersion: number | null; liveAddress: string | null; stagingAddress: string | null; openSubmissions: number; submissions: number;
};
export type PortalVersionRef = { id: string; number: number; createdAt: string };
export type PortalAsset = { id: string; kind: "IMAGE" | "FONT" | "DOCUMENT"; name: string; alt: string; contentType: string; byteSize: number; width: number | null; height: number | null; url: string };
export type PortalInfo = {
    id: string; name: string; packKey: string; status: PortalStatus; settings: PortalSettings; draft: PortalDocument; draftRevision: number;
    draftUpdatedAt: string; draftUpdatedBy: string | null; draftUpdatedVia: string; staging: PortalVersionRef | null; live: PortalVersionRef | null;
};
export type PortalAnswer = { portal: PortalInfo; assets: PortalAsset[]; can: PortalCan };
export type PortalVersion = { id: string; number: number; note: string | null; createdAt: string; createdBy: string | null; via: string; isLive: boolean; isStaging: boolean };
export type PortalLogEntry = { id: string; action: string; version: number | null; actor: string | null; details?: Record<string, unknown> | null; createdAt: string };
export type PortalEnvironment = "STAGING" | "LIVE";
export type PortalDomain = {
    id: string; environment: PortalEnvironment; hostname: string; status: "WAITING" | "CONNECTED" | "PROBLEM"; isMain: boolean;
    records: Array<{ type: string; name: string; value: string }>; checkedAt: string | null; lastError: string | null;
};
export type DomainsAnswer = { domains: PortalDomain[]; ready?: boolean };
export type PortalTester = { id: string; name: string; email: string | null; phone: string | null; createdAt?: string };
export type PortalComment = { id: string; body: string; pageId: string | null; nodeId: string | null; authorId: string | null; authorName: string; createdAt: string; resolvedAt: string | null };
export type TemplateKind = "PORTAL" | "PAGE" | "SECTION";
export type PortalTemplate = { id: string; kind: TemplateKind; name: string; description: string | null; packKey: string | null; content?: unknown; createdAt?: string };
type Named = { id: string; name: string };
export type NewsTemplate = { id: string; name: string; text: string; fields: Array<{ key: string; label: string }>; numbers?: Named[]; note?: string };
export type PortalOptions = {
    programmes: Array<Named & { university?: string | null; intakes?: Named[]; stages?: Named[]; documents?: Named[] }>;
    opportunityTypes: Array<Named & { stages: Named[]; allStages?: Named[] }>;
    statuses: Named[]; users: Named[]; senders: Array<{ id: string; name: string | null; address: string }>;
    smsTemplates: Named[]; whatsappTemplates: Named[]; caseCategories: Named[];
    /** The workspace's own lead fields an answer can go to. */
    leadFields?: Array<{ key: string; label: string; type?: string }>;
    /** The same for the record a portal makes: an application or an opportunity. */
    recordFields?: Record<"application" | "opportunity", Array<{ key: string; label: string; type?: string; program?: string | null }>>;
    /** Active fees, of this portal or of all. A step of a form can wait for one. */
    fees?: Array<Named & { dueWhen: DueWhen; portalId: string | null }>;
    /** Partners with a login of their own, for the link they share; only for people who may change the settings. */
    partners?: Named[];
    /** Templates for news by SMS and WhatsApp, with their blanks. */
    news?: Record<"sms" | "whatsapp", NewsTemplate[]>;
    ready: { whatsapp: boolean; /** WhatsApp is on: news can go out. `whatsapp` is about sign-in codes. */ whatsappNews?: boolean; sms: boolean; email: boolean; uploads: boolean; domains: boolean; serviceDesk: boolean };
};
export type SavedDraft = { revision: number; updatedAt: string; document: PortalDocument };
export type DraftConflict = { by: string | null; at: string | null; revision: number };

const json = (method: string, body?: unknown): RequestInit => ({ method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const at = (id: string, rest = "") => `/portals/${encodeURIComponent(id)}${rest}`;

export const portalApi = {
    list: () => apiFetch<{ portals: PortalRow[]; can: PortalCan }>("/portals"),
    create: (input: { name: string; packKey: string; look?: string; templateId?: string; copyOf?: string }) => apiFetch<{ id: string }>("/portals", json("POST", input)),
    get: (id: string) => apiFetch<PortalAnswer>(at(id)),
    change: (id: string, input: { name?: string; settings?: PortalSettings; status?: "ACTIVE" | "PAUSED" }) => apiFetch<PortalAnswer>(at(id), json("PATCH", input)),
    remove: (id: string) => apiFetch(at(id), json("DELETE")),
    saveDraft: (id: string, input: { document: PortalDocument; baseRevision: number; force?: boolean }) => apiFetch<SavedDraft>(at(id, "/draft"), json("PUT", input)),
    problems: (id: string) => apiFetch<{ problems: PortalProblem[] }>(at(id, "/problems")),
    versions: (id: string) => apiFetch<{ versions: PortalVersion[]; log: PortalLogEntry[] }>(at(id, "/versions")),
    version: (id: string, versionId: string) => apiFetch<{ number?: number; document: PortalDocument }>(at(id, `/versions/${encodeURIComponent(versionId)}`)),
    publish: (id: string, input: { to: PortalEnvironment; versionId?: string; note?: string; baseRevision?: number }) => apiFetch<{ version: PortalVersionRef }>(at(id, "/publish"), json("POST", input)),
    restore: (id: string, versionId: string) => apiFetch<SavedDraft>(at(id, "/restore"), json("POST", { versionId })),
    changeAsset: (id: string, assetId: string, input: { name?: string; alt?: string }) => apiFetch<PortalAsset>(at(id, `/assets/${assetId}`), json("PATCH", input)),
    removeAsset: (id: string, assetId: string) => apiFetch(at(id, `/assets/${assetId}`), json("DELETE")),
    link: (id: string, input: { kind: "PREVIEW" | "UPLOAD"; versionId?: string }) => apiFetch<{ url: string; expiresAt: string }>(at(id, "/links"), json("POST", input)),
    domains: (id: string) => apiFetch<DomainsAnswer>(at(id, "/domains")),
    addDomain: (id: string, input: { environment: PortalEnvironment; hostname: string }) => apiFetch<DomainsAnswer>(at(id, "/domains"), json("POST", input)),
    checkDomain: (id: string, domainId: string) => apiFetch<DomainsAnswer>(at(id, `/domains/${domainId}`), json("POST", {})),
    mainDomain: (id: string, domainId: string) => apiFetch<DomainsAnswer>(at(id, `/domains/${domainId}`), json("PATCH", {})),
    removeDomain: (id: string, domainId: string) => apiFetch<DomainsAnswer>(at(id, `/domains/${domainId}`), json("DELETE")),
    testers: (id: string) => apiFetch<{ testers: PortalTester[] }>(at(id, "/testers")),
    addTester: (id: string, input: { name: string; email?: string; phone?: string }) => apiFetch<{ testers: PortalTester[] }>(at(id, "/testers"), json("POST", input)),
    removeTester: (id: string, testerId: string) => apiFetch<{ testers: PortalTester[] }>(at(id, `/testers/${testerId}`), json("DELETE")),
    comments: (id: string) => apiFetch<{ comments: PortalComment[] }>(at(id, "/comments")),
    addComment: (id: string, input: { body: string; pageId?: string; nodeId?: string }) => apiFetch<{ comments: PortalComment[] }>(at(id, "/comments"), json("POST", input)),
    resolveComment: (id: string, commentId: string, resolved: boolean) => apiFetch<{ comments: PortalComment[] }>(at(id, `/comments/${commentId}`), json("PATCH", { resolved })),
    templates: () => apiFetch<{ templates: PortalTemplate[] }>("/portals/templates"),
    addTemplate: (input: { kind: TemplateKind; name: string; description?: string; content: unknown; packKey?: string }) => apiFetch("/portals/templates", json("POST", input)),
    removeTemplate: (templateId: string) => apiFetch(`/portals/templates/${templateId}`, json("DELETE")),
    options: (pack: string) => apiFetch<PortalOptions>(`/portals/options?pack=${encodeURIComponent(pack)}`),

    /** apiFetch always sends JSON, so a file goes by itself. */
    async upload(id: string, file: File, kind: PortalAsset["kind"], alt = ""): Promise<PortalAsset> {
        const form = new FormData();
        form.set("file", file); form.set("kind", kind); form.set("alt", alt);
        const response = await fetch(`/api${at(id, "/assets")}`, { method: "POST", body: form, credentials: "same-origin" })
            .catch(() => { throw new Error("The file couldn't be sent. Check your connection and try again."); });
        const answer = await response.json().catch(() => null) as { asset?: PortalAsset; message?: string } | null;
        if (!response.ok || !answer?.asset) throw new Error(answer?.message || "The file couldn't be added. Try again.");
        return answer.asset;
    },
};

export type PortalApiError = Error & { status?: number; body?: { message?: string; code?: string; fields?: Record<string, string>; issues?: DocumentIssue[]; problems?: PortalProblem[] } & Partial<DraftConflict> };
/** What went wrong, in words a person can use. */
export const saidBy = (error: unknown, fallback = "Something went wrong. Try again."): string => (error as PortalApiError)?.body?.message || (error as Error)?.message || fallback;
export const fieldErrors = (error: unknown): Record<string, string> => (error as PortalApiError)?.body?.fields ?? {};
export const assetBaseOf = (id: string) => `/api/portals/${id}/assets`;

export const fileSize = (bytes: number) => bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
