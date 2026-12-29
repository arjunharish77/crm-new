"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { CheckCircle2, ExternalLink, Info, Lock, MoreHorizontal, RotateCcw, X } from "lucide-react";
import { toast } from "sonner";
import { useRecordTitle } from "@/components/app-states/page-title";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { lazyWindow } from "@/components/common/lazy-window";
import { PersonAvatar } from "@/components/conversation/person-avatar";
import { ConversationHeading, ConversationLoading, ConversationShell, type ConversationPane } from "@/components/conversation/record-frame";
import { ticketApi, type TicketAction, type TicketFailure } from "@/components/internal-tickets/ticket-api";
import { DueLabel, PriorityBadge, StatusBadge } from "@/components/internal-tickets/ticket-badges";
import { TicketChat } from "@/components/internal-tickets/ticket-chat";
import { TicketDetails } from "@/components/internal-tickets/ticket-details";
import { AssignWindow, PeopleWindow, SendAgainWindow } from "@/components/internal-tickets/ticket-windows";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { IconButton } from "@/components/ui/icon-button";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { mergeMessages } from "@/lib/internal-tickets/merge-messages";
import { nameForButton, ticketPath, type TicketDetail, type TicketMessages } from "@/lib/internal-tickets/types";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";

const RaiseTicketDialog = lazyWindow(() => import("./raise-ticket-dialog").then((loaded) => loaded.RaiseTicketDialog));

const LIST = "/dashboard/internal-tickets";
/** The browser tab says which ticket, on its own page only: in a window the tab belongs to the page behind it. */
function TabTitle({ title }: { title: string }) {
    useRecordTitle(title);
    return null;
}
type Opened = "assign" | "followers" | "approvers" | "sendAgain" | "followUp";

/** One ticket: heading and actions, the chat, and its details beside it (behind a switch when narrow). Fills the box it is in. */
export function TicketView({ ticketId, inWindow = false, onClose, onChanged, onOpenTicket }: {
    ticketId: string;
    inWindow?: boolean;
    onClose?: () => void;
    onChanged?: () => void;
    onOpenTicket?: (id: string) => void;
}) {
    const router = useRouter();
    const confirm = useConfirm();
    const askText = useAskText();
    const { user } = useAuth();
    const meId = String((user as { id?: string } | null)?.id ?? "");
    const [ticket, setTicket] = useState<TicketDetail | null>(null);
    const [failure, setFailure] = useState<{ message: string; gone: boolean } | null>(null);
    const [messages, setMessages] = useState<TicketMessages | null>(null);
    const [chatFailure, setChatFailure] = useState<string | null>(null);
    const [pane, setPane] = useState<ConversationPane>("chat");
    const [opened, setOpened] = useState<Opened | null>(null);
    const [busy, setBusy] = useState(false);

    const changed = useRef(onChanged);
    useEffect(() => { changed.current = onChanged; }, [onChanged]);
    const request = useRef(0);
    const handling = useRef<boolean | null>(null);
    const load = useCallback(async () => {
        const mine = ++request.current;
        const [detail, chat] = await Promise.allSettled([ticketApi.detail(ticketId), ticketApi.messages(ticketId)]);
        if (mine !== request.current) return;
        if (detail.status === "rejected") {
            const { status, message } = detail.reason as TicketFailure;
            // Without a connection what is on screen stays; without the right to open it, nothing does.
            const gone = status === 404 || status === 403;
            if (gone) { setTicket(null); setMessages(null); }
            setFailure({ message: message || "The ticket couldn't be loaded.", gone });
            return;
        }
        setFailure(null);
        setTicket(detail.value);
        // Team notes leave the screen with the right to see them.
        const sameSide = handling.current === detail.value.handling;
        handling.current = detail.value.handling;
        if (chat.status === "fulfilled") { setMessages((current) => mergeMessages(sameSide ? current : null, chat.value)); setChatFailure(null); }
        else setChatFailure((chat.reason as Error)?.message || "Check your connection and try again.");
    }, [ticketId]);
    useEffect(() => { void load(); }, [load]);
    useChatSignal(ticket?.refs.ticket ?? null, () => void load());

    const older = async () => {
        const first = messages?.items[0];
        if (!first) return;
        const page = await ticketApi.messages(ticketId, first.id);
        setMessages((current) => (current?.items[0]?.id === first.id ? { items: [...page.items, ...current.items], hasOlder: page.hasOlder } : current));
    };

    // Seen means shown on a tab someone is looking at. useChatSignal loads again when the tab comes back.
    const unread = ticket?.unread === true;
    const newest = messages?.items.at(-1)?.id;
    useEffect(() => {
        if (!unread || !newest || document.visibilityState !== "visible") return;
        ticketApi.markRead(ticketId).then(() => { setTicket((current) => (current ? { ...current, unread: false } : current)); changed.current?.(); }, () => undefined);
    }, [unread, newest, ticketId]);

    const finish = useCallback((next: TicketDetail | null) => {
        changed.current?.();
        if (next) { setTicket(next); void load(); return; }
        toast.info("Done. This ticket isn't in your list any more.");
        if (inWindow) onClose?.();
        else router.push(LIST);
    }, [load, inWindow, onClose, router]);
    const act = async (action: TicketAction, values: Record<string, unknown> = {}, done?: string): Promise<boolean> => {
        setBusy(true);
        try {
            const { ticket: next } = await ticketApi.act(ticketId, action, values);
            if (done) toast.success(done);
            finish(next);
            return true;
        } catch (error) {
            toast.error((error as Error)?.message || "That couldn't be saved. Try again.");
            // Somebody else changed it first: show how it is now.
            if ((error as TicketFailure)?.status === 409 || (error as TicketFailure)?.status === 404) void load();
            return false;
        } finally {
            setBusy(false);
        }
    };

    if (!ticket) {
        const close = inWindow ? <IconButton label="Close" onClick={onClose}><X className="size-4" /></IconButton> : null;
        return (
            <div className="@container flex min-h-0 min-w-0 flex-1 flex-col">
                {close ? <div className="flex justify-end p-2">{close}</div> : null}
                {failure ? (
                    <div className="p-4">{failure.gone
                        ? <ErrorState kind="permission" title="You can't open this ticket" description="It doesn't exist, or it isn't shared with you." action={inWindow ? undefined : <Button asChild variant="outline"><Link href={LIST}>Go to Internal tickets</Link></Button>} />
                        : <ErrorState title="The ticket couldn't be loaded" description={failure.message} onRetry={() => void load()} />}</div>
                ) : <ConversationLoading label="Loading the ticket" />}
            </div>
        );
    }

    const { can } = ticket;
    const raiser = ticket.raisedFor ?? ticket.raiser;
    const raiserName = raiser ? nameForButton(raiser.name) : "the person who raised it";
    const handlerName = ticket.handler?.name ?? "The team";

    const take = async () => {
        if (ticket.handler && !(await confirm({ title: `Take this ticket over from ${ticket.handler.name}?`, description: `${ticket.handler.name} and ${raiser?.name ?? "the person who raised it"} get an alert.`, confirmLabel: "Take it over" }))) return;
        await act("take", { expectedHandlerId: ticket.handler?.id ?? null }, "The ticket is yours now");
    };
    const ask = async (action: TicketAction, field: "note" | "reason", request: Parameters<typeof askText>[0], extra: Record<string, unknown> = {}, done?: string) => {
        const words = await askText(request);
        if (words !== null) await act(action, { ...extra, [field]: words }, done);
    };
    const resolve = () => ask("resolve", "note", { title: "Mark as resolved", label: "What was done?", placeholder: "For example: corrected the receipt and sent it again", confirmLabel: "Mark as resolved", required: true, description: `${raiser?.name ?? "The person who raised it"} sees this and can say if it's solved.` });
    const reopen = () => ask("reopen", "reason", { title: "Reopen this ticket", label: "What isn't solved yet?", confirmLabel: "Reopen", required: true });
    const cancel = () => ask("cancel", "reason", { title: "Cancel this ticket?", description: "Work on it stops and it can't be opened again.", label: "Why? (optional)", confirmLabel: "Cancel the ticket", destructive: true });
    const refuse = () => ask("decide", "reason", { title: "Say no to this ticket", label: "Why not?", confirmLabel: "Say no", required: true, destructive: true, description: `${raiser?.name ?? "The person who raised it"} sees this, and can change the ticket and send it again.` }, { approve: false }, "You said no");
    const approve = () => act("decide", { approve: true }, "Approved. The team has it now");

    // The one or two things to do next stand as buttons; the rest is behind "More".
    const buttons = [
        can.take && !ticket.handler ? <Button key="take" size="sm" disabled={busy} onClick={() => void take()}>Take this ticket</Button> : null,
        can.carryOn ? <Button key="carryOn" size="sm" variant="outline" disabled={busy} onClick={() => void act("carryOn")}>Carry on</Button> : null,
        can.waitForRaiser && ticket.handler ? <Button key="wait" size="sm" variant="outline" className="max-sm:hidden" disabled={busy} title={`Pauses the deadline until ${raiserName} answers`} onClick={() => void act("wait")}>Wait for {raiserName}</Button> : null,
        can.reassign ? <Button key="assign" size="sm" variant="outline" className="max-sm:hidden" disabled={busy} onClick={() => setOpened("assign")}>Assign</Button> : null,
        can.resolve ? <Button key="resolve" size="sm" variant={can.take && !ticket.handler ? "outline" : "default"} disabled={busy} onClick={() => void resolve()}>Mark as resolved</Button> : null,
    ].filter(Boolean);
    // On a phone only the main one stands out; the chat needs the room.
    const menu = ([
        can.waitForRaiser && ticket.handler ? { label: `Wait for ${raiserName}`, run: () => act("wait"), phoneOnly: true } : null,
        can.reassign ? { label: "Assign", run: () => setOpened("assign"), phoneOnly: true } : null,
        can.take && ticket.handler ? { label: "Take it over", run: take } : null,
        can.follow ? { label: "Follow this ticket", run: () => act("follow", {}, "You follow this ticket now") } : null,
        can.unfollow ? { label: "Stop following", run: () => act("unfollow", {}, "You don't follow this ticket any more") } : null,
        can.addFollower ? { label: "Add followers", run: () => setOpened("followers") } : null,
        can.changeApprover && !can.decide ? { label: "Ask someone else to approve", run: () => setOpened("approvers") } : null,
        { label: "Copy link", run: () => navigator.clipboard.writeText(`${window.location.origin}${ticketPath(ticket.id)}`).then(() => toast.success("Link copied"), () => toast.error("The link couldn't be copied.")) },
        can.cancel ? { label: "Cancel this ticket", run: cancel, destructive: true } : null,
    ] as Array<{ label: string; run: () => unknown; destructive?: boolean; phoneOnly?: boolean } | null>).filter((item) => item !== null);

    const notice = (tone: string, icon: React.ReactNode, words: React.ReactNode, actions?: React.ReactNode) => (
        <div role="status" className={cn("flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-4 py-2 text-sm", tone)}>
            <div className="flex min-w-0 flex-1 basis-64 items-start gap-2">{icon}<div className="min-w-0 [overflow-wrap:anywhere]">{words}</div></div>
            {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
        </div>
    );
    const resolution = ticket.resolution;
    const infoIcon = <Info className="mt-0.5 size-4 shrink-0" aria-hidden />;
    const doneIcon = <CheckCircle2 className="mt-0.5 size-4 shrink-0" aria-hidden />;
    const reopenButton = <Button size="sm" variant="outline" disabled={busy} onClick={() => void reopen()}><RotateCcw aria-hidden />Reopen</Button>;
    let banner: React.ReactNode = null;
    if (ticket.status === "RESOLVED" && resolution) {
        banner = notice("bg-status-success text-status-success-foreground", doneIcon, <>
            <p><span className="font-medium">{resolution.by?.name ?? "The team"} marked it resolved: </span>{resolution.note}</p>
            {resolution.closesAt ? <p className="text-xs">{can.confirm ? "Is it solved? " : ""}It closes by itself on {formatWorkspaceDateTime(resolution.closesAt)}.</p> : null}
        </>, can.confirm || can.reopen ? <>{can.confirm ? <Button size="sm" disabled={busy} onClick={() => void act("confirm", {}, "Thanks. The ticket is closed")}>Yes, it&apos;s solved</Button> : null}{can.reopen ? reopenButton : null}</> : null);
    } else if (ticket.status === "WAITING_APPROVAL" && ticket.approval) {
        banner = notice("bg-status-warning text-status-warning-foreground", infoIcon,
            can.decide ? <p><span className="font-medium">{ticket.raiser?.name ?? "Someone"} needs your approval.</span> The team gets this ticket when you approve.</p> : <p>Waiting for {ticket.approval.approvers.map((person) => person.name).join(" or ")} to approve. The team gets it after that.</p>,
            can.decide || can.changeApprover ? <>{can.decide ? <><Button size="sm" disabled={busy} onClick={() => void approve()}>Approve</Button><Button size="sm" variant="outline" disabled={busy} onClick={() => void refuse()}>Say no</Button></> : null}{can.changeApprover ? <Button size="sm" variant="outline" disabled={busy} onClick={() => setOpened("approvers")}>Ask someone else</Button> : null}</> : null);
    } else if (ticket.status === "REJECTED") {
        banner = notice("bg-status-danger text-status-danger-foreground", infoIcon, <p>{ticket.approval?.decidedBy?.name ?? "The approver"} said no. {can.sendAgain ? "You can change it and send it again." : "The reason is in the chat."}</p>, can.sendAgain ? <Button size="sm" disabled={busy} onClick={() => setOpened("sendAgain")}>Change and send again</Button> : null);
    } else if (ticket.status === "CLOSED") {
        banner = notice("bg-muted", doneIcon, <>
            {resolution?.note ? <p><span className="font-medium">Solved: </span>{resolution.note}</p> : <p>This ticket is closed.</p>}
            <p className="text-xs text-muted-foreground">{ticket.closedAt ? `Closed ${formatWorkspaceDateTime(ticket.closedAt)}${ticket.closedByItself ? ", by itself" : ""}. ` : ""}{can.reopen && ticket.reopenUntil ? `It can be reopened until ${formatWorkspaceDate(ticket.reopenUntil)}.` : can.followUp ? "It can't be reopened any more. Raise a follow-up if it came back." : ""}</p>
        </>, can.reopen || can.followUp ? <>{can.reopen ? reopenButton : null}{can.followUp ? <Button size="sm" variant="outline" onClick={() => setOpened("followUp")}>Raise a follow-up</Button> : null}</> : null);
    } else if (ticket.status === "CANCELLED") banner = notice("bg-muted", infoIcon, <p>This ticket was cancelled.</p>);
    else if (ticket.status === "WAITING_RAISER") banner = notice("bg-status-warning text-status-warning-foreground", infoIcon, <p>{raiser?.id === meId ? `${handlerName} is waiting for your answer.` : `Waiting for ${raiser?.name ?? "the person who raised it"} to answer.`}{ticket.solveMinutesLeft !== null ? " The deadline is paused." : ""}</p>);

    const heading = (
        <ConversationHeading
            as={inWindow ? "h2" : "h1"} code={ticket.code} title={ticket.subject}
            facts={<>
                <StatusBadge status={ticket.status} />
                {ticket.priority === "HIGH" || ticket.priority === "URGENT" ? <PriorityBadge priority={ticket.priority} /> : null}
                {ticket.visibility === "PRIVATE" ? <Badge tone="neutral"><Lock aria-hidden />Private</Badge> : null}
                <span className="text-muted-foreground">{ticket.category.name}</span>
                {ticket.handler ? <span className="inline-flex min-w-0 items-center gap-1.5" title={`Handled by ${ticket.handler.name}`}><PersonAvatar name={ticket.handler.name} size="sm" /><span className="truncate">{ticket.handler.name}</span></span> : null}
                <DueLabel dueAt={ticket.solveDueAt} late={ticket.late} />
            </>}
            actions={buttons.length ? buttons : null}
            corner={<>
                {inWindow ? <Button asChild size="sm" variant="ghost" className="max-sm:hidden"><Link href={ticketPath(ticket.id)}><ExternalLink aria-hidden />Open full page</Link></Button> : null}
                <DropdownMenu>
                    <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="More actions"><MoreHorizontal className="size-4" /></Button></DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                        {inWindow ? <DropdownMenuItem asChild className="sm:hidden"><Link href={ticketPath(ticket.id)}>Open full page</Link></DropdownMenuItem> : null}
                        {menu.map((item) => <DropdownMenuItem key={item.label} className={item.phoneOnly ? "sm:hidden" : undefined} variant={item.destructive ? "destructive" : "default"} disabled={busy} onSelect={() => void item.run()}>{item.label}</DropdownMenuItem>)}
                    </DropdownMenuContent>
                </DropdownMenu>
                {inWindow ? <IconButton label="Close" onClick={onClose}><X className="size-4" /></IconButton> : null}
            </>}
        />
    );
    return (
        <>
            {inWindow ? null : <TabTitle title={`${ticket.code} ${ticket.subject}`} />}
            <ConversationShell
                header={heading} pane={pane} onPane={setPane} chatLabel="Chat" switchLabel="Part of the ticket"
                notices={<>
                    {banner}
                    {failure && !failure.gone ? <ErrorState variant="inline" className="m-2" title="This may be out of date" description={failure.message} onRetry={() => void load()} /> : null}
                </>}
                chat={<TicketChat ticket={ticket} messages={messages} failure={chatFailure} meId={meId} onOlder={older} reload={load} />}
                details={<TicketDetails ticket={ticket} meId={meId} busy={busy} onPriority={(priority) => void act("priority", { priority })} onAddFollower={() => setOpened("followers")} onRemoveFollower={(person) => void act("removeFollower", { userId: person.id }, `${person.name} doesn't follow it any more`)} openTicket={inWindow ? onOpenTicket : undefined} />}
            />
            {opened === "assign" ? <AssignWindow ticket={ticket} act={(values) => act("reassign", values, "Ticket assigned")} onClose={() => setOpened(null)} /> : null}
            {opened === "followers" ? <PeopleWindow title="Add followers" subtitle="They can read the ticket and get its alerts." confirmLabel="Add" most={20} already={[ticket.raiser, ticket.raisedFor, ticket.handler, ...ticket.followers].filter((person) => !!person)} act={(values) => act("addFollowers", values, "Followers added")} onClose={() => setOpened(null)} /> : null}
            {opened === "approvers" ? <PeopleWindow title="Ask someone else to approve" subtitle="One of them has to say yes." confirmLabel="Ask them" most={5} already={[ticket.raiser, ticket.raisedFor].filter((person) => !!person)} act={(values) => act("changeApprovers", values, "They were asked to approve")} onClose={() => setOpened(null)} /> : null}
            {opened === "sendAgain" ? <SendAgainWindow ticket={ticket} onSent={(next) => { toast.success("Sent again"); finish(next); }} onClose={() => setOpened(null)} /> : null}
            {opened === "followUp" ? <RaiseTicketDialog open onOpenChange={(open) => { if (!open) setOpened(null); }} followUpOf={{ id: ticket.id, code: ticket.code, subject: ticket.subject }} link={ticket.link?.canOpen ? { type: ticket.link.type, id: ticket.link.id, label: ticket.link.label ?? "" } : null} onRaised={() => { changed.current?.(); void load(); }} /> : null}
        </>
    );
}
