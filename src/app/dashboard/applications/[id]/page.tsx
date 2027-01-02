"use client";
import { use, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ApplicationEligibility } from "@/components/applications/application-eligibility";
import { ChangeStage, DocumentChecklist, useApplicationWorkflow } from "@/components/applications/application-workflow";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { RecordLoadErrorState, recordLoadError, type RecordLoadError } from "@/components/detail-shell/record-load-error";
import { PageSkeleton } from "@/components/common/skeletons";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { RecordTicketsCard, useRecordTickets, type RecordTickets } from "@/components/internal-tickets/record-tickets-tab";
import { HistoryCard } from "@/components/governance/history-card";
import { useRecordTitle } from "@/components/app-states/page-title";
import { applicationLinks } from "@/lib/application-links";
import { CLOSED_LEAD } from "@/lib/closed-links";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { OwnerControl } from "@/components/detail-shell/owner-control";
import { canUseApplications } from "@/lib/application-access";
import { useAuth } from "@/providers/auth-provider";
import { useClickToCall } from "@/hooks/use-click-to-call";
import { CustomFieldList } from "@/components/common/custom-field-list";
import { useCustomFieldDefinitions } from "@/components/common/custom-field-columns";
import { fieldPermissionMap } from "@/lib/field-permission-map";
import { PhoneText } from "@/components/common/phone-text";
import { WhatsAppButton } from "@/components/whatsapp/whatsapp-button";
import { EmailComposerDialog } from "@/components/communications/composer/email-composer-dialog";
import { useEmailComposer } from "@/components/communications/composer/use-email-composer";
import { RecordActivityFeed } from "@/components/detail-shell/record-activity-feed";
import { PageTabs, usePageTab, type PageTab } from "@/components/common/page-tabs";
import { useRecordAccess } from "@/hooks/use-record-access";
import { SendEmailButton } from "@/components/communications/composer/send-email-button";
import { Phone, PhoneCall, TicketCheck } from "lucide-react";
export default function ApplicationDetail({ params }: { params: Promise<{ id: string }> }) {
    const { id } = use(params);
    const [record, setRecord] = useState<any>(null),
        [error, setError] = useState<RecordLoadError | null>(null),
        [attempt, setAttempt] = useState(0);
    const [lead, setLead] = useState<any>(null);
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const { user } = useAuth();
    const { call: placeCall } = useClickToCall();
    useRecordTitle(record?.applicationNumber);
    const emailComposer = useEmailComposer("LEAD", lead?.id ?? null, lead?.email ?? null);
    const [feedKey, setFeedKey] = useState(0);
    const [historyKey, setHistoryKey] = useState(0);
    const tickets = useRecordTickets({ type: "APPLICATION", id, label: record?.applicationNumber || "This application" }, !!record);
    // A lead they can't open isn't asked for.
    const leadId: string | null = record?.leadClosed ? null : record?.leadId ?? null;
    useEffect(() => {
        setLead(null);
        if (!leadId) return;
        const controller = new AbortController();
        // One that can't be read (403/404) just leaves the name without contact buttons.
        apiFetch("/leads/" + encodeURIComponent(leadId), { signal: controller.signal })
            .then((value) => {
                if (!controller.signal.aborted) setLead(value);
            })
            .catch(() => {
                if (!controller.signal.aborted) setLead(null);
            });
        return () => controller.abort();
    }, [leadId]);
    useEffect(() => {
        // Not cancellable, so it shares the header's request for this same application.
        let active = true;
        setRecord(null);
        setError(null);
        apiFetch("/applications/" + id)
            .then((value) => {
                if (active) setRecord(value);
            })
            .catch((error) => {
                if (active) setError(recordLoadError(error));
            });
        return () => { active = false; };
    }, [id, attempt]);
    return (
        <div className="min-w-0 space-y-4">
            {error ? (
                <RecordLoadErrorState error={error} noun="application" listHref="/dashboard/applications" listLabel="Back to applications" onRetry={() => setAttempt((n) => n + 1)} />
            ) : !record ? (
                <div role="status" aria-label="Loading application…"><PageSkeleton /></div>
            ) : (
                <>
                    <PageHeader title={record.applicationNumber} description={record.applicantName || (record.leadClosed ? CLOSED_LEAD : "Applicant unavailable")} backHref="/dashboard/applications" backLabel="Applications" secondaryActions={tickets.canRaise ? <Button size="sm" variant="outline" onClick={tickets.raise}><TicketCheck className="size-4" />Raise ticket</Button> : undefined} />
                    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                        {applicationLinks(record).map((link) => (
                            <span key={link.label} className="min-w-0 break-words">
                                <span className="text-muted-foreground">{link.label}: </span>
                                {link.href ? <HoverLink href={link.href} className="font-medium hover:underline">{link.text}</HoverLink> : <span>{link.text}</span>}
                            </span>
                        ))}
                        {/* Same as the lead page (21 Dec 2026): click-to-call with a Yes/No confirmation, no dialer
                            links and no chat button; a hidden number shows as "Hidden" and is called by record. */}
                        {lead && !lead.phoneReviewReason && (lead.phone || lead.phoneHidden) ? (
                            <span className="flex flex-wrap items-center gap-1.5">
                                <Phone className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                {telephonyEnabled ? (
                                    <>
                                        <button type="button" onClick={() => placeCall(lead.phone || null, { leadId: record.leadId, opportunityId: record.opportunityId, label: lead.name })} aria-label={`Call ${lead.name}`} className="rounded-sm tabular-nums hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                            {lead.phone ? <PhoneText value={lead.phone} /> : <span className="text-muted-foreground">Hidden</span>}
                                        </button>
                                        <Button size="sm" variant="outline" onClick={() => placeCall(lead.phone || null, { leadId: record.leadId, opportunityId: record.opportunityId, label: lead.name })}><PhoneCall className="size-4" />Call</Button>
                                    </>
                                ) : lead.phone ? <span className="tabular-nums"><PhoneText value={lead.phone} /></span> : <span className="text-muted-foreground">Hidden</span>}
                            </span>
                        ) : null}
                        {lead ? (
                            <span className="flex flex-wrap items-center gap-1.5">
                                <SendEmailButton blockedReason={emailComposer.blockedReason} loading={emailComposer.loading} onOpen={emailComposer.openComposer} />
                                <WhatsAppButton leadId={lead.id} hasPhone={(!!lead.phone || !!lead.phoneHidden) && !lead.phoneReviewReason} opportunityId={record.opportunityClosed ? undefined : record.opportunityId ?? undefined} />
                            </span>
                        ) : null}
                    </div>
                    {/* The facts in one line across the page (UI review 23 Dec 2026, L13). */}
                    <Card className="min-w-0 p-3">
                        <h2 className="sr-only">Application details</h2>
                        <dl className="grid grid-cols-[repeat(auto-fit,minmax(9rem,1fr))] gap-x-4 gap-y-2">
                            {([
                                ["University", record.universityName],
                                ["Program", record.programName],
                                ["Course", record.courseName || "Not selected"],
                                ["Intake", record.intakeName || "Not selected"],
                                ["Stage", record.stageName],
                                ["Owner", canUseApplications(user, "manage")
                                    ? <span key="owner" className="-my-1 -ml-2 inline-flex"><OwnerControl entityType="APPLICATION" entityId={id} ownerId={record.ownerId} ownerName={record.ownerName} onChanged={() => setAttempt((n) => n + 1)} /></span>
                                    : record.ownerName || "Unassigned"],
                                ["Created", formatWorkspaceDateTime(record.createdAt)],
                            ] satisfies Array<[string, React.ReactNode]>).map(([label, value]) => (
                                <div key={label} className="min-w-0">
                                    <dt className="text-xs text-muted-foreground">{label}</dt>
                                    <dd className="break-words text-sm">{value}</dd>
                                </div>
                            ))}
                        </dl>
                    </Card>
                    <ApplicationFieldsCard record={record} onSave={async (key, value, also) => { setRecord({ ...record, ...await apiFetch<any>(`/applications/${id}`, { method: "PATCH", body: JSON.stringify({ customFields: { ...also, [key]: value } }) }) }); setHistoryKey((n) => n + 1); }} />
                    <ApplicationBody id={id} record={record} leadId={lead?.id ?? null} feedKey={feedKey} tickets={tickets} onChanged={() => setAttempt((n) => n + 1)} />
                    <HistoryCard entityType="APPLICATION" entityId={id} refreshKey={attempt + historyKey} />
                    {lead ? <EmailComposerDialog composer={emailComposer} recordLabel={lead.name} onSent={() => setFeedKey((n) => n + 1)} /> : null}
                    {tickets.element}
                </>
            )}
        </div>
    );
}

/** The workspace's own fields for applications to this program; no card when there are none this person may see. */
function ApplicationFieldsCard({ record, onSave }: { record: any; onSave: (key: string, value: unknown, also?: Record<string, null>) => Promise<void> }) {
    const { user } = useAuth();
    const fields = useCustomFieldDefinitions("APPLICATION");
    const access = user ? fieldPermissionMap(user as any, "applications") : {};
    if (!fields.some((field) => (!field.entityTypeId || field.entityTypeId === record.programId) && access[field.key] !== "hidden")) return null;
    return (
        <Card className="min-w-0 gap-2 p-3">
            <h2 className="font-semibold">Details</h2>
            <CustomFieldList objectType="APPLICATION" typeId={record.programId} title={null} wide values={record.customFields} onSave={canUseApplications(user, "update") ? onSave : undefined} />
        </Card>
    );
}

const STAGE_HISTORY_PAGE = 5;
const BODY_TABS: PageTab<"documents" | "activity">[] = [{ value: "documents", label: "Documents and eligibility" }, { value: "activity", label: "Applicant’s activity" }];

// What is worked on (documents, eligibility) beside what is done about it (the next stage) and
// what was done before, so the page is about one screen on a desktop and one column on a phone.
// The applicant's calls, messages and notes are one tab away, for people who can open the lead.
function ApplicationBody({ id, record, leadId, feedKey, tickets, onChanged }: { id: string; record: any; leadId: string | null; feedKey: number; tickets: RecordTickets; onChanged: () => void }) {
    const [tab, setTab] = usePageTab(BODY_TABS, "documents");
    const { canWriteNotes } = useRecordAccess();
    const shown = leadId ? tab : "documents";
    const workflow = useApplicationWorkflow(id, record.stageId);
    const history: any[] = record.history;
    const pages = usePagedList(history, STAGE_HISTORY_PAGE, id);
    return (
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
            <div className="min-w-0 space-y-4">
                {leadId ? (
                    <PageTabs label="Application sections" value={shown} onChange={setTab} tabs={BODY_TABS} />
                ) : null}
                <div role={leadId ? "tabpanel" : undefined} aria-labelledby={leadId ? `tab-${shown}` : undefined} className="space-y-4">
                    {shown === "activity" && leadId ? (
                        <Card className="min-w-0 p-3 md:p-4"><RecordActivityFeed entityType="lead" entityId={leadId} refreshKey={feedKey} canWriteNotes={canWriteNotes("leads")} /></Card>
                    ) : (
                        <>
                            <DocumentChecklist applicationId={id} workflow={workflow} />
                            <ApplicationEligibility applicationId={id} />
                        </>
                    )}
                </div>
            </div>
            <div className="min-w-0 space-y-4">
                <ChangeStage applicationId={id} stageId={record.stageId} programId={record.programId} values={record.customFields ?? {}} workflow={workflow} onChanged={onChanged} />
                <RecordTicketsCard tickets={tickets} />
                <Card className="min-w-0 gap-2 p-4">
                    <h2 className="font-semibold">Stage history</h2>
                    {history.length ? (
                        <>
                            <ul className="space-y-2">
                                {pages.items.map((item: any) => (
                                    <li key={item.id} className="border-l-2 pl-3">
                                        <p className="flex flex-wrap items-baseline gap-x-2">
                                            <span className="break-words text-sm font-medium">{item.stageName}</span>
                                            <span className="break-words text-xs text-muted-foreground">
                                                {item.changedByName || "System"} · {formatWorkspaceDateTime(item.changedAt)}
                                            </span>
                                        </p>
                                        {item.notes ? <p className="break-words text-sm">{item.notes}</p> : null}
                                    </li>
                                ))}
                            </ul>
                            <ListPager paging={pages} label="Stage history" />
                        </>
                    ) : (
                        <p className="text-sm text-muted-foreground">No stage history yet.</p>
                    )}
                </Card>
            </div>
        </div>
    );
}
