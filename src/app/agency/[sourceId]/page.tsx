import type { Metadata } from "next";
import { AgencyApp } from "@/components/capture/agency/agency-app";

// An agency's own page (docs/crm/LEAD_SOURCES_PLAN.md): it uploads leads and sees what became of them. Its people sign in
// with an emailed link and are no users of the CRM. Until then the page says nothing about the workspace.
export const metadata: Metadata = { title: { absolute: "Your leads" }, robots: { index: false, follow: false }, referrer: "no-referrer" };

export default async function AgencyPage({ params }: { params: Promise<{ sourceId: string }> }) {
    return <AgencyApp sourceId={(await params).sourceId} />;
}
