// The record on screen, for "create from here". Shared by the header's Create menu and
// the command palette's create commands, so both derive the same context the same way.
// Client-safe: no server imports.
export type ContextRecordKind = "lead" | "opportunity" | "case" | "application";
export type ContextualRecord = { kind: ContextRecordKind; id: string };
export type RecordDefaults = {
    leadId?: string;
    opportunityId?: string;
    caseId?: string;
    applicationId?: string;
    ownerId?: string;
    requesterName?: string;
    requesterEmail?: string;
    requesterPhone?: string;
};

const PAGES: Array<[ContextRecordKind, RegExp]> = [
    ["lead", /^\/dashboard\/leads\/([^/]+)$/],
    ["opportunity", /^\/dashboard\/opportunities\/([^/]+)$/],
    ["case", /^\/dashboard\/cases\/([^/]+)$/],
    ["application", /^\/dashboard\/applications\/([^/]+)$/],
];
// Static pages that share a record page's URL shape.
const STATIC_SEGMENTS = new Set(["numbering"]);

function safeDecode(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function contextualRecord(pathname: string | null | undefined): ContextualRecord | null {
    if (!pathname) return null;
    for (const [kind, pattern] of PAGES) {
        const match = pathname.match(pattern);
        if (match && !STATIC_SEGMENTS.has(match[1])) return { kind, id: safeDecode(match[1]) };
    }
    return null;
}

// The id in the URL only (kept for callers that don't load the record).
export function contextualRecordDefaults(pathname: string | null | undefined): { leadId?: string; opportunityId?: string } {
    const record = contextualRecord(pathname);
    if (record?.kind === "lead") return { leadId: record.id };
    if (record?.kind === "opportunity") return { opportunityId: record.id };
    return {};
}

const API: Record<ContextRecordKind, string> = { lead: "/leads", opportunity: "/opportunities", case: "/cases", application: "/applications" };
export function recordContextPath(record: ContextualRecord): string {
    return `${API[record.kind]}/${encodeURIComponent(record.id)}`;
}

function text(value: unknown): string | undefined {
    return typeof value === "string" && value.trim() ? value : undefined;
}

function compact(defaults: RecordDefaults): RecordDefaults {
    return Object.fromEntries(Object.entries(defaults).filter(([, value]) => value !== undefined)) as RecordDefaults;
}

// What a "create" started on this record should be filled with. Only values the API returned
// (masked fields come back null and are left out).
export function expandRecordDefaults(record: ContextualRecord, loaded: unknown): RecordDefaults {
    const row = (loaded && typeof loaded === "object" ? loaded : {}) as Record<string, any>;
    if (record.kind === "lead") {
        return compact({ leadId: record.id, ownerId: text(row.ownerId), requesterName: text(row.name), requesterEmail: text(row.email), requesterPhone: row.phoneReviewReason ? undefined : text(row.phone) });
    }
    if (record.kind === "opportunity") {
        const lead = (row.lead && typeof row.lead === "object" ? row.lead : {}) as Record<string, unknown>;
        return compact({ opportunityId: record.id, leadId: text(row.leadId), ownerId: text(row.ownerId), requesterName: text(lead.name), requesterEmail: text(lead.email), requesterPhone: lead.phoneReviewReason ? undefined : text(lead.phone) });
    }
    if (record.kind === "case") {
        return compact({ caseId: record.id, leadId: text(row.relatedLeadId), opportunityId: text(row.relatedOpportunityId), requesterName: text(row.requesterName), requesterEmail: text(row.requesterEmail), requesterPhone: text(row.requesterPhone) });
    }
    return compact({ applicationId: record.id, leadId: text(row.leadId), opportunityId: text(row.opportunityId), ownerId: text(row.ownerId) });
}
