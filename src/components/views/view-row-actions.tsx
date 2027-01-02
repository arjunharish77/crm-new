"use client";

import { useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { workspaceDateTimeInputToIso } from "@/lib/date-format";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { CalendarClock, CheckCircle2, ExternalLink, ListPlus, ListTodo, Mail, MoreHorizontal, Phone, UserCog, Workflow } from "lucide-react";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { WhatsAppMenuItem } from "@/components/leads/whatsapp-menu-item";
import { useClickToCall } from "@/hooks/use-click-to-call";
import { useModuleAccess } from "@/hooks/use-module-access";
import { useStageMove } from "@/components/opportunities/stage-move-dialog";
import { CreateTaskDialog } from "@/components/tasks/create-task-dialog";
import { SmartViewModule } from "@/types/smart-views";

type UserOption = { id: string; name?: string | null; email?: string | null };
type LeadListOption = { id: string; name: string };
type ActivityTypeOption = { id: string; name: string };
type StageOption = { id: string; label?: string | null; name?: string | null; isClosed?: boolean; isWon?: boolean; rules?: { required: string[] } | null };

type ActionKey =
    | "create_task"
    | "log_activity"
    | "assign_owner"
    | "add_to_list"
    | "send_message"
    | "change_stage"
    | "create_follow_up"
    | "mark_done"
    | "link_record"
    | "complete_task"
    | "reassign_task"
    | "reschedule_task";

// The record types with a page of their own; "Open record" appears only for these (and for an
// activity's lead or opportunity), never as a dead link.
const DETAIL_ROUTES: Partial<Record<SmartViewModule, string>> = {
    LEADS: "/dashboard/leads",
    OPPORTUNITIES: "/dashboard/opportunities",
    CASES: "/dashboard/cases",
    APPLICATIONS: "/dashboard/applications",
};

// The row actions this menu can really do. A view may have others saved from before; they never did
// anything, so the view editor doesn't offer them.
export const WORKING_ROW_ACTIONS: ReadonlySet<string> = new Set<ActionKey>([
    "create_task", "log_activity", "assign_owner", "add_to_list", "send_message", "change_stage",
    "create_follow_up", "mark_done", "complete_task", "reassign_task", "reschedule_task",
]);

// Where a row's record opens (same tab, UI/UX plan §5.9), or null when it has no page.
export function viewRecordHref(module: SmartViewModule, record: any): string | null {
    const detailRoute = DETAIL_ROUTES[module];
    if (detailRoute && record?.id) return `${detailRoute}/${record.id}`;
    if (module === "ACTIVITIES") return record?.opportunityId ? `/dashboard/opportunities/${record.opportunityId}` : record?.leadId ? `/dashboard/leads/${record.leadId}` : null;
    return null;
}

// A readable name for a row, for labels such as "Select Jane Doe".
export function viewRecordLabel(record: any): string {
    return String(record?.name || record?.title || record?.subject || record?.applicationNumber || [record?.firstName, record?.lastName].filter(Boolean).join(" ") || record?.email || "this record");
}

/** Whom "Call" rings for a row: the lead or opportunity itself, or the one an activity or task belongs to. Null without a number that can be called. */
export function viewRowCallTarget(module: SmartViewModule, record: any): { phone: string | null; leadId?: string; opportunityId: string | null; label: string } | null {
    // An opportunity has its own number, also where its lead is closed to this person (owner, 27 Dec 2026).
    if (module === "OPPORTUNITIES") {
        if (!record?.id || record.phoneReviewReason || (!record.phone && !record.phoneHidden)) return null;
        return { phone: record.phone || null, ...(record.lead?.id ? { leadId: record.lead.id } : {}), opportunityId: record.id, label: record.leadName || viewRecordLabel(record.lead ?? record) };
    }
    if (!record?.lead && record?.opportunity?.canBeCalled) return { phone: null, opportunityId: record.opportunity.id, label: record.leadName || viewRecordLabel(record.opportunity) };
    const lead = module === "LEADS" ? record : record?.lead;
    const leadId = module === "LEADS" ? record?.id : record?.lead?.id ?? record?.leadId;
    // A number this person may not see is dialled by the server, from the record.
    // Activities and tasks only say whether there is one (canBeCalled).
    if (!lead || !leadId || lead.phoneReviewReason || (!lead.phone && !lead.phoneHidden && !lead.canBeCalled)) return null;
    return { phone: lead.phone || null, leadId, opportunityId: record.opportunityId ?? null, label: viewRecordLabel(lead) };
}

export function ViewRowActionsMenu({
    module,
    record,
    quickActions: viewActions,
    users,
    leadLists,
    activityTypes,
    stagesByOpportunityTypeId,
    onDone,
}: {
    module: SmartViewModule;
    record: any;
    quickActions: string[];
    users: UserOption[];
    leadLists: LeadListOption[];
    activityTypes: ActivityTypeOption[];
    stagesByOpportunityTypeId: Map<string, StageOption[]>;
    onDone: () => void;
}) {
    const [activeAction, setActiveAction] = useState<ActionKey | null>(null);
    const [submitting, setSubmitting] = useState(false);
    const [activityTypeId, setActivityTypeId] = useState("");
    const [activityNotes, setActivityNotes] = useState("");
    const [targetUserId, setTargetUserId] = useState("");
    const [reassignReason, setReassignReason] = useState("");
    const [reassignPreview, setReassignPreview] = useState<any>(null);
    const [reassignPreviewLoading, setReassignPreviewLoading] = useState(false);
    const [listId, setListId] = useState("");
    const [stageId, setStageId] = useState("");
    const [stageMoveDialog, askStageMove] = useStageMove();
    const [dueAtInput, setDueAtInput] = useState("");
    const [messageSubject, setMessageSubject] = useState("");
    const [messageBody, setMessageBody] = useState("");

    // Both open the task window, which only saves for someone who may add tasks.
    const canAddTasks = useModuleAccess()("tasks", "write");
    const quickActions = canAddTasks ? viewActions : viewActions.filter((action) => action !== "create_task" && action !== "create_follow_up");
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const { call } = useClickToCall();
    const callTarget = telephonyEnabled ? viewRowCallTarget(module, record) : null;
    const has = (action: ActionKey) => quickActions.includes(action);
    const close = () => setActiveAction(null);

    // `false`: nothing was done, the window stays.
    const run = async (fn: () => Promise<void | false>) => {
        setSubmitting(true);
        try {
            if ((await fn()) === false) return;
            onDone();
            close();
        } catch (error: any) {
            toast.error(error?.message || "Action failed");
        } finally {
            setSubmitting(false);
        }
    };

    // Reassignment SLA/workload-impact preview -- fetched as soon as a target user is picked,
    // shown before the reason is even required, so the impact is visible while still deciding.
    useEffect(() => {
        if (activeAction !== "assign_owner" || !targetUserId) {
            setReassignPreview(null);
            return;
        }
        let cancelled = false;
        setReassignPreviewLoading(true);
        apiFetch("/assignment/reassign/preview", {
            method: "POST",
            body: JSON.stringify({
                entityType: module === "LEADS" ? "LEAD" : "OPPORTUNITY",
                entityId: record.id,
                newOwnerId: targetUserId,
            }),
        })
            .then((preview) => { if (!cancelled) setReassignPreview(preview); })
            .catch(() => { if (!cancelled) setReassignPreview(null); })
            .finally(() => { if (!cancelled) setReassignPreviewLoading(false); });
        return () => { cancelled = true; };
    }, [activeAction, targetUserId, module, record.id]);

    const detailRoute = DETAIL_ROUTES[module];
    const relatedRoute =
        module === "ACTIVITIES"
            ? record.opportunityId ? `/dashboard/opportunities/${record.opportunityId}` : record.leadId ? `/dashboard/leads/${record.leadId}` : null
            : null;

    const recipientEmail = module === "LEADS" || module === "OPPORTUNITIES" ? record.email : record.lead?.email;
    const hasItems = !!detailRoute || !!relatedRoute || !!callTarget || quickActions.some((action) => WORKING_ROW_ACTIONS.has(action));
    const opportunityStages = module === "OPPORTUNITIES" ? stagesByOpportunityTypeId.get(record.opportunityTypeId) ?? [] : [];

    // No menu button that opens onto nothing.
    if (!hasItems) return null;

    return (
        <>
            {stageMoveDialog}
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon-sm" aria-label={`More actions for ${viewRecordLabel(record)}`}>
                        <MoreHorizontal className="size-4" />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                    {(detailRoute || relatedRoute) && (
                        <DropdownMenuItem asChild>
                            <HoverLink href={detailRoute ? `${detailRoute}/${record.id}` : relatedRoute!}>
                                <ExternalLink className="size-4" />
                                Open record
                            </HoverLink>
                        </DropdownMenuItem>
                    )}
                    {callTarget && (
                        <DropdownMenuItem onSelect={() => { void call(callTarget.phone, { leadId: callTarget.leadId, opportunityId: callTarget.opportunityId, label: callTarget.label }); }}>
                            <Phone className="size-4" />
                            Call
                        </DropdownMenuItem>
                    )}
                    {module === "LEADS" ? <WhatsAppMenuItem lead={record} /> : module === "OPPORTUNITIES" && record.leadId ? <WhatsAppMenuItem lead={{ ...record, id: record.leadId }} opportunityId={record.id} /> : null}
                    {has("create_task") && (
                        <DropdownMenuItem onSelect={() => setActiveAction("create_task")}>
                            <ListTodo className="size-4" />
                            Add task
                        </DropdownMenuItem>
                    )}
                    {has("log_activity") && (
                        <DropdownMenuItem onSelect={() => { setActivityTypeId(""); setActivityNotes(""); setActiveAction("log_activity"); }}>
                            <Workflow className="size-4" />
                            Log activity
                        </DropdownMenuItem>
                    )}
                    {has("assign_owner") && (
                        <DropdownMenuItem onSelect={() => { setTargetUserId(""); setReassignReason(""); setActiveAction("assign_owner"); }}>
                            <UserCog className="size-4" />
                            Assign owner
                        </DropdownMenuItem>
                    )}
                    {has("add_to_list") && (
                        <DropdownMenuItem onSelect={() => { setListId(""); setActiveAction("add_to_list"); }}>
                            <ListPlus className="size-4" />
                            Add to list
                        </DropdownMenuItem>
                    )}
                    {has("send_message") && (
                        <DropdownMenuItem onSelect={() => { setMessageSubject(""); setMessageBody(""); setActiveAction("send_message"); }} disabled={!recipientEmail}>
                            <Mail className="size-4" />
                            Send message
                        </DropdownMenuItem>
                    )}
                    {has("change_stage") && (
                        <DropdownMenuItem onSelect={() => { setStageId(""); setActiveAction("change_stage"); }}>
                            <Workflow className="size-4" />
                            Change stage
                        </DropdownMenuItem>
                    )}
                    {/* Follow-ups are tasks: one to-do list (owner, 23 Dec 2026). */}
                    {has("create_follow_up") && (
                        <DropdownMenuItem onSelect={() => setActiveAction("create_follow_up")}>
                            <ListTodo className="size-4" />
                            Add follow-up task
                        </DropdownMenuItem>
                    )}
                    {has("mark_done") && (
                        <DropdownMenuItem
                            onSelect={() => run(async () => {
                                await apiFetch(`/activities/${record.id}`, { method: "PATCH", body: JSON.stringify({ completedAt: new Date().toISOString() }) });
                                toast.success("Activity marked done");
                            })}
                        >
                            <CheckCircle2 className="size-4" />
                            Mark done
                        </DropdownMenuItem>
                    )}
                    {has("complete_task") && (
                        <DropdownMenuItem
                            onSelect={() => run(async () => {
                                await apiFetch(`/tasks/${record.id}`, { method: "PATCH", body: JSON.stringify({ status: "COMPLETED" }) });
                                toast.success("Task completed");
                            })}
                        >
                            <CheckCircle2 className="size-4" />
                            Complete task
                        </DropdownMenuItem>
                    )}
                    {has("reassign_task") && (
                        <DropdownMenuItem onSelect={() => { setTargetUserId(""); setActiveAction("reassign_task"); }}>
                            <UserCog className="size-4" />
                            Reassign task
                        </DropdownMenuItem>
                    )}
                    {has("reschedule_task") && (
                        <DropdownMenuItem onSelect={() => { setDueAtInput(""); setActiveAction("reschedule_task"); }}>
                            <CalendarClock className="size-4" />
                            Reschedule task
                        </DropdownMenuItem>
                    )}
                </DropdownMenuContent>
            </DropdownMenu>

            {/* The shared task window, mounted only while open so a long list doesn't carry one per row. */}
            {activeAction === "create_task" || activeAction === "create_follow_up" ? (
                <CreateTaskDialog
                    open
                    onClose={close}
                    onCreated={onDone}
                    recordName={module === "ACTIVITIES" ? record.opportunity?.title || record.lead?.name || record.leadName : viewRecordLabel(record)}
                    leadId={module === "LEADS" ? record.id : record.leadId || null}
                    opportunityId={module === "OPPORTUNITIES" ? record.id : record.opportunityId || null}
                    activityId={module === "ACTIVITIES" ? record.id : null}
                />
            ) : null}

            <Dialog open={activeAction === "log_activity"} onOpenChange={(open) => !open && close()}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>Log activity</DialogTitle>
                    </DialogHeader>
                    <div className="space-y-3">
                        <Select value={activityTypeId} onValueChange={setActivityTypeId}>
                            <SelectTrigger aria-label="Activity type" className="w-full"><SelectValue placeholder="Activity type" /></SelectTrigger>
                            <SelectContent>
                                {activityTypes.map((type) => <SelectItem key={type.id} value={type.id}>{type.name}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        <Textarea aria-label="Notes" value={activityNotes} onChange={(e) => setActivityNotes(e.target.value)} placeholder="Notes (optional)" rows={3} />
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={close}>Cancel</Button>
                        <Button
                            disabled={submitting || !activityTypeId}
                            onClick={() => run(async () => {
                                await apiFetch("/activities", {
                                    method: "POST",
                                    body: JSON.stringify({ typeId: activityTypeId, leadId: record.id, notes: activityNotes || null }),
                                });
                                toast.success("Activity logged");
                            })}
                        >
                            {submitting ? "Logging…" : "Log activity"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={activeAction === "assign_owner" || activeAction === "reassign_task"} onOpenChange={(open) => !open && close()}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>{activeAction === "reassign_task" ? "Reassign task" : "Assign owner"}</DialogTitle>
                    </DialogHeader>
                    <Select value={targetUserId} onValueChange={setTargetUserId}>
                        <SelectTrigger aria-label="New owner" className="w-full"><SelectValue placeholder="Select a user" /></SelectTrigger>
                        <SelectContent>
                            {users.map((user) => <SelectItem key={user.id} value={user.id}>{user.name || user.email || "User"}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    {activeAction === "assign_owner" && (
                        <div className="space-y-1.5">
                            <Label htmlFor="reassign-reason-input">Reason</Label>
                            <Textarea
                                id="reassign-reason-input"
                                placeholder="Why is this record being reassigned?"
                                rows={2}
                                value={reassignReason}
                                onChange={(e) => setReassignReason(e.target.value)}
                            />
                        </div>
                    )}
                    {activeAction === "assign_owner" && targetUserId && (
                        <div className="rounded-md border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">
                            {reassignPreviewLoading ? (
                                "Checking workload impact…"
                            ) : reassignPreview ? (
                                <>
                                    <p>
                                        New owner currently has {reassignPreview.newOwnerCurrentOpenCount} open record{reassignPreview.newOwnerCurrentOpenCount === 1 ? "" : "s"} —
                                        would go to {reassignPreview.newOwnerOpenCountAfter}.
                                        {reassignPreview.quotaWouldBeExceeded && (
                                            <span className="ml-1 font-semibold text-destructive">Exceeds this rule&apos;s configured per-user cap ({reassignPreview.tightestApplicableQuota}).</span>
                                        )}
                                    </p>
                                    {typeof reassignPreview.daysSinceLastActivity === "number" && (
                                        <p>Last activity on this record was {reassignPreview.daysSinceLastActivity} day{reassignPreview.daysSinceLastActivity === 1 ? "" : "s"} ago.</p>
                                    )}
                                </>
                            ) : null}
                        </div>
                    )}
                    <DialogFooter>
                        <Button variant="outline" onClick={close}>Cancel</Button>
                        <Button
                            disabled={submitting || !targetUserId || (activeAction === "assign_owner" && !reassignReason.trim())}
                            onClick={() => run(async () => {
                                if (activeAction === "reassign_task") {
                                    await apiFetch(`/tasks/${record.id}`, { method: "PATCH", body: JSON.stringify({ ownerId: targetUserId }) });
                                } else {
                                    // Governed reassignment -- requires the reason above, writes a real
                                    // decision log (AssignmentLog + AuditLog), and notifies the previous
                                    // owner, unlike a bare ownerId PATCH. A tenant with reassignment
                                    // approval turned on gets a pending request back instead of an
                                    // immediate change.
                                    const outcome = await apiFetch<any>("/assignment/reassign", {
                                        method: "POST",
                                        body: JSON.stringify({
                                            entityType: module === "LEADS" ? "LEAD" : "OPPORTUNITY",
                                            entityId: record.id,
                                            newOwnerId: targetUserId,
                                            reason: reassignReason.trim(),
                                        }),
                                    });
                                    if (outcome?.pendingApproval) {
                                        toast.success("Reassignment submitted for approval");
                                        return;
                                    }
                                }
                                toast.success("Owner updated");
                            })}
                        >
                            {submitting ? "Saving…" : "Assign"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={activeAction === "add_to_list"} onOpenChange={(open) => !open && close()}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>Add to list</DialogTitle>
                    </DialogHeader>
                    <Select value={listId} onValueChange={setListId}>
                        <SelectTrigger aria-label="List" className="w-full"><SelectValue placeholder="Select a list" /></SelectTrigger>
                        <SelectContent>
                            {leadLists.map((list) => <SelectItem key={list.id} value={list.id}>{list.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    <DialogFooter>
                        <Button variant="outline" onClick={close}>Cancel</Button>
                        <Button
                            disabled={submitting || !listId}
                            onClick={() => run(async () => {
                                await apiFetch(`/lead-lists/${listId}/members`, { method: "POST", body: JSON.stringify({ leadIds: [record.id] }) });
                                toast.success("Added to list");
                            })}
                        >
                            {submitting ? "Adding…" : "Add"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={activeAction === "send_message"} onOpenChange={(open) => !open && close()}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>Send message</DialogTitle>
                        <DialogDescription>An email to {recipientEmail || "this record"}.</DialogDescription>
                    </DialogHeader>
                    <div className="space-y-3">
                        <div className="space-y-1.5">
                            <Label htmlFor="view-message-subject">Subject</Label>
                            <Input id="view-message-subject" value={messageSubject} onChange={(e) => setMessageSubject(e.target.value)} maxLength={200} aria-required />
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="view-message-body">Message</Label>
                            <Textarea id="view-message-body" value={messageBody} onChange={(e) => setMessageBody(e.target.value)} rows={5} aria-required />
                        </div>
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={close}>Cancel</Button>
                        <Button
                            disabled={submitting || !messageSubject.trim() || !messageBody.trim() || !recipientEmail}
                            onClick={() => run(async () => {
                                const outcome = await apiFetch<any>("/communications/outbox", {
                                    method: "POST",
                                    body: JSON.stringify({
                                        channel: "EMAIL",
                                        recipient: recipientEmail,
                                        subject: messageSubject.trim(),
                                        body: messageBody.trim(),
                                        entityType: module === "LEADS" ? "LEAD" : "OPPORTUNITY",
                                        entityId: record.id,
                                    }),
                                });
                                toast.success(outcome?.pendingApproval ? "Sent to an admin for approval" : "Message queued");
                            })}
                        >
                            {submitting ? "Sending…" : "Send"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={activeAction === "change_stage"} onOpenChange={(open) => !open && close()}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>Change stage</DialogTitle>
                    </DialogHeader>
                    <Select value={stageId} onValueChange={setStageId}>
                        <SelectTrigger aria-label="Stage" className="w-full"><SelectValue placeholder="Select a stage" /></SelectTrigger>
                        <SelectContent>
                            {opportunityStages.map((stage) => <SelectItem key={stage.id} value={stage.id}>{stage.label || stage.name || stage.id}</SelectItem>)}
                        </SelectContent>
                    </Select>
                    <DialogFooter>
                        <Button variant="outline" onClick={close}>Cancel</Button>
                        <Button
                            disabled={submitting || !stageId}
                            onClick={() => run(async () => {
                                const stage = opportunityStages.find((item) => item.id === stageId)!;
                                const answer = await askStageMove(record, stage);
                                // Cancelled: back to choosing a stage.
                                if (answer === null) return false;
                                if (answer === "plain") await apiFetch(`/opportunities/${record.id}`, { method: "PATCH", body: JSON.stringify({ stageId }) });
                                toast.success("Stage updated");
                            })}
                        >
                            {submitting ? "Saving…" : "Update stage"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={activeAction === "reschedule_task"} onOpenChange={(open) => !open && close()}>
                <DialogContent className="sm:max-w-[425px]">
                    <DialogHeader>
                        <DialogTitle>Reschedule task</DialogTitle>
                    </DialogHeader>
                    <Input aria-label="New due date and time" type="datetime-local" value={dueAtInput} onChange={(e) => setDueAtInput(e.target.value)} />
                    <DialogFooter>
                        <Button variant="outline" onClick={close}>Cancel</Button>
                        <Button
                            disabled={submitting || !dueAtInput}
                            onClick={() => run(async () => {
                                await apiFetch(`/tasks/${record.id}`, { method: "PATCH", body: JSON.stringify({ dueAt: workspaceDateTimeInputToIso(dueAtInput) }) });
                                toast.success("Task rescheduled");
                            })}
                        >
                            {submitting ? "Saving…" : "Reschedule"}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}

