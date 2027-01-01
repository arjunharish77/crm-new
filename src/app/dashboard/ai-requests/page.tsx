"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { ChevronRight, Sparkles } from "lucide-react";
import { REQUEST_TONES, type AiRequest } from "@/components/ai-requests/words";
import { ChangesTab } from "@/components/ai-requests/changes-tab";
import { RequestWindow } from "@/components/ai-requests/request-window";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { PageTabs, usePageTab } from "@/components/common/page-tabs";
import { TableSkeleton } from "@/components/common/skeletons";
import { StatusBadge } from "@/components/common/status-badge";
import { PageHeader } from "@/components/layout/page-header";
import { PAGE_NARROW } from "@/components/layout/page-width";
import { Button } from "@/components/ui/button";
import { refreshAiRequests, useAiRequests } from "@/hooks/use-ai-requests";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { REQUEST_STATE_LABELS } from "@/lib/mcp/request-view";

type Show = "waiting" | "decided" | "changes";
type Answer = { requests: AiRequest[]; hasMore: boolean };

// AI requests (docs/crm/modules/mcp.md, decision 6): what an AI app wants to do that a person has to confirm
// first, and in the last tab what AI apps and agents changed. The open one is in the address (?request=), so a
// notification leads straight to it.
export default function AiRequestsPage() {
    const { waiting } = useAiRequests();
    const tabs = [{ value: "waiting" as const, label: "Waiting for you", count: waiting }, { value: "decided" as const, label: "Earlier" }, { value: "changes" as const, label: "AI changes" }];
    const [show, setShow] = usePageTab<Show>(tabs, "waiting");
    const [open, setOpen] = useUrlState<string>("request", "");
    const [list, setList] = useState<(Answer & { show: Show; page: number }) | null>(null);
    const [failed, setFailed] = useState(false);
    const [loadingMore, setLoadingMore] = useState(false);
    // A decision made from the AI changes tab: that list is read again.
    const [decided, setDecided] = useState(0);
    const latest = useRef(0);

    const load = useCallback(async (page = 1) => {
        // The AI changes tab loads its own list.
        if (show === "changes") return;
        const turn = ++latest.current;
        setFailed(false);
        if (page > 1) setLoadingMore(true);
        try {
            const answer = await apiFetch<Answer>(`/ai-requests?show=${show}&page=${page}`);
            if (latest.current !== turn) return;
            setList((current) => {
                const before = page > 1 && current?.show === show ? current.requests : [];
                const seen = new Set(before.map((entry) => entry.id));
                return { show, page, hasMore: answer.hasMore, requests: [...before, ...answer.requests.filter((entry) => !seen.has(entry.id))] };
            });
        } catch {
            if (latest.current === turn) setFailed(true);
        } finally {
            if (latest.current === turn) setLoadingMore(false);
        }
    }, [show]);
    useEffect(() => { void load(); }, [load]);
    // A request that arrives while the page is open: the count notices it first.
    const lastCount = useRef(waiting);
    useEffect(() => {
        if (lastCount.current !== waiting && show === "waiting") void load();
        lastCount.current = waiting;
    }, [waiting, show, load]);

    const current = list?.show === show ? list : null;
    return (
        <div className={PAGE_NARROW}>
            <PageHeader title="AI requests" description="What your AI apps want to do, and what they changed. A request does nothing until you confirm it." />
            <PageTabs tabs={tabs} value={show} onChange={setShow} label="AI requests" className="mb-4" />
            <div role="tabpanel" aria-labelledby={`tab-${show}`}>
                {show === "changes" ? <ChangesTab key={decided} openRequest={setOpen} /> : failed ? <ErrorState description="The AI requests couldn't be loaded." onRetry={() => void load()} />
                    : !current ? <TableSkeleton rows={4} columns={1} hasToolbar={false} />
                        : current.requests.length === 0 ? (
                            show === "waiting"
                                ? <EmptyState icon={<Sparkles />} title="Nothing waiting for you" description="When an AI app wants to send a message, start a call, export, or change a phone number, an email or many records, it asks here first. So does the CRM when an AI app's change would send a message or start a call." />
                                : <EmptyState icon={<Sparkles />} title="No earlier requests" description="Requests you confirmed, rejected or let expire appear here." />
                        ) : (
                            <div className="space-y-3">
                                <ul className="divide-y overflow-hidden rounded-xl border bg-card">
                                    {current.requests.map((request) => (
                                        <li key={request.id}>
                                            <button type="button" onClick={() => setOpen(request.id)} className="flex min-h-10 w-full items-center gap-3 px-3 py-2 text-left hover:bg-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                                <span className="min-w-0 flex-1">
                                                    <span className="flex flex-wrap items-center gap-x-2 text-sm">
                                                        <span className="font-medium">{request.title}</span>
                                                        {request.records > 1 ? <span className="text-muted-foreground">{request.records} records</span> : null}
                                                    </span>
                                                    <span className="block truncate text-xs text-muted-foreground" title={request.result ?? undefined}>
                                                        {request.from} · {show === "waiting" ? `open until ${formatWorkspaceDateTime(request.expiresAt)}` : [formatWorkspaceRelativeTime(request.decidedAt ?? request.expiresAt), request.result].filter(Boolean).join(" · ")}
                                                    </span>
                                                </span>
                                                {show === "decided" ? <StatusBadge tone={REQUEST_TONES[request.state]}>{REQUEST_STATE_LABELS[request.state]}</StatusBadge> : null}
                                                <ChevronRight aria-hidden className="size-4 shrink-0 text-muted-foreground" />
                                            </button>
                                        </li>
                                    ))}
                                </ul>
                                {current.hasMore ? <Button variant="outline" size="sm" isLoading={loadingMore} onClick={() => void load(current.page + 1)}>Show more</Button> : null}
                            </div>
                        )}
            </div>
            {open ? <RequestWindow key={open} id={open} onClose={() => setOpen("")} onDecided={() => { void load(); setDecided((count) => count + 1); void refreshAiRequests(); }} /> : null}
        </div>
    );
}
