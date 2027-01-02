"use client";

import { HoverLink } from "@/components/common/hover-link";
import { ExternalLink, Lock, X } from "lucide-react";
import { PersonAvatar } from "@/components/conversation/person-avatar";
import { DetailBlock as Block, DetailRow as Row } from "@/components/conversation/record-frame";
import { DueLabel, dueWords, PriorityBadge, StatusBadge } from "@/components/internal-tickets/ticket-badges";
import { TicketFileChips } from "@/components/internal-tickets/ticket-files";
import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { formatWorkspaceDate, formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { PRIORITY_LABELS, TICKET_PRIORITIES, VISIBILITY_LABELS, type TicketPriority } from "@/lib/internal-tickets/category";
import { LINK_TYPE_LABELS, ticketPath, WORKING_STATUSES, type TicketAnswer, type TicketDetail, type TicketLinkType, type TicketPerson } from "@/lib/internal-tickets/types";

export const RECORD_PATHS: Record<TicketLinkType, string> = { LEAD: "/dashboard/leads/", OPPORTUNITY: "/dashboard/opportunities/", APPLICATION: "/dashboard/applications/", CASE: "/dashboard/cases/" };

const names = (people: TicketPerson[]) => people.map((person) => person.name).join(", ");

/** "2 h 30 min" of working time. */
function minutesWords(minutes: number) {
    const hours = Math.floor(minutes / 60), rest = Math.round(minutes % 60);
    return [hours ? `${hours} h` : null, rest || !hours ? `${rest} min` : null].filter(Boolean).join(" ");
}

function Answer({ answer }: { answer: TicketAnswer }) {
    if (answer.hidden) return <span className="italic text-muted-foreground">Hidden from you</span>;
    if (answer.type === "FILE") return answer.files.length ? <TicketFileChips files={answer.files} /> : <>—</>;
    if (answer.value === null || answer.value === "") return <>—</>;
    if (typeof answer.value === "boolean") return <>{answer.value ? "Yes" : "No"}</>;
    if (answer.type === "DATE") return <>{formatWorkspaceDate(String(answer.value))}</>;
    return <>{typeof answer.value === "number" ? answer.value.toLocaleString("en-IN") : answer.value}</>;
}

/** Who it is, with their initials; the team or "for …" under the name. */
function Person({ name, words, more }: { name: string | null; words: string; more?: string | null }) {
    return (
        <span className="flex min-w-0 items-center gap-2">
            <PersonAvatar name={name} size="sm" />
            <span className="min-w-0"><span className={name ? "block" : "block text-muted-foreground"}>{words}</span>{more ? <span className="block text-xs text-muted-foreground">{more}</span> : null}</span>
        </span>
    );
}

/** Short answers stand two to a line; long ones, texts and files take the whole line. */
const isShort = (answer: TicketAnswer) => answer.type !== "FILE" && answer.label.length <= 24 && String(answer.value ?? "").length <= 18;

export function TicketDetails({ ticket, meId, onPriority, onAddFollower, onRemoveFollower, openTicket, busy }: {
    ticket: TicketDetail; meId: string; busy: boolean;
    onPriority: (priority: TicketPriority) => void;
    onAddFollower: () => void;
    onRemoveFollower: (person: TicketPerson) => void;
    /** Opens another ticket in the same window; without it the link goes to its page. */
    openTicket?: (id: string) => void;
}) {
    const { link, approval } = ticket;
    const working = WORKING_STATUSES.includes(ticket.status);
    const you = (person: TicketPerson | null) => (person ? (person.id === meId ? `${person.name} (you)` : person.name) : null);
    const other = (item: { id: string; code: string; subject: string }) => (
        <HoverLink href={ticketPath(item.id)} className="text-primary hover:underline" onClick={openTicket ? (event) => { if (event.metaKey || event.ctrlKey || event.shiftKey) return; event.preventDefault(); openTicket(item.id); } : undefined}>{item.code} · {item.subject}</HoverLink>
    );
    return (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-3 in-data-[chat-button=on]:pb-16">
            <dl className="px-4 py-2.5">
                <Row label="Handled by"><Person name={ticket.handler?.name ?? null} words={you(ticket.handler) ?? (ticket.status === "WAITING_APPROVAL" ? "Nobody until it's approved" : "Nobody yet")} more={ticket.team} /></Row>
                <Row label="Raised by"><Person name={ticket.raiser?.name ?? null} words={you(ticket.raiser) ?? "Someone who left"} more={ticket.raisedFor ? `for ${you(ticket.raisedFor)}` : null} /></Row>
                <Row label="Raised on">{formatWorkspaceDateTime(ticket.createdAt)}</Row>
                <Row label="Category">{ticket.category.name}</Row>
                <Row label="Priority">
                    {ticket.can.setPriority ? (
                        <Select value={ticket.priority} disabled={busy} onValueChange={(value) => { if (value !== ticket.priority) onPriority(value as TicketPriority); }}>
                            <SelectTrigger size="sm" aria-label="Priority" className="-my-1 h-7 w-32"><SelectValue /></SelectTrigger>
                            <SelectContent>{TICKET_PRIORITIES.map((priority) => <SelectItem key={priority} value={priority}>{PRIORITY_LABELS[priority]}</SelectItem>)}</SelectContent>
                        </Select>
                    ) : <PriorityBadge priority={ticket.priority} />}
                </Row>
                {ticket.firstReplyDueAt ? <Row label="First reply by">{dueWords(ticket.firstReplyDueAt)}</Row> : null}
                {ticket.solveDueAt ? <Row label="Solve by">{ticket.late ? <DueLabel dueAt={ticket.solveDueAt} late /> : <><span className="block">{dueWords(ticket.solveDueAt)}</span><span className="block text-xs text-muted-foreground">{formatWorkspaceRelativeTime(ticket.solveDueAt)}</span></>}</Row> : null}
                {ticket.status === "WAITING_RAISER" && ticket.solveMinutesLeft !== null ? <Row label="Deadline">Paused, {ticket.solveMinutesLeft > 0 ? `${minutesWords(ticket.solveMinutesLeft)} left after the answer` : "no time left"}</Row> : null}
                <Row label="Who can see it"><span className="inline-flex items-center gap-1" title={VISIBILITY_LABELS[ticket.visibility].description}>{ticket.visibility === "PRIVATE" ? <Lock className="size-3.5" aria-hidden /> : null}{VISIBILITY_LABELS[ticket.visibility].label}</span></Row>
                {ticket.reopenCount ? <Row label="Reopened">{ticket.reopenCount === 1 ? "Once" : `${ticket.reopenCount} times`}</Row> : null}
            </dl>
            {link ? (
                <Block title={LINK_TYPE_LABELS[link.type]} action={link.canOpen ? <Button asChild size="xs" variant="ghost"><HoverLink href={`${RECORD_PATHS[link.type]}${link.id}`}><ExternalLink aria-hidden />Open</HoverLink></Button> : null}>
                    {link.label && !ticket.leadCard.length ? <p className="text-sm">{link.label}</p> : null}
                    {ticket.leadCard.length ? <dl>{ticket.leadCard.map((row) => <Row key={row.label} label={row.label}>{row.value}</Row>)}</dl> : null}
                    {!link.canOpen ? <p className="text-xs text-muted-foreground">You can&apos;t open this {LINK_TYPE_LABELS[link.type].toLowerCase()}.{ticket.leadCard.length ? " These details are shown so you can help." : ""}</p> : null}
                </Block>
            ) : null}
            {ticket.answers.length ? <Block title="Answers"><dl className="grid grid-cols-2 gap-x-3 gap-y-2 text-sm">{ticket.answers.map((answer) => <div key={answer.questionId} className={isShort(answer) ? "min-w-0" : "col-span-2 min-w-0"}><dt className="text-xs text-muted-foreground [overflow-wrap:anywhere]">{answer.label}</dt><dd className="whitespace-pre-wrap [overflow-wrap:anywhere]"><Answer answer={answer} /></dd></div>)}</dl></Block> : null}
            {approval ? (
                <Block title="Approval">
                    <p className="text-sm">{approval.waiting ? `Waiting for ${names(approval.approvers)}` : approval.decidedBy ? `${ticket.status === "REJECTED" ? "Said no" : "Approved"}: ${approval.decidedBy.name}` : names(approval.approvers)}</p>
                    {approval.waiting && approval.askedAt ? <p className="text-xs text-muted-foreground">Asked {formatWorkspaceDateTime(approval.askedAt)}</p> : approval.decidedAt ? <p className="text-xs text-muted-foreground">{formatWorkspaceDateTime(approval.decidedAt)}</p> : null}
                </Block>
            ) : null}
            {ticket.visibility !== "PRIVATE" && (ticket.followers.length || ticket.can.addFollower) ? (
                <Block title="Followers" action={ticket.can.addFollower ? <Button size="xs" variant="ghost" onClick={onAddFollower}>Add</Button> : null}>
                    {ticket.followers.length ? <ul className="flex flex-wrap gap-x-3 gap-y-1.5 text-sm">{ticket.followers.map((person) => <li key={person.id} className="flex min-w-0 items-center gap-1.5"><PersonAvatar name={person.name} size="sm" /><span className="min-w-0 truncate">{person.name}</span>{ticket.can.addFollower && person.id !== meId ? <button type="button" aria-label={`Remove ${person.name} from the followers`} title="Remove" disabled={busy} onClick={() => onRemoveFollower(person)} className="-ml-0.5 rounded-full p-0.5 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50"><X className="size-3.5" /></button> : null}</li>)}</ul> : <p className="text-sm text-muted-foreground">{working ? "Nobody yet. A follower can read the ticket and gets its alerts." : "Nobody"}</p>}
                </Block>
            ) : null}
            {ticket.followUpOf || ticket.followUps.length ? (
                <Block title="Follow-ups">
                    <ul className="space-y-1 text-sm">
                        {ticket.followUpOf ? <li><span className="text-muted-foreground">Follows </span>{other(ticket.followUpOf)}</li> : null}
                        {ticket.followUps.map((item) => <li key={item.id} className="flex flex-wrap items-center gap-1.5">{other(item)}<StatusBadge status={item.status} /></li>)}
                    </ul>
                </Block>
            ) : null}
        </div>
    );
}
