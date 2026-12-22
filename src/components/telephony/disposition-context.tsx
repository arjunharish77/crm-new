"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { RecordDetailsList, leadDetailValues, opportunityDetailValues, useRecordLayout } from "@/components/records/record-details";
import type { Lead } from "@/types/leads";
import type { Opportunity } from "@/types/opportunities";

// Read-only lead / opportunity fields above Outcome on the Disposition form (owner decisions,
// 22 Dec 2026), as chosen in Settings › Calling › Outcomes › Shown above the outcome. Read through the
// normal record APIs, so the agent's field permissions apply; a record the agent can't open, or a
// failed read, simply shows nothing (the form still works).
export function DispositionContext({ open, leadId, opportunityId }: { open: boolean; leadId?: string | null; opportunityId?: string | null }) {
    const { layout, loaded } = useRecordLayout();
    const wantLead = layout.dispositionLead.length > 0;
    const wantOpportunity = layout.dispositionOpportunity.length > 0 && !!opportunityId;
    const { display } = useLeadStatuses({ enabled: open && wantLead });
    const [records, setRecords] = useState<{ lead: Lead | null; opportunity: Opportunity | null }>({ lead: null, opportunity: null });

    useEffect(() => {
        if (!open || !loaded || (!wantLead && !wantOpportunity)) return;
        let active = true;
        (async () => {
            let opportunity: Opportunity | null = null;
            let lead: Lead | null = null;
            if (opportunityId) opportunity = await apiFetch<Opportunity>(`/opportunities/${encodeURIComponent(opportunityId)}`).catch(() => null);
            const relatedLeadId = leadId || opportunity?.leadId || null;
            if (wantLead) lead = opportunity?.lead && opportunity.lead.id === relatedLeadId ? opportunity.lead : relatedLeadId ? await apiFetch<Lead>(`/leads/${encodeURIComponent(relatedLeadId)}`).catch(() => null) : null;
            if (active) setRecords({ lead, opportunity: wantOpportunity ? opportunity : null });
        })();
        return () => { active = false; };
    }, [open, loaded, wantLead, wantOpportunity, leadId, opportunityId]);

    const { lead, opportunity } = records;
    if (!lead && !opportunity) return null;
    return (
        <section aria-label="About this record" className="space-y-2 rounded-lg border bg-muted/40 px-3 py-2">
            {opportunity ? (
                <div>
                    <h3 className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Opportunity · {opportunity.title}</h3>
                    <RecordDetailsList objectType="OPPORTUNITY" keys={layout.dispositionOpportunity} customValues={opportunity.customFields} typeId={opportunity.opportunityTypeId} values={opportunityDetailValues(opportunity)} />
                </div>
            ) : null}
            {lead && wantLead ? (
                <div>
                    <h3 className="pt-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">Lead · {lead.name}</h3>
                    <RecordDetailsList objectType="LEAD" keys={layout.dispositionLead} customValues={lead.customFields} values={leadDetailValues(lead, { statusLabel: (status) => display(status).label })} />
                </div>
            ) : null}
        </section>
    );
}
