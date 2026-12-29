"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Lock, SendHorizontal } from "lucide-react";
import { toast } from "sonner";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ticketApi, type TicketFailure } from "@/components/internal-tickets/ticket-api";
import { TicketEditor } from "@/components/internal-tickets/ticket-editor";
import { TicketFileButton, TicketFileChips, useTicketFiles, type AttachedFile } from "@/components/internal-tickets/ticket-files";
import { Button } from "@/components/ui/button";
import { Segmented } from "@/components/ui/segmented";
import { editorJsonToMessageDoc, type MessageDoc } from "@/lib/internal-tickets/message-doc";
import { nameForButton, type TicketDetail, type TicketPerson } from "@/lib/internal-tickets/types";
import { cn } from "@/lib/utils";

type Kind = "MESSAGE" | "NOTE";
type Draft = { doc: MessageDoc | null; files: AttachedFile[] };

// What someone was writing stays with its ticket while they look at another one. In memory only.
const drafts = new Map<string, Draft>();
const draftKey = (ticketId: string, kind: Kind) => `${ticketId}:${kind}`;
const keepDraft = (key: string, draft: Draft) => { if (draft.doc || draft.files.length) drafts.set(key, draft); else drafts.delete(key); };
/** Reloading or closing the tab would lose them, so the browser asks first. */
const warn = (event: BeforeUnloadEvent) => { if (drafts.size) { event.preventDefault(); event.returnValue = ""; } };

export type PendingMessage = { key: string; kind: Kind; doc: MessageDoc | null; files: AttachedFile[] };
type Asked = { people: TicketPerson[]; canAdd: boolean; words: string; answer: (choice: "ADD" | "SKIP" | null) => void };

export function TicketComposer({ ticket, meId, onPending, onSent }: {
    ticket: TicketDetail;
    meId: string;
    /** Shown in the chat until the server's copy arrives. */
    onPending: (message: PendingMessage) => void;
    onSent: (key: string) => void;
}) {
    const { can } = ticket;
    const [chosen, setChosen] = useState<Kind>("MESSAGE");
    const kind: Kind = !can.reply ? "NOTE" : !can.note ? "MESSAGE" : chosen;
    const [asked, setAsked] = useState<Asked | null>(null);
    // A new number draws the box again, empty or with what couldn't be sent.
    const [turn, setTurn] = useState(0);
    useEffect(() => { window.addEventListener("beforeunload", warn); return () => window.removeEventListener("beforeunload", warn); }, []);

    // One at a time, so messages arrive in the order they were written.
    const queue = useRef<Promise<unknown>>(Promise.resolve());
    const send = (draft: Draft) => {
        const message: PendingMessage = { key: crypto.randomUUID(), kind, ...draft };
        drafts.delete(draftKey(ticket.id, kind));
        setTurn((current) => current + 1);
        onPending(message);
        queue.current = queue.current.then(async () => {
            const post = (mentions?: "ADD" | "SKIP") => ticketApi.send(ticket.id, { kind, body: message.doc, fileIds: message.files.map((file) => file.id), requestKey: message.key, ...(mentions ? { mentions } : {}) });
            const putBack = () => {
                const key = draftKey(ticket.id, kind), now = drafts.get(key);
                const content = [...(message.doc?.content ?? []), ...(now?.doc?.content ?? [])];
                keepDraft(key, { doc: content.length ? { type: "doc", content } : null, files: [...message.files, ...(now?.files ?? [])] });
                setTurn((current) => current + 1);
            };
            try {
                await post().catch(async (error: TicketFailure) => {
                    if (error.body?.reason !== "MENTION_CANT_SEE") throw error;
                    const choice = await new Promise<"ADD" | "SKIP" | null>((answer) => setAsked({ people: error.body?.people ?? [], canAdd: error.body?.canAdd === true, words: error.message, answer }));
                    setAsked(null);
                    if (!choice) { putBack(); return; }
                    await post(choice);
                });
            } catch (error) {
                putBack();
                toast.error((error as Error)?.message || "The message couldn't be sent. Try again.");
            }
            onSent(message.key);
        });
    };

    // Everyone in the ticket comes first after "@".
    const people = [ticket.raiser, ticket.raisedFor, ticket.handler, ...ticket.followers, ...(ticket.approval?.approvers ?? [])]
        .filter((person): person is TicketPerson => !!person && person.id !== meId).filter((person, index, all) => all.findIndex((entry) => entry.id === person.id) === index);
    const raiser = ticket.raisedFor ?? ticket.raiser;
    const other = ticket.handling && raiser?.id !== meId ? raiser : ticket.handler?.id !== meId ? ticket.handler : null;
    const names = asked?.people.map((person) => person.name).join(", ") ?? "";
    return (
        <div className={cn("space-y-1.5 border-t p-2", kind === "NOTE" && "bg-status-warning/40")}>
            {can.reply && can.note ? (
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
                    <Segmented<Kind> label="What to write" className="h-7 max-md:h-9" value={kind} onChange={setChosen} options={[{ value: "MESSAGE", label: "Reply" }, { value: "NOTE", label: "Team note", icon: <Lock aria-hidden /> }]} />
                    {kind === "NOTE" ? <p className="text-xs text-status-warning-foreground">Only the team sees this. {raiser?.name ?? "The person who raised it"} doesn&apos;t.</p> : null}
                </div>
            ) : null}
            <Box
                key={`${kind}:${turn}`} storeKey={draftKey(ticket.id, kind)} kind={kind} people={people} autoFocus={turn > 0} onSend={send}
                sendLabel={kind === "NOTE" ? "Save team note" : other ? `Send to ${nameForButton(other.name)}` : "Send"}
            />
            <StandardDialog
                open={!!asked} onClose={() => asked?.answer(null)} maxWidth="xs" title={asked?.words ?? ""}
                actions={<>
                    <Button variant="ghost" onClick={() => asked?.answer(null)}>Go back</Button>
                    <Button variant={asked?.canAdd ? "outline" : "default"} onClick={() => asked?.answer("SKIP")}>Send without telling them</Button>
                    {asked?.canAdd ? <Button onClick={() => asked.answer("ADD")}>Add as follower and send</Button> : null}
                </>}
            >
                <p className="text-sm text-muted-foreground">{asked?.canAdd ? `As a follower, ${names} can read the whole ticket and gets alerts about it.` : `${names} won't get an alert, and still can't read it.`}</p>
            </StandardDialog>
        </div>
    );
}

const SAY_AGAIN_MS = 5000;

function Box({ storeKey, kind, people, autoFocus, sendLabel, onSend }: { storeKey: string; kind: Kind; people: TicketPerson[]; autoFocus: boolean; sendLabel: string; onSend: (draft: Draft) => void }) {
    const [ticketId] = storeKey.split(":");
    const [kept] = useState(() => drafts.get(storeKey) ?? null);
    const doc = useRef<MessageDoc | null>(kept?.doc ?? null);
    const [empty, setEmpty] = useState(!kept?.doc);
    const { files, add, remove, uploading } = useTicketFiles(kept?.files);
    const save = useCallback(() => keepDraft(storeKey, { doc: doc.current, files: files.filter((file) => !file.uploading) }), [storeKey, files]);
    const sent = useRef(false);
    useEffect(() => { if (!sent.current) save(); }, [save]);

    // "Priya is writing…" for the others: said again while typing goes on, taken back when the box is empty or left.
    const saidAt = useRef(0);
    const say = useCallback((writing: boolean) => {
        if (writing ? Date.now() - saidAt.current < SAY_AGAIN_MS : !saidAt.current) return;
        saidAt.current = writing ? Date.now() : 0;
        void ticketApi.markWriting(ticketId, writing, kind === "NOTE").catch(() => undefined);
    }, [ticketId, kind]);
    useEffect(() => () => { if (!sent.current) say(false); }, [say]);

    const ready = !uploading && (!empty || files.length > 0);
    const submit = () => {
        if (!ready || sent.current) return;
        sent.current = true;
        onSend({ doc: empty ? null : doc.current, files });
    };
    return (
        <div className="space-y-1.5" onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }} onDrop={(event) => { if (event.dataTransfer.files.length) { event.preventDefault(); void add(event.dataTransfer.files); } }}>
            <TicketFileChips files={files} onRemove={remove} />
            <TicketEditor
                compact ariaLabel={kind === "NOTE" ? "Team note" : "Message"} placeholder={kind === "NOTE" ? "Write a note for the team" : "Write a message, @ to mention someone"} autoFocus={autoFocus && !window.matchMedia("(pointer: coarse)").matches}
                initial={kept?.doc ?? null} people={people} onSubmit={submit} onFiles={(chosen) => void add(chosen)}
                onChange={(json, isEmpty) => { doc.current = isEmpty ? null : editorJsonToMessageDoc(json); setEmpty(isEmpty); save(); say(!isEmpty); }}
                actions={<>
                    <TicketFileButton onFiles={(chosen) => void add(chosen)} />
                    <Button type="button" size="sm" className="max-w-60" disabled={!ready} onClick={submit}><SendHorizontal aria-hidden /><span className="truncate max-sm:hidden">{sendLabel}</span><span className="sm:hidden">{kind === "NOTE" ? sendLabel : "Send"}</span></Button>
                </>}
            />
        </div>
    );
}
