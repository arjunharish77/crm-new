"use client";

import { useMemo, useState } from "react";
import { useParams } from "next/navigation";
import { HoverLink } from "@/components/common/hover-link";
import { toast } from "sonner";
import { PanelsTopLeft, Plus, Target } from "lucide-react";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { CustomFieldList } from "@/components/common/custom-field-list";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { PhoneText } from "@/components/common/phone-text";
import { DescriptionList } from "@/components/common/section";
import { tabCountLabel } from "@/components/detail-shell/linked-records";
import { OwnerControl } from "@/components/detail-shell/owner-control";
import { FirstCallStrip } from "@/components/first-call/lead-strip";
import { LeadStatusSelect } from "@/components/leads/lead-status";
import { MarketingTouches } from "@/components/leads/marketing-touches";
import { ContactLines, hasPhone, type RecordContact } from "@/components/records/page/contact-lines";
import { RecordPageFrame, recordPageInstead } from "@/components/records/page/record-page-frame";
import { useRecordPage } from "@/components/records/page/use-record-page";
import { leadDetailValues, RecordDetailsList } from "@/components/records/record-details";
import { Button } from "@/components/ui/button";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { useCanCreateAnyType } from "@/hooks/use-record-access";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatMoney } from "@/lib/display/format";
import { canUseModule } from "@/lib/module-access";
import type { PaginatedResponse } from "@/types/common";
import type { Lead } from "@/types/leads";
import type { Opportunity } from "@/types/opportunities";

const EditLeadDialog = lazyWindow(() => import("../edit-lead-dialog").then((loaded) => loaded.EditLeadDialog));
const CreateOpportunityDialog = lazyWindow(() => import("@/app/dashboard/opportunities/create-opportunity-dialog").then((loaded) => loaded.CreateOpportunityDialog));
const InviteWindow = lazyWindow(() => import("@/components/portals/invite-window").then((loaded) => loaded.InviteWindow));

const nameOf = (lead: Lead) => lead.name || lead.email;

// Every lead has a page of its own: nothing of the one before it stays.
export default function LeadDetailPage() {
    const { id } = useParams<{ id: string }>();
    return <LeadPage key={id} leadId={id} />;
}

// What a lead has and an opportunity hasn't; the rest is the page of every record (components/records/page).
function LeadPage({ leadId }: { leadId: string }) {
    const page = useRecordPage<Lead, PaginatedResponse<Opportunity>>({ type: "LEAD", id: leadId, nameOf });
    const { record: lead, setRecord: setLead, reload, user, openWindow, open, closeWindow } = page;
    const canEditLead = page.can("leads", "edit");
    const canCreateOpportunity = useCanCreateAnyType("opportunities");
    const portalsOn = useModuleEnabled("PORTALS") && !!user && canUseModule(user as never, "portals", "read") && canUseModule(user as never, "leads", "write");
    const { display, statuses } = useLeadStatuses();
    const [savingStatus, setSavingStatus] = useState(false);
    const editOpened = useOpenedOnce(openWindow === "edit");
    const opportunityOpened = useOpenedOnce(openWindow === "opportunity");

    // Only this lead's opportunities, from the server.
    const opportunities = useMemo(() => (Array.isArray(page.beside?.data) ? page.beside.data : []), [page.beside]);
    const opportunityTotal = Math.max(opportunities.length, Number(page.beside?.meta?.total ?? 0));
    const openValue = useMemo(() => opportunities.filter((item) => !item.stage?.isClosed).reduce((sum, item) => sum + Number(item.amount || 0), 0), [opportunities]);

    const instead = recordPageInstead(page);
    if (instead || !lead) return instead;

    const changeStatus = async (status: string) => {
        if (status === lead.status) return;
        const previous = lead.status;
        const show = (next: string) => setLead((current) => (current ? { ...current, status: next } : current));
        setSavingStatus(true);
        show(status);
        try {
            await apiFetch(`/leads/${lead.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
            toast.success(`Status: ${display(status).label}`, {
                duration: 6000,
                action: {
                    label: "Undo",
                    onClick: async () => {
                        try {
                            await apiFetch(`/leads/${lead.id}`, { method: "PATCH", body: JSON.stringify({ status: previous }) });
                            show(previous);
                        } catch {
                            toast.error("Couldn't undo");
                        }
                    },
                },
            });
        } catch (error: any) {
            show(previous);
            toast.error(error?.message || "Couldn't change the status");
        } finally {
            setSavingStatus(false);
        }
    };

    // "Convert" (UI/UX plan §11.4): after an opportunity is created from an open lead, offer to
    // set the lead to the workspace's Converted status.
    const afterOpportunityCreated = () => {
        void reload();
        const converted = statuses.find((status) => status.isActive && status.category === "CONVERTED");
        if (!converted || display(lead.status).category !== "OPEN") return;
        toast.success("Opportunity created", {
            duration: 8000,
            action: { label: `Mark lead ${converted.label.toLowerCase()}`, onClick: () => { void changeStatus(converted.key); } },
        });
    };

    const contact: RecordContact = {
        name: lead.name, person: lead.name, email: lead.email, noEmail: "No email",
        phone: lead.phone, phoneHidden: lead.phoneHidden, phoneReviewReason: lead.phoneReviewReason, reviewHint: "Edit this lead to confirm its country and number.",
    };
    // Click-to-call only (no tel: links). The number, or -- when field permissions hide it -- the lead itself (the server dials it).
    const canCall = page.telephonyEnabled && hasPhone(contact);
    const callLead = () => { if (canCall) void page.call(lead.phone || null, { leadId: lead.id, label: lead.name }); };
    const createOpportunity = () => open("opportunity");

    return (
        <RecordPageFrame
            page={page}
            contact={contact}
            canEdit={canEditLead}
            leadId={lead.id}
            canCall={canCall}
            onCall={callLead}
            subtitle={lead.company || undefined}
            meta={<>
                <LeadStatusSelect value={lead.status} onChange={changeStatus} disabled={savingStatus || !canEditLead} ariaLabel={`Status for ${lead.name}`} />
                <OwnerControl entityType="LEAD" entityId={lead.id} ownerId={lead.ownerId} ownerName={lead.ownerName} onChanged={reload} readOnly={!page.canChangeOwner("leads")} />
            </>}
            addItems={[{ label: "Opportunity", icon: <Target className="size-4" />, onSelect: createOpportunity, hidden: !canCreateOpportunity, separatorBefore: true }]}
            menuItems={[{ label: "Send portal link", icon: <PanelsTopLeft className="size-4" />, onSelect: () => open("invite"), hidden: !portalsOn }]}
            summary={<>
                <section aria-labelledby="lead-contact-heading" className="border-b p-4">
                    <h2 id="lead-contact-heading" className="mb-2 text-sm font-semibold">Contact</h2>
                    <ContactLines contact={contact} canCall={canCall} onCall={callLead} onEmail={page.openEmailComposer} />
                </section>
                {/* Lead Details (owner, 22 Dec 2026): above Do not contact; the fields an admin picked in Settings › Data › Record details. */}
                <section aria-labelledby="lead-facts-heading" className="border-b px-4 pb-2 pt-4">
                    <h2 id="lead-facts-heading" className="text-sm font-semibold">Lead Details</h2>
                    <RecordDetailsList objectType="LEAD" keys={page.recordLayout.leadDetails} customValues={lead.customFields}
                        values={leadDetailValues(lead, { statusLabel: (status) => display(status).label, openValue: opportunities.length ? openValue : null })} />
                </section>
            </>}
            above={<FirstCallStrip leadId={lead.id} />}
            details={<>
                <DescriptionList items={[
                    { label: "Name", value: lead.name },
                    { label: "Status", value: display(lead.status).label },
                    { label: "Owner", value: lead.ownerName ?? "Unassigned" },
                    { label: "Company", value: lead.company },
                    { label: "Source", value: lead.source },
                ]} />
                <DescriptionList items={[
                    { label: "Email", value: lead.email },
                    { label: "Phone", value: lead.phone ? <PhoneText value={lead.phone} /> : null },
                    { label: "Tags", value: lead.tags?.length ? lead.tags.join(", ") : null },
                    { label: "Created", value: formatWorkspaceDateTime(lead.createdAt) },
                    { label: "Updated", value: formatWorkspaceDateTime(lead.updatedAt) },
                ]} />
                <CustomFieldList objectType="LEAD" values={lead.customFields} className="md:col-span-2" onSave={canEditLead ? page.saveCustomField : undefined} />
                <MarketingTouches leadId={lead.id} className="md:col-span-2" />
            </>}
            ownTab={{
                value: "opportunities",
                label: tabCountLabel("Opportunities", opportunityTotal),
                place: "before tasks",
                content: <LeadOpportunities opportunities={opportunities} total={opportunityTotal} onCreate={canCreateOpportunity ? createOpportunity : undefined} />,
            }}
            linkedOpportunities={opportunities}
            score={lead.predictiveScore}
        >
            {editOpened ? <EditLeadDialog lead={lead} open={openWindow === "edit"} onOpenChange={(next) => (next ? open("edit") : closeWindow("edit"))} onSuccess={reload} /> : null}
            {opportunityOpened ? <CreateOpportunityDialog open={openWindow === "opportunity"} onOpenChange={(next) => (next ? open("opportunity") : closeWindow("opportunity"))} defaultLeadId={lead.id} trigger={<span hidden />} onSuccess={afterOpportunityCreated} /> : null}
            {openWindow === "invite" ? <InviteWindow leadId={lead.id} onClose={() => closeWindow("invite")} onSent={page.refreshFeed} /> : null}
        </RecordPageFrame>
    );
}

function LeadOpportunities({ opportunities, total, onCreate }: { opportunities: Opportunity[]; total: number; onCreate?: () => void }) {
    return (
        <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold">Opportunities for this lead</h3>
                {onCreate ? <Button variant="outline" size="sm" onClick={onCreate}><Plus className="size-4" />Create opportunity</Button> : null}
            </div>
            {opportunities.length === 0 ? (
                <p className="py-4 text-center text-sm text-muted-foreground">No opportunities yet.</p>
            ) : (
                <ul className="divide-y rounded-lg border">
                    {opportunities.map((opportunity) => (
                        <li key={opportunity.id}>
                            <HoverLink href={`/dashboard/opportunities/${opportunity.id}`} className="flex items-center justify-between gap-4 px-3 py-2.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                <span className="min-w-0">
                                    <span className="block truncate font-medium">{opportunity.title}</span>
                                    <span className="block text-sm text-muted-foreground">{opportunity.stage?.name || "No stage"}</span>
                                </span>
                                <span className="shrink-0 text-sm tabular-nums">{formatMoney(opportunity.amount || 0)}</span>
                            </HoverLink>
                        </li>
                    ))}
                </ul>
            )}
            {total > opportunities.length ? <p className="text-xs text-muted-foreground">Only the newest {opportunities.length} of {total} opportunities are shown. Search the Opportunities page for the rest.</p> : null}
        </div>
    );
}
