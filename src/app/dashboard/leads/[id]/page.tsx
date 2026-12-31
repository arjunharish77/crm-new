"use client";

import { CustomFieldList } from "@/components/common/custom-field-list";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";
import { AudioLines, CalendarClock, ClipboardList, GitMerge, GraduationCap, LifeBuoy, ListPlus, Mail, MoreHorizontal, NotebookPen, PanelsTopLeft, Pencil, Phone, PhoneCall, Plus, Share2, Sparkles, Star, Target, TicketCheck, Users } from "lucide-react";
import { useBackToList } from "@/hooks/use-back-to-list";
import { apiFetch } from "@/lib/api";
import { Lead } from "@/types/leads";
import { Opportunity } from "@/types/opportunities";
import { PaginatedResponse } from "@/types/common";
import { CreateActivityDialog } from "@/app/dashboard/activities/create-activity-dialog";
import { CreateOpportunityDialog } from "@/app/dashboard/opportunities/create-opportunity-dialog";
import { EditLeadDialog } from "../edit-lead-dialog";
import { ContextualFormsPanel } from "@/components/forms/contextual-forms-panel";
import { InviteWindow } from "@/components/portals/invite-window";
import { ExternalPushDialog } from "@/components/integrations/external-push-dialog";
import { ExternalPushBadge } from "@/components/integrations/external-push-badge";
import { LogCallOutcomeDialog } from "@/components/telephony/log-call-outcome-dialog";
import { RecordShareDialog } from "@/components/common/record-share-dialog";
import { RecordHistory } from "@/components/governance/record-history";
import { RelatedTasksPanel } from "@/components/tasks/related-tasks-panel";
import { NextTaskSection, type NextTaskRow } from "@/components/tasks/next-task-section";
import { useMergeFromRecord } from "@/components/records/merge-from-record";
import { ApplyPlaybookDialog } from "@/components/tasks/apply-playbook-dialog";
import { ContactFlagsCard } from "@/components/leads/contact-flags-card";
import { MarketingTouches } from "@/components/leads/marketing-touches";
import { RecordDetailsList, leadDetailValues, useRecordLayout } from "@/components/records/record-details";
import { useBookFor } from "@/components/booking/use-book-for";
import { CreateCaseButton } from "@/components/cases/create-case-button";
import { SendEmailButton } from "@/components/communications/composer/send-email-button";
import { EmailComposerDialog } from "@/components/communications/composer/email-composer-dialog";
import { useEmailComposer } from "@/components/communications/composer/use-email-composer";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { WhatsAppButton } from "@/components/whatsapp/whatsapp-button";
import { canUseApplications } from "@/lib/application-access";
import { CreateApplicationDialog } from "@/components/applications/create-application-dialog";
import { PredictiveScorePanel } from "@/components/scoring/predictive-score";
import { FirstCallStrip } from "@/components/first-call/lead-strip";
import { NextBestActionPanel } from "@/components/next-best-action/nba-panel";
import { CallScriptPanel } from "@/components/telephony/call-script-panel";
import { AiAssistantPanel } from "@/components/ai/ai-assistant-panel";
import { DetailMenuItems, DetailPageHeader, type DetailMenuItem } from "@/components/detail-shell/detail-page-header";
import { RecordTicketsPanel, useRecordTickets } from "@/components/internal-tickets/record-tickets-tab";
import { useTicketAccess } from "@/components/internal-tickets/ticket-summary-provider";
import { LinkedRecordsPanel, linkedTabLabel, tabCountLabel, useLinkedApplications, useLinkedCases } from "@/components/detail-shell/linked-records";
import { RecordCommunications } from "@/components/detail-shell/record-communications";
import { RecordLoadErrorState, recordLoadError, type RecordLoadError } from "@/components/detail-shell/record-load-error";
import { CallWithVoiceBotDialog, useVoiceBotCalling } from "@/components/voice-bots/call-with-voice-bot";
import { WorkspaceTabPanel, WorkspaceTabs } from "@/components/detail-shell/workspace-tabs";
import { RecordAddDialog, type ComposerMode } from "@/components/detail-shell/record-composer";
import { RecordActivityFeed } from "@/components/detail-shell/record-activity-feed";
import { OwnerControl } from "@/components/detail-shell/owner-control";
import { LeadStatusSelect } from "@/components/leads/lead-status";
import { DescriptionList } from "@/components/common/section";
import { useRecordTitle } from "@/components/app-states/page-title";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { DropdownMenu, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useAuth } from "@/providers/auth-provider";
import { useClickToCall } from "@/hooks/use-click-to-call";
import { useCanShareRecord } from "@/hooks/use-can-share-record";
import { useCanCreateAnyType, useRecordAccess } from "@/hooks/use-record-access";
import { useUrlState } from "@/hooks/use-url-state";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { isFavoriteRecord, recordRecentView, toggleFavoriteRecord } from "@/lib/recent-records";
import { useRecordsChanged } from "@/lib/records-events";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatMoney } from "@/lib/display/format";
import { canUseModule } from "@/lib/module-access";
import { PhoneText } from "@/components/common/phone-text";

const TABS = ["activity", "details", "opportunities", "tasks", "applications", "cases", "tickets", "communications", "scoring", "history"] as const;
type Tab = (typeof TABS)[number];

function hasIntegrationsPermission(user: any) {
    const rolePermissions = typeof user?.role === "object" && user?.role ? user.role.permissions : null;
    return Boolean(user?.isTenantAdmin || user?.isPlatformAdmin || rolePermissions?.modules?.integrations === "full");
}

// Lead record (UI/UX plan decision 23 and §10.5): the same summary-column-plus-tabs layout,
// simplified. Header: name, inline status and owner, quick actions (decision 7). Summary: one
// surface with dividers. Activity tab: composer, then the compact feed with notes in it.
export default function LeadDetailPage() {
    const params = useParams();
    const router = useRouter();
    const goBack = useBackToList("/dashboard/leads");
    const { user } = useAuth();
    // Buttons the person can't use are hidden (role module level + permission template actions).
    const { can, canChangeOwner, canWriteNotes } = useRecordAccess();
    const canEditLead = can("leads", "edit");
    const canLogActivity = useCanCreateAnyType("activities");
    const canAddNote = canWriteNotes("leads");
    const canCreateOpportunity = useCanCreateAnyType("opportunities");
    const leadId = params.id as string;
    const serviceDeskEnabled = useModuleEnabled("SERVICE_DESK");
    const portalsOn = useModuleEnabled("PORTALS") && !!user && canUseModule(user as never, "portals", "read") && canUseModule(user as never, "leads", "write");
    const catalogEnabled = useModuleEnabled("PRODUCT_CATALOG");
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const voiceBotCalling = useVoiceBotCalling();
    const dataPlatformEnabled = useModuleEnabled("DATA_PLATFORM");
    // The Scoring tab only exists while model scoring is switched on.
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const { display, statuses } = useLeadStatuses();
    const { layout: recordLayout } = useRecordLayout();

    const [lead, setLead] = useState<Lead | null>(null);
    const canShare = useCanShareRecord("leads", lead);
    useRecordTitle(lead?.name);
    const [opportunities, setOpportunities] = useState<Opportunity[]>([]);
    const [opportunityTotal, setOpportunityTotal] = useState(0);
    const [tasks, setTasks] = useState<NextTaskRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<RecordLoadError | null>(null);
    const applicationsOn = catalogEnabled && canUseApplications(user, "read");
    const { open: ticketsOpen } = useTicketAccess();
    const [tab, setTab] = useUrlState<Tab>("tab", "activity", { allowed: TABS.filter((name) => (name !== "scoring" || modelScoringOn) && (name !== "applications" || applicationsOn) && (name !== "cases" || serviceDeskEnabled) && (name !== "tickets" || ticketsOpen)) });
    const [feedKey, setFeedKey] = useState(0);
    const [tasksRefreshKey, setTasksRefreshKey] = useState(0);
    const [isFavorite, setIsFavorite] = useState(false);
    const [savingStatus, setSavingStatus] = useState(false);

    const [showEditDialog, setShowEditDialog] = useState(false);
    const [showActivityDialog, setShowActivityDialog] = useState(false);
    const [showOpportunityDialog, setShowOpportunityDialog] = useState(false);
    const [showCaseDialog, setShowCaseDialog] = useState(false);
    const [showApplicationDialog, setShowApplicationDialog] = useState(false);
    const [showPushDialog, setShowPushDialog] = useState(false);
    const [pushRefreshKey, setPushRefreshKey] = useState(0);
    const [showLogOutcomeDialog, setShowLogOutcomeDialog] = useState(false);
    const [showPlaybookDialog, setShowPlaybookDialog] = useState(false);
    const [showShareDialog, setShowShareDialog] = useState(false);
    const [showInvite, setShowInvite] = useState(false);
    const [showVoiceBotDialog, setShowVoiceBotDialog] = useState(false);
    // It waits for the lead, so its data is fetched once. "Send email" (piece 2): one context for the header button, the phone bar and the composer.
    const emailComposer = useEmailComposer("LEAD", lead ? leadId : null, lead?.email ?? null);

    const applications = useLinkedApplications({ entityType: "LEAD", entityId: leadId }, applicationsOn);
    const cases = useLinkedCases({ entityType: "LEAD", entityId: leadId }, serviceDeskEnabled && !!lead);
    const tickets = useRecordTickets({ type: "LEAD", id: leadId, label: lead?.name || lead?.email || "This lead" }, !!lead);
    const booking = useBookFor(lead ? leadId : null, null, () => setFeedKey((key) => key + 1));

    const loadData = useCallback(async () => {
        setLoadError(null);
        try {
            // Only this lead's opportunities, from the server (it used to load the first 100
            // opportunities of the whole tenant and filter them here, missing the rest).
            const opportunityFilter = JSON.stringify([{ logic: "AND", conditions: [{ field: "leadId", operator: "equals", value: leadId }] }]);
            const [leadData, oppsData, taskData] = await Promise.all([
                apiFetch<Lead>(`/leads/${leadId}`),
                apiFetch<PaginatedResponse<Opportunity>>(`/opportunities?limit=100&filters=${encodeURIComponent(opportunityFilter)}`).catch(() => ({ data: [] } as any)),
                apiFetch<any[]>(`/tasks?leadId=${leadId}`).catch(() => []),
            ]);
            setLead(leadData);
            recordRecentView("lead", leadId, leadData?.name || leadData?.email || "Lead");
            setIsFavorite(isFavoriteRecord("lead", leadId));
            const opps = Array.isArray((oppsData as any)?.data) ? (oppsData as any).data : [];
            setOpportunities(opps);
            setOpportunityTotal(Math.max(opps.length, Number((oppsData as any)?.meta?.total ?? 0)));
            setTasks(Array.isArray(taskData) ? taskData : []);
        } catch (error) {
            setLoadError(recordLoadError(error));
        } finally {
            setLoading(false);
        }
    }, [leadId]);
    // Once per record, also when React runs effects twice in development.
    const loadedFor = useRef<string | null>(null);
    useEffect(() => {
        if (!leadId || loadedFor.current === leadId) return;
        loadedFor.current = leadId;
        loadData();
    }, [leadId, loadData]);
    // Refetch when the header's Create menu adds something here (no full reload).
    useRecordsChanged(["activity", "opportunity", "task"], () => { loadData(); setFeedKey((key) => key + 1); });

    const merge = useMergeFromRecord({ entityType: "LEAD", recordId: leadId, onMerged: () => { loadData(); setFeedKey((key) => key + 1); } });
    const { call: placeClickToCall } = useClickToCall();
    // The number, or -- when field permissions hide it -- the lead itself (the server dials it).
    const handleClickToCall = useCallback(async () => {
        if (!lead || lead.phoneReviewReason || (!lead.phone && !lead.phoneHidden)) return;
        await placeClickToCall(lead.phone || null, { leadId: lead.id, label: lead.name });
    }, [lead, placeClickToCall]);
    // Clicking the email address opens Send email (the composer re-checks Do not Email etc.).
    const openEmailComposer = useCallback(async () => {
        const reason = await emailComposer.openComposer();
        if (reason) toast.error(reason);
    }, [emailComposer]);

    const openValue = useMemo(
        () => opportunities.filter((item: any) => !item.stage?.isClosed).reduce((sum, item) => sum + Number(item.amount || 0), 0),
        [opportunities],
    );

    const changeStatus = async (status: string) => {
        if (!lead || status === lead.status) return;
        const previous = lead.status;
        setSavingStatus(true);
        setLead({ ...lead, status });
        try {
            await apiFetch(`/leads/${lead.id}`, { method: "PATCH", body: JSON.stringify({ status }) });
            toast.success(`Status: ${display(status).label}`, {
                duration: 6000,
                action: {
                    label: "Undo",
                    onClick: async () => {
                        try {
                            await apiFetch(`/leads/${lead.id}`, { method: "PATCH", body: JSON.stringify({ status: previous }) });
                            setLead((current) => (current ? { ...current, status: previous } : current));
                        } catch {
                            toast.error("Couldn't undo");
                        }
                    },
                },
            });
        } catch (error: any) {
            setLead((current) => (current ? { ...current, status: previous } : current));
            toast.error(error?.message || "Couldn't change the status");
        } finally {
            setSavingStatus(false);
        }
    };

    // "Convert" (UI/UX plan §11.4): after an opportunity is created from an open lead, offer to
    // set the lead to the workspace's Converted status.
    const afterOpportunityCreated = () => {
        loadData();
        const converted = statuses.find((status) => status.isActive && status.category === "CONVERTED");
        if (!lead || !converted || display(lead.status).category !== "OPEN") return;
        toast.success("Opportunity created", {
            duration: 8000,
            action: { label: `Mark lead ${converted.label.toLowerCase()}`, onClick: () => { changeStatus(converted.key); } },
        });
    };

    // "Add note" / "Add task" open a dialog (they used to be a form inline above the history).
    const [aiOpen, setAiOpen] = useState(false);
    // One custom field changed on the Details tab.
    // `also`: dependent choices cleared in the same save (they no longer belong to the new value).
    const saveCustomField = async (key: string, value: unknown, also: Record<string, null> = {}) => {
        const saved = await apiFetch<Lead>(`/leads/${leadId}`, { method: "PATCH", body: JSON.stringify({ customFields: { ...also, [key]: value } }) });
        setLead((current) => (current ? { ...current, customFields: (saved as any)?.customFields ?? { ...(current as any).customFields, ...also, [key]: value } } : current));
    };
    const [addMode, setAddMode] = useState<ComposerMode | null>(null);
    const focusComposer = (mode: ComposerMode) => setAddMode(mode);

    if (loading) {
        return (
            <div className="space-y-4" aria-busy="true">
                <Skeleton className="h-12 w-full" />
                <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
                    <Skeleton className="h-80" />
                    <Skeleton className="h-96" />
                </div>
            </div>
        );
    }
    if (loadError || !lead) {
        return <RecordLoadErrorState error={loadError ?? "no-access"} noun="lead" listHref="/dashboard/leads" listLabel="Back to leads" onRetry={loadData} />;
    }

    // Disposition needs only phone calling (the server's rule); Log activity needs Create on some activity type.
    const logActivityButton = !telephonyEnabled && !canLogActivity ? null : telephonyEnabled ? (
        <Button size="sm" onClick={() => setShowLogOutcomeDialog(true)}><PhoneCall className="size-4" />Disposition</Button>
    ) : (
        <Button size="sm" onClick={() => setShowActivityDialog(true)}><Plus className="size-4" />Log activity</Button>
    );

    // "+ Add": anything new on this lead, each under its own permission.
    const addItems: DetailMenuItem[] = [
        { label: "Note", icon: <NotebookPen className="size-4" />, onSelect: () => focusComposer("note"), hidden: !canAddNote },
        { label: "Task", icon: <ListPlus className="size-4" />, onSelect: () => focusComposer("task") },
        { label: "Other activity", icon: <Plus className="size-4" />, onSelect: () => setShowActivityDialog(true), hidden: !telephonyEnabled || !canLogActivity },
        { label: "Opportunity", icon: <Target className="size-4" />, onSelect: () => setShowOpportunityDialog(true), hidden: !canCreateOpportunity, separatorBefore: true },
        { label: "Case", icon: <LifeBuoy className="size-4" />, onSelect: () => setShowCaseDialog(true), hidden: !serviceDeskEnabled },
        { label: "Internal ticket", icon: <TicketCheck className="size-4" />, onSelect: tickets.raise, hidden: !tickets.canRaise },
        { label: "Booking", icon: <CalendarClock className="size-4" />, onSelect: booking.book, hidden: !booking.canBook },
        { label: "Application", icon: <GraduationCap className="size-4" />, onSelect: () => setShowApplicationDialog(true), hidden: !catalogEnabled || !canUseApplications(user, "create") },
    ];
    const menuItems: DetailMenuItem[] = [
        { label: "Edit lead", icon: <Pencil className="size-4" />, onSelect: () => setShowEditDialog(true), hidden: !canEditLead },
        { label: "AI assistant", icon: <Sparkles className="size-4" />, onSelect: () => setAiOpen(true) },
        { label: "Call with voice bot", icon: <AudioLines className="size-4" />, onSelect: () => setShowVoiceBotDialog(true), hidden: !voiceBotCalling.canCall || !lead.phone || !!lead.phoneReviewReason },
        { label: "Apply task playbook", icon: <ClipboardList className="size-4" />, onSelect: () => setShowPlaybookDialog(true) },
        { label: "Send portal link", icon: <PanelsTopLeft className="size-4" />, onSelect: () => setShowInvite(true), hidden: !portalsOn },
        { label: "Share", icon: <Users className="size-4" />, onSelect: () => setShowShareDialog(true), hidden: !canShare, separatorBefore: true },
        { label: "Merge with another lead", icon: <GitMerge className="size-4" />, onSelect: merge.start, hidden: !merge.canMerge },
        { label: "Push to external system", icon: <Share2 className="size-4" />, onSelect: () => setShowPushDialog(true), hidden: !(hasIntegrationsPermission(user) && dataPlatformEnabled) },
        {
            label: isFavorite ? "Remove from favourites" : "Add to favourites",
            icon: <Star className={isFavorite ? "size-4 fill-amber-500 text-amber-500" : "size-4"} />,
            onSelect: () => { toggleFavoriteRecord("lead", lead.id, lead.name || lead.email || "Lead"); setIsFavorite((current) => !current); },
        },
    ];

    // Click-to-call only (no tel: links); a hidden number is still callable by record.
    const canCall = telephonyEnabled && !lead.phoneReviewReason && (!!lead.phone || !!lead.phoneHidden);

    return (
        <div className="mx-auto min-w-0 max-w-[1440px] pb-20 md:pb-0">
            <DetailPageHeader
                onBack={goBack}
                title={lead.name}
                subtitle={lead.company || undefined}
                meta={<>
                    <LeadStatusSelect value={lead.status} onChange={changeStatus} disabled={savingStatus || !canEditLead} ariaLabel={`Status for ${lead.name}`} />
                    <OwnerControl entityType="LEAD" entityId={lead.id} ownerId={lead.ownerId} ownerName={lead.ownerName} onChanged={loadData} readOnly={!canChangeOwner("leads")} />
                </>}
                quickActions={<>
                    {logActivityButton}
                    <SendEmailButton blockedReason={emailComposer.blockedReason} loading={emailComposer.loading} onOpen={emailComposer.openComposer} />
                    <WhatsAppButton leadId={lead.id} hasPhone={(!!lead.phone || !!lead.phoneHidden) && !lead.phoneReviewReason} />
                    <ContextualFormsPanel placement="LEAD_DETAIL" context={{ leadId }} entityData={lead} onSaved={loadData} />
                </>}
                addItems={addItems}
                menuItems={menuItems}
            />
            <AiAssistantPanel open={aiOpen} onOpenChange={setAiOpen} entityType="LEAD" entityId={lead.id} entityLabel={lead.name} recipientEmail={lead.email} recipientPhone={lead.phoneReviewReason ? undefined : lead.phone} />

            <div className="mb-3 flex justify-end empty:hidden"><ExternalPushBadge leadId={leadId} refreshKey={pushRefreshKey} /></div>

            <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
                {/* Phones show the activity first, then the summary (decision 10). */}
                <aside aria-label="Lead summary" className="order-2 min-w-0 space-y-4 lg:order-none lg:sticky lg:top-[calc(var(--app-header-offset,56px)+64px)]">
                    <Card className="gap-0 py-0">
                        <NextTaskSection tasks={tasks} onOpen={() => setTab("tasks")} />
                        <section aria-labelledby="lead-contact-heading" className="border-b p-4">
                            <h2 id="lead-contact-heading" className="mb-2 text-sm font-semibold">Contact</h2>
                            <ul className="space-y-2 text-sm">
                                <li className="flex min-w-0 items-center gap-2">
                                    <Mail className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                    {lead.email ? <button type="button" onClick={openEmailComposer} className="min-w-0 break-all rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{lead.email}</button> : <span className="text-muted-foreground">No email</span>}
                                </li>
                                {/* With large text the Call button goes under the number, and a number wider than the card wraps. */}
                                <li className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                                    <span className="flex min-w-0 max-w-full items-center gap-2">
                                        <Phone className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                        {lead.phoneReviewReason ? <span role="status" className="min-w-0 text-sm text-status-warning-foreground">{lead.phone} — Needs review. Edit this lead to confirm its country and number.</span> : lead.phone || lead.phoneHidden ? (
                                            canCall ? (
                                                <button type="button" onClick={handleClickToCall} aria-label={`Call ${lead.name}`} className="min-w-0 rounded-sm text-left tabular-nums hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                                    {lead.phone ? <PhoneText value={lead.phone} wraps /> : <span className="text-muted-foreground">Hidden</span>}
                                                </button>
                                            ) : lead.phone ? <span className="min-w-0 tabular-nums"><PhoneText value={lead.phone} wraps /></span> : <span className="text-muted-foreground">Hidden</span>
                                        ) : <span className="text-muted-foreground">No phone</span>}
                                    </span>
                                    {canCall ? <Button size="xs" variant="outline" className="ml-auto" onClick={handleClickToCall}>Call</Button> : null}
                                </li>
                            </ul>
                        </section>
                        {/* Lead Details (owner, 22 Dec 2026): above Do not contact; the fields an admin picked in Settings › Data › Record details. */}
                        <section aria-labelledby="lead-facts-heading" className="border-b px-4 pb-2 pt-4">
                            <h2 id="lead-facts-heading" className="text-sm font-semibold">Lead Details</h2>
                            <RecordDetailsList objectType="LEAD" keys={recordLayout.leadDetails} customValues={lead.customFields}
                                values={leadDetailValues(lead, { statusLabel: (status) => display(status).label, openValue: opportunities.length ? openValue : null })} />
                        </section>
                        <ContactFlagsCard entityType="LEAD" entityId={lead.id} />
                        <div className="p-2 empty:hidden"><CallScriptPanel recordType="LEAD" recordId={lead.id} /></div>
                    </Card>
                    <NextBestActionPanel recordType="LEAD" recordId={lead.id} />
                </aside>

                <div className="min-w-0 space-y-3">
                    <FirstCallStrip leadId={lead.id} />
                    <Card className="min-w-0 gap-0 overflow-hidden py-0">
                        <WorkspaceTabs
                            value={tab}
                            onChange={setTab}
                            tabs={[
                                { value: "activity", label: "Activity" },
                                { value: "details", label: "Details" },
                                { value: "opportunities", label: tabCountLabel("Opportunities", opportunityTotal) },
                                { value: "tasks", label: tabCountLabel("Tasks", tasks.length) },
                                ...(applicationsOn ? [{ value: "applications" as const, label: linkedTabLabel("Applications", applications) }] : []),
                                ...(serviceDeskEnabled && !cases.denied ? [{ value: "cases" as const, label: linkedTabLabel("Cases", cases) }] : []),
                                ...(tickets.shown ? [{ value: "tickets" as const, label: tickets.tabLabel }] : []),
                                { value: "communications", label: "Communications" },
                                ...(modelScoringOn ? [{ value: "scoring" as const, label: "Scoring" }] : []),
                                { value: "history", label: "History" },
                            ]}
                        />

                        <WorkspaceTabPanel value={tab}>
                            {tab === "activity" && (
                                <div className="space-y-4">
                                    <RecordActivityFeed entityType="lead" entityId={lead.id} refreshKey={feedKey} canWriteNotes={canAddNote} />
                                </div>
                            )}

                            {tab === "details" && (
                                <div className="grid gap-x-5 md:grid-cols-2">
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
                                    <CustomFieldList objectType="LEAD" values={(lead as any).customFields} className="md:col-span-2" onSave={canEditLead ? saveCustomField : undefined} />
                                    <MarketingTouches leadId={lead.id} className="md:col-span-2" />
                                    {canEditLead ? <div className="md:col-span-2"><Button variant="outline" size="sm" className="mt-3" onClick={() => setShowEditDialog(true)}><Pencil className="size-4" />Edit lead</Button></div> : null}
                                </div>
                            )}

                            {tab === "opportunities" && (
                                <div className="space-y-3">
                                    <div className="flex items-center justify-between gap-2">
                                        <h3 className="text-sm font-semibold">Opportunities for this lead</h3>
                                        {canCreateOpportunity ? <Button variant="outline" size="sm" onClick={() => setShowOpportunityDialog(true)}><Plus className="size-4" />Create opportunity</Button> : null}
                                    </div>
                                    {opportunities.length === 0 ? (
                                        <p className="py-4 text-center text-sm text-muted-foreground">No opportunities yet.</p>
                                    ) : (
                                        <ul className="divide-y rounded-lg border">
                                            {opportunities.map((opp: any) => (
                                                <li key={opp.id}>
                                                    <Link href={`/dashboard/opportunities/${opp.id}`} className="flex items-center justify-between gap-4 px-3 py-2.5 hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                                        <span className="min-w-0">
                                                            <span className="block truncate font-medium">{opp.title}</span>
                                                            <span className="block text-sm text-muted-foreground">{opp.stage?.name || "No stage"}</span>
                                                        </span>
                                                        <span className="shrink-0 text-sm tabular-nums">{formatMoney(opp.amount || 0)}</span>
                                                    </Link>
                                                </li>
                                            ))}
                                        </ul>
                                    )}
                                    {opportunityTotal > opportunities.length ? <p className="text-xs text-muted-foreground">Only the newest {opportunities.length} of {opportunityTotal} opportunities are shown. Search the Opportunities page for the rest.</p> : null}
                                </div>
                            )}

                            {tab === "tasks" && <RelatedTasksPanel key={tasksRefreshKey} leadId={lead.id} currentUserId={user?.id} recordName={lead.name || lead.email || "Lead"} onLoaded={setTasks} />}

                            {tab === "applications" && applicationsOn && <LinkedRecordsPanel linked={applications} noun="application" nouns="Applications" createLabel="Create application" onCreate={canUseApplications(user, "create") ? () => setShowApplicationDialog(true) : undefined} />}

                            {tab === "cases" && serviceDeskEnabled && !cases.denied && <LinkedRecordsPanel linked={cases} noun="case" nouns="Cases" createLabel="Create case" onCreate={() => setShowCaseDialog(true)} />}

                            {tab === "tickets" && tickets.shown && <RecordTicketsPanel tickets={tickets} />}

                            {tab === "communications" && <RecordCommunications entityType="LEAD" entityId={lead.id} />}

                            {tab === "scoring" && modelScoringOn && <PredictiveScorePanel recordType="LEAD" recordId={lead.id} score={lead.predictiveScore} />}

                            {tab === "history" && <RecordHistory entityType="LEAD" entityId={lead.id} />}
                        </WorkspaceTabPanel>
                    </Card>
                </div>
            </div>

            {/* Phones (decision 10): a bottom action bar -- Call · Log · Note · More. */}
            <nav aria-label="Lead actions" className="fixed inset-x-0 bottom-0 z-30 flex items-center justify-around border-t bg-card px-1 py-1.5 md:hidden">
                {canCall ? (
                    <button type="button" onClick={handleClickToCall} className="flex min-w-11 flex-col items-center gap-0.5 px-1 py-1 text-xs"><Phone className="size-5" aria-hidden />Call</button>
                ) : null}
                <SendEmailButton variant="bar" blockedReason={emailComposer.blockedReason} loading={emailComposer.loading} onOpen={emailComposer.openComposer} />
                <WhatsAppButton variant="bar" leadId={lead.id} hasPhone={(!!lead.phone || !!lead.phoneHidden) && !lead.phoneReviewReason} />
                {telephonyEnabled || canLogActivity ? <button type="button" onClick={() => (telephonyEnabled ? setShowLogOutcomeDialog(true) : setShowActivityDialog(true))} className="flex min-w-11 flex-col items-center gap-0.5 px-1 py-1 text-xs"><Plus className="size-5" aria-hidden />{telephonyEnabled ? "Disposition" : "Log"}</button> : null}
                {canAddNote ? <button type="button" onClick={() => focusComposer("note")} className="flex min-w-11 flex-col items-center gap-0.5 px-1 py-1 text-xs"><NotebookPen className="size-5" aria-hidden />Note</button> : null}
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <button data-record-menu="" type="button" className="flex min-w-11 flex-col items-center gap-0.5 px-1 py-1 text-xs"><MoreHorizontal className="size-5" aria-hidden />More</button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" side="top">
                        {/* Note has its own button on this bar. */}
                        <DetailMenuItems items={addItems.filter((item) => item.label !== "Note").map((item) => ({ ...item, label: `Add ${item.label.toLowerCase()}`, separatorBefore: false }))} />
                        <DropdownMenuSeparator />
                        <DetailMenuItems items={menuItems} />
                    </DropdownMenuContent>
                </DropdownMenu>
            </nav>

            <EditLeadDialog lead={lead} open={showEditDialog} onOpenChange={setShowEditDialog} onSuccess={loadData} />
            <EmailComposerDialog composer={emailComposer} recordLabel={lead.name} onSent={() => setFeedKey((key) => key + 1)} />
            <RecordAddDialog entityType="lead" entityId={lead.id} recordName={lead.name} mode={addMode} onClose={() => setAddMode(null)} onCreated={(kind) => { setFeedKey((key) => key + 1); if (kind === "task") { setTasksRefreshKey((key) => key + 1); loadData(); } }} />
            <CreateActivityDialog open={showActivityDialog} onOpenChange={setShowActivityDialog} defaultLeadId={lead.id} trigger={<span hidden />} onSuccess={() => { setFeedKey((key) => key + 1); loadData(); }} />
            <CreateOpportunityDialog open={showOpportunityDialog} onOpenChange={setShowOpportunityDialog} defaultLeadId={lead.id} trigger={<span hidden />} onSuccess={afterOpportunityCreated} />
            {showApplicationDialog ? <CreateApplicationDialog open onClose={() => { setShowApplicationDialog(false); applications.reload(); }} defaults={{ leadId: lead.id }} /> : null}
            {serviceDeskEnabled ? <CreateCaseButton open={showCaseDialog} onOpenChange={(next) => { setShowCaseDialog(next); if (!next) cases.reload(); }} relatedLeadId={lead.id} requesterName={lead.name} requesterEmail={lead.email} requesterPhone={lead.phoneReviewReason ? null : lead.phone} /> : null}
            {tickets.element}
            {booking.element}
            <ExternalPushDialog open={showPushDialog} onClose={() => setShowPushDialog(false)} leadId={leadId} linkedOpportunities={opportunities} onPushed={() => setPushRefreshKey((key) => key + 1)} />
            {telephonyEnabled && <LogCallOutcomeDialog open={showLogOutcomeDialog} onClose={() => setShowLogOutcomeDialog(false)} leadId={leadId} onLogged={() => { setFeedKey((key) => key + 1); loadData(); }} />}
            <CallWithVoiceBotDialog open={showVoiceBotDialog} onClose={() => setShowVoiceBotDialog(false)} count={1} noun={["lead", "leads"]} recordName={lead.name} resolveTargets={async () => [{ leadId: lead.id }]} />
            {merge.element}
            {showInvite ? <InviteWindow leadId={leadId} onClose={() => setShowInvite(false)} onSent={() => setFeedKey((key) => key + 1)} /> : null}
            <RecordShareDialog open={showShareDialog} onClose={() => setShowShareDialog(false)} recordType="leads" recordId={leadId} recordLabel={lead.name} />
            <ApplyPlaybookDialog open={showPlaybookDialog} onClose={() => setShowPlaybookDialog(false)} leadId={leadId} targetModule="LEAD" onApplied={() => setTasksRefreshKey((key) => key + 1)} />
        </div>
    );
}
