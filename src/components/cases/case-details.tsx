"use client";

import { useEffect, useState, type ReactNode } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ChevronDown, FileText, Paperclip, Pause, Play, ThumbsDown, ThumbsUp } from "lucide-react";
import { CaseRating } from "@/components/cases/case-rating";
import { SlaBadge } from "@/components/cases/sla-badge";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { PageTabs, usePageTab, type PageTab } from "@/components/common/page-tabs";
import { PhoneText } from "@/components/common/phone-text";
import { PersonAvatar } from "@/components/conversation/person-avatar";
import { DetailBlock, DetailRow } from "@/components/conversation/record-frame";
import { RecordHistory } from "@/components/governance/record-history";
import { RecordTicketsBlock, type RecordTickets } from "@/components/internal-tickets/record-tickets-tab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { humanizeEnum, statusLabel } from "@/lib/display/status";
import { cn } from "@/lib/utils";

// Beside the conversation of a case. What is looked at now and then has its own tab, so nothing is a long scroll.

const SIDE_TABS = ["details", "articles", "files", "history"] as const;
export type CaseSideTab = (typeof SIDE_TABS)[number];
const FILES_PER_PAGE = 15;

export function CaseSide({ articles, files, details, articleCount, fileCount, history }: { articles: ReactNode; files: ReactNode; details: ReactNode; history: ReactNode; articleCount: number; fileCount: number }) {
    const tabs: PageTab<CaseSideTab>[] = [
        { value: "details", label: "Details" },
        { value: "articles", label: "Articles", count: articleCount || undefined },
        { value: "files", label: "Files", count: fileCount || undefined },
        { value: "history", label: "History" },
    ];
    const [tab, setTab] = usePageTab(tabs, "details");
    return (
        <>
            <PageTabs tabs={tabs} value={tab} onChange={setTab} label="About this case" className="shrink-0 px-1.5 [&>button]:px-2.5" idPrefix="case-side" />
            <div role="tabpanel" aria-labelledby={`case-side-${tab}`} className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3 in-data-[chat-button=on]:pb-16">
                {{ details, articles, files, history }[tab]}
            </div>
        </>
    );
}

export function CaseDetails({ record, ownerName, typeName, queueName, priorities, onPriority, slaBusy, onSla, tickets }: {
    record: any;
    ownerName: string | null;
    typeName: string | null;
    queueName: string | null;
    priorities: Array<{ id: string; name: string }>;
    onPriority: (id: string) => void;
    slaBusy: boolean;
    onSla: () => void;
    tickets: RecordTickets;
}) {
    const requester = record.requesterName || record.requesterEmail || record.requesterPhone;
    const links = record.openLeadId || record.relatedOpportunityId;
    return (
        <>
            {requester || links ? (
                <DetailBlock title="Requester">
                    <dl aria-label="Requester">
                        {record.requesterName ? <DetailRow label="Name"><span className="flex min-w-0 items-center gap-2"><PersonAvatar name={record.requesterName} size="sm" /><span className="min-w-0 font-medium">{record.requesterName}</span></span></DetailRow> : null}
                        {record.requesterPhone ? <DetailRow label="Phone"><PhoneText value={record.requesterPhone} /></DetailRow> : null}
                        {record.requesterEmail ? <DetailRow label="Email">{record.requesterEmail}</DetailRow> : null}
                    </dl>
                    {links ? (
                        <div className="mt-1.5 flex flex-wrap gap-1.5">
                            {record.openLeadId ? <Button asChild size="xs" variant="outline"><HoverLink href={`/dashboard/leads/${record.openLeadId}`}>Open lead</HoverLink></Button> : null}
                            {record.relatedOpportunityId ? <Button asChild size="xs" variant="outline"><HoverLink href={`/dashboard/opportunities/${record.relatedOpportunityId}`}>Open opportunity</HoverLink></Button> : null}
                        </div>
                    ) : null}
                </DetailBlock>
            ) : null}
            <DetailBlock title="Case">
                <dl>
                    <DetailRow label="Owner"><span className="flex min-w-0 items-center gap-2"><PersonAvatar name={ownerName} size="sm" /><span className={ownerName ? "min-w-0" : "text-muted-foreground"}>{ownerName ?? "Unassigned"}</span></span></DetailRow>
                    <DetailRow label="Priority">
                        <Select value={record.priorityId ?? ""} onValueChange={onPriority}>
                            <SelectTrigger size="sm" aria-label="Priority" className="-my-1 h-7 w-32"><SelectValue placeholder="Choose" /></SelectTrigger>
                            <SelectContent>{priorities.map((priority) => <SelectItem key={priority.id} value={priority.id}>{priority.name}</SelectItem>)}</SelectContent>
                        </Select>
                    </DetailRow>
                    {typeName ? <DetailRow label="Type">{typeName}</DetailRow> : null}
                    {queueName ? <DetailRow label="Queue">{queueName}</DetailRow> : null}
                    <DetailRow label="Created">{formatWorkspaceDateTime(record.createdAt)}</DetailRow>
                </dl>
            </DetailBlock>
            <DetailBlock
                title="Deadlines"
                action={<Button variant="ghost" size="xs" onClick={onSla} disabled={slaBusy}>{record.slaPausedAt ? <Play aria-hidden /> : <Pause aria-hidden />}{record.slaPausedAt ? "Resume" : "Pause"}</Button>}
            >
                <dl>
                    <DetailRow label="First response">{record.firstRespondedAt ? <Done at={record.firstRespondedAt} /> : <SlaBadge narrow due={record.firstResponseDueAt} resolvedAt={record.resolvedAt} />}</DetailRow>
                    <DetailRow label="Resolution">{record.resolvedAt ? <Done at={record.resolvedAt} /> : <SlaBadge narrow due={record.resolutionDueAt} />}</DetailRow>
                    <DetailRow label="Time">{record.slaPausedAt ? <Badge tone="warning"><Pause aria-hidden />SLA paused</Badge> : <span className="text-xs text-muted-foreground">SLA running</span>}</DetailRow>
                </dl>
                {record.escalatedAt ? <p className="text-xs text-destructive">Escalated {formatWorkspaceRelativeTime(record.escalatedAt)}</p> : null}
            </DetailBlock>
            <RecordTicketsBlock tickets={tickets} />
            <CaseRating caseId={record.id} />
        </>
    );
}
const Done = ({ at }: { at: string }) => <span className="text-xs text-muted-foreground">Done {formatWorkspaceDateTime(at)}</span>;

export function CaseArticles({ articles, feedback, onFeedback, onInsert }: {
    articles: Array<{ id: string; title: string; body?: string | null }>;
    feedback: Record<string, "sending" | "sent">;
    onFeedback: (id: string, helpful: boolean) => void;
    onInsert: (article: { title: string; body?: string | null }) => void;
}) {
    const [openId, setOpenId] = useState<string | null>(null);
    if (!articles.length) return <p className="px-4 py-6 text-center text-sm text-muted-foreground">No articles match this case.</p>;
    return (
        <section aria-label="Suggested articles">
            <p className="px-4 pb-1 pt-3 text-xs text-muted-foreground">Articles that may answer this case. Open one to read it or put it in your answer.</p>
            <ul className="divide-y">
                {articles.map((article) => {
                    const open = openId === article.id;
                    return (
                        <li key={article.id} className="px-4 text-sm">
                            <button
                                type="button" aria-expanded={open} aria-controls={`article-${article.id}`} onClick={() => setOpenId(open ? null : article.id)}
                                className="flex min-h-10 w-full items-center gap-2 rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                            >
                                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{article.title}</span>
                                <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open && "rotate-180")} aria-hidden />
                            </button>
                            {open ? (
                                <div id={`article-${article.id}`} className="space-y-2 pb-3">
                                    <p className="whitespace-pre-wrap text-muted-foreground [overflow-wrap:anywhere]">{article.body}</p>
                                    <Button size="sm" variant="outline" onClick={() => onInsert(article)}>Insert in reply</Button>
                                    {feedback[article.id] === "sent" ? (
                                        <p role="status" className="text-xs text-muted-foreground">Thanks for the feedback</p>
                                    ) : (
                                        <div role="group" aria-label={`Was ${article.title} helpful?`} className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                                            <span className="mr-1">Was this helpful?</span>
                                            <Button size="xs" variant="ghost" disabled={feedback[article.id] === "sending"} onClick={() => onFeedback(article.id, true)}><ThumbsUp aria-hidden />Yes</Button>
                                            <Button size="xs" variant="ghost" disabled={feedback[article.id] === "sending"} onClick={() => onFeedback(article.id, false)}><ThumbsDown aria-hidden />No</Button>
                                        </div>
                                    )}
                                </div>
                            ) : null}
                        </li>
                    );
                })}
            </ul>
        </section>
    );
}

export function CaseFiles({ files, uploading, onAdd }: { files: Array<{ id: string; filename: string; createdAt?: string | null }>; uploading: boolean; onAdd: () => void }) {
    const pages = usePagedList(files, FILES_PER_PAGE);
    return (
        <DetailBlock title="Files" action={<Button size="xs" variant="outline" isLoading={uploading} onClick={onAdd}><Paperclip aria-hidden />Add file</Button>}>
            {files.length ? (
                <>
                    <ul className="space-y-0.5">
                        {pages.items.map((file) => (
                            <li key={file.id}>
                                <a href={`/api/case-attachments/${file.id}/download`} target="_blank" rel="noreferrer" className="flex min-h-9 min-w-0 items-center gap-2 rounded-md px-1.5 text-sm hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                                    <FileText className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                    <span className="min-w-0 flex-1 text-primary [overflow-wrap:anywhere]">{file.filename}</span>
                                    {file.createdAt ? <span className="shrink-0 text-xs text-muted-foreground">{formatWorkspaceDate(file.createdAt)}</span> : null}
                                </a>
                            </li>
                        ))}
                    </ul>
                    <ListPager paging={pages} label="Files" className="pt-1" />
                </>
            ) : <p className="text-sm text-muted-foreground">No files yet. A file can be up to 25 MB.</p>}
        </DetailBlock>
    );
}

const channelLabel = (channel: unknown) => (String(channel ?? "").toUpperCase() === "WHATSAPP" ? "WhatsApp" : humanizeEnum(channel));

/** Loaded when its tab is opened. */
export function CaseHistory({ caseId, updatedAt }: { caseId: string; updatedAt: string }) {
    const [history, setHistory] = useState<any>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let stale = false;
        apiFetch<any>(`/cases/${caseId}/communication-history`).then((data) => { if (!stale) setHistory(data ?? {}); }, () => { if (!stale) setFailed(true); });
        return () => { stale = true; };
    }, [caseId, attempt]);
    const messages = [...(history?.events ?? []), ...(history?.outbox ?? [])];
    return (
        <>
            <DetailBlock title="Earlier cases and messages">
                {failed ? <p className="text-sm text-muted-foreground">They couldn&apos;t be loaded. <Button size="xs" variant="outline" onClick={() => { setFailed(false); setAttempt((current) => current + 1); }}>Try again</Button></p> : !history ? <p role="status" className="text-sm text-muted-foreground">Loading…</p> : (
                    <div className="space-y-2 text-sm">
                        {history.previousCases?.length ? (
                            <div>
                                <p className="text-xs text-muted-foreground">Previous cases from this requester</p>
                                <ul>{history.previousCases.map((earlier: any) => <li key={earlier.id}><HoverLink href={`/dashboard/cases/${earlier.id}`} className="text-primary hover:underline">#{earlier.caseNumber} · {earlier.subject}</HoverLink></li>)}</ul>
                            </div>
                        ) : null}
                        {messages.length ? (
                            <ul className="divide-y">
                                {messages.slice(0, 20).map((item: any, index: number) => (
                                    <li key={item.id ?? index} className="flex min-w-0 items-baseline justify-between gap-2 py-1.5">
                                        <span className="min-w-0 [overflow-wrap:anywhere]">{channelLabel(item.channel)} · {item.subject || statusLabel("delivery", item.eventType ?? item.status)}</span>
                                        <span className="shrink-0 text-xs text-muted-foreground">{formatWorkspaceRelativeTime(item.createdAt ?? item.occurredAt)}</span>
                                    </li>
                                ))}
                            </ul>
                        ) : <p className="text-muted-foreground">No earlier messages found.</p>}
                        {history.leftOut ? <p className="text-xs text-muted-foreground">Messages of leads and other records you can&apos;t open are left out.</p> : null}
                    </div>
                )}
            </DetailBlock>
            <DetailBlock title="Changes"><RecordHistory key={updatedAt} entityType="CASE" entityId={caseId} /></DetailBlock>
        </>
    );
}
