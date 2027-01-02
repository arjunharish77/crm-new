"use client";

import type { ReactNode } from "react";
import { AudioLines, CalendarClock, ClipboardList, GitMerge, GraduationCap, LifeBuoy, ListPlus, MoreHorizontal, NotebookPen, Pencil, Phone, PhoneCall, Plus, Share2, Sparkles, Star, TicketCheck, Users } from "lucide-react";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { SendEmailButton } from "@/components/communications/composer/send-email-button";
import { DetailMenuItems, DetailPageHeader, type DetailMenuItem } from "@/components/detail-shell/detail-page-header";
import { LinkedRecordsPanel, linkedTabLabel, tabCountLabel } from "@/components/detail-shell/linked-records";
import { RecordActivityFeed } from "@/components/detail-shell/record-activity-feed";
import { RecordCommunications } from "@/components/detail-shell/record-communications";
import { RecordLoadErrorState } from "@/components/detail-shell/record-load-error";
import { WorkspaceTabPanel, WorkspaceTabs } from "@/components/detail-shell/workspace-tabs";
import { ContextualFormsPanel } from "@/components/forms/contextual-forms-panel";
import { RecordHistory } from "@/components/governance/record-history";
import { ExternalPushBadge } from "@/components/integrations/external-push-badge";
import { RecordTicketsPanel } from "@/components/internal-tickets/record-tickets-tab";
import { ContactFlagsCard } from "@/components/leads/contact-flags-card";
import { NextBestActionPanel } from "@/components/next-best-action/nba-panel";
import { PredictiveScorePanel } from "@/components/scoring/predictive-score";
import { NextTaskSection } from "@/components/tasks/next-task-section";
import { RelatedTasksPanel } from "@/components/tasks/related-tasks-panel";
import { CallScriptPanel } from "@/components/telephony/call-script-panel";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { DropdownMenu, DropdownMenuContent, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { CallWithVoiceBotDialog } from "@/components/voice-bots/call-with-voice-bot";
import { WhatsAppButton } from "@/components/whatsapp/whatsapp-button";
import { canUseApplications } from "@/lib/application-access";
import { useAiMessageDraft } from "@/providers/ai-message-draft-provider";
import type { PredictiveRecordScore } from "@/types/leads";
import { hasPhone, type RecordContact } from "./contact-lines";
import type { RecordPageState, RecordTab } from "./use-record-page";

// The look of a record's page, for a lead and for an opportunity (UI/UX plan decision 23 and §10.5): header with the
// name and quick actions; a summary column with one surface and dividers; the tabs; on a phone a bar at the bottom.
// The windows are downloaded when they are first opened.

const ActivityWindow = lazyWindow(() => import("@/app/dashboard/activities/create-activity-dialog").then((loaded) => loaded.CreateActivityDialog));
const AddWindow = lazyWindow(() => import("@/components/detail-shell/record-composer").then((loaded) => loaded.RecordAddDialog));
const ApplicationWindow = lazyWindow(() => import("@/components/applications/create-application-dialog").then((loaded) => loaded.CreateApplicationDialog));
const AssistantPanel = lazyWindow(() => import("@/components/ai/ai-assistant-panel").then((loaded) => loaded.AiAssistantPanel));
const CaseWindow = lazyWindow(() => import("@/components/cases/create-case-button").then((loaded) => loaded.CreateCaseButton));
const EmailWindow = lazyWindow(() => import("@/components/communications/composer/email-composer-dialog").then((loaded) => loaded.EmailComposerDialog));
const loadOutcomeWindow = () => import("@/components/telephony/log-call-outcome-dialog").then((loaded) => loaded.LogCallOutcomeDialog);
const OutcomeWindow = lazyWindow(loadOutcomeWindow);
const PlaybookWindow = lazyWindow(() => import("@/components/tasks/apply-playbook-dialog").then((loaded) => loaded.ApplyPlaybookDialog));
const PushWindow = lazyWindow(() => import("@/components/integrations/external-push-dialog").then((loaded) => loaded.ExternalPushDialog));
const ShareWindow = lazyWindow(() => import("@/components/common/record-share-dialog").then((loaded) => loaded.RecordShareDialog));

const BAR_BUTTON = "flex min-w-11 flex-col items-center gap-0.5 px-1 py-1 text-xs";
// The outcome window is the one used most: it is on its way before the press ends. A failure is told when it opens.
const fetchOutcomeWindow = () => { void loadOutcomeWindow().catch(() => undefined); };

function hasIntegrationsPermission(user: any) {
    const rolePermissions = typeof user?.role === "object" && user?.role ? user.role.permissions : null;
    return Boolean(user?.isTenantAdmin || user?.isPlatformAdmin || rolePermissions?.modules?.integrations === "full");
}

/** While the record is read, or when it can't be: what the page shows instead. Null when there is a record. */
export function recordPageInstead(page: Pick<RecordPageState, "loading" | "loadError" | "record" | "words" | "isLead" | "reload">): ReactNode {
    if (page.loading) {
        return (
            <div className="space-y-4" aria-busy="true">
                <Skeleton className="h-12 w-full" />
                {page.isLead ? null : <Skeleton className="h-9 w-full" />}
                <div className="grid gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
                    <Skeleton className="h-80" />
                    <Skeleton className="h-96" />
                </div>
            </div>
        );
    }
    if (!page.loadError && page.record) return null;
    return <RecordLoadErrorState error={page.loadError ?? "no-access"} noun={page.words.noun} listHref={page.words.href} listLabel={`Back to ${page.words.nouns}`} onRetry={page.reload} />;
}

export function RecordPageFrame({ page, contact, canEdit, leadId, canCall, onCall, subtitle, meta, path, addItems: ownAddItems = [], menuItems: ownMenuItems = [], summary, showFlags = true, above, details, ownTab, linkedOpportunities, score, children }: {
    page: RecordPageState<any, any>;
    contact: RecordContact;
    canEdit: boolean;
    /** The lead behind the record; its own id on a lead. */
    leadId: string | null | undefined;
    canCall: boolean;
    onCall: () => void;
    subtitle?: ReactNode;
    /** Beside the name: status and owner. */
    meta: ReactNode;
    /** Under the header: an opportunity's stages. */
    path?: ReactNode;
    addItems?: DetailMenuItem[];
    menuItems?: DetailMenuItem[];
    /** The sections of the summary card between the next task and Do not contact. */
    summary: ReactNode;
    showFlags?: boolean;
    /** Above the tabs. */
    above?: ReactNode;
    /** The Details tab. */
    details: ReactNode;
    /** The tab only this kind of record has, and where it goes. */
    ownTab: { value: RecordTab; label: string; place: "before tasks" | "after tasks"; content: ReactNode };
    linkedOpportunities?: Array<{ id: string; title?: string }>;
    score?: PredictiveRecordScore | null;
    /** Windows only this kind of record has. */
    children?: ReactNode;
}) {
    const { type, id, isLead, words, user, name, tab, tickets, booking, merge, emailComposer, applications, cases, openWindow, open, closeWindow, telephonyEnabled, canLogActivity, canAddNote, serviceDeskEnabled, applicationsOn } = page;
    const links = isLead ? { leadId: id } : { leadId: leadId ?? undefined, opportunityId: id };
    const canCreateApplication = page.catalogEnabled && canUseApplications(user, "create");
    const reachable = hasPhone(contact);

    // Opened once, a window stays, so it closes as before and keeps what it kept.
    const unsent = useAiMessageDraft(`${type}:${id}`).draft;
    // An unsent message is guarded against leaving the page also when the assistant isn't open.
    const assistant = useOpenedOnce(openWindow === "assistant" || !!unsent.composing || unsent.sending);
    const activity = useOpenedOnce(openWindow === "activity");
    const add = useOpenedOnce(page.addMode !== null);
    const aCase = useOpenedOnce(openWindow === "case");
    const email = useOpenedOnce(emailComposer.open);
    const outcome = useOpenedOnce(openWindow === "outcome");
    const playbook = useOpenedOnce(openWindow === "playbook");
    const push = useOpenedOnce(openWindow === "push");
    const share = useOpenedOnce(openWindow === "share");

    // Disposition needs only phone calling (the server's rule); Log activity needs Create on some activity type.
    const logActivityButton = !telephonyEnabled && !canLogActivity ? null : telephonyEnabled ? (
        <Button size="sm" onPointerEnter={fetchOutcomeWindow} onFocus={fetchOutcomeWindow} onClick={() => open("outcome")}><PhoneCall className="size-4" />Disposition</Button>
    ) : (
        <Button size="sm" onClick={() => open("activity")}><Plus className="size-4" />Log activity</Button>
    );

    // "+ Add": anything new on this record, each under its own permission.
    const lineDrawn = ownAddItems.some((item) => !item.hidden);
    const addItems: DetailMenuItem[] = [
        { label: "Note", icon: <NotebookPen className="size-4" />, onSelect: () => open("note"), hidden: !canAddNote },
        { label: "Task", icon: <ListPlus className="size-4" />, onSelect: () => open("task") },
        { label: "Other activity", icon: <Plus className="size-4" />, onSelect: () => open("activity"), hidden: !telephonyEnabled || !canLogActivity },
        ...ownAddItems,
        { label: "Case", icon: <LifeBuoy className="size-4" />, onSelect: () => open("case"), hidden: !serviceDeskEnabled, separatorBefore: !lineDrawn },
        { label: "Internal ticket", icon: <TicketCheck className="size-4" />, onSelect: tickets.raise, hidden: !tickets.canRaise, separatorBefore: !lineDrawn && !serviceDeskEnabled },
        { label: "Booking", icon: <CalendarClock className="size-4" />, onSelect: booking.book, hidden: !booking.canBook },
        { label: "Application", icon: <GraduationCap className="size-4" />, onSelect: () => open("application"), hidden: !canCreateApplication },
    ];
    const menuItems: DetailMenuItem[] = [
        { label: `Edit ${words.noun}`, icon: <Pencil className="size-4" />, onSelect: () => open("edit"), hidden: !canEdit },
        { label: "AI assistant", icon: <Sparkles className="size-4" />, onSelect: () => open("assistant") },
        { label: "Call with voice bot", icon: <AudioLines className="size-4" />, onSelect: () => open("voice-bot"), hidden: !page.voiceBotCalling.canCall || !contact.phone || !!contact.phoneReviewReason },
        { label: "Apply task playbook", icon: <ClipboardList className="size-4" />, onSelect: () => open("playbook") },
        ...ownMenuItems,
        { label: "Share", icon: <Users className="size-4" />, onSelect: () => open("share"), hidden: !page.canShare, separatorBefore: true },
        { label: `Merge with another ${words.noun}`, icon: <GitMerge className="size-4" />, onSelect: merge.start, hidden: !merge.canMerge },
        { label: "Push to external system", icon: <Share2 className="size-4" />, onSelect: () => open("push"), hidden: !(hasIntegrationsPermission(user) && page.dataPlatformEnabled) },
        {
            label: page.isFavorite ? "Remove from favourites" : "Add to favourites",
            icon: <Star className={page.isFavorite ? "size-4 fill-amber-500 text-amber-500" : "size-4"} />,
            onSelect: page.toggleFavorite,
        },
    ];
    const whatsApp = (variant?: "bar") => (leadId ? <WhatsAppButton variant={variant} leadId={leadId} hasPhone={reachable} opportunityId={isLead ? undefined : id} /> : null);
    const ownTabDef = { value: ownTab.value, label: ownTab.label };

    return (
        <div className="mx-auto min-w-0 max-w-[1440px] pb-20 md:pb-0">
            <DetailPageHeader
                onBack={page.goBack}
                title={name}
                subtitle={subtitle}
                meta={meta}
                quickActions={<>
                    {logActivityButton}
                    <SendEmailButton blockedReason={emailComposer.blockedReason} loading={emailComposer.loading} onOpen={emailComposer.openComposer} />
                    {whatsApp()}
                    <ContextualFormsPanel placement={isLead ? "LEAD_DETAIL" : "OPPORTUNITY_DETAIL"} context={links} entityData={page.record} onSaved={page.reload} />
                </>}
                addItems={addItems}
                menuItems={menuItems}
            />
            {path}
            <div className="mb-3 flex justify-end empty:hidden"><ExternalPushBadge {...(isLead ? { leadId: id } : { opportunityId: id })} refreshKey={page.pushRefreshKey} /></div>

            <div className="grid grid-cols-1 items-start gap-4 lg:grid-cols-[280px_minmax(0,1fr)]">
                {/* Phones show the activity first, then the summary (decision 10). */}
                <aside aria-label={`${words.Noun} summary`} className="order-2 min-w-0 space-y-4 lg:order-none lg:sticky lg:top-[calc(var(--app-header-offset,56px)+64px)]">
                    <Card className="gap-0 py-0">
                        <NextTaskSection tasks={page.tasks} onOpen={() => page.setTab("tasks")} />
                        {summary}
                        {showFlags ? <ContactFlagsCard entityType={type} entityId={id} /> : null}
                        <div className="p-2 empty:hidden"><CallScriptPanel recordType={type} recordId={id} /></div>
                    </Card>
                    <NextBestActionPanel recordType={type} recordId={id} />
                </aside>

                <div className="min-w-0 space-y-3">
                    {above}
                    <Card className="min-w-0 gap-0 overflow-hidden py-0">
                        <WorkspaceTabs<RecordTab>
                            value={tab}
                            onChange={page.setTab}
                            tabs={[
                                { value: "activity", label: "Activity" },
                                { value: "details", label: "Details" },
                                ...(ownTab.place === "before tasks" ? [ownTabDef] : []),
                                { value: "tasks", label: tabCountLabel("Tasks", page.tasks.length) },
                                ...(ownTab.place === "after tasks" ? [ownTabDef] : []),
                                ...(applicationsOn ? [{ value: "applications" as const, label: linkedTabLabel("Applications", applications) }] : []),
                                ...(serviceDeskEnabled && !cases.denied ? [{ value: "cases" as const, label: linkedTabLabel("Cases", cases) }] : []),
                                ...(tickets.shown ? [{ value: "tickets" as const, label: tickets.tabLabel }] : []),
                                { value: "communications", label: "Communications" },
                                ...(page.modelScoringOn ? [{ value: "scoring" as const, label: "Scoring" }] : []),
                                { value: "history", label: "History" },
                            ]}
                        />

                        <WorkspaceTabPanel value={tab}>
                            {tab === "activity" && (
                                <div className="space-y-4">
                                    <RecordActivityFeed entityType={words.noun} entityId={id} refreshKey={page.feedKey} canWriteNotes={canAddNote} />
                                </div>
                            )}

                            {tab === "details" && (
                                <div className="grid gap-x-5 md:grid-cols-2">
                                    {details}
                                    {canEdit ? <div className="md:col-span-2"><Button variant="outline" size="sm" className="mt-3" onClick={() => open("edit")}><Pencil className="size-4" />Edit {words.noun}</Button></div> : null}
                                </div>
                            )}

                            {tab === ownTab.value && ownTab.content}

                            {tab === "tasks" && <RelatedTasksPanel key={page.tasksRefreshKey} {...links} currentUserId={user?.id} recordName={name} onLoaded={page.setTasks} />}

                            {tab === "applications" && applicationsOn && <LinkedRecordsPanel linked={applications} noun="application" nouns="Applications" createLabel="Create application" onCreate={canCreateApplication ? () => open("application") : undefined} />}

                            {tab === "cases" && serviceDeskEnabled && !cases.denied && <LinkedRecordsPanel linked={cases} noun="case" nouns="Cases" createLabel="Create case" onCreate={() => open("case")} />}

                            {tab === "tickets" && tickets.shown && <RecordTicketsPanel tickets={tickets} />}

                            {tab === "communications" && <RecordCommunications entityType={type} entityId={id} />}

                            {tab === "scoring" && page.modelScoringOn && <PredictiveScorePanel recordType={type} recordId={id} score={score} />}

                            {tab === "history" && <RecordHistory entityType={type} entityId={id} />}
                        </WorkspaceTabPanel>
                    </Card>
                </div>
            </div>

            {/* Phones (decision 10): a bottom action bar -- Call · Log · Note · More. */}
            <nav aria-label={`${words.Noun} actions`} className="fixed inset-x-0 bottom-0 z-30 flex items-center justify-around border-t bg-card px-1 py-1.5 md:hidden">
                {canCall ? (
                    <button type="button" onClick={onCall} className={BAR_BUTTON}><Phone className="size-5" aria-hidden />Call</button>
                ) : null}
                <SendEmailButton variant="bar" blockedReason={emailComposer.blockedReason} loading={emailComposer.loading} onOpen={emailComposer.openComposer} />
                {whatsApp("bar")}
                {telephonyEnabled || canLogActivity ? <button type="button" onClick={() => open(telephonyEnabled ? "outcome" : "activity")} className={BAR_BUTTON}><Plus className="size-5" aria-hidden />{telephonyEnabled ? "Disposition" : "Log"}</button> : null}
                {canAddNote ? <button type="button" onClick={() => open("note")} className={BAR_BUTTON}><NotebookPen className="size-5" aria-hidden />Note</button> : null}
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <button data-record-menu="" type="button" className={BAR_BUTTON}><MoreHorizontal className="size-5" aria-hidden />More</button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" side="top">
                        {/* Note has its own button on this bar. */}
                        <DetailMenuItems items={addItems.filter((item) => item.label !== "Note").map((item) => ({ ...item, label: `Add ${item.label.toLowerCase()}`, separatorBefore: false }))} />
                        <DropdownMenuSeparator />
                        <DetailMenuItems items={menuItems} />
                    </DropdownMenuContent>
                </DropdownMenu>
            </nav>

            {children}
            {assistant ? <AssistantPanel open={openWindow === "assistant"} onOpenChange={(next) => (next ? open("assistant") : closeWindow("assistant"))} entityType={type} entityId={id} entityLabel={name} recipientEmail={contact.email} recipientPhone={contact.phoneReviewReason ? undefined : contact.phone} /> : null}
            {email ? <EmailWindow composer={emailComposer} recordLabel={contact.name} onSent={page.refreshFeed} /> : null}
            {add ? <AddWindow entityType={words.noun} entityId={id} recordName={name} leadId={isLead ? undefined : leadId} mode={page.addMode} onClose={() => { closeWindow("note"); closeWindow("task"); }} onCreated={(kind) => { page.refreshFeed(); if (kind === "task") { page.refreshTasks(); void page.reload(); } }} /> : null}
            {activity ? <ActivityWindow open={openWindow === "activity"} onOpenChange={(next) => (next ? open("activity") : closeWindow("activity"))} defaultLeadId={links.leadId} defaultOpportunityId={isLead ? undefined : id} trigger={<span hidden />} onSuccess={page.reloadAll} /> : null}
            {openWindow === "application" ? <ApplicationWindow open onClose={() => { closeWindow("application"); applications.reload(); }} defaults={links} /> : null}
            {serviceDeskEnabled && aCase ? <CaseWindow open={openWindow === "case"} onOpenChange={(next) => { if (next) open("case"); else { closeWindow("case"); cases.reload(); } }} relatedLeadId={links.leadId} relatedOpportunityId={isLead ? undefined : id} requesterName={contact.person} requesterEmail={contact.email} requesterPhone={contact.phoneReviewReason ? null : contact.phone} /> : null}
            {tickets.element}
            {booking.element}
            {push ? <PushWindow open={openWindow === "push"} onClose={() => closeWindow("push")} {...links} linkedOpportunities={linkedOpportunities} onPushed={page.refreshPushes} /> : null}
            {telephonyEnabled && outcome ? <OutcomeWindow open={openWindow === "outcome"} onClose={() => closeWindow("outcome")} {...links} onLogged={page.reloadAll} /> : null}
            <CallWithVoiceBotDialog open={openWindow === "voice-bot"} onClose={() => closeWindow("voice-bot")} count={1} noun={[words.noun, words.nouns]} recordName={name} resolveTargets={async () => [isLead ? { leadId: id } : { opportunityId: id }]} />
            {merge.element}
            {share ? <ShareWindow open={openWindow === "share"} onClose={() => closeWindow("share")} recordType={words.nouns} recordId={id} recordLabel={name} /> : null}
            {playbook ? <PlaybookWindow open={openWindow === "playbook"} onClose={() => closeWindow("playbook")} {...links} targetModule={type} onApplied={page.refreshTasks} /> : null}
        </div>
    );
}
