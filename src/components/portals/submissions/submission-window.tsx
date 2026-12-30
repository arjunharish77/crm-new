"use client";

import { useState, type ReactNode } from "react";
import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { toast } from "sonner";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { FormField } from "@/components/common/form-field";
import { PageTabs, type PageTab } from "@/components/common/page-tabs";
import { PhoneText } from "@/components/common/phone-text";
import { DescriptionList } from "@/components/common/section";
import { TableSkeleton } from "@/components/common/skeletons";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusBadge } from "@/components/common/status-badge";
import { ConversationEvent } from "@/components/conversation/message";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { UnsavedGuard } from "@/app/dashboard/settings/components/unsaved-guard";
import { formatWorkspaceDate, formatWorkspaceDateTime } from "@/lib/date-format";
import { CHARGE_STATE_LABELS, formatMoney } from "@/lib/portals/payments";
import { ChargeWindow } from "../payments/charge-window";
import { SubmissionInterviews } from "../interviews/submission-interviews";
import { FormWindow, Line, LoadFailed, Part, useAnswer, useDoing } from "../payments/shared";
import { ConversationBox } from "./conversation-box";
import { openOnPortal, SignInLinkWindow } from "./for-a-person";
import { fileHref, savePdf, submissionPath, submissionsApi, type StaffFile, type SubmissionAnswer } from "./submissions-api";
import { ACTOR_WORDS, eventWords, fileState, PAPER_STATES, STATUS_WORDS } from "./words";

const size = (bytes: number) => (bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);
type Tab = "answers" | "files" | "questions" | "fees" | "interview" | "history";

/** Everything about one submission: the answers, its files to look at, questions, fees and what happened. */
export function SubmissionWindow({ id, onClose, onChanged }: { id: string; onClose: () => void; onChanged?: () => unknown }) {
    const answer = useAnswer<SubmissionAnswer>(submissionPath(id)), { doing, run } = useDoing(), confirm = useConfirm(), [tab, setTab] = useState<Tab>("answers"), [reopening, setReopening] = useState(false), [writing, setWriting] = useState(false), [linking, setLinking] = useState(false), data = answer.data, row = data?.submission;
    const changed = () => { void answer.load(); void onChanged?.(); };
    if (answer.error || !data || !row) return <StandardDialog open onClose={onClose} title="Submission" maxWidth="md" actions={<Button variant="outline" onClick={onClose}>Close</Button>}>{answer.error ? <LoadFailed answer={answer} /> : <TableSkeleton rows={6} columns={3} hasToolbar={false} />}</StandardDialog>;
    const { person, can } = data, state = STATUS_WORDS[row.status], newFiles = data.files.filter((file) => file.reviewStatus === "NEW" && file.canOpen).length, name = person.name || "Name hidden";
    const tabs: PageTab<Tab>[] = [{ value: "answers", label: "Answers" }, { value: "files", label: "Files", count: newFiles || undefined }, { value: "questions", label: "Questions" }, { value: "fees", label: "Fees", count: data.charges.filter((charge) => charge.payableMinor > charge.paidMinor && charge.state !== "WAIVED").length || undefined }, ...(data.interviews.shown ? [{ value: "interview" as const, label: "Interview" }] : []), { value: "history", label: "History" }];
    const close = async () => {
        if (await confirm({ title: `Close this ${row.words.one}?`, description: "The person can still read it, but can't change it, add files, send it in or pay for it any more. You can open it again.", confirmLabel: "Close it" })) await run("close", () => submissionsApi.close(row.id, true), "Closed", changed);
    };
    const block = async (blocked: boolean) => {
        if (blocked && !(await confirm({ title: `Block ${name}?`, description: "They are signed out everywhere and can't sign in on this portal again. What they sent in stays.", confirmLabel: "Block", destructive: true }))) return;
        await run("block", () => submissionsApi.block(person.id, blocked), blocked ? "Blocked and signed out" : "May sign in again", changed);
    };
    return (
        <StandardDialog open onClose={onClose} title={`${row.title || row.formName}`} subtitle={`No. ${row.number}, ${name}, ${row.portal.name}`} maxWidth="md"
            actions={<>
                {row.recordHref ? <Button asChild variant="outline"><Link href={row.recordHref}>Open the {row.packKey === "education" ? "application" : "opportunity"}</Link></Button> : row.lead ? <Button asChild variant="outline"><Link href={`/dashboard/leads/${row.lead.id}`}>Open the lead</Link></Button> : null}
                <Button variant="outline" onClick={onClose}>Close window</Button>
            </>}>
            <div className="space-y-3">
                <UnsavedGuard dirty={writing} pending={false} />
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2">
                        <StatusBadge tone={state.tone}>{state.label}{row.status === "IN_PROGRESS" ? `, ${row.progress}%` : ""}</StatusBadge>
                        {row.stage && row.status !== "IN_PROGRESS" ? <StatusBadge tone="neutral">{row.stage}</StatusBadge> : null}
                        {row.isTest ? <StatusBadge tone="warning">Test</StatusBadge> : null}
                        {person.status === "BLOCKED" ? <StatusBadge tone="danger">Blocked</StatusBadge> : null}
                    </div>
                    <div className="flex flex-wrap gap-2">
                        {row.status === "SUBMITTED" || row.status === "REOPENED" ? <Button size="sm" variant="outline" onClick={() => setReopening(true)}>Ask for a change</Button> : null}
                        {can.fill ? <Button size="sm" variant="outline" isLoading={doing === "fill"} onClick={() => void run("fill", () => openOnPortal(() => submissionsApi.fill(row.id)), null)}>Fill in for them</Button> : null}
                        <DropdownMenu>
                            <DropdownMenuTrigger asChild><Button size="sm" variant="outline" isLoading={!!doing && ["view", "open", "close", "block", "pdf"].includes(doing)}>More<ChevronDown className="size-4" aria-hidden /></Button></DropdownMenuTrigger>
                            <DropdownMenuContent align="end" className="max-w-72">
                                <DropdownMenuItem disabled={!!data.noView} onSelect={() => void run("view", () => openOnPortal(() => submissionsApi.view(row.id)), null)}><span>View as this person{data.noView ? <span className="block text-xs">{data.noView}</span> : null}</span></DropdownMenuItem>
                                {can.export ? <DropdownMenuItem onSelect={() => void run("pdf", () => savePdf(row.id), null, answer.load)}>Save as PDF</DropdownMenuItem> : null}
                                {can.signInLink ? <DropdownMenuItem onSelect={() => setLinking(true)}>Sign-in link</DropdownMenuItem> : null}
                                {row.status !== "WITHDRAWN" || can.manage ? <DropdownMenuSeparator /> : null}
                                {row.status === "CLOSED" ? <DropdownMenuItem onSelect={() => void run("open", () => submissionsApi.close(row.id, false), "Opened again", changed)}>Open again</DropdownMenuItem> : row.status !== "WITHDRAWN" ? <DropdownMenuItem onSelect={() => void close()}>Close {row.words.one}</DropdownMenuItem> : null}
                                {can.manage ? <DropdownMenuItem onSelect={() => void block(person.status !== "BLOCKED")}>{person.status === "BLOCKED" ? "Unblock" : "Block"}</DropdownMenuItem> : null}
                            </DropdownMenuContent>
                        </DropdownMenu>
                    </div>
                </div>
                {row.trouble ? (
                    <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-status-danger bg-status-danger/40 px-3 py-2 text-sm">
                        <p className="min-w-0"><b className="font-semibold">The record in the CRM couldn&apos;t be made.</b> {row.trouble.message}</p>
                        <Button size="sm" variant="outline" isLoading={doing === "retry"} onClick={() => void run("retry", () => submissionsApi.retry(row.id), "The record is made", changed)}>Try again</Button>
                    </div>
                ) : row.waiting && !row.isTest ? <p className="text-sm text-muted-foreground">The record in the CRM is being made.</p> : null}
                {row.backNote ? <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm"><b className="font-semibold">Paid, but not sent in:</b> {row.backNote}</p> : null}
                {row.status === "REOPENED" && row.reopenNote ? <p className="whitespace-pre-line rounded-lg border bg-muted/40 px-3 py-2 text-sm"><b className="font-semibold">Asked to change:</b> {row.reopenNote}</p> : null}
                <DescriptionList columns={2} compact items={[
                    { label: "Name", value: person.name || "Hidden" }, { label: "Email", value: person.email ?? "—" }, { label: "Phone", value: person.phone ? <PhoneText value={person.phone} /> : "—" },
                    { label: "Lead", value: row.lead ? <Link href={`/dashboard/leads/${row.lead.id}`} className="text-primary hover:underline">{row.lead.name ?? "Open the lead"}</Link> : "—" }, { label: "Lead owner", value: row.lead?.ownerName ?? "—" },
                    { label: row.submittedAt ? "Sent in" : "Started", value: formatWorkspaceDateTime(row.submittedAt ?? row.createdAt) }, ...(row.partnerName ? [{ label: "Partner", value: row.partnerName }] : []),
                ]} />
                <PageTabs tabs={tabs} value={tab} onChange={setTab} label="Submission" idPrefix="submission" />
                <div role="tabpanel" aria-labelledby={`submission-${tab}`} className="min-w-0">
                    {tab === "answers" ? <AnswersPart data={data} /> : null}
                    {tab === "files" ? <Files data={data} onChanged={changed} /> : null}
                    {tab === "questions" ? <ConversationBox accountId={person.id} submissionId={row.id} onAnswered={onChanged} onDirty={setWriting} /> : null}
                    {tab === "fees" ? <Fees data={data} onChanged={changed} /> : null}
                    {tab === "interview" ? <SubmissionInterviews submissionId={row.id} canBook={data.interviews.canBook} onChanged={changed} /> : null}
                    {tab === "history" ? <History events={data.events} /> : null}
                </div>
            </div>
            {linking ? <SignInLinkWindow accountId={person.id} name={name} onClose={() => setLinking(false)} /> : null}
            {reopening ? <ReopenWindow data={data} onClose={() => setReopening(false)} onSaved={changed} /> : null}
        </StandardDialog>
    );
}

function AnswersPart({ data }: { data: SubmissionAnswer }) {
    if (!data.sections.length) return <EmptyState variant="inline" title="Nothing filled in yet" />;
    return (
        <div className="space-y-4">
            {data.sections.map((section) => (
                <section key={section.id} className="space-y-1.5">
                    <h3 className="text-sm font-semibold">{section.title}</h3>
                    <DescriptionList columns={2} compact items={section.fields.map((field): { label: string; value: ReactNode } => ({ label: field.label, value: field.isHidden ? <span className="text-muted-foreground">Hidden from you</span> : field.text === null ? "—" : <span className="whitespace-pre-line [overflow-wrap:anywhere]">{field.text}{field.filledBy ? <span className="block text-xs text-muted-foreground">Filled in by {field.filledBy}</span> : null}</span> }))} />
                </section>
            ))}
        </div>
    );
}

function Files({ data, onChanged }: { data: SubmissionAnswer; onChanged: () => void }) {
    const { doing, run } = useDoing(), askText = useAskText(), { submission: row, files, papers } = data, open = papers.filter((paper) => !paper.hasFile);
    const accept = (file: StaffFile) => run(file.id, () => submissionsApi.review(row.id, file.id, { accept: true }), "File accepted", onChanged);
    const refuse = async (file: StaffFile) => {
        const reason = await askText({ title: "Send this file back?", description: "The person gets a message with your words and can upload another copy.", label: "What is wrong with it", confirmLabel: "Send back", required: true });
        if (reason?.trim()) await run(file.id, () => submissionsApi.review(row.id, file.id, { accept: false, reason: reason.trim() }), "Sent back", onChanged);
    };
    if (!files.length && !papers.length) return <EmptyState variant="inline" title="No files yet" description="What the person uploads shows here to look at." />;
    return (
        <div className="space-y-4">
            {files.length ? (
                <Part title="Uploaded">
                    {files.map((file) => {
                        const state = fileState(file), waits = file.canOpen && row.status !== "IN_PROGRESS";
                        return (
                            <Line key={file.id} left={file.label} small={`${file.fileName}, ${size(file.byteSize)}, ${formatWorkspaceDateTime(file.createdAt)}${file.reason ? `. Sent back: ${file.reason}` : ""}`}>
                                <StatusBadge tone={state.tone}>{state.label}</StatusBadge>
                                {file.canOpen ? <Button asChild size="xs" variant="ghost"><a href={fileHref(row.id, file.id)} target="_blank" rel="noopener noreferrer">Open</a></Button> : null}
                                {waits && file.reviewStatus !== "ACCEPTED" ? <Button size="xs" variant="outline" isLoading={doing === file.id} onClick={() => void accept(file)}>Accept</Button> : null}
                                {waits && file.reviewStatus !== "REFUSED" ? <Button size="xs" variant="ghost" onClick={() => void refuse(file)}>Send back</Button> : null}
                            </Line>
                        );
                    })}
                </Part>
            ) : null}
            {open.length ? <Part title="Papers that are asked for">{open.map((paper) => <Line key={paper.key} left={paper.name} small={[paper.required ? "Needed" : "Optional", paper.reason].filter(Boolean).join(". ")}><StatusBadge tone={(PAPER_STATES[paper.state] ?? PAPER_STATES.MISSING).tone}>{(PAPER_STATES[paper.state] ?? PAPER_STATES.MISSING).label}</StatusBadge></Line>)}</Part> : null}
        </div>
    );
}

function Fees({ data, onChanged }: { data: SubmissionAnswer; onChanged: () => void }) {
    const [open, setOpen] = useState<string | null>(null);
    if (!data.charges.length) return <EmptyState variant="inline" title="No fees" description="A fee shows here as soon as this person has to pay it." />;
    return (
        <>
            <Part title="Fees">{data.charges.map((charge) => <Line key={charge.id} left={charge.name} small={charge.dueOn ? `Due ${formatWorkspaceDate(`${charge.dueOn.slice(0, 10)}T11:00:00Z`)}` : undefined} right={formatMoney(charge.payableMinor, charge.currency)}><StatusBadge tone={CHARGE_STATE_LABELS[charge.state].tone}>{CHARGE_STATE_LABELS[charge.state].label}</StatusBadge><Button size="xs" variant="ghost" onClick={() => setOpen(charge.id)}>Open</Button></Line>)}</Part>
            {open ? <ChargeWindow id={open} onClose={() => setOpen(null)} onChanged={onChanged} /> : null}
        </>
    );
}

function History({ events }: { events: SubmissionAnswer["events"] }) {
    if (!events.length) return <EmptyState variant="inline" title="Nothing happened yet" />;
    return (
        <ol className="space-y-0">
            {events.map((event) => { const { title, note } = eventWords(event), who = event.actorName ?? ACTOR_WORDS[event.actorKind]; return <ConversationEvent key={event.id}><b className="font-medium text-foreground">{title}</b>{who ? ` by ${who}` : ""}, {formatWorkspaceDateTime(event.createdAt)}{note ? <span className="block whitespace-pre-line">{note}</span> : null}</ConversationEvent>; })}
        </ol>
    );
}

function ReopenWindow({ data, onClose, onSaved }: { data: SubmissionAnswer; onClose: () => void; onSaved: () => void }) {
    const { submission: row, steps } = data, [first] = useState(() => row.openSections.filter((id) => steps.some((step) => step.id === id))), [sections, setSections] = useState<string[]>(first), [note, setNote] = useState("");
    return (
        <FormWindow title="Ask for a change" subtitle={`The person can change the sections you tick and sends the ${row.words.one} in again. The rest stays locked.`} saveLabel="Send to the person" maxWidth="sm" dirty={!!note.trim() || sections.join() !== first.join()} onClose={onClose}
            save={async () => { await submissionsApi.reopen(row.id, { sections, note }); toast.success("Sent to the person"); onSaved(); }}>
            {(errors) => <>
                <fieldset className="space-y-2"><legend className="mb-1.5 text-sm font-medium">Sections to open</legend>
                    {steps.map((step) => <div key={step.id} className="flex min-h-6 items-center gap-2"><Checkbox id={`reopen-${step.id}`} checked={sections.includes(step.id)} onCheckedChange={(on) => setSections((now) => (on === true ? [...now, step.id] : now.filter((id) => id !== step.id)))} /><Label htmlFor={`reopen-${step.id}`} className="font-normal">{step.title}</Label></div>)}
                    {errors.sections ? <p className="text-xs text-destructive">{errors.sections}</p> : null}
                </fieldset>
                <FormField id="reopen-note" label="What has to change" required error={errors.note} help="The person reads these words."><Textarea rows={3} maxLength={2000} value={note} onChange={(event) => setNote(event.target.value)} /></FormField>
            </>}
        </FormWindow>
    );
}
