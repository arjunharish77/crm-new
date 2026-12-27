import { CLOSED_LEAD, CLOSED_OPPORTUNITY } from "@/lib/closed-links";

// Where an application points back to: its student and the opportunity it came from. `href` is null for one this person can't open.
export type ApplicationLink = { label: "Lead" | "Opportunity"; text: string; href: string | null };
export function applicationLinks(record: { leadId?: string | null; applicantName?: string | null; opportunityId?: string | null; opportunityTitle?: string | null; leadClosed?: boolean; opportunityClosed?: boolean }): ApplicationLink[] {
    const links: ApplicationLink[] = [];
    if (record.leadId) links.push({ label: "Lead", text: record.applicantName || (record.leadClosed ? CLOSED_LEAD : "Applicant"), href: record.leadClosed ? null : `/dashboard/leads/${encodeURIComponent(record.leadId)}` });
    if (record.opportunityId) links.push({ label: "Opportunity", text: record.opportunityClosed ? CLOSED_OPPORTUNITY : record.opportunityTitle || "Opportunity", href: record.opportunityClosed ? null : `/dashboard/opportunities/${encodeURIComponent(record.opportunityId)}` });
    return links;
}
