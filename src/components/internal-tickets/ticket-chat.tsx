"use client";

import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Clock, MoreHorizontal } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ConversationDay, ConversationEvent, ConversationMessage } from "@/components/conversation/message";
import { MessageBody } from "@/components/internal-tickets/message-body";
import { ticketApi } from "@/components/internal-tickets/ticket-api";
import { TicketComposer, type PendingMessage } from "@/components/internal-tickets/ticket-composer";
import { TicketEditor } from "@/components/internal-tickets/ticket-editor";
import { TicketFileChips } from "@/components/internal-tickets/ticket-files";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Skeleton } from "@/components/ui/skeleton";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { formatWorkspaceDate, formatWorkspaceDateParts, formatWorkspaceDateTime, formatWorkspaceTime, isWorkspaceToday } from "@/lib/date-format";
import { editorJsonToMessageDoc, type MessageDoc } from "@/lib/internal-tickets/message-doc";
import { eventSentence, nameForButton, type TicketDetail, type TicketMessage, type TicketMessages, type TicketPerson } from "@/lib/internal-tickets/types";
import { cn } from "@/lib/utils";

const TOGETHER_MS = 5 * 60_000;

/** The chat of a ticket: messages, team notes in their own colour, what happened, and the box to write in. */
export function TicketChat({ ticket, messages, failure, meId, onOlder, reload }: {
    ticket: TicketDetail;
    messages: TicketMessages | null;
    failure: string | null;
    meId: string;
    onOlder: () => Promise<void>;
    reload: () => Promise<void>;
}) {
    const [pending, setPending] = useState<PendingMessage[]>([]);
    const [older, setOlder] = useState(false);
    const [earlierOf, setEarlierOf] = useState<TicketMessage | null>(null);
    const scroller = useRef<HTMLDivElement>(null);
    // Follow new messages only while the reader is at the end; after "older", stay on the same message.
    const atEnd = useRef(true);
    const lastTop = useRef(0);
    const keepFromBottom = useRef<number | null>(null);
    useLayoutEffect(() => {
        const box = scroller.current;
        if (!box) return;
        if (keepFromBottom.current !== null) { box.scrollTop = box.scrollHeight - keepFromBottom.current; keepFromBottom.current = null; }
        else if (atEnd.current) box.scrollTop = box.scrollHeight;
    }, [messages, pending]);
    // The box below grows and shrinks with what is written in it.
    useEffect(() => {
        const box = scroller.current;
        if (!box || typeof ResizeObserver === "undefined") return;
        const observer = new ResizeObserver(() => { if (atEnd.current) box.scrollTop = box.scrollHeight; });
        observer.observe(box);
        return () => observer.disconnect();
    }, []);

    const showOlder = async () => {
        const box = scroller.current;
        setOlder(true);
        if (box) keepFromBottom.current = box.scrollHeight - box.scrollTop;
        await onOlder().catch(() => { keepFromBottom.current = null; toast.error("Older messages couldn't be loaded."); });
        setOlder(false);
    };
    const items = messages?.items ?? [];
    return (
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div
                ref={scroller} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-3 py-3 @3xl:px-4" tabIndex={0} aria-label="Chat"
                onScroll={(event) => {
                    const box = event.currentTarget;
                    if (box.scrollHeight - box.scrollTop - box.clientHeight < 60) atEnd.current = true;
                    else if (box.scrollTop < lastTop.current) atEnd.current = false;
                    lastTop.current = box.scrollTop;
                }}
            >
                {failure && !messages ? <ErrorState variant="inline" title="The chat couldn't be loaded" description={failure} onRetry={() => void reload()} /> : !messages ? (
                    <div className="space-y-3" aria-hidden><Skeleton className="h-10 w-2/3" /><Skeleton className="ml-auto h-10 w-1/2" /><Skeleton className="h-16 w-3/4" /></div>
                ) : (
                    <>
                        {messages.hasOlder ? <div className="pb-2 text-center"><Button size="sm" variant="ghost" isLoading={older} onClick={() => void showOlder()}>Show older messages</Button></div> : null}
                        <ol role="log" aria-label="Messages">
                            {items.map((message, index) => {
                                const previous = items[index - 1];
                                const newDay = !previous || formatWorkspaceDate(previous.createdAt) !== formatWorkspaceDate(message.createdAt);
                                const together = !newDay && previous?.kind === message.kind && !!message.author && previous.author?.id === message.author.id && !message.edited && Date.parse(message.createdAt) - Date.parse(previous.createdAt) < TOGETHER_MS;
                                return (
                                    <Fragment key={message.id}>
                                        {newDay ? <ConversationDay>{isWorkspaceToday(message.createdAt) ? "Today" : formatWorkspaceDateParts(message.createdAt, { weekday: "short", day: "numeric", month: "short", year: "numeric" })}</ConversationDay> : null}
                                        {message.kind === "EVENT" ? <EventLine message={message} /> : <Bubble ticketId={ticket.id} people={[ticket.raiser, ticket.handler, ...ticket.followers].filter((person): person is TicketPerson => !!person)} message={message} meId={meId} together={together} onEarlier={() => setEarlierOf(message)} reload={reload} />}
                                    </Fragment>
                                );
                            })}
                            {pending.map((message) => (
                                <ConversationMessage key={message.key} name="You" mine tone={message.kind === "NOTE" ? "note" : "mine"} noteLabel={message.kind === "NOTE" ? "Team note" : undefined} time={<span className="inline-flex items-center gap-1"><Clock className="size-3" aria-hidden />Sending</span>}>
                                    {message.doc ? <MessageBody doc={message.doc} /> : null}
                                    {message.files.length ? <p className="text-xs">{message.files.map((file) => file.filename).join(", ")}</p> : null}
                                </ConversationMessage>
                            ))}
                        </ol>
                    </>
                )}
            </div>
            <WritingLine ticketId={ticket.id} signal={ticket.refs.writing} />
            {ticket.can.reply || ticket.can.note ? (
                <TicketComposer
                    ticket={ticket} meId={meId}
                    onPending={(message) => { atEnd.current = true; setPending((current) => [...current, message]); }}
                    onSent={(key) => void reload().finally(() => setPending((current) => current.filter((message) => message.key !== key)))}
                />
            ) : ticket.can.follow ? <p className="border-t px-4 py-2 text-sm text-muted-foreground">Follow this ticket to write in it.</p> : null}
            {earlierOf ? <EarlierDialog ticketId={ticket.id} message={earlierOf} onClose={() => setEarlierOf(null)} /> : null}
        </div>
    );
}

function EventLine({ message }: { message: TicketMessage }) {
    if (!message.event) return null;
    return (
        <ConversationEvent teamOnly={message.event.teamOnly}>
            {eventSentence(message.event, message.author?.name ?? "The CRM")} · <time dateTime={message.createdAt} title={formatWorkspaceDateTime(message.createdAt)}>{formatWorkspaceTime(message.createdAt)}</time>
        </ConversationEvent>
    );
}

function Bubble({ ticketId, people, message, meId, together, onEarlier, reload }: { ticketId: string; people: TicketPerson[]; message: TicketMessage; meId: string; together: boolean; onEarlier: () => void; reload: () => Promise<void> }) {
    const confirm = useConfirm();
    const [editing, setEditing] = useState(false);
    const [saving, setSaving] = useState(false);
    const draft = useRef<MessageDoc | null>(null);
    const note = message.kind === "NOTE";
    const edit = async () => {
        if (!draft.current) { setEditing(false); return; }
        setSaving(true);
        try { await ticketApi.edit(ticketId, message.id, draft.current); await reload(); setEditing(false); }
        catch (error) { toast.error((error as Error)?.message || "The message couldn't be changed."); }
        finally { setSaving(false); }
    };
    const remove = async () => {
        if (!(await confirm({ title: note ? "Delete this team note?" : "Delete this message?", description: "\"Message deleted\" stays in its place.", confirmLabel: "Delete", destructive: true }))) return;
        try { await ticketApi.remove(ticketId, message.id); await reload(); }
        catch (error) { toast.error((error as Error)?.message || "The message couldn't be deleted."); }
    };
    const menu = !editing && (message.canEdit || message.canDelete || message.canSeeEarlier);
    return (
        <ConversationMessage
            name={message.author?.name ?? "The CRM"} mine={message.mine} together={together} wide={editing}
            tone={message.deleted ? "gone" : note ? "note" : message.mine ? "mine" : "theirs"} noteLabel={note ? "Team note" : undefined}
            hint={formatWorkspaceDateTime(message.createdAt)} time={<time dateTime={message.createdAt}>{formatWorkspaceTime(message.createdAt)}</time>} extra={message.edited ? <span>· Edited</span> : null}
            menu={menu ? (
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button size="icon-xs" variant="ghost" aria-label="More for this message" className="mt-1 text-muted-foreground focus-visible:opacity-100 data-[state=open]:opacity-100 pointer-fine:opacity-0 pointer-fine:group-hover:opacity-100"><MoreHorizontal className="size-4" /></Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align={message.mine ? "end" : "start"}>
                        {message.canEdit ? <DropdownMenuItem onSelect={() => { draft.current = message.body; setEditing(true); }}>Edit</DropdownMenuItem> : null}
                        {message.canDelete ? <DropdownMenuItem onSelect={() => void remove()}>Delete</DropdownMenuItem> : null}
                        {message.canSeeEarlier ? <DropdownMenuItem onSelect={onEarlier}>See how it was before</DropdownMenuItem> : null}
                    </DropdownMenuContent>
                </DropdownMenu>
            ) : null}
        >
            {message.deleted ? <p className="italic text-muted-foreground">Message deleted</p> : editing ? (
                <TicketEditor compact autoFocus ariaLabel="Change your message" initial={message.body} people={people.filter((person) => person.id !== meId)} onChange={(json, empty) => { draft.current = empty ? null : editorJsonToMessageDoc(json); }} onSubmit={() => void edit()}
                    actions={<><Button type="button" size="xs" variant="ghost" onClick={() => setEditing(false)}>Cancel</Button><Button type="button" size="xs" isLoading={saving} onClick={() => void edit()}>Save</Button></>} />
            ) : message.body ? <MessageBody doc={message.body} meId={meId} /> : null}
            {!message.deleted ? <TicketFileChips files={message.files} /> : null}
        </ConversationMessage>
    );
}

function EarlierDialog({ ticketId, message, onClose }: { ticketId: string; message: TicketMessage; onClose: () => void }) {
    const [versions, setVersions] = useState<Array<{ body: MessageDoc; at: string }> | null>(null);
    const [failed, setFailed] = useState(false);
    const load = useCallback(() => { setFailed(false); ticketApi.earlier(ticketId, message.id).then(setVersions, () => setFailed(true)); }, [ticketId, message.id]);
    useEffect(load, [load]);
    return (
        <StandardDialog open onClose={onClose} title="How it was before" subtitle={`Written by ${message.author?.name ?? "someone"}. Only admins see this.`}>
            {failed ? <ErrorState variant="inline" description="The earlier versions couldn't be loaded." onRetry={load} /> : !versions ? <Skeleton className="h-16 w-full" /> : (
                <ol className="space-y-2">{versions.map((version, index) => <li key={index} className="rounded-lg border px-3 py-2"><p className="text-xs text-muted-foreground">{formatWorkspaceDateTime(version.at)}</p><MessageBody doc={version.body} /></li>)}</ol>
            )}
        </StandardDialog>
    );
}

function WritingLine({ ticketId, signal }: { ticketId: string; signal: string }) {
    const [people, setPeople] = useState<TicketPerson[]>([]);
    const look = useCallback(() => { ticketApi.writing(ticketId).then((answer) => setPeople(answer.people), () => setPeople([])); }, [ticketId]);
    useChatSignal(signal, look);
    // A mark lasts a few seconds; somebody who closed the page sends no "stopped".
    useEffect(() => { if (!people.length) return; const timer = setTimeout(look, 8000); return () => clearTimeout(timer); }, [people, look]);
    return <p role="status" className={cn("truncate px-4 text-xs text-muted-foreground", people.length && "pb-1")}>{people.length ? `${people.map((person) => nameForButton(person.name)).join(" and ")} ${people.length > 1 ? "are" : "is"} writing…` : ""}</p>;
}
