"use client";
import { use, useEffect, useState } from "react";
import Link from "next/link";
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
import { HistoryCard } from "@/components/governance/history-card";
import { useRecordTitle } from "@/components/app-states/page-title";
import { applicationLinks } from "@/lib/application-links";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useClickToCall } from "@/hooks/use-click-to-call";
import { PhoneText } from "@/components/common/phone-text";
import { Phone, PhoneCall } from "lucide-react";
export default function ApplicationDetail({ params }: { params: Promise<{ id: string }> }) {
    const { id } = use(params);
    const [record, setRecord] = useState<any>(null),
        [error, setError] = useState<RecordLoadError | null>(null),
        [attempt, setAttempt] = useState(0);
    const [lead, setLead] = useState<any>(null);
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const { call: placeCall } = useClickToCall();
    useRecordTitle(record?.applicationNumber);
    const leadId: string | null = record?.leadId ?? null;
    useEffect(() => {
        setLead(null);
        if (!leadId) return;
        const controller = new AbortController();
        // A lead the user can't open (403/404) just leaves the name without contact buttons.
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
                    <PageHeader title={record.applicationNumber} description={record.applicantName || "Applicant unavailable"} backHref="/dashboard/applications" backLabel="Applications" />
                    <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm">
                        {applicationLinks(record).map((link) => (
                            <span key={link.label} className="min-w-0 break-words">
                                <span className="text-muted-foreground">{link.label}: </span>
                                <Link href={link.href} className="font-medium hover:underline">{link.text}</Link>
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
                    </div>
                    {/* The facts in one line across the page (UI review 23 Dec 2026, L13). */}
                    <Card className="min-w-0 p-3">
                        <h2 className="sr-only">Application details</h2>
                        <dl className="grid grid-cols-2 gap-x-4 gap-y-2 sm:grid-cols-4 xl:grid-cols-7">
                            {[
                                ["University", record.universityName],
                                ["Program", record.programName],
                                ["Course", record.courseName || "Not selected"],
                                ["Intake", record.intakeName || "Not selected"],
                                ["Stage", record.stageName],
                                ["Owner", record.ownerName || "Unassigned"],
                                ["Created", formatWorkspaceDateTime(record.createdAt)],
                            ].map(([label, value]) => (
                                <div key={label} className="min-w-0">
                                    <dt className="text-xs text-muted-foreground">{label}</dt>
                                    <dd className="break-words text-sm">{value}</dd>
                                </div>
                            ))}
                        </dl>
                    </Card>
                    <ApplicationBody id={id} record={record} onChanged={() => setAttempt((n) => n + 1)} />
                    <HistoryCard entityType="APPLICATION" entityId={id} refreshKey={attempt} />
                </>
            )}
        </div>
    );
}

const STAGE_HISTORY_PAGE = 5;

// What is worked on (documents, eligibility) beside what is done about it (the next stage) and
// what was done before, so the page is about one screen on a desktop and one column on a phone.
function ApplicationBody({ id, record, onChanged }: { id: string; record: any; onChanged: () => void }) {
    const workflow = useApplicationWorkflow(id, record.stageId);
    const history: any[] = record.history;
    const pages = usePagedList(history, STAGE_HISTORY_PAGE, id);
    return (
        <div className="grid min-w-0 items-start gap-4 lg:grid-cols-[minmax(0,1fr)_minmax(0,26rem)]">
            <div className="min-w-0 space-y-4">
                <DocumentChecklist applicationId={id} workflow={workflow} />
                <ApplicationEligibility applicationId={id} />
            </div>
            <div className="min-w-0 space-y-4">
                <ChangeStage applicationId={id} stageId={record.stageId} workflow={workflow} onChanged={onChanged} />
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
