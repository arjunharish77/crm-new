"use client";

import { useEffect, useRef, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { toast } from "sonner";
import { PhoneCall, PhoneIncoming, UserPlus, Activity as ActivityIcon, ListTodo, UserCheck, History, X } from "lucide-react";
import { useNotifications } from "./notification-provider";
import { apiFetch } from "@/lib/api";
import { useAuth } from "./auth-provider";
import { useActiveCall } from "./active-call-provider";
import { popupOutcomeLead } from "@/lib/telephony-call-status";
import { nextPollDelayMs } from "@/lib/active-call";
import { isCallToPopUp, readPopupOptions, shouldAutoDismiss, type InboundPopupOptions } from "@/lib/telephony-popup";
import { useLeadStatuses } from "@/hooks/use-lead-statuses";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { CreateLeadDialog } from "@/app/dashboard/leads/create-lead-dialog";
import { CreateActivityDialog } from "@/app/dashboard/activities/create-activity-dialog";
import { NextBestActionPanel } from "@/components/next-best-action/nba-panel";
import { CreateTaskDialog } from "@/components/tasks/create-task-dialog";
import { emitRecordsChanged } from "@/lib/records-events";

type InboundCallContext = {
    phoneNumber: string;
    // Field permissions hide phone numbers from this user: phoneNumber is empty.
    numberHidden?: boolean;
    leadMatches: Array<{ id: string; name: string; email: string | null; phone: string | null; company: string | null; status: string; ownerId: string | null }>;
    opportunityMatches: Array<{ id: string; title: string; leadId: string; leadName?: string | null; stageName: string | null; isClosed: boolean }>;
    partnerMatches: Array<{ id: string; legalBusinessName: string; userName: string }>;
    recentActivities: Array<{ id: string; leadId: string | null; opportunityId: string | null; outcome: string | null; createdAt: string }>;
    recentCalls: Array<{ id: string; direction: string; status: string; startedAt: string }>;
};

type InboundCallPopup = {
    id: string;
    callLogId: string;
    context: InboundCallContext;
    popup: InboundPopupOptions;
};

// The header buttons: the external popup link (when the workspace uses one) and the close button
// (unless the workspace hides it; the popup then closes itself when the call ends).
export function InboundCallPopupActions({ popup, onDismiss, onLogOutcome }: { popup: InboundPopupOptions; onDismiss: () => void; onLogOutcome?: () => void }) {
    return (
        <>
            {onLogOutcome && (
                <Button size="sm" variant="outline" onClick={onLogOutcome}>
                    <PhoneCall className="size-3.5" />
                    Disposition
                </Button>
            )}
            {popup.externalUrl && (
                <Button asChild variant="outline" size="sm">
                    <a href={popup.externalUrl} target="_blank" rel="noopener noreferrer">Open in {popup.providerName}</a>
                </Button>
            )}
            {!popup.hideClose && (
                <Button variant="ghost" size="icon-sm" aria-label="Dismiss incoming call" onClick={onDismiss}>
                    <X className="size-4" />
                </Button>
            )}
        </>
    );
}

// Renders a real, in-app inbound-call popup -- previously this app only offered
// `agentPanelUrl`/`enableAgentPopup` as an *external provider's* embeddable popup config with
// nothing rendered by the CRM itself. Driven off the existing app-wide SSE notification pipe
// (NotificationProvider); the default toast is suppressed for this notification type there so
// this is the only UI reaction to an inbound call landing.
export function InboundCallPopupProvider({ children }: { children: React.ReactNode }) {
    const { notifications, markAsRead } = useNotifications();
    const { user } = useAuth();
    const { openOutcome } = useActiveCall();
    const seenIds = useRef(new Set<string>());
    const [queue, setQueue] = useState<InboundCallPopup[]>([]);
    // Mounted on every page, public ones included: the workspace's statuses are loaded only when a
    // signed-in person has a call popup to show. Until then no page pays for the request (UI review
    // 23 Dec 2026, S1); a status shows by its plain name for the moment the list takes to arrive.
    const { display } = useLeadStatuses({ enabled: !!user && queue.length > 0 });
    const [quickAddActivityLeadId, setQuickAddActivityLeadId] = useState<string | null>(null);
    const [quickCreateLeadOpen, setQuickCreateLeadOpen] = useState(false);
    // The shared task window, opened from the popup. It keeps its own copy of the lead, so it stays
    // open when the popup closes or moves on to the next call.
    const [taskFor, setTaskFor] = useState<{ leadId: string | null; recordName: string | null } | null>(null);
    const [assigningId, setAssigningId] = useState<string | null>(null);

    useEffect(() => {
        const fresh = notifications.filter(
            (item) => isCallToPopUp(item) && item.id && !seenIds.current.has(item.id),
        );
        if (!fresh.length) return;
        for (const item of fresh) seenIds.current.add(item.id!);
        setQueue((current) => [
            ...current,
            ...fresh.map((item) => ({ id: item.id!, callLogId: item.data.callLogId, context: item.data.context as InboundCallContext, popup: readPopupOptions(item.data.popup) })),
        ]);
    }, [notifications]);

    // Closed or read anywhere (this tab, another tab, the bell): gone here too.
    useEffect(() => {
        const read = new Set(notifications.filter((item) => item.read).map((item) => item.id));
        setQueue((current) => (current.some((item) => read.has(item.id)) ? current.filter((item) => !read.has(item.id)) : current));
    }, [notifications]);

    const active = queue[0] ?? null;

    // Marked as read, so no other tab, and no page opened later, shows the same call again.
    const dismiss = () => {
        if (active) markAsRead(active.id);
        setQueue((current) => current.slice(1));
    };

    // Without a close button the popup closes when the call has ended, so it never lingers.
    const activeId = active?.id ?? null;
    const activeCallLogId = active?.callLogId ?? null;
    const activeHideClose = active?.popup.hideClose ?? false;
    useEffect(() => {
        if (!activeId || !activeCallLogId || !activeHideClose) return;
        let timer: number | undefined;
        let cancelled = false;
        const startedAt = Date.now();
        const poll = async () => {
            if (cancelled) return;
            try {
                const view = await apiFetch<{ terminal?: boolean }>(`/integrations/telephony/call-logs/${encodeURIComponent(activeCallLogId)}`);
                if (cancelled) return;
                if (shouldAutoDismiss({ hideClose: true }, view)) {
                    setQueue((current) => current.filter((item) => item.id !== activeId));
                    return;
                }
            } catch {
                // Not readable by this user: nothing to watch.
                return;
            }
            const delay = nextPollDelayMs(Date.now() - startedAt);
            if (delay !== null && !cancelled) timer = window.setTimeout(poll, Math.min(delay, 5000));
        };
        timer = window.setTimeout(poll, 5000);
        return () => { cancelled = true; window.clearTimeout(timer); };
    }, [activeId, activeCallLogId, activeHideClose]);

    const assignToMe = async (lead: InboundCallContext["leadMatches"][number]) => {
        if (!user) return;
        setAssigningId(lead.id);
        try {
            await apiFetch(`/leads/${lead.id}`, {
                method: "PATCH",
                // Only the owner: the call popup's copy of the lead can be older than the record.
                body: JSON.stringify({ ownerId: user.id }),
            });
            toast.success(`${lead.name} assigned to you`);
        } catch (error: any) {
            toast.error(error?.message || "The lead couldn't be assigned");
        } finally {
            setAssigningId(null);
        }
    };

    // The task is for the caller's lead. One match: the window is for that lead. Several: the first is
    // filled in and can be changed. None: the task has no lead unless one is chosen.
    const addTask = (leads: InboundCallContext["leadMatches"]) => {
        setTaskFor({ leadId: leads[0]?.id ?? null, recordName: leads.length === 1 ? leads[0].name || "Lead" : null });
    };

    return (
        <>
            {children}

            {active && (
                // A docked, non-modal panel (UI/UX plan §11.6 M): the rep can keep working on the
                // page, and the quick-create dialogs below open on their own instead of stacking
                // on top of another dialog.
                <aside
                    role="complementary"
                    aria-label={`Incoming call from ${active.context.numberHidden ? "a hidden number" : active.context.phoneNumber}`}
                    className="fixed bottom-4 right-4 z-40 flex in-data-[chat-button=on]:bottom-36 md:in-data-[chat-button=on]:bottom-20 md:in-data-[chat-window=open]:right-[440px] max-h-[calc(100dvh-6rem)] w-[min(400px,calc(100vw-32px))] flex-col overflow-hidden rounded-xl border bg-card shadow-dialog"
                >
                    <span className="sr-only" role="status">Incoming call from {active.context.numberHidden ? "a hidden number" : active.context.phoneNumber}</span>
                    <div className="flex items-center gap-3 border-b px-4 py-3">
                        <div className="flex size-9 shrink-0 items-center justify-center rounded-full bg-status-info text-status-info-foreground">
                            <PhoneIncoming className="size-4" aria-hidden />
                        </div>
                        <div className="min-w-0 flex-1">
                            <p className="text-sm font-semibold">Incoming call</p>
                            <p className="truncate text-sm tabular-nums text-muted-foreground">{active.context.numberHidden ? "Hidden number" : active.context.phoneNumber}</p>
                        </div>
                        <InboundCallPopupActions
                            popup={active.popup}
                            onDismiss={dismiss}
                            onLogOutcome={() => openOutcome({ callLogId: active.callLogId, leadId: popupOutcomeLead(active.context.leadMatches) })}
                        />
                    </div>
                    <div className="min-h-0 space-y-4 overflow-y-auto p-4">
                        {active.context.leadMatches.length === 0 ? (
                            <div className="space-y-2">
                                <p className="text-sm text-muted-foreground">No lead has this number.</p>
                                <Button size="sm" onClick={() => setQuickCreateLeadOpen(true)}>
                                    <UserPlus className="size-4" />
                                    Create lead
                                </Button>
                            </div>
                        ) : (
                            <div className="space-y-2">
                                {active.context.leadMatches.length > 1 && (
                                    <p className="text-xs text-muted-foreground">More than one lead has this number. Pick the right one:</p>
                                )}
                                {active.context.leadMatches.map((lead) => (
                                    <div key={lead.id} className="rounded-md border p-3">
                                        <div className="flex items-center justify-between gap-2">
                                            <HoverLink href={`/dashboard/leads/${lead.id}`} className="font-medium text-primary hover:underline" onClick={dismiss}>
                                                {lead.name}
                                            </HoverLink>
                                            <Badge variant="outline">{display(lead.status).label}</Badge>
                                        </div>
                                        <p className="text-xs text-muted-foreground">{lead.company || lead.email || ""}</p>
                                        <div className="mt-2 flex flex-wrap gap-1.5">
                                            <Button size="sm" variant="outline" disabled={assigningId === lead.id} onClick={() => assignToMe(lead)}>
                                                <UserCheck className="size-3.5" />
                                                Assign to me
                                            </Button>
                                            <Button size="sm" variant="outline" onClick={() => setQuickAddActivityLeadId(lead.id)}>
                                                <ActivityIcon className="size-3.5" />
                                                Add activity
                                            </Button>
                                            <Button size="sm" variant="outline" onClick={() => openOutcome({ callLogId: active.callLogId, leadId: lead.id })}>
                                                Disposition
                                            </Button>
                                            <Button size="sm" variant="ghost" asChild>
                                                <HoverLink href={`/dashboard/leads/${lead.id}`} onClick={dismiss}>
                                                    <History className="size-3.5" />
                                                    Open lead
                                                </HoverLink>
                                            </Button>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        )}

                        {/* "Recommendation surfaces... telephony popup" (gap checklist: "NBA
                            recommendation surfaces") -- scoped to the primary (first) matched
                            Lead, since that's the record most relevant to a live call; self-
                            fetches and renders nothing when NEXT_BEST_ACTION is disabled or
                            there are no pending recommendations, same as every other surface. */}
                        {active.context.leadMatches[0] && (
                            <NextBestActionPanel
                                recordType="LEAD"
                                recordId={active.context.leadMatches[0].id}
                                title="Recommended next actions"
                            />
                        )}

                        {active.context.opportunityMatches.length > 0 && (
                            <div>
                                <p className="mb-1 text-xs font-medium text-muted-foreground">Opportunities</p>
                                <div className="space-y-1">
                                    {active.context.opportunityMatches.map((opportunity) => (
                                        <HoverLink
                                            key={opportunity.id}
                                            href={`/dashboard/opportunities/${opportunity.id}`}
                                            onClick={dismiss}
                                            className="block text-sm text-primary hover:underline"
                                        >
                                            {[opportunity.leadName, opportunity.title, opportunity.stageName].filter(Boolean).join(" · ")}
                                        </HoverLink>
                                    ))}
                                </div>
                            </div>
                        )}

                        {active.context.partnerMatches.length > 0 && (
                            <div>
                                <p className="mb-1 text-xs font-medium text-muted-foreground">Partner</p>
                                {active.context.partnerMatches.map((partner) => (
                                    <p key={partner.id} className="text-sm">
                                        {partner.legalBusinessName} ({partner.userName})
                                    </p>
                                ))}
                            </div>
                        )}

                        {active.context.recentActivities.length > 0 && (
                            <div>
                                <p className="mb-1 text-xs font-medium text-muted-foreground">Recent activity</p>
                                <div className="space-y-1">
                                    {active.context.recentActivities.slice(0, 5).map((activity) => (
                                        <p key={activity.id} className="text-xs text-muted-foreground">
                                            {activity.outcome || "Activity"}
                                        </p>
                                    ))}
                                </div>
                            </div>
                        )}

                        <Button size="sm" variant="outline" onClick={() => addTask(active.context.leadMatches)}>
                            <ListTodo className="size-3.5" />
                            Add task
                        </Button>
                    </div>
                </aside>
            )}

            {taskFor && (
                // The task window asks "Discard your unsaved changes?" through the app's DialogsProvider,
                // which AppProviders puts above this popup.
                <CreateTaskDialog
                    open
                    onClose={() => setTaskFor(null)}
                    onCreated={() => emitRecordsChanged("task")}
                    leadId={taskFor.leadId}
                    recordName={taskFor.recordName}
                />
            )}

            {quickAddActivityLeadId && (
                <CreateActivityDialog
                    open
                    onOpenChange={(open) => !open && setQuickAddActivityLeadId(null)}
                    defaultLeadId={quickAddActivityLeadId}
                    onSuccess={() => setQuickAddActivityLeadId(null)}
                    trigger={<span hidden />}
                />
            )}

            {quickCreateLeadOpen && active && (
                <CreateLeadDialog
                    open
                    onOpenChange={setQuickCreateLeadOpen}
                    initialData={{ phone: active.context.phoneNumber }}
                    onSuccess={async (lead?: any) => {
                        setQuickCreateLeadOpen(false);
                        // The new lead is this call's lead; capture the call now, the popup may move on.
                        const callLogId = active.callLogId;
                        if (lead?.id) {
                            try {
                                await apiFetch(`/integrations/telephony/call-logs/${encodeURIComponent(callLogId)}/link`, { method: "POST", body: JSON.stringify({ leadId: lead.id }) });
                                toast.success("Lead created and linked to this call");
                                openOutcome({ callLogId, leadId: lead.id });
                            } catch (error: any) {
                                toast.error(error?.message || "Lead created, but it couldn't be linked to the call");
                            }
                        }
                        dismiss();
                    }}
                />
            )}
        </>
    );
}
