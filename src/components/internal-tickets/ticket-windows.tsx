"use client";

import { useEffect, useMemo, useState } from "react";
import { Check, X } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ticketApi, type TicketFailure } from "@/components/internal-tickets/ticket-api";
import { TicketEditor } from "@/components/internal-tickets/ticket-editor";
import { QuestionFields, type AnswerValues } from "@/components/internal-tickets/ticket-questions";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Command, CommandEmpty, CommandGroup, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import type { AssignChoices, TicketDetail, TicketPerson } from "@/lib/internal-tickets/types";
import { cn } from "@/lib/utils";

// The small windows of a ticket's actions. `act` resolves false when the server refused; the window stays open then.

type Act = (values: Record<string, unknown>) => Promise<boolean>;

const Tick = ({ on }: { on: boolean }) => <Check className={cn("size-4 shrink-0", on ? "opacity-100" : "opacity-0")} aria-hidden />;

export type AssignTarget = { kind: "USER" | "CATEGORY" | "TEAM" | "GROUP"; id: string | null; name: string };
/** One person, team or sales group, found by typing. */
export function AssignPicker({ choices, chosen, onChoose }: { choices: AssignChoices; chosen: AssignTarget | null; onChoose: (target: AssignTarget) => void }) {
    const is = (kind: string, id: string | null) => chosen?.kind === kind && chosen.id === id;
    const person = (entry: AssignChoices["people"][number]) => (
        <CommandItem key={entry.id} value={`${entry.name} ${entry.id}`} onSelect={() => onChoose({ kind: "USER", id: entry.id, name: entry.name })}>
            <Tick on={is("USER", entry.id)} /><span className="min-w-0 flex-1 truncate">{entry.name}</span>{entry.away ? <Badge tone="warning">Away</Badge> : null}
        </CommandItem>
    );
    const inTeam = choices.people.filter((entry) => entry.inTeam), others = choices.people.filter((entry) => !entry.inTeam);
    return (
        <Command className="rounded-lg border" label="Who to assign to">
            <CommandInput placeholder="Find a person or a team" />
            <CommandList className="max-h-56">
                <CommandEmpty>Nobody with this name.</CommandEmpty>
                {inTeam.length ? <CommandGroup heading="This ticket's team">{inTeam.map(person)}</CommandGroup> : null}
                {choices.teams.length ? (
                    <CommandGroup heading={inTeam.length ? "Another team" : "Teams"}>
                        {choices.teams.map((team) => <CommandItem key={`${team.kind}-${team.id}`} value={`${team.name} ${team.kind} ${team.id}`} onSelect={() => onChoose({ kind: team.kind, id: team.id, name: team.name })}><Tick on={is(team.kind, team.id)} /><span className="truncate">{team.name}</span></CommandItem>)}
                    </CommandGroup>
                ) : null}
                {others.length ? <CommandGroup heading={inTeam.length ? "Other people" : "People"}>{others.map(person)}</CommandGroup> : null}
            </CommandList>
        </Command>
    );
}

export function AssignWindow({ ticket, act, onClose }: { ticket: TicketDetail; act: Act; onClose: () => void }) {
    const [choices, setChoices] = useState<AssignChoices | null>(null);
    const [failed, setFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [chosen, setChosen] = useState<AssignTarget | null>(null);
    const [reason, setReason] = useState("");
    const [saving, setSaving] = useState(false);
    useEffect(() => {
        let stale = false;
        setFailed(false);
        ticketApi.assign(ticket.id).then((answer) => { if (!stale) setChoices(answer); }, () => { if (!stale) setFailed(true); });
        return () => { stale = true; };
    }, [ticket.id, attempt]);
    const save = async () => {
        if (!chosen || !reason.trim()) return;
        setSaving(true);
        if (await act({ kind: chosen.kind, id: chosen.id, reason: reason.trim(), expectedHandlerId: ticket.handler?.id ?? null })) onClose();
        else setSaving(false);
    };
    return (
        <StandardDialog
            open onClose={onClose} title="Assign this ticket" subtitle={ticket.solveDueAt ? "The whole chat goes with it, and the deadline stays the same." : "The whole chat goes with it."}
            actions={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button isLoading={saving} disabled={!chosen || !reason.trim()} onClick={() => void save()}><span className="max-w-56 truncate">{chosen ? `Assign to ${chosen.name}` : "Assign"}</span></Button></>}
        >
            <Guard dirty={!!reason.trim()} pending={saving} />
            <div className="space-y-3">
                {failed ? <ErrorState variant="inline" description="The list of people couldn't be loaded." onRetry={() => setAttempt((current) => current + 1)} /> : !choices ? <Skeleton className="h-56 w-full" /> : (
                    <AssignPicker choices={choices} chosen={chosen} onChoose={setChosen} />
                )}
                <div className="space-y-1.5">
                    <Label htmlFor="ticket-assign-reason">Why are you assigning it to them?</Label>
                    <Textarea id="ticket-assign-reason" rows={2} maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} aria-describedby="ticket-assign-help" />
                    <p id="ticket-assign-help" className="text-xs text-muted-foreground">{ticket.raiser?.name ?? "The person who raised it"} is told who has it now, but not why.</p>
                </div>
            </div>
        </StandardDialog>
    );
}

/** Colleagues found by name, on the server. */
export function ColleagueSearch({ isChosen, onToggle, leaveOut, full = false }: { isChosen: (id: string) => boolean; onToggle: (person: TicketPerson) => void; leaveOut?: ReadonlySet<string>; full?: boolean }) {
    const [term, setTerm] = useState("");
    const [found, setFound] = useState<TicketPerson[] | null>(null);
    const [failed, setFailed] = useState(false);
    useEffect(() => {
        let stale = false;
        const timer = setTimeout(() => {
            setFailed(false);
            ticketApi.colleagues(term).then((people) => { if (!stale) setFound(people); }, () => { if (!stale) { setFound([]); setFailed(true); } });
        }, term ? 250 : 0);
        return () => { stale = true; clearTimeout(timer); };
    }, [term]);
    return (
        <Command shouldFilter={false} className="rounded-lg border" label="Colleagues">
            <CommandInput autoFocus value={term} onValueChange={setTerm} placeholder="Search by name" />
            <CommandList className="max-h-56">
                {failed ? <p role="alert" className="px-3 py-4 text-sm text-destructive">The search didn&apos;t work. Try again.</p> : found ? <CommandEmpty>Nobody with this name.</CommandEmpty> : <p role="status" className="px-3 py-4 text-sm text-muted-foreground">Loading…</p>}
                <CommandGroup>
                    {(found ?? []).filter((person) => !leaveOut?.has(person.id)).map((person) => {
                        const on = isChosen(person.id);
                        return <CommandItem key={person.id} value={person.id} disabled={!on && full} onSelect={() => onToggle(person)}><Tick on={on} /><span className="truncate">{person.name}</span></CommandItem>;
                    })}
                </CommandGroup>
            </CommandList>
        </Command>
    );
}

/** Several colleagues at once: followers, or who should approve instead. */
export function PeopleWindow({ title, subtitle, confirmLabel, most, already = [], act, onClose }: { title: string; subtitle: string; confirmLabel: string; most: number; already?: TicketPerson[]; act: Act; onClose: () => void }) {
    const [chosen, setChosen] = useState<TicketPerson[]>([]);
    const [saving, setSaving] = useState(false);
    const there = useMemo(() => new Set(already.map((person) => person.id)), [already]);
    const toggle = (person: TicketPerson) => setChosen((current) => (current.some((entry) => entry.id === person.id) ? current.filter((entry) => entry.id !== person.id) : current.length < most ? [...current, person] : current));
    const save = async () => {
        setSaving(true);
        if (await act({ userIds: chosen.map((person) => person.id) })) onClose();
        else setSaving(false);
    };
    return (
        <StandardDialog
            open onClose={onClose} title={title} subtitle={subtitle} maxWidth="xs"
            actions={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button isLoading={saving} disabled={!chosen.length} onClick={() => void save()}>{confirmLabel}</Button></>}
        >
            <div className="space-y-2">
                {chosen.length ? (
                    <ul aria-label="Chosen" className="flex flex-wrap gap-1.5">
                        {chosen.map((person) => (
                            <li key={person.id} className="flex h-7 items-center gap-1 rounded-full bg-muted pl-2.5 pr-1 text-sm">{person.name}
                                <button type="button" aria-label={`Take out ${person.name}`} onClick={() => toggle(person)} className="rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><X className="size-3.5" /></button>
                            </li>
                        ))}
                    </ul>
                ) : null}
                <ColleagueSearch isChosen={(id) => chosen.some((entry) => entry.id === id)} onToggle={toggle} leaveOut={there} full={chosen.length >= most} />
                {chosen.length >= most ? <p className="text-xs text-muted-foreground">Up to {most} people.</p> : null}
            </div>
        </StandardDialog>
    );
}

/** After "no": the subject and answers can be changed, with a few words about what is new. */
export function SendAgainWindow({ ticket, onSent, onClose }: { ticket: TicketDetail; onSent: (ticket: TicketDetail | null) => void; onClose: () => void }) {
    const started = useMemo<AnswerValues>(() => Object.fromEntries(ticket.answers.filter((answer) => answer.type !== "FILE").map((answer) => [answer.questionId, answer.value])), [ticket.answers]);
    const [subject, setSubject] = useState(ticket.subject);
    const [answers, setAnswers] = useState<AnswerValues>(started);
    const [message, setMessage] = useState<unknown>(null);
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [failure, setFailure] = useState<string | null>(null);
    const [uploading, setUploading] = useState<Record<string, boolean>>({});
    const [saving, setSaving] = useState(false);
    // What this person's role hides stays as it is.
    const hidden = useMemo(() => new Set(ticket.answers.filter((answer) => answer.hidden).map((answer) => answer.questionId)), [ticket.answers]);
    const attached = useMemo(() => Object.fromEntries(ticket.answers.filter((answer) => answer.files.length).map((answer) => [answer.questionId, answer.files])), [ticket.answers]);
    const send = async () => {
        setSaving(true);
        setErrors({});
        setFailure(null);
        try {
            const { ticket: next } = await ticketApi.act(ticket.id, "sendAgain", { subject, answers, message });
            onSent(next);
            onClose();
        } catch (error) {
            const refused = error as TicketFailure;
            setErrors(refused.body?.fieldErrors ?? {});
            setFailure(refused.message);
            setSaving(false);
        }
    };
    return (
        <StandardDialog
            open onClose={onClose} title="Change and send again" subtitle={ticket.approval ? "It goes to whoever approves again." : "It goes to the team again."}
            actions={<><Button variant="ghost" onClick={onClose}>Cancel</Button><Button isLoading={saving} disabled={Object.values(uploading).some(Boolean)} onClick={() => void send()}>Send again</Button></>}
        >
            <Guard dirty={subject !== ticket.subject || message !== null || JSON.stringify(answers) !== JSON.stringify(started)} pending={saving} />
            <div className="space-y-3">
                {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
                <div className="space-y-1.5">
                    <Label htmlFor="ticket-again-subject">Subject</Label>
                    <Input id="ticket-again-subject" value={subject} maxLength={200} aria-invalid={errors.subject ? true : undefined} aria-describedby={errors.subject ? "ticket-again-subject-error" : undefined} onChange={(event) => setSubject(event.target.value)} />
                    {errors.subject ? <p id="ticket-again-subject-error" className="text-xs text-destructive">{errors.subject}</p> : null}
                </div>
                <QuestionFields
                    questions={ticket.questions.filter((question) => !hidden.has(question.id))} values={answers} errors={errors} attached={attached} idPrefix="ticket-again"
                    onChange={(id, value) => setAnswers((current) => { const next = { ...current }; if (Array.isArray(value) && !value.length) delete next[id]; else next[id] = value; return next; })}
                    onUploading={(id, busy) => setUploading((current) => ({ ...current, [id]: busy }))}
                />
                {hidden.size ? <p className="text-sm text-muted-foreground">{hidden.size === 1 ? "One answer is" : `${hidden.size} answers are`} hidden from you. {hidden.size === 1 ? "It stays" : "They stay"} as {hidden.size === 1 ? "it is" : "they are"}.</p> : null}
                <div className="space-y-1.5">
                    <p className="text-sm font-medium">What did you change? <span className="font-normal text-muted-foreground">(optional)</span></p>
                    <TicketEditor ariaLabel="What did you change?" onChange={(json, empty) => setMessage(empty ? null : json)} />
                </div>
            </div>
        </StandardDialog>
    );
}

/** Inside the window, so closing it asks before something typed is lost. */
function Guard({ dirty, pending }: { dirty: boolean; pending: boolean }) {
    useEditorDismissGuard(dirty, pending);
    return null;
}
