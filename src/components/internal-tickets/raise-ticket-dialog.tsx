"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { Lock, TicketCheck, X } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { FormField } from "@/components/common/form-field";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ColleaguePicker } from "@/components/internal-tickets/colleague-picker";
import { answersToSend, isBlank, missingFields, shownAnswers, solveNote, VISIBILITY_NOTE } from "@/components/internal-tickets/raise-form";
import { ticketApi, type TicketFailure } from "@/components/internal-tickets/ticket-api";
import { TicketEditor } from "@/components/internal-tickets/ticket-editor";
import { TicketFileButton, TicketFileChips, useTicketFiles } from "@/components/internal-tickets/ticket-files";
import { QuestionFields, type AnswerValue, type AnswerValues } from "@/components/internal-tickets/ticket-questions";
import { useTicketSummary } from "@/components/internal-tickets/ticket-summary-provider";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";
import { apiFetch } from "@/lib/api";
import { contextualRecord } from "@/lib/contextual-defaults";
import { PRIORITY_LABELS, TICKET_PRIORITIES, type TicketPriority } from "@/lib/internal-tickets/category";
import { LINK_TYPE_LABELS, ticketCode, ticketPath, type RaiseCategory, type TicketLinkType, type TicketPerson, type TicketPersonChoice } from "@/lib/internal-tickets/types";
import { cn } from "@/lib/utils";
import { useAuth } from "@/providers/auth-provider";

export type RaiseTicketLink = { type: TicketLinkType; id: string; label: string };
export type RaiseTicketDialogProps = {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    /** The record it is about. The person can take it off again. */
    link?: RaiseTicketLink | null;
    followUpOf?: { id: string; code: string; subject: string } | null;
    onRaised?: (ticket: { id: string; number: number }) => void;
};

const RULES_DECIDE = "__rules__";
type CategoryDetail = { people: TicketPersonChoice[]; answers: Record<string, unknown> };

// Raising an internal ticket. Every opening starts empty, with a key of its own, so pressing twice or trying
// again after a lost connection never makes a second ticket.
export function RaiseTicketDialog(props: RaiseTicketDialogProps) {
    const [session, setSession] = useState({ open: false, count: 0 });
    if (props.open !== session.open) setSession({ open: props.open, count: session.count + (props.open ? 1 : 0) });
    return session.count ? <RaiseTicketWindow key={session.count} {...props} /> : null;
}

/** On a record's page the ticket opens in its window there (owner decision 12a), elsewhere on its own page. */
function ticketAddress(id: string): string {
    const { pathname, search } = window.location;
    if (!contextualRecord(pathname)) return ticketPath(id);
    const params = new URLSearchParams(search);
    params.set("ticket", id);
    return `${pathname}?${params}`;
}

function RaiseTicketWindow({ open, onOpenChange, link = null, followUpOf = null, onRaised }: RaiseTicketDialogProps) {
    const router = useRouter();
    const { user } = useAuth();
    const { refresh } = useTicketSummary();
    const [requestKey] = useState(() => crypto.randomUUID());
    const [categories, setCategories] = useState<RaiseCategory[] | null>(null);
    const [categoriesFailed, setCategoriesFailed] = useState(false);
    const [categoryId, setCategoryId] = useState("");
    const [subject, setSubject] = useState(followUpOf?.subject ?? "");
    const [linkRemoved, setLinkRemoved] = useState(false);
    // By category, so changing it and coming back keeps what was typed.
    const [details, setDetails] = useState<Record<string, CategoryDetail>>({});
    const [typed, setTyped] = useState<Record<string, AnswerValues>>({});
    const [handlers, setHandlers] = useState<Record<string, string>>({});
    const [uploadingAnswers, setUploadingAnswers] = useState<Record<string, boolean>>({});
    const [message, setMessage] = useState<{ json: unknown; empty: boolean }>({ json: null, empty: true });
    const messageFiles = useTicketFiles();
    const [priority, setPriority] = useState<TicketPriority>("NORMAL");
    const [colleague, setColleague] = useState<TicketPerson | null>(null);
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [failure, setFailure] = useState<string | null>(null);
    const [saving, setSaving] = useState(false);

    const about = linkRemoved ? null : link;
    const aboutType = about?.type;
    const aboutId = about?.id;
    const category = categories?.find((entry) => entry.id === categoryId) ?? null;
    const detail = details[categoryId];
    // Without the record, its details aren't filled in either.
    const known = aboutId ? detail?.answers : undefined;
    const answers = useMemo(() => shownAnswers(category?.questions ?? [], known, typed[categoryId]), [category, known, typed, categoryId]);
    const uploading = messageFiles.uploading || Object.values(uploadingAnswers).some(Boolean);

    const loadCategories = useCallback(() => {
        setCategoriesFailed(false);
        apiFetch<{ categories: RaiseCategory[] }>("/internal-tickets/raise").then((found) => {
            setCategories(found.categories);
            setCategoryId((current) => (found.categories.some((entry) => entry.id === current) ? current : found.categories.length === 1 ? found.categories[0].id : ""));
        }, () => setCategoriesFailed(true));
    }, []);
    useEffect(() => { loadCategories(); }, [loadCategories]);

    // The people to choose from, and what is already known from the record. The window works without them.
    const needsDetail = !!category && (category.raiserChooses || (!!aboutId && category.questions.some((question) => question.leadField)));
    useEffect(() => {
        if (!needsDetail) return;
        let active = true;
        const params = new URLSearchParams({ categoryId, ...(aboutType && aboutId ? { linkType: aboutType, linkId: aboutId } : {}) });
        apiFetch<CategoryDetail>(`/internal-tickets/raise?${params}`).then((found) => { if (active) setDetails((current) => ({ ...current, [categoryId]: found })); }, () => undefined);
        return () => { active = false; };
    }, [needsDetail, categoryId, aboutType, aboutId]);

    const clearError = (key: string) => setErrors((current) => (key in current ? Object.fromEntries(Object.entries(current).filter(([name]) => name !== key)) : current));
    const chooseCategory = (id: string) => {
        setCategoryId(id);
        setErrors((current): Record<string, string> => (current.subject ? { subject: current.subject } : {}));
        setFailure(null);
    };
    const setAnswer = (questionId: string, value: AnswerValue) => {
        setTyped((current) => ({ ...current, [categoryId]: { ...current[categoryId], [questionId]: value } }));
        if (!isBlank(value)) clearError(`answers.${questionId}`);
    };

    const dirty = subject.trim() !== (followUpOf?.subject ?? "").trim() || !message.empty || messageFiles.files.length > 0 || !!colleague || Object.values(typed).some((entry) => Object.values(entry).some((value) => !isBlank(value)));
    // Uploaded, but never part of a ticket.
    const dropFiles = () => {
        const answered = Object.values(typed).flatMap((entry) => Object.values(entry).flatMap((value) => (Array.isArray(value) ? value : [])));
        for (const id of [...messageFiles.ids, ...answered]) void ticketApi.removeFile(id).catch(() => undefined);
    };
    const canDismiss = useEditorDismissGuard(open && dirty, open && saving, dropFiles);
    const requestClose = () => { if (canDismiss(requestClose)) onOpenChange(false); };

    const showErrors = (found: Record<string, string>) => {
        setErrors(found);
        // Whichever marked field is highest in the window.
        requestAnimationFrame(() => {
            const field = document.querySelector<HTMLElement>('[data-raise-ticket] [aria-invalid="true"], [data-raise-ticket] [role="group"][aria-describedby$="-error"]');
            field?.focus();
            field?.scrollIntoView({ block: "nearest" });
        });
    };

    const submit = async () => {
        if (saving || uploading || !categories) return;
        setFailure(null);
        const missing = missingFields({ category, subject, answers, messageEmpty: message.empty, messageFiles: messageFiles.ids.length });
        if (!category || Object.keys(missing).length) { showErrors(missing); return; }
        setErrors({});
        setSaving(true);
        try {
            const ticket = await apiFetch<{ id: string; number: number }>("/internal-tickets", {
                method: "POST",
                body: JSON.stringify({
                    categoryId, subject: subject.trim(), body: message.json, priority, answers: answersToSend(answers), fileIds: messageFiles.ids,
                    handlerId: (category.raiserChooses && handlers[categoryId] !== colleague?.id && handlers[categoryId]) || null, raisedForId: colleague?.id ?? null,
                    linkType: about?.type ?? null, linkId: about?.id ?? null, followUpOfId: followUpOf?.id ?? null, requestKey,
                }),
            });
            const address = ticketAddress(ticket.id);
            onOpenChange(false);
            toast.success(`Ticket ${ticketCode(ticket.number)} raised`, { duration: 8000, action: { label: "Open", onClick: () => router.push(address, { scroll: false }) } });
            refresh();
            onRaised?.(ticket);
        } catch (error) {
            const failed = error as TicketFailure;
            const fields = failed.body?.fieldErrors ?? {};
            if (Object.keys(fields).length) showErrors(fields);
            setFailure(failed.message || "The ticket couldn't be raised. Try again.");
            // It was switched off or removed while the window was open.
            if (fields.categoryId) loadCategories();
        } finally {
            setSaving(false);
        }
    };

    const people = category?.raiserChooses ? detail?.people ?? [] : [];
    const noun = about ? LINK_TYPE_LABELS[about.type] : "";
    return (
        <StandardDialog
            open={open}
            onClose={requestClose}
            title={followUpOf ? "Raise a follow-up" : "Raise ticket"}
            subtitle={followUpOf ? `Follows ${followUpOf.code}: ${followUpOf.subject}` : undefined}
            icon={<TicketCheck className="size-5" />}
            actions={categories?.length ? (
                <>
                    <Button variant="ghost" onClick={requestClose} disabled={saving}>Cancel</Button>
                    <Button onClick={() => void submit()} isLoading={saving} disabled={uploading}>{uploading ? "Uploading files…" : followUpOf ? "Raise a follow-up" : "Raise ticket"}</Button>
                </>
            ) : <Button variant="ghost" onClick={requestClose}>Close</Button>}
        >
            {categoriesFailed && !categories ? (
                <ErrorState variant="inline" description="The categories couldn't be loaded." onRetry={loadCategories} />
            ) : !categories ? (
                <div className="space-y-3" role="status" aria-label="Loading">
                    {["h-8", "h-8", "h-32", "h-8"].map((height, index) => <div key={index} className="space-y-1.5"><Skeleton className="h-4 w-24" /><Skeleton className={height} /></div>)}
                </div>
            ) : !categories.length ? (
                <p className="py-2 text-sm text-muted-foreground">
                    There are no ticket categories yet. {user?.isTenantAdmin || user?.isPlatformAdmin ? <Link href="/dashboard/settings/service/internal-tickets" onClick={() => onOpenChange(false)} className="text-primary hover:underline">Add them in Settings › Internal tickets</Link> : "Ask an admin to add one."}
                </p>
            ) : (
                <div className="space-y-3" data-raise-ticket="">
                    {about ? (
                        <p className="flex min-w-0 text-sm">
                            <span className="flex h-7 min-w-0 max-w-full items-center gap-1.5 rounded-md border bg-muted/40 pl-2 pr-0.5">
                                <span className="shrink-0 text-muted-foreground">{noun}</span>
                                <span className="min-w-0 truncate font-medium" title={about.label}>{about.label}</span>
                                <button type="button" onClick={() => setLinkRemoved(true)} aria-label={`Don't link the ${noun.toLowerCase()}`} title={`Don't link the ${noun.toLowerCase()}`} className="shrink-0 rounded p-1 text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"><X className="size-3.5" /></button>
                            </span>
                        </p>
                    ) : null}
                    <div className="space-y-1">
                        <SelectField id="raise-category" label="Category" required value={categoryId} onValueChange={chooseCategory} placeholder="Choose what it's about" error={errors.categoryId}>
                            {categories.map((entry) => <SelectItem key={entry.id} value={entry.id}>{entry.name}</SelectItem>)}
                        </SelectField>
                        {category ? (
                            <div className="space-y-0.5 text-xs text-muted-foreground">
                                {category.description ? <p className="break-words">{category.description}</p> : null}
                                <p>{category.visibility === "PRIVATE" ? <Lock className="mr-1 inline size-3 align-[-1px]" aria-hidden /> : null}{VISIBILITY_NOTE[category.visibility]}</p>
                                {category.needsApproval ? <p className="text-status-warning-foreground">It needs approval first. The team sees it after that.</p> : null}
                            </div>
                        ) : null}
                    </div>
                    <FormField id="raise-subject" label="Subject" required error={errors.subject}>
                        <Input value={subject} maxLength={200} onChange={(event) => { setSubject(event.target.value); clearError("subject"); }} placeholder="In a few words" />
                    </FormField>
                    {category?.questions.length ? (
                        <div className={cn("grid min-w-0 gap-3", category.questions.length > 1 && "sm:grid-cols-2")}>
                            <QuestionFields key={category.id} idPrefix="raise-answer" questions={category.questions} values={answers} onChange={setAnswer} errors={errors} onUploading={(questionId, now) => setUploadingAnswers((current) => ({ ...current, [questionId]: now }))} />
                        </div>
                    ) : null}
                    <div className="space-y-1">
                        <span className="text-sm font-medium">Message</span>
                        <TicketEditor
                            ariaLabel="Message" placeholder="What do you need?" invalid={!!errors.body} describedBy={errors.body ? "raise-message-error" : undefined}
                            onChange={(json, empty) => { setMessage({ json, empty }); if (!empty) clearError("body"); }} onSubmit={() => void submit()}
                            onFiles={(files) => { void messageFiles.add(files); clearError("body"); }}
                            actions={<TicketFileButton onFiles={(files) => { void messageFiles.add(files); clearError("body"); }} />}
                        />
                        <TicketFileChips files={messageFiles.files} onRemove={messageFiles.remove} />
                        {errors.body ? <p id="raise-message-error" className="text-xs text-destructive">{errors.body}</p> : null}
                    </div>
                    <div className="grid min-w-0 items-start gap-3 sm:grid-cols-2">
                        <SelectField id="raise-priority" label="Priority" value={priority} onValueChange={(value) => setPriority(value as TicketPriority)} help={solveNote(category, priority)}>
                            {TICKET_PRIORITIES.map((value) => <SelectItem key={value} value={value}>{PRIORITY_LABELS[value]}</SelectItem>)}
                        </SelectField>
                        {category?.raiserChooses ? (
                            <SelectField
                                id="raise-handler" label="Who should handle it" value={(handlers[categoryId] !== colleague?.id && handlers[categoryId]) || RULES_DECIDE} error={errors.handlerId}
                                onValueChange={(value) => { setHandlers((current) => ({ ...current, [categoryId]: value === RULES_DECIDE ? "" : value })); clearError("handlerId"); }}
                                help={people.find((person) => person.id === handlers[categoryId])?.away ? "They're away now, so it may take longer." : null}
                            >
                                <SelectItem value={RULES_DECIDE}>Let the CRM decide</SelectItem>
                                {people.filter((person) => person.id !== colleague?.id).map((person) => <SelectItem key={person.id} value={person.id}>{person.away ? `${person.name} (away)` : person.name}</SelectItem>)}
                            </SelectField>
                        ) : null}
                        <div className="space-y-1">
                            <Label htmlFor="raise-colleague">For a colleague</Label>
                            <ColleaguePicker
                                id="raise-colleague" value={colleague} onChange={(person) => { setColleague(person); clearError("raisedForId"); }} placeholder="No, it's for me" clearLabel="No, it's for me"
                                aria-invalid={errors.raisedForId ? true : undefined} aria-describedby={errors.raisedForId ? "raise-colleague-error" : colleague ? "raise-colleague-help" : undefined}
                            />
                            {errors.raisedForId ? <p id="raise-colleague-error" className="text-xs text-destructive">{errors.raisedForId}</p> : null}
                            {colleague ? <p id="raise-colleague-help" className="text-xs text-muted-foreground">You both can answer, confirm and reopen it.</p> : null}
                        </div>
                    </div>
                    {failure ? <p role="alert" className="text-sm text-destructive">{failure}</p> : null}
                </div>
            )}
        </StandardDialog>
    );
}
