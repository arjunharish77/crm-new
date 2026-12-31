"use client";

import { CustomFieldList } from "@/components/common/custom-field-list";
import React, { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { toast } from "sonner";
import { AudioLines, CalendarClock, ClipboardList, GitMerge, GraduationCap, LifeBuoy, ListPlus, Mail, MoreHorizontal, NotebookPen, Pencil, Phone, PhoneCall, Plus, Share2, Sparkles, Star, TicketCheck, Users } from "lucide-react";
import { useBackToList } from "@/hooks/use-back-to-list";
import { apiFetch } from "@/lib/api";
import { Opportunity, OpportunityStageHistory, StageDefinition } from "@/types/opportunities";
import { CreateActivityDialog } from "@/app/dashboard/activities/create-activity-dialog";
import { EditOpportunityDialog } from "../edit-opportunity-dialog";
import { ContextualFormsPanel } from "@/components/forms/contextual-forms-panel";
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
import { RecordDetailsList, opportunityDetailValues, useRecordLayout } from "@/components/records/record-details";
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
import { NextBestActionPanel } from "@/components/next-best-action/nba-panel";
import { CallScriptPanel } from "@/components/telephony/call-script-panel";
import { AiAssistantPanel } from "@/components/ai/ai-assistant-panel";
import { OpportunityStageHistoryList } from "@/components/opportunities/opportunity-stage-history";
import { useStageMove } from "@/components/opportunities/stage-move-dialog";
import { StagePath } from "@/components/opportunities/stage-path";
import { StageTimeNote } from "@/components/opportunities/stage-time-note";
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
import { StatusBadge } from "@/components/common/status-badge";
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
import { isFavoriteRecord, recordRecentView, toggleFavoriteRecord } from "@/lib/recent-records";
import { useRecordsChanged } from "@/lib/records-events";
import { formatWorkspaceDate, formatWorkspaceDateTime, isPastDate } from "@/lib/date-format";
import { formatMoney } from "@/lib/display/format";
import { statusDisplay } from "@/lib/display/status";
import { PhoneText } from "@/components/common/phone-text";
import { CLOSED_LEAD } from "@/lib/closed-links";

const TABS = ["activity", "details", "tasks", "stages", "applications", "cases", "tickets", "communications", "scoring", "history"] as const;
type Tab = (typeof TABS)[number];

function hasIntegrationsPermission(user: any) {
    const rolePermissions = typeof user?.role === "object" && user?.role ? user.role.permissions : null;
    return Boolean(user?.isTenantAdmin || user?.isPlatformAdmin || rolePermissions?.modules?.integrations === "full");
}

// Opportunity record (UI/UX plan decision 23, §10.5 and §11.4): the lead record's layout, with
// the stage path under the header. Won and Lost ask for a reason, kept on the stage history.
export default function OpportunityDetailPage() {
    const params = useParams();
    const router = useRouter();
    const goBack = useBackToList("/dashboard/opportunities");
    const { user } = useAuth();
    const { layout: recordLayout } = useRecordLayout();
    const { can, canChangeOwner, canWriteNotes } = useRecordAccess();
    const canLogActivity = useCanCreateAnyType("activities");
    const [stageMoveDialog, askStageMove] = useStageMove();
    const opportunityId = params.id as string;
    const serviceDeskEnabled = useModuleEnabled("SERVICE_DESK");
    const catalogEnabled = useModuleEnabled("PRODUCT_CATALOG");
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const voiceBotCalling = useVoiceBotCalling();
    const dataPlatformEnabled = useModuleEnabled("DATA_PLATFORM");
    // The Scoring tab only exists while model scoring is switched on.
    const modelScoringOn = useModuleEnabled("PREDICTIVE_SCORING");
    const merge = useMergeFromRecord({ entityType: "OPPORTUNITY", recordId: opportunityId, onMerged: () => { loadData(); setFeedKey((key) => key + 1); } });
    const { call: placeClickToCall } = useClickToCall();

    const [opportunity, setOpportunity] = useState<Opportunity | null>(null);
    const canShare = useCanShareRecord("opportunities", opportunity);
    useRecordTitle(opportunity?.title);
    const [history, setHistory] = useState<OpportunityStageHistory[]>([]);
    const [tasks, setTasks] = useState<NextTaskRow[]>([]);
    const [loading, setLoading] = useState(true);
    const [loadError, setLoadError] = useState<RecordLoadError | null>(null);
    const applicationsOn = catalogEnabled && canUseApplications(user, "read");
    const { open: ticketsOpen } = useTicketAccess();
    const [tab, setTab] = useUrlState<Tab>("tab", "activity", { allowed: TABS.filter((name) => (name !== "scoring" || modelScoringOn) && (name !== "applications" || applicationsOn) && (name !== "cases" || serviceDeskEnabled) && (name !== "tickets" || ticketsOpen)) });
    const [feedKey, setFeedKey] = useState(0);
    const [tasksRefreshKey, setTasksRefreshKey] = useState(0);
    const [isFavorite, setIsFavorite] = useState(false);
    const [savingStage, setSavingStage] = useState(false);

    const [showEditDialog, setShowEditDialog] = useState(false);
    const [showActivityDialog, setShowActivityDialog] = useState(false);
    const [showCaseDialog, setShowCaseDialog] = useState(false);
    const [showApplicationDialog, setShowApplicationDialog] = useState(false);
    const [showPushDialog, setShowPushDialog] = useState(false);
    const [pushRefreshKey, setPushRefreshKey] = useState(0);
    const [showLogOutcomeDialog, setShowLogOutcomeDialog] = useState(false);
    const [showPlaybookDialog, setShowPlaybookDialog] = useState(false);
    const [showShareDialog, setShowShareDialog] = useState(false);
    const [showVoiceBotDialog, setShowVoiceBotDialog] = useState(false);
    // It waits for the opportunity, so its data is fetched once. "Send email" (piece 2): to the opportunity's own address; one context for the header button, the phone bar and the composer.
    const emailComposer = useEmailComposer("OPPORTUNITY", opportunity ? opportunityId : null, opportunity?.email ?? null);

    const applications = useLinkedApplications({ entityType: "OPPORTUNITY", entityId: opportunityId }, applicationsOn);
    const cases = useLinkedCases({ entityType: "OPPORTUNITY", entityId: opportunityId }, serviceDeskEnabled && !!opportunity);
    const tickets = useRecordTickets({ type: "OPPORTUNITY", id: opportunityId, label: opportunity?.title || "This opportunity" }, !!opportunity);
    const booking = useBookFor(opportunity?.leadId, opportunityId, () => setFeedKey((key) => key + 1));

    const loadData = useCallback(async () => {
        setLoadError(null);
        try {
            const [opp, histData, taskData] = await Promise.all([
                apiFetch<Opportunity>(`/opportunities/${opportunityId}`),
                apiFetch<OpportunityStageHistory[]>(`/opportunities/${opportunityId}/history`).catch(() => []),
                apiFetch<any[]>(`/tasks?opportunityId=${opportunityId}`).catch(() => []),
            ]);
            setOpportunity(opp);
            recordRecentView("opportunity", opportunityId, opp?.title || "Opportunity");
            setIsFavorite(isFavoriteRecord("opportunity", opportunityId));
            setHistory(Array.isArray(histData) ? histData : []);
            setTasks(Array.isArray(taskData) ? taskData : []);
        } catch (error) {
            setLoadError(recordLoadError(error));
        } finally {
            setLoading(false);
        }
    }, [opportunityId]);
    // Once per record, also when React runs effects twice in development.
    const loadedFor = useRef<string | null>(null);
    useEffect(() => {
        if (!opportunityId || loadedFor.current === opportunityId) return;
        loadedFor.current = opportunityId;
        loadData();
    }, [opportunityId, loadData]);
    // Refetch when the header's Create menu adds something here (no full reload).
    useRecordsChanged(["activity", "task", "opportunity"], () => { loadData(); setFeedKey((key) => key + 1); });

    // "Add note" / "Add task" open a dialog (they used to be a form inline above the history).
    const [aiOpen, setAiOpen] = useState(false);
    // One custom field changed on the Details tab.
    // `also`: dependent choices cleared in the same save (they no longer belong to the new value).
    const saveCustomField = async (key: string, value: unknown, also: Record<string, null> = {}) => {
        const saved = await apiFetch<Opportunity>(`/opportunities/${opportunityId}`, { method: "PATCH", body: JSON.stringify({ customFields: { ...also, [key]: value } }) });
        setOpportunity((current) => (current ? { ...current, customFields: (saved as any)?.customFields ?? { ...(current as any).customFields, ...also, [key]: value } } : current));
    };
    const [addMode, setAddMode] = useState<ComposerMode | null>(null);
    const focusComposer = (mode: ComposerMode) => setAddMode(mode);

    const changeStage = async (stage: StageDefinition) => {
        if (!opportunity || stage.id === opportunity.stageId) return;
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
                            loadData();
                        } catch {
                            toast.error("Couldn't undo");
                        }
                    },
                },
            });
            loadData();
        } catch (error: any) {
            setOpportunity(previous);
            toast.error(error?.message || "Couldn't change the stage");
        } finally {
            setSavingStage(false);
        }
    };

    if (loading) {
        return (
            <div className="space-y-4" aria-busy="true">
                <Skeleton className="h-12 w-full" />
                <Skeleton className="h-9 w-full" />
                <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
                    <Skeleton className="h-80" />
                    <Skeleton className="h-96" />
                </div>
            </div>
        );
    }
    if (loadError || !opportunity) {
        return <RecordLoadErrorState error={loadError ?? "no-access"} noun="opportunity" listHref="/dashboard/opportunities" listLabel="Back to opportunities" onRetry={loadData} />;
    }

    const stages = opportunity.opportunityType?.stages ?? [];
    const currentStage = stages.find((stage) => stage.id === opportunity.stageId) ?? opportunity.stage;
    const lead = opportunity.lead;
    // Click-to-call only (no tel: links); a hidden number is still callable by record.
    // The phone and email are the opportunity's own, also for someone who can't open the lead (owner, 27 Dec 2026).
    const hasPhone = !opportunity.phoneReviewReason && (!!opportunity.phone || !!opportunity.phoneHidden);
    const canCall = telephonyEnabled && hasPhone;
    // The student's name is the opportunity's own, also where the lead's page is closed to this person.
    const contactName = opportunity.leadName || opportunity.title;
    const callLead = () => { if (canCall) void placeClickToCall(opportunity.phone || null, { ...(lead ? { leadId: opportunity.leadId } : {}), opportunityId: opportunity.id, label: contactName }); };
    const openEmailComposer = async () => { const reason = await emailComposer.openComposer(); if (reason) toast.error(reason); };
    const closeOverdue = !!opportunity.expectedCloseDate && isPastDate(opportunity.expectedCloseDate) && !currentStage?.isClosed;

    // Buttons the person can't use are hidden (role module level + permission template actions for this type).
    const canEditOpportunity = can("opportunities", "edit", opportunity.opportunityTypeId);
    const canAddNote = canWriteNotes("opportunities");
    // Disposition needs only phone calling (the server's rule); Log activity needs Create on some activity type.
    const logActivityButton = !telephonyEnabled && !canLogActivity ? null : telephonyEnabled ? (
        <Button size="sm" onClick={() => setShowLogOutcomeDialog(true)}><PhoneCall className="size-4" />Disposition</Button>
    ) : (
        <Button size="sm" onClick={() => setShowActivityDialog(true)}><Plus className="size-4" />Log activity</Button>
    );

    // "+ Add": anything new on this opportunity, each under its own permission.
    const addItems: DetailMenuItem[] = [
        { label: "Note", icon: <NotebookPen className="size-4" />, onSelect: () => focusComposer("note"), hidden: !canAddNote },
        { label: "Task", icon: <ListPlus className="size-4" />, onSelect: () => focusComposer("task") },
        { label: "Other activity", icon: <Plus className="size-4" />, onSelect: () => setShowActivityDialog(true), hidden: !telephonyEnabled || !canLogActivity },
        { label: "Case", icon: <LifeBuoy className="size-4" />, onSelect: () => setShowCaseDialog(true), hidden: !serviceDeskEnabled, separatorBefore: true },
        { label: "Internal ticket", icon: <TicketCheck className="size-4" />, onSelect: tickets.raise, hidden: !tickets.canRaise, separatorBefore: !serviceDeskEnabled },
        { label: "Booking", icon: <CalendarClock className="size-4" />, onSelect: booking.book, hidden: !booking.canBook },
        { label: "Application", icon: <GraduationCap className="size-4" />, onSelect: () => setShowApplicationDialog(true), hidden: !catalogEnabled || !canUseApplications(user, "create") },
    ];
    const menuItems: DetailMenuItem[] = [
        { label: "Edit opportunity", icon: <Pencil className="size-4" />, onSelect: () => setShowEditDialog(true), hidden: !canEditOpportunity },
        { label: "AI assistant", icon: <Sparkles className="size-4" />, onSelect: () => setAiOpen(true) },
        { label: "Call with voice bot", icon: <AudioLines className="size-4" />, onSelect: () => setShowVoiceBotDialog(true), hidden: !voiceBotCalling.canCall || !opportunity.phone || !!opportunity.phoneReviewReason },
        { label: "Apply task playbook", icon: <ClipboardList className="size-4" />, onSelect: () => setShowPlaybookDialog(true) },
        { label: "Share", icon: <Users className="size-4" />, onSelect: () => setShowShareDialog(true), hidden: !canShare, separatorBefore: true },
        { label: "Merge with another opportunity", icon: <GitMerge className="size-4" />, onSelect: merge.start, hidden: !merge.canMerge },
        { label: "Push to external system", icon: <Share2 className="size-4" />, onSelect: () => setShowPushDialog(true), hidden: !(hasIntegrationsPermission(user) && dataPlatformEnabled) },
        {
            label: isFavorite ? "Remove from favourites" : "Add to favourites",
            icon: <Star className={isFavorite ? "size-4 fill-amber-500 text-amber-500" : "size-4"} />,
            onSelect: () => { toggleFavoriteRecord("opportunity", opportunity.id, opportunity.title || "Opportunity"); setIsFavorite((current) => !current); },
        },
    ];

    return (
        <div className="mx-auto min-w-0 max-w-[1440px] pb-20 md:pb-0">
            <DetailPageHeader
                onBack={goBack}
                title={opportunity.title}
                subtitle={[formatMoney(opportunity.amount ?? 0), opportunity.opportunityType?.name, opportunity.leadName].filter(Boolean).join(" · ")}
                meta={<>
                    {currentStage ? <StatusBadge tone={currentStage.isClosed ? (currentStage.isWon ? "success" : "danger") : "neutral"} dotColor={currentStage.isClosed ? null : currentStage.color} label={currentStage.label || currentStage.name} /> : null}
                    <OwnerControl entityType="OPPORTUNITY" entityId={opportunity.id} ownerId={opportunity.ownerId} ownerName={opportunity.ownerName} onChanged={loadData} readOnly={!canChangeOwner("opportunities", opportunity.opportunityTypeId)} />
                </>}
                quickActions={<>
                    {logActivityButton}
                    <SendEmailButton blockedReason={emailComposer.blockedReason} loading={emailComposer.loading} onOpen={emailComposer.openComposer} />
                    {opportunity.leadId ? <WhatsAppButton leadId={opportunity.leadId} hasPhone={hasPhone} opportunityId={opportunity.id} /> : null}
                    <ContextualFormsPanel placement="OPPORTUNITY_DETAIL" context={{ leadId: opportunity.leadId, opportunityId: opportunity.id }} entityData={opportunity} onSaved={loadData} />
                </>}
                addItems={addItems}
                menuItems={menuItems}
            />
            {stageMoveDialog}
            <AiAssistantPanel open={aiOpen} onOpenChange={setAiOpen} entityType="OPPORTUNITY" entityId={opportunity.id} entityLabel={opportunity.title} recipientEmail={opportunity.email} recipientPhone={opportunity.phone} />

            {stages.length ? (
                <div className="mb-4">
                    <StagePath stages={stages} currentStageId={opportunity.stageId} onSelect={changeStage} disabled={savingStage || !canEditOpportunity} />
                    <StageTimeNote since={opportunity.stageSince} stage={currentStage} className="mt-1.5" />
                </div>
            ) : null}

            <div className="mb-3 flex justify-end empty:hidden"><ExternalPushBadge opportunityId={opportunityId} refreshKey={pushRefreshKey} /></div>

            <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
                <aside aria-label="Opportunity summary" className="order-2 min-w-0 space-y-4 lg:order-none lg:sticky lg:top-[calc(var(--app-header-offset,56px)+64px)]">
                    <Card className="gap-0 py-0">
                        <NextTaskSection tasks={tasks} onOpen={() => setTab("tasks")} />
                        <section aria-labelledby="opp-facts-heading" className="border-b px-4 pb-2 pt-4">
                            {/* Opportunity Details (owner, 22 Dec 2026): the fields an admin picked in Settings › Data › Record details. */}
                            <h2 id="opp-facts-heading" className="text-sm font-semibold">Opportunity Details</h2>
                            <RecordDetailsList objectType="OPPORTUNITY" keys={recordLayout.opportunityDetails} customValues={opportunity.customFields} typeId={opportunity.opportunityTypeId}
                                values={opportunityDetailValues(opportunity, { probability: currentStage ? currentStage.probability ?? 0 : null, stageName: currentStage?.label ?? currentStage?.name ?? null, closeOverdue })} />
                        </section>
                        <section aria-labelledby="opp-lead-heading" className="border-b p-4">
                            <h2 id="opp-lead-heading" className="mb-2 text-sm font-semibold">Lead</h2>
                            {lead || opportunity.closedLead ? (
                                <div className="space-y-2 text-sm">
                                    {lead ? <Link href={`/dashboard/leads/${opportunity.leadId}`} className="block break-words font-medium hover:underline">{lead.name}</Link> : opportunity.leadName ? <p className="break-words font-medium">{opportunity.leadName}</p> : <p className="text-muted-foreground">{CLOSED_LEAD}</p>}
                                    <ul className="space-y-1.5">
                                        <li className="flex min-w-0 items-center gap-2">
                                            <Mail className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                            {opportunity.email ? <button type="button" onClick={openEmailComposer} className="min-w-0 break-all rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{opportunity.email}</button> : <span className="text-muted-foreground">{opportunity.emailHidden ? "Hidden" : "No email"}</span>}
                                        </li>
                                        {/* With large text the Call button goes under the number, and a number wider than the card wraps. */}
                                        <li className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                                            <span className="flex min-w-0 max-w-full items-center gap-2">
                                                <Phone className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                                {opportunity.phoneReviewReason ? <span role="status" className="min-w-0 text-sm text-status-warning-foreground">{opportunity.phone} — Needs review. {lead ? "Edit the lead to confirm its country and number." : "Someone who can open the lead must confirm its country and number."}</span> : opportunity.phone || opportunity.phoneHidden ? (
                                                    canCall ? (
                                                        <button type="button" onClick={callLead} aria-label={`Call ${contactName}`} className="min-w-0 rounded-sm text-left tabular-nums hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                                            {opportunity.phone ? <PhoneText value={opportunity.phone} wraps /> : <span className="text-muted-foreground">Hidden</span>}
                                                        </button>
                                                    ) : opportunity.phone ? <span className="min-w-0 tabular-nums"><PhoneText value={opportunity.phone} wraps /></span> : <span className="text-muted-foreground">Hidden</span>
                                                ) : <span className="text-muted-foreground">No phone</span>}
                                            </span>
                                            {canCall ? <Button size="xs" variant="outline" className="ml-auto" onClick={callLead}>Call</Button> : null}
                                        </li>
                                    </ul>
                                </div>
                            ) : <p className="text-sm text-muted-foreground">No linked lead.</p>}
                            {opportunity.portalSubmission ? <p className="mt-2 text-sm"><span className="text-muted-foreground">Portal: </span><Link href={opportunity.portalSubmission.href} className="break-words font-medium hover:underline">{opportunity.portalSubmission.portalName}, no. {opportunity.portalSubmission.number}</Link></p> : null}
                        </section>
                        {lead || opportunity.closedLead ? <ContactFlagsCard entityType="OPPORTUNITY" entityId={opportunity.id} /> : null}
                        <div className="p-2 empty:hidden"><CallScriptPanel recordType="OPPORTUNITY" recordId={opportunity.id} /></div>
                    </Card>
                    <NextBestActionPanel recordType="OPPORTUNITY" recordId={opportunity.id} />
                </aside>

                <div className="min-w-0">
                    <Card className="min-w-0 gap-0 overflow-hidden py-0">
                        <WorkspaceTabs
                            value={tab}
                            onChange={setTab}
                            tabs={[
                                { value: "activity", label: "Activity" },
                                { value: "details", label: "Details" },
                                { value: "tasks", label: tabCountLabel("Tasks", tasks.length) },
                                { value: "stages", label: `Stage history (${history.length})` },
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
                                    <RecordActivityFeed entityType="opportunity" entityId={opportunity.id} refreshKey={feedKey} canWriteNotes={canAddNote} />
                                </div>
                            )}

                            {tab === "details" && (
                                <div className="grid gap-x-5 md:grid-cols-2">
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
                                    <CustomFieldList objectType="OPPORTUNITY" typeId={opportunity.opportunityTypeId} values={(opportunity as any).customFields} className="md:col-span-2" onSave={canEditOpportunity ? saveCustomField : undefined} />
                                    {canEditOpportunity ? <div className="md:col-span-2"><Button variant="outline" size="sm" className="mt-3" onClick={() => setShowEditDialog(true)}><Pencil className="size-4" />Edit opportunity</Button></div> : null}
                                </div>
                            )}

                            {tab === "tasks" && <RelatedTasksPanel key={tasksRefreshKey} leadId={opportunity.leadId} opportunityId={opportunity.id} currentUserId={user?.id} recordName={opportunity.title || "Opportunity"} onLoaded={setTasks} />}

                            {tab === "stages" && <OpportunityStageHistoryList history={history} />}

                            {tab === "applications" && applicationsOn && <LinkedRecordsPanel linked={applications} noun="application" nouns="Applications" createLabel="Create application" onCreate={canUseApplications(user, "create") ? () => setShowApplicationDialog(true) : undefined} />}

                            {tab === "cases" && serviceDeskEnabled && !cases.denied && <LinkedRecordsPanel linked={cases} noun="case" nouns="Cases" createLabel="Create case" onCreate={() => setShowCaseDialog(true)} />}

                            {tab === "tickets" && tickets.shown && <RecordTicketsPanel tickets={tickets} />}

                            {tab === "communications" && <RecordCommunications entityType="OPPORTUNITY" entityId={opportunity.id} />}

                            {tab === "scoring" && modelScoringOn && <PredictiveScorePanel recordType="OPPORTUNITY" recordId={opportunity.id} score={opportunity.predictiveScore} />}

                            {tab === "history" && <RecordHistory entityType="OPPORTUNITY" entityId={opportunity.id} />}
                        </WorkspaceTabPanel>
                    </Card>
                </div>
            </div>

            {/* Phones (decision 10): a bottom action bar -- Call · Log · Note · More. */}
            <nav aria-label="Opportunity actions" className="fixed inset-x-0 bottom-0 z-30 flex items-center justify-around border-t bg-card px-1 py-1.5 md:hidden">
                {canCall ? (
                    <button type="button" onClick={callLead} className="flex min-w-11 flex-col items-center gap-0.5 px-1 py-1 text-xs"><Phone className="size-5" aria-hidden />Call</button>
                ) : null}
                <SendEmailButton variant="bar" blockedReason={emailComposer.blockedReason} loading={emailComposer.loading} onOpen={emailComposer.openComposer} />
                {opportunity.leadId ? <WhatsAppButton variant="bar" leadId={opportunity.leadId} hasPhone={hasPhone} opportunityId={opportunity.id} /> : null}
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

            <EditOpportunityDialog opportunity={opportunity} open={showEditDialog} onOpenChange={setShowEditDialog} onSuccess={loadData} />
            <EmailComposerDialog composer={emailComposer} recordLabel={contactName} onSent={() => setFeedKey((key) => key + 1)} />
            <RecordAddDialog entityType="opportunity" entityId={opportunity.id} recordName={opportunity.title} leadId={opportunity.leadId} mode={addMode} onClose={() => setAddMode(null)} onCreated={(kind) => { setFeedKey((key) => key + 1); if (kind === "task") { setTasksRefreshKey((key) => key + 1); loadData(); } }} />
            <CreateActivityDialog open={showActivityDialog} onOpenChange={setShowActivityDialog} defaultLeadId={opportunity.leadId || undefined} defaultOpportunityId={opportunity.id} trigger={<span hidden />} onSuccess={() => { setFeedKey((key) => key + 1); loadData(); }} />
            {showApplicationDialog ? <CreateApplicationDialog open onClose={() => { setShowApplicationDialog(false); applications.reload(); }} defaults={{ leadId: opportunity.leadId, opportunityId: opportunity.id }} /> : null}
            {serviceDeskEnabled ? <CreateCaseButton open={showCaseDialog} onOpenChange={(next) => { setShowCaseDialog(next); if (!next) cases.reload(); }} relatedOpportunityId={opportunity.id} relatedLeadId={opportunity.leadId || undefined} requesterName={opportunity.leadName ?? undefined} requesterEmail={opportunity.email} requesterPhone={opportunity.phoneReviewReason ? null : opportunity.phone} /> : null}
            {tickets.element}
            {booking.element}
            <ExternalPushDialog open={showPushDialog} onClose={() => setShowPushDialog(false)} leadId={opportunity.leadId} opportunityId={opportunity.id} onPushed={() => setPushRefreshKey((key) => key + 1)} />
            {telephonyEnabled && <LogCallOutcomeDialog open={showLogOutcomeDialog} onClose={() => setShowLogOutcomeDialog(false)} leadId={opportunity.leadId} opportunityId={opportunity.id} onLogged={() => { setFeedKey((key) => key + 1); loadData(); }} />}
            <CallWithVoiceBotDialog open={showVoiceBotDialog} onClose={() => setShowVoiceBotDialog(false)} count={1} noun={["opportunity", "opportunities"]} recordName={opportunity.title} resolveTargets={async () => [{ opportunityId: opportunity.id }]} />
            {merge.element}
            <RecordShareDialog open={showShareDialog} onClose={() => setShowShareDialog(false)} recordType="opportunities" recordId={opportunity.id} recordLabel={opportunity.title} />
            <ApplyPlaybookDialog open={showPlaybookDialog} onClose={() => setShowPlaybookDialog(false)} leadId={opportunity.leadId} opportunityId={opportunity.id} targetModule="OPPORTUNITY" onApplied={() => setTasksRefreshKey((key) => key + 1)} />
        </div>
    );
}
