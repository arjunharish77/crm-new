"use client";

import { useState } from "react";
import { useParams } from "next/navigation";
import { HoverLink } from "@/components/common/hover-link";
import { toast } from "sonner";
import { CustomFieldList } from "@/components/common/custom-field-list";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { PhoneText } from "@/components/common/phone-text";
import { DescriptionList } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { OwnerControl } from "@/components/detail-shell/owner-control";
import { OpportunityStageHistoryList } from "@/components/opportunities/opportunity-stage-history";
import { useStageMove } from "@/components/opportunities/stage-move-dialog";
import { StagePath } from "@/components/opportunities/stage-path";
import { StageTimeNote } from "@/components/opportunities/stage-time-note";
import { ContactLines, hasPhone, type RecordContact } from "@/components/records/page/contact-lines";
import { RecordPageFrame, recordPageInstead } from "@/components/records/page/record-page-frame";
import { useRecordPage } from "@/components/records/page/use-record-page";
import { opportunityDetailValues, RecordDetailsList } from "@/components/records/record-details";
import { apiFetch } from "@/lib/api";
import { CLOSED_LEAD } from "@/lib/closed-links";
import { formatWorkspaceDate, formatWorkspaceDateTime, isPastDate } from "@/lib/date-format";
import { formatMoney } from "@/lib/display/format";
import { statusDisplay } from "@/lib/display/status";
import type { Opportunity, OpportunityStageHistory, StageDefinition } from "@/types/opportunities";

const EditOpportunityDialog = lazyWindow(() => import("../edit-opportunity-dialog").then((loaded) => loaded.EditOpportunityDialog));

const nameOf = (opportunity: Opportunity) => opportunity.title;

// Every opportunity has a page of its own: nothing of the one before it stays.
export default function OpportunityDetailPage() {
    const { id } = useParams<{ id: string }>();
    return <OpportunityPage key={id} opportunityId={id} />;
}

// What an opportunity has and a lead hasn't: the stage path under the header (UI/UX plan decision 23, §10.5 and §11.4;
// Won and Lost ask for a reason, kept on the stage history) and its lead. The rest is the page of every record
// (components/records/page).
function OpportunityPage({ opportunityId }: { opportunityId: string }) {
    const page = useRecordPage<Opportunity, OpportunityStageHistory[]>({ type: "OPPORTUNITY", id: opportunityId, nameOf });
    const { record: opportunity, setRecord: setOpportunity, reload, openWindow, open, closeWindow } = page;
    const [stageMoveDialog, askStageMove] = useStageMove();
    const [savingStage, setSavingStage] = useState(false);
    const editOpened = useOpenedOnce(openWindow === "edit");

    const instead = recordPageInstead(page);
    if (instead || !opportunity) return instead;

    const changeStage = async (stage: StageDefinition) => {
        if (stage.id === opportunity.stageId) return;
        const name = stage.label || stage.name;
        const answer = await askStageMove(opportunity, stage);
        if (answer === null) return;
        const previous = opportunity;
        setSavingStage(true);
        setOpportunity({ ...opportunity, stageId: stage.id, stage });
        try {
            if (answer === "plain") await apiFetch(`/opportunities/${opportunity.id}`, { method: "PATCH", body: JSON.stringify({ stageId: stage.id }) });
            toast.success(`Stage: ${name}`, {
                duration: 6000,
                action: stage.isClosed ? undefined : {
                    label: "Undo",
                    onClick: async () => {
                        try {
                            await apiFetch(`/opportunities/${opportunity.id}`, { method: "PATCH", body: JSON.stringify({ stageId: previous.stageId }) });
                            void reload();
                        } catch {
                            toast.error("Couldn't undo");
                        }
                    },
                },
            });
            void reload();
        } catch (error: any) {
            setOpportunity(previous);
            toast.error(error?.message || "Couldn't change the stage");
        } finally {
            setSavingStage(false);
        }
    };

    const history = Array.isArray(page.beside) ? page.beside : [];
    const stages = opportunity.opportunityType?.stages ?? [];
    const currentStage = stages.find((stage) => stage.id === opportunity.stageId) ?? opportunity.stage;
    const lead = opportunity.lead;
    const canEditOpportunity = page.can("opportunities", "edit", opportunity.opportunityTypeId);
    const closeOverdue = !!opportunity.expectedCloseDate && isPastDate(opportunity.expectedCloseDate) && !currentStage?.isClosed;
    // The phone, the email and the student's name are the opportunity's own, also for someone who can't open the lead (owner, 27 Dec 2026).
    const contact: RecordContact = {
        name: opportunity.leadName || opportunity.title, person: opportunity.leadName, email: opportunity.email, noEmail: opportunity.emailHidden ? "Hidden" : "No email",
        phone: opportunity.phone, phoneHidden: opportunity.phoneHidden, phoneReviewReason: opportunity.phoneReviewReason,
        reviewHint: lead ? "Edit the lead to confirm its country and number." : "Someone who can open the lead must confirm its country and number.",
    };
    // Click-to-call only (no tel: links); a hidden number is still callable by record.
    const canCall = page.telephonyEnabled && hasPhone(contact);
    const callLead = () => { if (canCall) void page.call(opportunity.phone || null, { ...(lead ? { leadId: opportunity.leadId } : {}), opportunityId: opportunity.id, label: contact.name }); };
    const hasLead = !!lead || !!opportunity.closedLead;

    return (
        <RecordPageFrame
            page={page}
            contact={contact}
            canEdit={canEditOpportunity}
            leadId={opportunity.leadId}
            canCall={canCall}
            onCall={callLead}
            subtitle={[formatMoney(opportunity.amount ?? 0), opportunity.opportunityType?.name, opportunity.leadName].filter(Boolean).join(" · ")}
            meta={<>
                {currentStage ? <StatusBadge tone={currentStage.isClosed ? (currentStage.isWon ? "success" : "danger") : "neutral"} dotColor={currentStage.isClosed ? null : currentStage.color} label={currentStage.label || currentStage.name} /> : null}
                <OwnerControl entityType="OPPORTUNITY" entityId={opportunity.id} ownerId={opportunity.ownerId} ownerName={opportunity.ownerName} onChanged={reload} readOnly={!page.canChangeOwner("opportunities", opportunity.opportunityTypeId)} />
            </>}
            path={stages.length ? (
                <div className="mb-4">
                    <StagePath stages={stages} currentStageId={opportunity.stageId} onSelect={changeStage} disabled={savingStage || !canEditOpportunity} />
                    <StageTimeNote since={opportunity.stageSince} stage={currentStage} className="mt-1.5" />
                </div>
            ) : null}
            summary={<>
                <section aria-labelledby="opp-facts-heading" className="border-b px-4 pb-2 pt-4">
                    {/* Opportunity Details (owner, 22 Dec 2026): the fields an admin picked in Settings › Data › Record details. */}
                    <h2 id="opp-facts-heading" className="text-sm font-semibold">Opportunity Details</h2>
                    <RecordDetailsList objectType="OPPORTUNITY" keys={page.recordLayout.opportunityDetails} customValues={opportunity.customFields} typeId={opportunity.opportunityTypeId}
                        values={opportunityDetailValues(opportunity, { probability: currentStage ? currentStage.probability ?? 0 : null, stageName: currentStage?.label ?? currentStage?.name ?? null, closeOverdue })} />
                </section>
                <section aria-labelledby="opp-lead-heading" className="border-b p-4">
                    <h2 id="opp-lead-heading" className="mb-2 text-sm font-semibold">Lead</h2>
                    {hasLead ? (
                        <div className="space-y-2 text-sm">
                            {lead ? <HoverLink href={`/dashboard/leads/${opportunity.leadId}`} className="block break-words font-medium hover:underline">{lead.name}</HoverLink> : opportunity.leadName ? <p className="break-words font-medium">{opportunity.leadName}</p> : <p className="text-muted-foreground">{CLOSED_LEAD}</p>}
                            <ContactLines contact={contact} canCall={canCall} onCall={callLead} onEmail={page.openEmailComposer} />
                        </div>
                    ) : <p className="text-sm text-muted-foreground">No linked lead.</p>}
                    {opportunity.portalSubmission ? <p className="mt-2 text-sm"><span className="text-muted-foreground">Portal: </span><HoverLink href={opportunity.portalSubmission.href} className="break-words font-medium hover:underline">{opportunity.portalSubmission.portalName}, no. {opportunity.portalSubmission.number}</HoverLink></p> : null}
                </section>
            </>}
            showFlags={hasLead}
            details={<>
                <DescriptionList items={[
                    { label: "Title", value: opportunity.title },
                    { label: "Type", value: opportunity.opportunityType?.name },
                    { label: "Stage", value: currentStage?.label || currentStage?.name },
                    { label: "Value", value: formatMoney(opportunity.amount ?? 0) },
                    { label: "Owner", value: opportunity.ownerName ?? "Unassigned" },
                    { label: "Phone", value: opportunity.phone ? <PhoneText value={opportunity.phone} /> : opportunity.phoneHidden ? "Hidden" : null },
                    { label: "Email", value: opportunity.email || (opportunity.emailHidden ? "Hidden" : null) },
                ]} />
                <DescriptionList items={[
                    { label: "Priority", value: opportunity.priority ? statusDisplay("priority", opportunity.priority).label : null },
                    { label: "Close date", value: opportunity.expectedCloseDate ? formatWorkspaceDate(opportunity.expectedCloseDate) : null },
                    { label: "Tags", value: opportunity.tags?.length ? opportunity.tags.join(", ") : null },
                    { label: "Created", value: formatWorkspaceDateTime(opportunity.createdAt) },
                    { label: "Updated", value: formatWorkspaceDateTime(opportunity.updatedAt) },
                ]} />
                <CustomFieldList objectType="OPPORTUNITY" typeId={opportunity.opportunityTypeId} values={opportunity.customFields} className="md:col-span-2" onSave={canEditOpportunity ? page.saveCustomField : undefined} />
            </>}
            ownTab={{ value: "stages", label: `Stage history (${history.length})`, place: "after tasks", content: <OpportunityStageHistoryList history={history} /> }}
            score={opportunity.predictiveScore}
        >
            {stageMoveDialog}
            {editOpened ? <EditOpportunityDialog opportunity={opportunity} open={openWindow === "edit"} onOpenChange={(next) => (next ? open("edit") : closeWindow("edit"))} onSuccess={reload} /> : null}
        </RecordPageFrame>
    );
}
