// Where an application points back to: its student and the opportunity it came from.
export type ApplicationLink = { label: "Lead" | "Opportunity"; text: string; href: string };
export function applicationLinks(record: { leadId?: string | null; applicantName?: string | null; opportunityId?: string | null; opportunityTitle?: string | null }): ApplicationLink[] {
    const links: ApplicationLink[] = [];
    if (record.leadId) links.push({ label: "Lead", text: record.applicantName || "Applicant", href: `/dashboard/leads/${encodeURIComponent(record.leadId)}` });
    if (record.opportunityId) links.push({ label: "Opportunity", text: record.opportunityTitle || "Opportunity", href: `/dashboard/opportunities/${encodeURIComponent(record.opportunityId)}` });
    return links;
}
