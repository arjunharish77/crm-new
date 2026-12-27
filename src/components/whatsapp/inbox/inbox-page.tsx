"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { MessageCircle, Plus, UserPlus, UserRoundCog } from "lucide-react";
import { toast } from "sonner";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { lazyWindow } from "@/components/common/lazy-window";
import { ListToolbar } from "@/components/common/list-toolbar";
import { PageTabs } from "@/components/common/page-tabs";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { useWhatsAppChat } from "@/components/whatsapp/chat-provider";
import { ChatThread } from "@/components/whatsapp/chat-thread";
import { InboxList } from "@/components/whatsapp/inbox/inbox-list";
import { useInboxCounts, useInboxList } from "@/components/whatsapp/inbox/use-inbox";
import { useChatSignal } from "@/components/whatsapp/use-chat-signal";
import { useUrlState } from "@/hooks/use-url-state";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import type { ChatSummary } from "@/lib/whatsapp/chat-types";
import { INBOX_VIEW_NAMES, type AssignResult, type ChatAssignment, type InboxOptions, type InboxView } from "@/lib/whatsapp/inbox";

// The WhatsApp inbox (owner decision W10, 25 Dec 2026): the chats on the left, the open chat on the right;
// on a phone the list, then the chat. The chat itself is the corner window's own thread and composer.
// A chat is its lead's owner's: "Assign" changes the lead's owner, through the lead's own owner change.

const loadWindows = () => import("@/components/whatsapp/inbox/inbox-windows");
const AssignChatDialog = lazyWindow(() => loadWindows().then((loaded) => loaded.AssignChatDialog));
const AddLeadDialog = lazyWindow(() => loadWindows().then((loaded) => loaded.AddLeadDialog));
const NewChatDialog = lazyWindow(() => loadWindows().then((loaded) => loaded.NewChatDialog));

const TITLE = "WhatsApp inbox";
const DESCRIPTION = "Chats with leads: yours, your team's, and who is waiting for a reply.";
const EVERY = "all";

export function WhatsAppInbox() {
    const [options, setOptions] = useState<InboxOptions | null>(null);
    const [failure, setFailure] = useState<{ message: string; refused: boolean } | null>(null);
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        let stale = false;
        apiFetch<InboxOptions>("/communications/whatsapp/inbox/options").then(
            (next) => { if (!stale) { setOptions(next); setFailure(null); } },
            (error) => { if (!stale) setFailure({ message: error?.message || "The inbox couldn't be loaded.", refused: error?.status === 403 }); });
        return () => { stale = true; };
    }, [attempt]);
    const reload = useCallback(() => setAttempt((current) => current + 1), []);

    if (options) return <Inbox options={options} onOptionsChanged={reload} />;
    return (
        <div className="min-w-0">
            <PageHeader title={TITLE} description={DESCRIPTION} />
            {failure?.refused ? <ErrorState kind="permission" title="The WhatsApp inbox isn't available to you" description={failure.message} />
                : failure ? <ErrorState title="The inbox couldn't be loaded" description={failure.message} onRetry={() => { setFailure(null); reload(); }} />
                : (
                    <div aria-hidden className="space-y-3">
                        <Skeleton className="h-9 w-full max-w-xl" />
                        <Skeleton className="h-8 w-64" />
                        <div className="overflow-hidden rounded-xl border bg-card">{[0, 1, 2, 3, 4, 5].map((row) => <div key={row} className="space-y-2 border-b px-4 py-3"><Skeleton className="h-4 w-40" /><Skeleton className="h-4 w-full max-w-md" /><Skeleton className="h-3 w-48" /></div>)}</div>
                    </div>
                )}
        </div>
    );
}

function Inbox({ options, onOptionsChanged }: { options: InboxOptions; onOptionsChanged: () => void }) {
    const { refresh: refreshButton } = useWhatsAppChat();
    const [view, setView] = useUrlState<InboxView>("view", options.defaultView, { allowed: options.views });
    // Opening a chat is a step in the history, so Back on a phone returns to the list.
    const [chatId, setChatId] = useUrlState<string>("chat", "", { push: true });
    const [search, setSearch] = useUrlState<string>("q", "");
    const [owner, setOwner] = useUrlState<string>("owner", "");
    const [team, setTeam] = useUrlState<string>("team", "");
    const [number, setNumber] = useUrlState<string>("number", "");
    const [starting, setStarting] = useState(false);
    const [now, setNow] = useState(() => Date.now());

    const list = useInboxList({ view, search: search.trim(), owner, team, number });
    const { counts, refresh: refreshCounts } = useInboxCounts({ owner, team, number });
    const { refresh: refreshList } = list;
    const refresh = useCallback(() => { setNow(Date.now()); refreshList(); refreshCounts(); }, [refreshList, refreshCounts]);
    // A new message, a status, a link or an owner change anywhere in the workspace's chats. The signal's
    // name comes with the first list and is kept while another list loads.
    const [signal, setSignal] = useState<string | null>(null);
    const listSignal = list.page?.refs.inbox ?? null;
    useEffect(() => { if (listSignal) setSignal(listSignal); }, [listSignal]);
    useChatSignal(signal, refresh);
    // "Waiting 12 min" keeps counting between signals.
    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 30_000);
        return () => clearInterval(timer);
    }, []);
    const onRead = useCallback(() => { refreshButton(); refresh(); }, [refreshButton, refresh]);

    const tabs = useMemo(() => options.views.map((value) => ({ value, label: INBOX_VIEW_NAMES[value], ...(typeof counts?.[value] === "number" ? { count: counts[value] as number } : {}) })), [options.views, counts]);
    const owners = team ? options.owners.filter((person) => person.teamId === team) : options.owners;
    const filters = (
        <>
            {options.owners.length > 1 ? <FilterSelect label="Owner" every="Every owner" value={owner} onChange={setOwner} choices={owners.map((person) => ({ id: person.id, name: person.name }))} /> : null}
            {options.teams.length > 1 ? <FilterSelect label="Team" every="Every team" value={team} onChange={(next) => { setTeam(next); if (next && owner && options.owners.find((person) => person.id === owner)?.teamId !== next) setOwner(""); }} choices={options.teams} /> : null}
            {options.numbers.length > 1 ? <FilterSelect label="Our number" every="Every number" value={number} onChange={setNumber} choices={options.numbers.map((item) => ({ id: item.id, name: [item.phone, item.name].filter(Boolean).join(" · ") }))} /> : null}
        </>
    );

    return (
        // As tall as the screen below the app's header, so the list and the chat scroll by themselves. On a
        // phone the list scrolls with the page, and an open chat takes the screen.
        <div className={cn("flex min-w-0 flex-col md:h-[calc(100dvh-var(--app-header-offset,3rem)-4.75rem)] md:min-h-[30rem]", chatId && "max-md:h-[calc(100dvh-var(--app-header-offset,3rem)-9.75rem)] max-md:min-h-[24rem]")}>
            <div className={cn("min-w-0", chatId && "max-md:hidden")}>
                <PageHeader title={TITLE} description={DESCRIPTION} primaryAction={options.canSend && options.canUseLeads ? <Button onClick={() => setStarting(true)}><Plus aria-hidden />New chat</Button> : undefined} />
                <PageTabs tabs={tabs} value={view} onChange={setView} label="Which chats" idPrefix="whatsapp-inbox" />
                <ListToolbar className="py-2" search={{ value: search, onChange: setSearch, placeholder: "Search by name or number", label: "Search chats", wide: true }} actions={filters} />
            </div>
            <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,1fr)] overflow-hidden rounded-xl border bg-card md:grid-cols-[minmax(18rem,24rem)_minmax(0,1fr)]">
                <section aria-label="Chats" role="tabpanel" aria-labelledby={`whatsapp-inbox-${view}`} className={cn("min-h-0 min-w-0 md:overflow-y-auto md:border-r", chatId && "max-md:hidden")}>
                    <InboxList
                        page={list.page} failed={list.failed} view={view} narrowed={!!(search.trim() || owner || team || number)} selectedId={chatId || null} now={now}
                        showNumber={options.numbers.length > 1} ownersHidden={options.ownersHidden} loadingMore={list.loadingMore} onOpen={setChatId} onMore={() => void list.more()} onRetry={list.retry}
                    />
                </section>
                <section aria-label="Chat" className={cn("flex min-h-0 min-w-0 flex-col", !chatId && "max-md:hidden")}>
                    {chatId
                        ? <OpenChat key={chatId} chatId={chatId} options={options} onChat={setChatId} onRead={onRead} onChanged={refresh} onOptionsChanged={onOptionsChanged} />
                        : <div className="flex flex-1 items-center justify-center"><EmptyState variant="inline" icon={<MessageCircle />} title="Choose a chat" description="Its messages open here." /></div>}
                </section>
            </div>
            {starting ? <NewChatDialog onClose={() => setStarting(false)} onOpened={(id) => { setStarting(false); setChatId(id); }} /> : null}
        </div>
    );
}

// One of the three filters. "Every …" is the empty value: Radix has no empty choice of its own.
function FilterSelect({ label, every, value, onChange, choices }: { label: string; every: string; value: string; onChange: (value: string) => void; choices: Array<{ id: string; name: string }> }) {
    // A value from the address that isn't offered (someone else's link) reads as "every".
    const known = choices.some((choice) => choice.id === value);
    return (
        <Select value={known ? value : EVERY} onValueChange={(next) => onChange(next === EVERY ? "" : next)}>
            <SelectTrigger size="sm" aria-label={label} className="max-w-48"><SelectValue /></SelectTrigger>
            <SelectContent>
                <SelectItem value={EVERY}>{every}</SelectItem>
                {choices.map((choice) => <SelectItem key={choice.id} value={choice.id}>{choice.name}</SelectItem>)}
            </SelectContent>
        </Select>
    );
}

// The open chat: the shared thread, with the page's own buttons in its heading.
function OpenChat({ chatId, options, onChat, onRead, onChanged, onOptionsChanged }: {
    chatId: string; options: InboxOptions; onChat: (id: string) => void; onRead: () => void; onChanged: () => void; onOptionsChanged: () => void;
}) {
    const [assignment, setAssignment] = useState<ChatAssignment | null>(null);
    const [opened, setOpened] = useState<{ kind: "assign" | "lead"; chat: ChatSummary; reload: () => void } | null>(null);
    const loadAssignment = useCallback(() => {
        // Whose chat it is can't be read for a chat that has just left this person's chats: the thread says so.
        apiFetch<ChatAssignment>(`/communications/whatsapp/chats/${chatId}/assign`).then(setAssignment, () => undefined);
    }, [chatId]);
    useEffect(() => { loadAssignment(); }, [loadAssignment]);
    useChatSignal(assignment?.ref ?? null, loadAssignment);

    const assigned = (result: AssignResult, to: string) => {
        const done = opened;
        setOpened(null);
        if (result.pendingApproval) toast.success("Sent for approval", { description: "Nothing changes until someone approves it." });
        else if (result.visible) toast.success(`Chat assigned to ${to}`);
        else toast.success(`Chat assigned to ${to}`, { description: "It is no longer one of the chats you can open." });
        onChanged();
        if (!result.visible) { onChat(""); return; }
        loadAssignment();
        done?.reload();
    };
    const added = () => {
        const done = opened;
        setOpened(null);
        // The form has already said "Lead created".
        onChanged();
        // A new owner may add a name to the filters.
        onOptionsChanged();
        loadAssignment();
        done?.reload();
    };

    const pending = assignment?.pending ?? null;
    return (
        <>
            <ChatThread
                chatId={chatId} beside onBack={() => onChat("")} onChat={onChat} numbers={options.sendFrom} canSend={options.canSend} canUseLeads={options.canUseLeads} onRead={onRead}
                actions={(chat, reload) => (
                    chat.leadId && !chat.leadClosed && options.canAssign && !pending ? <Button size="sm" variant="outline" className="shrink-0" onClick={() => setOpened({ kind: "assign", chat, reload })}><UserRoundCog aria-hidden />Assign</Button>
                        : !chat.leadId && options.canAddLead ? <Button size="sm" variant="outline" className="shrink-0" onClick={() => setOpened({ kind: "lead", chat, reload })}><UserPlus aria-hidden />Add as a lead</Button>
                        : null
                )}
                notice={(chat) => (chat.leadId && pending ? (
                    <p role="status" className="border-b bg-muted/50 px-4 py-1.5 text-xs">
                        <span className="font-medium">Waiting for approval: </span>
                        {pending.toName ? `assign to ${pending.toName}` : "a new owner"}{pending.byName ? `, asked by ${pending.byName}` : ""} on {formatWorkspaceDate(pending.at)}. Nothing has changed yet.
                    </p>
                ) : null)}
            />
            {opened?.kind === "assign" ? <AssignChatDialog chat={opened.chat} ownerId={assignment?.owner?.id ?? null} onClose={() => setOpened(null)} onDone={assigned} /> : null}
            {opened?.kind === "lead" ? <AddLeadDialog chat={opened.chat} onClose={() => setOpened(null)} onDone={added} /> : null}
        </>
    );
}
