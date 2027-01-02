"use client";
import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { ModuleGate } from "@/components/common/module-gate";

import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { PhoneCall, PhoneForwarded, PhoneMissed, PhoneOutgoing, CalendarCheck, Clock, CalendarClock, Users, RefreshCw, Circle, Coffee, CircleOff, ListOrdered } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { cn } from "@/lib/utils";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { humanizeEnum } from "@/lib/display/status";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { LogCallOutcomeDialog } from "@/components/telephony/log-call-outcome-dialog";
import { emptyBoxesText } from "@/components/call-center/empty-boxes";
import { PAGE_WIDE } from "@/components/layout/page-width";
import { LeadStatusBadge } from "@/components/leads/lead-status";
import { PhoneText } from "@/components/common/phone-text";
import { isMissedCallStatus, callbackNumber } from "@/lib/telephony-call-status";
import { useActiveCall } from "@/providers/active-call-provider";
import { useClickToCall } from "@/hooks/use-click-to-call";

const POLL_INTERVAL_MS = 20_000;

type CallRow = {
    id: string;
    direction: string;
    status: string;
    fromNumber: string | null;
    toNumber: string | null;
    agentId: string | null;
    leadId: string | null;
    opportunityId: string | null;
    startedAt: string;
    leadName: string | null;
    opportunityTitle: string | null;
    // Phone numbers hidden from this user by field permissions (numbers come back empty).
    numbersHidden?: boolean;
};

type CallbackRow = {
    id: string;
    callbackAt: string;
    nextAction: string | null;
    leadId: string | null;
    opportunityId: string | null;
    leadName: string | null;
    leadPhone: string | null;
    opportunityTitle: string | null;
    numbersHidden?: boolean;
};

type RecordRow = { id: string; name?: string; title?: string; phone?: string; amount?: number; status?: string; stageName?: string };
type DispositionRow = { id: string; leadId: string | null; opportunityId: string | null; leadName?: string | null; opportunityTitle?: string | null; outcomeName: string | null; parentOutcomeName?: string | null; groupName: string | null; createdAt: string; interestLevel: string | null };
type AgentAvailabilityRow = { userId: string; name: string; status: "ONLINE" | "OFFLINE" | "BREAK"; away?: boolean; callsToday: number; openTaskWorkload: number };

type Workspace = {
    isSupervisor: boolean;
    newLeadsWaiting?: number;
    myLiveCalls: CallRow[];
    myMissedCallsToday: CallRow[];
    myCallbacksDue: CallbackRow[];
    myOpenLeads: RecordRow[];
    myOpenOpportunities: RecordRow[];
    myRecentDispositions: DispositionRow[];
    team: {
        liveCalls: CallRow[];
        missedCallsToday: CallRow[];
        callbacksDue: CallbackRow[];
        agentAvailability: AgentAvailabilityRow[];
        recentDispositions: DispositionRow[];
        queueHealth: QueueHealthRow[];
    } | null;
};

type QueueHealthRow = { teamId: string; teamName: string; totalQueued: number; unclaimed: number; avgAgeMinutes: number; oldestAgeMinutes: number };

type QueuedCallRow = {
    id: string;
    queueType: string;
    priority: string;
    queuedAt: string;
    claimedBy: string | null;
    fromNumber: string | null;
    toNumber: string | null;
    leadId: string | null;
    opportunityId: string | null;
    leadName: string | null;
    opportunityTitle: string | null;
    numbersHidden?: boolean;
};

const STATUS_META = {
    ONLINE: { label: "Online", icon: Circle, className: "text-status-success-foreground" },
    BREAK: { label: "On break", icon: Coffee, className: "text-status-warning-foreground" },
    OFFLINE: { label: "Offline", icon: CircleOff, className: "text-muted-foreground" },
} as const;

/** Online, but they stopped using the CRM: they aren't asked to call new leads. */
const AWAY = { label: "Away", icon: Clock, className: "text-status-warning-foreground" } as const;

function recordLabel(row: { leadId?: string | null; opportunityId?: string | null; leadName?: string | null; opportunityTitle?: string | null }) {
    // An outcome logged without a lead or opportunity (an unknown caller) says so plainly.
    return row.leadName || row.opportunityTitle || (row.leadId || row.opportunityId ? "Record you can't open" : "No lead or opportunity");
}

function recordHref(row: { leadId?: string | null; opportunityId?: string | null }) {
    if (row.leadId) return `/dashboard/leads/${row.leadId}`;
    if (row.opportunityId) return `/dashboard/opportunities/${row.opportunityId}`;
    return null;
}

// Every list on this page is one line a row and ten rows a page (UI review 23 Dec 2026, L15), so the
// page stays about one screen however much is waiting. The 20-second refresh keeps the page a list is on.
const ROW = "flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-1.5";
const PAGER = "mt-auto border-t px-3 py-2";
// Cards of different heights fill two columns evenly (owner, 24 Dec 2026): a short card no longer
// leaves a gap beside a long one, as it did in a grid. Reading order goes down the left column first.
const CARDS = "-mb-3 gap-3 lg:columns-2 [&>*]:mb-3 [&>*]:break-inside-avoid";

function CardHeader({ icon: Icon, title, count, children }: { icon?: typeof PhoneCall; title: string; count?: number; children?: ReactNode }) {
    return (
        <div className="flex flex-wrap items-center gap-2 border-b px-3 py-2">
            {Icon ? <Icon className="size-4 text-muted-foreground" aria-hidden /> : null}
            <h3 className="font-semibold">{title}</h3>
            {count === undefined ? null : <Badge variant="outline">{count}</Badge>}
            {children}
        </div>
    );
}

function RecordName({ row }: { row: Parameters<typeof recordLabel>[0] }) {
    const href = recordHref(row);
    const label = recordLabel(row);
    const className = "min-w-[6rem] truncate text-sm font-medium";
    return href ? <HoverLink href={href} title={label} className={cn(className, "hover:underline")}>{label}</HoverLink> : <span title={label} className={className}>{label}</span>;
}

function CallListCard({ title, icon, calls, onLogOutcome, onCallBack }: { title: string; icon: typeof PhoneCall; calls: CallRow[]; onLogOutcome?: (call: CallRow) => void; onCallBack?: (call: CallRow) => void }) {
    const pages = usePagedList(calls);
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <CardHeader icon={icon} title={title} count={calls.length} />
            <ul className="divide-y">
                {pages.items.map((call) => {
                    const label = recordLabel(call);
                    return (
                        <li key={call.id} className={ROW}>
                            <div className="flex min-w-0 flex-1 basis-56 items-baseline gap-2">
                                <RecordName row={call} />
                                <span className="min-w-0 truncate text-xs text-muted-foreground">
                                    {humanizeEnum(call.direction)} · {humanizeEnum(call.status)} · {call.toNumber || call.fromNumber ? <PhoneText value={call.toNumber || call.fromNumber} /> : call.numbersHidden ? "Hidden number" : "—"}
                                </span>
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-2">
                                <span className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">{formatWorkspaceDateTime(call.startedAt)}</span>
                                {onCallBack && isMissedCallStatus(call.status) && (callbackNumber(call) || call.numbersHidden) ? (
                                    <Button size="xs" variant="outline" aria-label={`Call back ${label}`} onClick={() => onCallBack(call)}><PhoneOutgoing className="size-3.5" />Call back</Button>
                                ) : null}
                                {onLogOutcome ? <Button size="xs" variant="outline" aria-label={`Disposition for ${label}`} onClick={() => onLogOutcome(call)}>Disposition</Button> : null}
                            </div>
                        </li>
                    );
                })}
            </ul>
            <ListPager paging={pages} label={title} className={PAGER} />
        </Card>
    );
}

function CallbacksCard({
    title,
    callbacks,
    onLog,
    now,
}: {
    title: string;
    callbacks: CallbackRow[];
    onLog: (row: CallbackRow) => void;
    now: number;
}) {
    const pages = usePagedList(callbacks);
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <CardHeader icon={CalendarClock} title={title} count={callbacks.length} />
            <ul className="divide-y">
                {pages.items.map((row) => {
                    const overdue = new Date(row.callbackAt).getTime() <= now;
                    return (
                        <li key={row.id} className={ROW}>
                            <div className="flex min-w-0 flex-1 basis-56 items-baseline gap-2">
                                <RecordName row={row} />
                                <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground">{row.leadPhone ? <PhoneText value={row.leadPhone} /> : row.numbersHidden ? "Hidden number" : "No number"}</span>
                                {row.nextAction ? <span title={row.nextAction} className="min-w-0 truncate text-xs text-muted-foreground">{row.nextAction}</span> : null}
                            </div>
                            <div className="flex shrink-0 flex-wrap items-center gap-2">
                                {overdue ? <Badge tone="danger">Overdue</Badge> : null}
                                <span className="whitespace-nowrap text-xs text-muted-foreground tabular-nums">{formatWorkspaceDateTime(row.callbackAt)}</span>
                                <Button size="xs" variant="outline" aria-label={`Disposition for ${recordLabel(row)}`} onClick={() => onLog(row)}>
                                    Disposition
                                </Button>
                            </div>
                        </li>
                    );
                })}
            </ul>
            <ListPager paging={pages} label={title} className={PAGER} />
        </Card>
    );
}

function DispositionsCard({ title, dispositions }: { title: string; dispositions: DispositionRow[] }) {
    const pages = usePagedList(dispositions);
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <CardHeader title={title} count={dispositions.length} />
            <ul className="divide-y">
                {pages.items.map((row) => {
                    const outcome = `${row.groupName ? `${row.groupName} · ` : ""}${row.parentOutcomeName ? `${row.parentOutcomeName} › ` : ""}${row.outcomeName || "Removed outcome"}`;
                    return (
                        <li key={row.id} className={ROW}>
                            <div className="flex min-w-0 flex-1 basis-56 items-baseline gap-2">
                                <RecordName row={row} />
                                <span title={outcome} className="min-w-0 truncate text-xs text-muted-foreground">{outcome}</span>
                            </div>
                            <span className="shrink-0 whitespace-nowrap text-xs text-muted-foreground tabular-nums">{formatWorkspaceDateTime(row.createdAt)}</span>
                        </li>
                    );
                })}
            </ul>
            <ListPager paging={pages} label={title} className={PAGER} />
        </Card>
    );
}

// The server sends the five most recently changed, so this list needs no pages.
function OpenRecordsCard({ title, records, hrefBase }: { title: string; records: RecordRow[]; hrefBase: string }) {
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <CardHeader title={title} count={records.length} />
            <ul className="divide-y">
                {records.map((row) => (
                    <li key={row.id}>
                        <HoverLink href={`${hrefBase}/${row.id}`} className="flex items-center justify-between gap-3 px-3 py-1.5 text-sm hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                            <span className="min-w-0 truncate font-medium">{row.name || row.title}</span>
                            {row.stageName ? <span className="shrink-0 text-xs text-muted-foreground">{row.stageName}</span> : row.status ? <LeadStatusBadge value={row.status} className="shrink-0" /> : null}
                        </HoverLink>
                    </li>
                ))}
            </ul>
        </Card>
    );
}

const STATUS_ORDER: Record<string, number> = { ONLINE: 0, BREAK: 1, OFFLINE: 2 };

// People who can take a call now come first; within a status the order the server sent is kept.
function AgentAvailabilityCard({ agents }: { agents: AgentAvailabilityRow[] }) {
    const sorted = useMemo(() => [...agents].sort((a, b) => (STATUS_ORDER[a.status] ?? 3) - (STATUS_ORDER[b.status] ?? 3)), [agents]);
    const pages = usePagedList(sorted);
    const online = agents.filter((agent) => agent.status === "ONLINE").length;
    const onBreak = agents.filter((agent) => agent.status === "BREAK").length;
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <CardHeader icon={Users} title="Agent availability" count={agents.length}>
                <span className="text-xs text-muted-foreground">{online} online{onBreak ? ` · ${onBreak} on break` : ""}</span>
            </CardHeader>
            <ul className="divide-y">
                {pages.items.map((agent) => {
                    const Meta = agent.away ? AWAY : STATUS_META[agent.status] ?? STATUS_META.OFFLINE;
                    const Icon = Meta.icon;
                    return (
                        <li key={agent.userId} className={cn(ROW, "justify-between")}>
                            <span className="min-w-0 flex-1 basis-32 truncate text-sm font-medium" title={agent.name}>{agent.name}</span>
                            <div className="flex shrink-0 flex-wrap items-center gap-3 text-xs text-muted-foreground">
                                <span className="tabular-nums">{agent.callsToday === 1 ? "1 call" : `${agent.callsToday} calls`} today · {agent.openTaskWorkload === 1 ? "1 open task" : `${agent.openTaskWorkload} open tasks`}</span>
                                <span className={cn("flex w-20 items-center gap-1", Meta.className)}>
                                    <Icon className={cn("size-3", !agent.away && "fill-current")} aria-hidden />
                                    {Meta.label}
                                </span>
                            </div>
                        </li>
                    );
                })}
            </ul>
            <ListPager paging={pages} label="Agent availability" className={PAGER} />
        </Card>
    );
}

// Queue wait times come back in whole minutes from the queue health read.
function formatWait(minutes: number) {
    if (minutes < 1) return "under 1 min";
    if (minutes < 60) return `${minutes} min`;
    if (minutes < 1440) return `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
    return `${Math.floor(minutes / 1440)} d ${Math.floor((minutes % 1440) / 60)} h`;
}

// Queue health (the same rows GET /call-queues/health returns, embedded in the workspace read)
// plus each team's queued calls. A claimed call stays listed until its outcome is logged, so a
// supervisor can release it back to the queue if the agent can't take it after all.
function QueueBacklogCard({ queues, agents, onChanged }: { queues: QueueHealthRow[]; agents: AgentAvailabilityRow[]; onChanged: () => void }) {
    const confirm = useConfirm();
    const [expandedTeamId, setExpandedTeamId] = useState<string | null>(null);
    const [queuedCalls, setQueuedCalls] = useState<QueuedCallRow[]>([]);
    const [loadingCalls, setLoadingCalls] = useState(false);
    const [queueError, setQueueError] = useState<string | null>(null);
    const queueRequest = useRef(0);
    const [busyId, setBusyId] = useState<string | null>(null);

    const agentName = (userId: string | null) => agents.find((agent) => agent.userId === userId)?.name ?? null;
    const totals = queues.reduce(
        (sum, queue) => ({
            waiting: sum.waiting + queue.totalQueued,
            unclaimed: sum.unclaimed + queue.unclaimed,
            oldest: Math.max(sum.oldest, queue.oldestAgeMinutes),
            ageTotal: sum.ageTotal + queue.avgAgeMinutes * queue.totalQueued,
        }),
        { waiting: 0, unclaimed: 0, oldest: 0, ageTotal: 0 },
    );
    const averageWait = totals.waiting ? Math.round(totals.ageTotal / totals.waiting) : 0;
    const queuePages = usePagedList(queues);
    // Only one team is open at a time, so its waiting calls share one pager.
    const callPages = usePagedList(queuedCalls, 10, expandedTeamId);

    const toggleTeam = async (teamId: string, retry = false) => {
        const request = ++queueRequest.current;
        if (!retry && expandedTeamId === teamId) {
            setExpandedTeamId(null);
            return;
        }
        setExpandedTeamId(teamId);
        setLoadingCalls(true);
        setQueueError(null);
        try {
            const data = await apiFetch<QueuedCallRow[]>(`/call-queues/team/${teamId}/calls`);
            if (request === queueRequest.current) setQueuedCalls(Array.isArray(data) ? data : []);
        } catch {
            if (request === queueRequest.current) setQueueError("The waiting calls couldn't be loaded.");
        } finally {
            if (request === queueRequest.current) setLoadingCalls(false);
        }
    };

    const updateCall = (callId: string, patch: Partial<QueuedCallRow>) => {
        setQueuedCalls((current) => current.map((call) => (call.id === callId ? { ...call, ...patch } : call)));
    };

    const claim = async (callId: string) => {
        setBusyId(callId);
        try {
            const claimed = await apiFetch<{ claimedBy: string | null }>(`/call-queues/${callId}/claim`, { method: "POST" });
            updateCall(callId, { claimedBy: claimed?.claimedBy ?? null });
            onChanged();
        } catch (error: any) {
            toast.error(error?.message || "The call couldn't be claimed");
        } finally {
            setBusyId(null);
        }
    };

    const release = async (call: QueuedCallRow, queueName: string) => {
        const claimer = agentName(call.claimedBy);
        const ok = await confirm({
            title: claimer ? `Release ${claimer}'s call back to the queue?` : "Release this call back to the queue?",
            description: `It goes back to ${queueName} as unclaimed, so anyone on the team can claim it.`,
            confirmLabel: "Release call",
        });
        if (!ok) return;
        setBusyId(call.id);
        try {
            await apiFetch(`/call-queues/${call.id}/release`, { method: "POST" });
            updateCall(call.id, { claimedBy: null });
            toast.success("Call released to the queue");
            onChanged();
        } catch (error: any) {
            toast.error(error?.message || "The call couldn't be released");
        } finally {
            setBusyId(null);
        }
    };

    return (
        <Card className="gap-0 overflow-hidden py-0">
            <CardHeader icon={ListOrdered} title="Calls waiting" count={queues.length} />
            {queues.length > 0 ? (
                <dl className="grid grid-cols-2 gap-x-3 gap-y-2 border-b px-3 py-2 sm:grid-cols-4">
                    <div>
                        <dt className="text-xs text-muted-foreground">Waiting</dt>
                        <dd className="text-base font-semibold">{formatCount(totals.waiting)}</dd>
                    </div>
                    <div>
                        <dt className="text-xs text-muted-foreground">Unclaimed</dt>
                        <dd className={cn("text-base font-semibold", totals.unclaimed > 0 && "text-status-warning-foreground")}>{formatCount(totals.unclaimed)}</dd>
                    </div>
                    <div>
                        <dt className="text-xs text-muted-foreground">Average wait</dt>
                        <dd className="text-base font-semibold">{formatWait(averageWait)}</dd>
                    </div>
                    <div>
                        <dt className="text-xs text-muted-foreground">Longest wait</dt>
                        <dd className="text-base font-semibold">{formatWait(totals.oldest)}</dd>
                    </div>
                </dl>
            ) : null}
            <div className="divide-y">
                {queuePages.items.map((queue) => (
                        <div key={queue.teamId}>
                            <button
                                type="button"
                                aria-expanded={expandedTeamId === queue.teamId}
                                onClick={() => toggleTeam(queue.teamId)}
                                className="flex w-full flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-2 text-left hover:bg-accent/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                            >
                                <span className="text-sm font-medium">{queue.teamName}</span>
                                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                                    <span>{formatCount(queue.totalQueued)} waiting</span>
                                    {queue.unclaimed > 0 ? <Badge tone="warning">{formatCount(queue.unclaimed)} unclaimed</Badge> : null}
                                    <span>average {formatWait(queue.avgAgeMinutes)}</span>
                                    <span>longest {formatWait(queue.oldestAgeMinutes)}</span>
                                </div>
                            </button>
                            {expandedTeamId === queue.teamId && (
                                <div className="divide-y border-t bg-muted/20">
                                    {loadingCalls ? (
                                        <p className="px-3 py-2 text-sm text-muted-foreground">Loading…</p>
                                    ) : queueError ? (
                                        <ErrorState description={queueError} onRetry={() => toggleTeam(queue.teamId, true)} />
                                    ) : queuedCalls.length === 0 ? (
                                        <p className="px-3 py-2 text-sm text-muted-foreground">Nothing queued right now.</p>
                                    ) : (
                                        <>
                                            {callPages.items.map((call) => (
                                                <div key={call.id} className={cn(ROW, "pl-6")}>
                                                    <div className="flex min-w-0 flex-1 basis-56 items-baseline gap-2">
                                                        <span className="min-w-[6rem] truncate text-sm font-medium">
                                                            {call.leadName || call.opportunityTitle || ((call.fromNumber || call.toNumber) ? <PhoneText value={call.fromNumber || call.toNumber} /> : call.numbersHidden ? "Hidden number" : "Unknown")}
                                                        </span>
                                                        <span className="min-w-0 truncate text-xs text-muted-foreground">
                                                            {humanizeEnum(call.queueType)} · {humanizeEnum(call.priority)} · queued {formatWorkspaceDateTime(call.queuedAt)}
                                                        </span>
                                                    </div>
                                                    {call.claimedBy ? (
                                                        <div className="flex shrink-0 flex-wrap items-center gap-2">
                                                            <Badge tone="info">{agentName(call.claimedBy) ? `Claimed by ${agentName(call.claimedBy)}` : "Claimed"}</Badge>
                                                            <Button size="xs" variant="outline" isLoading={busyId === call.id} disabled={busyId === call.id} onClick={() => release(call, queue.teamName)}>
                                                                Release
                                                            </Button>
                                                        </div>
                                                    ) : (
                                                        <Button size="xs" isLoading={busyId === call.id} disabled={busyId === call.id} onClick={() => claim(call.id)}>
                                                            Claim
                                                        </Button>
                                                    )}
                                                </div>
                                            ))}
                                            <ListPager paging={callPages} label={`Calls waiting for ${queue.teamName}`} className="px-3 py-2 pl-6" />
                                        </>
                                    )}
                                </div>
                            )}
                        </div>
                    ))}
            </div>
            <ListPager paging={queuePages} label="Teams with calls waiting" className={PAGER} />
        </Card>
    );
}

type MyCampaign = { id: string; name: string; description: string | null; module: string; assignedTeamName: string | null; dueNow: number };

// Campaigns this person can take calls from (UI/UX plan §5.14): they were reachable only from
// admin Settings before. Reloads with the rest of the page.
function MyCampaignsCard({ refreshToken }: { refreshToken: number }) {
    const [campaigns, setCampaigns] = useState<MyCampaign[] | null>(null);
    const [failed, setFailed] = useState(false);
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        apiFetch<MyCampaign[]>("/call-campaigns?mine=1")
            .then((data) => { setCampaigns(Array.isArray(data) ? data : []); setFailed(false); })
            .catch(() => setFailed(true));
    }, [refreshToken, retry]);

    const pages = usePagedList(campaigns ?? []);
    if (campaigns && campaigns.length === 0) return null;
    return (
        <Card className="gap-0 overflow-hidden py-0">
            <CardHeader icon={PhoneOutgoing} title="My campaigns" count={campaigns?.length} />
            {failed && !campaigns ? (
                <ErrorState variant="inline" description="Your campaigns couldn't be loaded." onRetry={() => setRetry((value) => value + 1)} className="m-3" />
            ) : !campaigns ? (
                <p className="px-3 py-2 text-sm text-muted-foreground">Loading your campaigns…</p>
            ) : (
                <ul className="divide-y">
                    {pages.items.map((campaign) => (
                        <li key={campaign.id} className={ROW}>
                            <div className="flex min-w-0 flex-1 basis-56 items-baseline gap-2">
                                <span className="min-w-[6rem] truncate text-sm font-medium" title={campaign.name}>{campaign.name}</span>
                                <span className="min-w-0 truncate text-xs text-muted-foreground">
                                    {campaign.dueNow === 0 ? "No calls due now" : `${campaign.dueNow} call${campaign.dueNow === 1 ? "" : "s"} due now`}
                                    {campaign.assignedTeamName ? ` · ${campaign.assignedTeamName}` : ""}
                                </span>
                            </div>
                            <Button size="xs" variant={campaign.dueNow ? "default" : "outline"} asChild>
                                <HoverLink href={`/dashboard/call-center/campaigns/${campaign.id}`} aria-label={`Start calling ${campaign.name}`}>Start calling</HoverLink>
                            </Button>
                        </li>
                    ))}
                </ul>
            )}
            <ListPager paging={pages} label="My campaigns" className={PAGER} />
        </Card>
    );
}

function CallCenterWorkspacePageContent() {
    const { openOutcome } = useActiveCall();
    const { call: placeCall } = useClickToCall();
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [workspace, setWorkspace] = useState<Workspace | null>(null);
    const [loading, setLoading] = useState(true);
    const [logOutcomeFor, setLogOutcomeFor] = useState<CallbackRow | null>(null);
    const [now, setNow] = useState<number | null>(null);
    // Gap checklist Module 10's "performance UX polish" item, "background refresh indicators"
    // -- this page already auto-refreshes silently every 20s (POLL_INTERVAL_MS) with zero visual
    // cue that anything just happened; `refreshing` drives the same spin-icon treatment the
    // manual "Refresh" button already had, for both manual and automatic ticks.
    const [refreshing, setRefreshing] = useState(false);
    const [refreshToken, setRefreshToken] = useState(0);

    const load = useCallback(() => {
        setNow(Date.now());
        setRefreshing(true);
        setRefreshToken((token) => token + 1);
        apiFetch<Workspace>("/call-center/workspace")
            .then(data => { setWorkspace(data); setFetchError(null); })
            .catch(() => setFetchError("The call center couldn't be refreshed. What you see is from the last time it worked."))
            .finally(() => {
                setLoading(false);
                setRefreshing(false);
            });
    }, []);

    const logCallOutcome = (row: CallRow) => openOutcome({ callLogId: row.id, leadId: row.leadId, opportunityId: row.opportunityId, callStatus: row.status });
    // With the call id, the server can call back even when the number is hidden from this user.
    const callBack = (row: CallRow) => { void placeCall(callbackNumber(row), { leadId: row.leadId, opportunityId: row.opportunityId, callLogId: row.id, label: row.leadName }); };

    useEffect(() => { load(); }, [load]);
    // Paused while the tab is hidden (round-2 plan P9).
    useVisibleInterval(load, POLL_INTERVAL_MS);

    if (loading) {
        return (
            <div className={cn(PAGE_WIDE, "space-y-4")} aria-busy="true">
                <PageHeader title="Call center" description="Calls, callbacks and assigned records. Refreshes every 20 seconds." />
                <p role="status" className="text-sm text-muted-foreground">Loading the call center…</p>
            </div>
        );
    }

    if (!workspace || now === null) return <ErrorState title="Call center unavailable" description="Your calls couldn't be loaded." onRetry={load} />;

    const present = (entries: Array<[string, number]>) => emptyBoxesText(entries.filter(([, count]) => count === 0).map(([label]) => label));
    const myEmpty = present([["live calls", workspace.myLiveCalls.length], ["missed calls today", workspace.myMissedCallsToday.length], ["callbacks due", workspace.myCallbacksDue.length]]);
    const teamEmpty = workspace.team ? present([["live calls", workspace.team.liveCalls.length], ["calls waiting", workspace.team.queueHealth.length], ["missed calls today", workspace.team.missedCallsToday.length], ["callbacks due", workspace.team.callbacksDue.length]]) : null;

    return (
        <div className={cn(PAGE_WIDE, "space-y-4 [overflow-wrap:anywhere]")}>
            <PageHeader title="Call center" description="Calls, callbacks and assigned records. Refreshes every 20 seconds." actions={<>
                <Button variant="outline" size="sm" asChild><HoverLink href="/dashboard/call-center/new-leads"><PhoneForwarded className="size-4" />New leads{workspace.newLeadsWaiting ? <Badge tone="warning">{formatCount(workspace.newLeadsWaiting)}</Badge> : null}</HoverLink></Button>
                <Button variant="outline" size="sm" asChild><HoverLink href="/dashboard/call-center/bookings"><CalendarCheck className="size-4" />Bookings</HoverLink></Button>
                <Button variant="outline" size="sm" onClick={load} disabled={refreshing}>
                    <RefreshCw className={cn("size-4", refreshing && "animate-spin")} />Refresh
                </Button>
            </>} />
            {fetchError && <div role="alert" className="flex flex-wrap items-center gap-2 rounded-lg border border-destructive/30 p-3 text-sm"><p className="min-w-0 flex-1 basis-60">{fetchError}</p><Button variant="outline" size="sm" onClick={load} disabled={refreshing}>Try again</Button></div>}

            <section aria-labelledby="call-center-mine">
                <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                    <h2 id="call-center-mine" className="text-base font-semibold">My work</h2>
                    {myEmpty ? <p className="text-sm text-muted-foreground">{myEmpty}</p> : null}
                </div>
                <div className={CARDS}>
                    {workspace.myLiveCalls.length ? <CallListCard title="Live calls" icon={PhoneCall} calls={workspace.myLiveCalls} onLogOutcome={logCallOutcome} /> : null}
                    {workspace.myMissedCallsToday.length ? <CallListCard title="Missed calls today" icon={PhoneMissed} calls={workspace.myMissedCallsToday} onLogOutcome={logCallOutcome} onCallBack={callBack} /> : null}
                    {workspace.myCallbacksDue.length ? <CallbacksCard title="Callbacks due" callbacks={workspace.myCallbacksDue} onLog={setLogOutcomeFor} now={now} /> : null}
                    <MyCampaignsCard refreshToken={refreshToken} />
                    {workspace.myOpenLeads.length ? <OpenRecordsCard title="My open leads" records={workspace.myOpenLeads} hrefBase="/dashboard/leads" /> : null}
                    {workspace.myOpenOpportunities.length ? <OpenRecordsCard title="My open opportunities" records={workspace.myOpenOpportunities} hrefBase="/dashboard/opportunities" /> : null}
                    {workspace.myRecentDispositions.length ? <DispositionsCard title="Recent outcomes" dispositions={workspace.myRecentDispositions} /> : null}
                </div>
            </section>

            {workspace.team && (
                <section aria-labelledby="call-center-team">
                    <div className="mb-2 flex flex-wrap items-baseline gap-x-3 gap-y-1">
                        <h2 id="call-center-team" className="text-base font-semibold">Team</h2>
                        {teamEmpty ? <p className="text-sm text-muted-foreground">{teamEmpty}</p> : null}
                    </div>
                    <div className={CARDS}>
                        {workspace.team.liveCalls.length ? <CallListCard title="Team live calls" icon={PhoneCall} calls={workspace.team.liveCalls} onLogOutcome={logCallOutcome} /> : null}
                        {workspace.team.queueHealth.length ? <QueueBacklogCard queues={workspace.team.queueHealth} agents={workspace.team.agentAvailability} onChanged={load} /> : null}
                        {workspace.team.missedCallsToday.length ? <CallListCard title="Team missed calls today" icon={PhoneMissed} calls={workspace.team.missedCallsToday} onLogOutcome={logCallOutcome} onCallBack={callBack} /> : null}
                        {workspace.team.callbacksDue.length ? <CallbacksCard title="Team callbacks due" callbacks={workspace.team.callbacksDue} onLog={setLogOutcomeFor} now={now} /> : null}
                        {workspace.team.agentAvailability.length ? <AgentAvailabilityCard agents={workspace.team.agentAvailability} /> : null}
                        {workspace.team.recentDispositions.length ? <DispositionsCard title="Team recent outcomes" dispositions={workspace.team.recentDispositions} /> : null}
                    </div>
                </section>
            )}

            <LogCallOutcomeDialog
                open={!!logOutcomeFor}
                onClose={() => setLogOutcomeFor(null)}
                leadId={logOutcomeFor?.leadId}
                opportunityId={logOutcomeFor?.opportunityId}
                onLogged={load}
            />
        </div>
    );
}

export default function CallCenterWorkspacePage() {
    return <ModuleGate moduleKey="TELEPHONY" name="Telephony"><CallCenterWorkspacePageContent /></ModuleGate>;
}
