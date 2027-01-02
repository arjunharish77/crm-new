"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, MoreHorizontal, Pause, TicketCheck, UserCog } from "lucide-react";
import { toast } from "sonner";
import { useRecordTitle } from "@/components/app-states/page-title";
import { casePriorityTone, caseStatusTone } from "@/components/cases/case-badges";
import { CaseComposer, CaseConversation } from "@/components/cases/case-conversation";
import { CaseArticles, CaseDetails, CaseFiles, CaseHistory, CaseSide } from "@/components/cases/case-details";
import { reassignWarning } from "@/components/cases/case-visibility";
import { SlaBadge } from "@/components/cases/sla-badge";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { StatusSelect } from "@/components/common/status-select";
import { PersonAvatar } from "@/components/conversation/person-avatar";
import { ConversationHeading, ConversationLoading, ConversationPage, ConversationShell, type ConversationPane } from "@/components/conversation/record-frame";
import { useRecordTickets } from "@/components/internal-tickets/record-tickets-tab";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { useBackToList } from "@/hooks/use-back-to-list";
import { apiFetch } from "@/lib/api";
import { keep, keptUnchanged, readUntouched } from "@/lib/own-changes";
import { useKeptAnswer, useKeptSetup } from "@/hooks/use-kept-answer";
import { nextCaseDeadline } from "@/lib/case-conversation";
import type { CaseCreateOptions } from "@/lib/case-defaults";
import { personName } from "@/lib/person-name";
import { useAuth } from "@/providers/auth-provider";

const NOT_FOUND_STATUS = new Set([403, 404]);

export default function CaseDetailPage() {
    const params = useParams<{ id: string }>();
    const router = useRouter();
    const goBack = useBackToList("/dashboard/cases");
    const { user } = useAuth();
    // Opened before: as it was at once, and read again behind it (FE-06).
    const [record, setRecord] = useState<any>(() => keptUnchanged<any>("record", `CASE:${params.id}`, (shown) => [shown]));
    useRecordTitle(record ? [record.caseNumber ? `#${record.caseNumber}` : "", record.subject].filter(Boolean).join(" ") : null);
    const tickets = useRecordTickets({ type: "CASE", id: params.id, label: record ? [record.caseNumber ? `#${record.caseNumber}` : "", record.subject].filter(Boolean).join(" ") : "This case" }, !!record);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    // Missing and not theirs look the same (the server doesn't say which).
    const [unavailable, setUnavailable] = useState(false);

    const { answer: options } = useKeptAnswer<CaseCreateOptions>("/cases/options", { freshMs: 5 * 60_000 });
    const choices = (rows: unknown): any[] => (Array.isArray(rows) ? rows : []);
    const [statuses, priorities, types, queues] = [choices(options?.statuses), choices(options?.priorities), choices(options?.types), choices(options?.queues)];
    const { rows: users } = useKeptSetup<any>("/users");
    const [pane, setPane] = useState<ConversationPane>("chat");

    const [commentBody, setCommentBody] = useState("");
    const [commentInternal, setCommentInternal] = useState(true);
    const [commentSubmitting, setCommentSubmitting] = useState(false);

    const [assignOpen, setAssignOpen] = useState(false);
    const [assignUserId, setAssignUserId] = useState("");
    const [assignReason, setAssignReason] = useState("");
    const [assignSubmitting, setAssignSubmitting] = useState(false);

    const [slaBusy, setSlaBusy] = useState(false);
    const [suggestedArticles, setSuggestedArticles] = useState<any[]>([]);
    // "Was this helpful?" per suggested article: "sending" while posting, "sent" once recorded.
    const [articleFeedback, setArticleFeedback] = useState<Record<string, "sending" | "sent">>({});
    const { rows: macros } = useKeptSetup<any>("/case-macros");
    const [macroApplying, setMacroApplying] = useState(false);
    const attachmentInput = useRef<HTMLInputElement>(null);
    const [attachments, setAttachments] = useState<any[]>([]);
    const [attachmentUploading, setAttachmentUploading] = useState(false);

    const shown = useRef(!!record);
    const latestFetch = useRef<() => Promise<void>>(async () => undefined);
    const fetchCase = useCallback(async () => {
        setLoading(true);
        setFetchError(null);
        try {
            const { askedAt, answer: data } = await readUntouched(() => apiFetch<any>(`/cases/${params.id}`), (found) => (found ? [found] : []));
            shown.current = !!data;
            setUnavailable(!data);
            setRecord(data ?? null);
            if (data) keep("record", `CASE:${params.id}`, data, askedAt);
        } catch (error: any) {
            if (NOT_FOUND_STATUS.has(error?.status)) { setUnavailable(true); setRecord(null); }
            // The case that is there stays, and it is said that it may be old.
            else if (shown.current) toast.error("The case couldn't be refreshed. What you see may be out of date.", { id: `refresh:${params.id}`, action: { label: "Try again", onClick: () => void latestFetch.current() } });
            else setFetchError("The case couldn't be loaded.");
        } finally {
            setLoading(false);
        }
    }, [params.id]);

    useEffect(() => {
        latestFetch.current = fetchCase;
        fetchCase();
        apiFetch<any[]>(`/cases/${params.id}/suggested-articles`).then((data) => setSuggestedArticles(Array.isArray(data) ? data : [])).catch(() => undefined);
        apiFetch<any[]>(`/cases/${params.id}/attachments`).then((data) => setAttachments(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, [fetchCase, params.id]);

    const toggleSla = async () => {
        setSlaBusy(true);
        try {
            const updated = await apiFetch<any>(`/cases/${params.id}/sla/${record.slaPausedAt ? "resume" : "pause"}`, { method: "POST" });
            setRecord((prev: any) => ({ ...prev, ...updated }));
            toast.success(record.slaPausedAt ? "SLA resumed" : "SLA paused");
        } catch (error: any) {
            toast.error(error?.message || "The SLA couldn't be updated");
        } finally {
            setSlaBusy(false);
        }
    };

    const applyMacro = async (macroId: string) => {
        setMacroApplying(true);
        try {
            const outcome = await apiFetch<any>(`/cases/${params.id}/apply-macro`, { method: "POST", body: JSON.stringify({ macroId }) });
            toast.success(outcome?.sent?.pendingApproval ? "Macro applied. The reply is waiting for approval." : "Macro applied");
            void fetchCase();
        } catch (error: any) {
            toast.error(error?.message || "The macro couldn't be applied");
        } finally {
            setMacroApplying(false);
        }
    };

    const uploadAttachment = async (file: File) => {
        setAttachmentUploading(true);
        try {
            const base64 = await new Promise<string>((resolve, reject) => {
                const reader = new FileReader();
                reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
                reader.onerror = reject;
                reader.readAsDataURL(file);
            });
            const created = await apiFetch<any>(`/cases/${params.id}/attachments`, {
                method: "POST",
                body: JSON.stringify({ filename: file.name, contentType: file.type, base64 }),
            });
            setAttachments((prev) => [{ ...created, createdAt: new Date().toISOString() }, ...prev]);
            toast.success("File added");
        } catch (error: any) {
            toast.error(error?.message || "The file couldn't be uploaded");
        } finally {
            setAttachmentUploading(false);
        }
    };

    const userById = new Map(users.map((u) => [u.id, u]));

    // Status and priority change as soon as they're picked; the toast offers Undo (UI/UX plan §5.15).
    const handleFieldChange = async (patch: Record<string, unknown>, undo = true) => {
        const previous = Object.fromEntries(Object.keys(patch).map((key) => [key, record?.[key] ?? null]));
        try {
            const updated = await apiFetch<any>(`/cases/${params.id}`, { method: "PATCH", body: JSON.stringify(patch) });
            setRecord((prev: any) => ({ ...prev, ...updated }));
            const what = "statusId" in patch
                ? `Status: ${statuses.find((status) => status.id === patch.statusId)?.name ?? "changed"}`
                : "priorityId" in patch
                    ? `Priority: ${priorities.find((priority) => priority.id === patch.priorityId)?.name ?? "changed"}`
                    : "Case updated";
            toast.success(what, undo ? { action: { label: "Undo", onClick: () => handleFieldChange(previous, false) } } : undefined);
        } catch (error: any) {
            toast.error(error?.message || "The case couldn't be updated");
        }
    };

    // A suggested article goes into the comment box as an answer, for the agent to edit.
    const insertArticle = (article: { title: string; body?: string | null }) => {
        setCommentBody((current) => [current.trim(), article.body?.trim() || article.title].filter(Boolean).join("\n\n"));
        setCommentInternal(false);
        setPane("chat");
        window.setTimeout(() => document.getElementById("case-comment")?.focus(), 0);
        toast.success("Article added to the comment box");
    };

    const sendArticleFeedback = async (articleId: string, isHelpful: boolean) => {
        setArticleFeedback((current) => ({ ...current, [articleId]: "sending" }));
        try {
            await apiFetch(`/knowledge-base/articles/${articleId}/feedback`, { method: "POST", body: JSON.stringify({ isHelpful, caseId: params.id }) });
            setArticleFeedback((current) => ({ ...current, [articleId]: "sent" }));
        } catch (error: any) {
            setArticleFeedback((current) => {
                const next = { ...current };
                delete next[articleId];
                return next;
            });
            toast.error(error?.message || "Your feedback couldn't be saved");
        }
    };

    const handleAddComment = async () => {
        if (!commentBody.trim()) return;
        setCommentSubmitting(true);
        try {
            await apiFetch(`/cases/${params.id}/comments`, { method: "POST", body: JSON.stringify({ body: commentBody.trim(), isInternal: commentInternal }) });
            setCommentBody("");
            toast.success(commentInternal ? "Note saved" : record?.portalName ? "Answered on the portal" : "Saved, not sent");
            void fetchCase();
        } catch (error: any) {
            toast.error(error?.message || "The comment couldn't be added");
        } finally {
            setCommentSubmitting(false);
        }
    };

    const handleAssign = async () => {
        if (!assignUserId || !assignReason.trim()) {
            toast.error("Choose a person and enter a reason");
            return;
        }
        setAssignSubmitting(true);
        try {
            const updated = await apiFetch<any>(`/cases/${params.id}/assign`, {
                method: "POST",
                body: JSON.stringify({ newOwnerId: assignUserId, reason: assignReason.trim() }),
            });
            setAssignOpen(false);
            setAssignUserId("");
            setAssignReason("");
            const newOwner = userById.get(assignUserId);
            const name = personName(newOwner, null);
            if (updated?.viewerCanOpen === false) {
                toast.success(name ? `Case assigned to ${name}` : "Case assigned", { description: "It isn't in your list any more." });
                router.push("/dashboard/cases");
                return;
            }
            toast.success(name ? `Case assigned to ${name}` : "Case assigned");
            fetchCase();
        } catch (error: any) {
            toast.error(error?.message || "The case couldn't be assigned");
        } finally {
            setAssignSubmitting(false);
        }
    };

    const back = (
        <button type="button" onClick={goBack} aria-label="Back to cases" className="mb-1 inline-flex min-h-6 items-center gap-1 rounded-sm text-sm text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <ArrowLeft className="size-4" aria-hidden />Cases
        </button>
    );
    if (loading && !record) return <ConversationPage back={back}><ConversationLoading label="Loading the case" /></ConversationPage>;
    if (unavailable) {
        return (
            <ErrorState
                kind="permission"
                title="Case not found"
                description="It may have been deleted, or you may not have access to it. A case is open to its owner, its queue, people who can open its lead, and admins."
                action={<Button variant="outline" asChild><Link href="/dashboard/cases">Back to cases</Link></Button>}
            />
        );
    }
    if (!record) return <ErrorState description={fetchError ?? "The case couldn't be loaded."} onRetry={fetchCase} />;

    const ownershipWarning = reassignWarning(record.viewerAccess, assignUserId, user?.id, userById.get(assignUserId)?.name);
    const authorName = (authorId: string | null) => personName(userById.get(authorId), authorId ? "Former user" : "System");

    const owner = personName(userById.get(record.ownerId), null);
    const priority = priorities.find((entry) => entry.id === record.priorityId)?.name ?? null;
    const deadline = nextCaseDeadline(record);
    const nameOf = (list: any[], id: string | null) => list.find((entry) => entry.id === id)?.name ?? null;
    const pickFile = () => attachmentInput.current?.click();

    return (
        <ConversationPage back={back}>
            <ConversationShell
                pane={pane} onPane={setPane} chatLabel="Conversation" switchLabel="Part of the case"
                header={(
                    <ConversationHeading
                        code={`#${record.caseNumber}`} title={record.subject}
                        facts={<>
                            <StatusSelect
                                ariaLabel="Status" value={record.statusId ?? ""} options={statuses.map((status) => status.id)} onChange={(statusId) => handleFieldChange({ statusId })}
                                display={(id) => { const status = statuses.find((entry) => entry.id === id); return { label: status?.name ?? "Status unavailable", tone: caseStatusTone(status) }; }}
                            />
                            {priority ? <Badge tone={casePriorityTone(priority)}><span className="sr-only">Priority: </span>{priority}</Badge> : null}
                            <span className="inline-flex min-w-0 items-center gap-1.5" title={owner ? `Owner: ${owner}` : undefined}><PersonAvatar name={owner} size="sm" /><span className={owner ? "truncate" : "text-muted-foreground"}>{owner ?? "Unassigned"}</span></span>
                            {record.slaPausedAt ? <Badge tone="warning"><Pause aria-hidden />SLA paused</Badge> : deadline ? <SlaBadge due={deadline.at} label={`${deadline.what} due`} /> : null}
                        </>}
                        actions={<>
                            {tickets.canRaise ? <Button variant="outline" size="sm" className="max-sm:hidden" onClick={tickets.raise}><TicketCheck aria-hidden />Raise ticket</Button> : null}
                            <Button variant="outline" size="sm" className="max-sm:hidden" onClick={() => setAssignOpen(true)}><UserCog aria-hidden />Assign</Button>
                        </>}
                        cornerOnPhone
                        corner={(
                            <DropdownMenu>
                                <DropdownMenuTrigger asChild><Button size="icon-sm" variant="ghost" aria-label="More actions"><MoreHorizontal className="size-4" /></Button></DropdownMenuTrigger>
                                <DropdownMenuContent align="end">
                                    <DropdownMenuItem onSelect={() => setAssignOpen(true)}>Assign</DropdownMenuItem>
                                    {tickets.canRaise ? <DropdownMenuItem onSelect={tickets.raise}>Raise ticket</DropdownMenuItem> : null}
                                </DropdownMenuContent>
                            </DropdownMenu>
                        )}
                    />
                )}
                chat={<>
                    <CaseConversation key={record.id} record={record} meId={user?.id ?? ""} authorName={authorName} />
                    <CaseComposer
                        record={record} body={commentBody} onBody={setCommentBody} internal={commentInternal} onInternal={setCommentInternal}
                        saving={commentSubmitting} onSave={handleAddComment} onEmailed={() => { setCommentBody(""); void fetchCase(); }}
                        macros={macros} applying={macroApplying} onMacro={applyMacro} uploading={attachmentUploading} onFile={pickFile}
                    />
                </>}
                details={(
                    <CaseSide
                        articleCount={suggestedArticles.length} fileCount={attachments.length}
                        details={(
                            <CaseDetails
                                record={record} ownerName={owner} typeName={nameOf(types, record.typeId)} queueName={nameOf(queues, record.queueId)}
                                priorities={priorities} onPriority={(priorityId) => handleFieldChange({ priorityId })} slaBusy={slaBusy} onSla={toggleSla} tickets={tickets}
                            />
                        )}
                        articles={<CaseArticles articles={suggestedArticles} feedback={articleFeedback} onFeedback={sendArticleFeedback} onInsert={insertArticle} />}
                        files={<CaseFiles files={attachments} uploading={attachmentUploading} onAdd={pickFile} />}
                        history={<CaseHistory caseId={record.id} updatedAt={record.updatedAt} />}
                    />
                )}
            />
            <input
                ref={attachmentInput} type="file" className="sr-only" tabIndex={-1} aria-hidden disabled={attachmentUploading}
                onChange={(event) => { const file = event.target.files?.[0]; if (file) void uploadAttachment(file); event.target.value = ""; }}
            />
            {tickets.element}
            <StandardDialog
                open={assignOpen}
                onClose={() => setAssignOpen(false)}
                title="Assign case"
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setAssignOpen(false)}>Cancel</Button>
                        <Button onClick={handleAssign} disabled={assignSubmitting || !assignUserId || !assignReason.trim()}>
                            {assignSubmitting ? "Saving…" : "Assign"}
                        </Button>
                    </>
                }
            >
                <div className="space-y-3">
                    <div className="space-y-1.5">
                        <Label htmlFor="case-new-owner">New owner</Label>
                        <Select value={assignUserId} onValueChange={setAssignUserId}>
                            <SelectTrigger id="case-new-owner" className="w-full" aria-describedby={ownershipWarning ? "case-new-owner-warning" : undefined}><SelectValue placeholder="Choose a person" /></SelectTrigger>
                            <SelectContent>
                                {users.map((u) => <SelectItem key={u.id} value={u.id}>{u.name || u.email || "User"}</SelectItem>)}
                            </SelectContent>
                        </Select>
                        {ownershipWarning ? <p id="case-new-owner-warning" role="status" className="rounded-md bg-status-warning px-3 py-2 text-xs text-status-warning-foreground">{ownershipWarning}</p> : null}
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="case-assign-reason">Reason</Label>
                        <Textarea id="case-assign-reason" rows={2} value={assignReason} onChange={(e) => setAssignReason(e.target.value)} placeholder="Why does this person get the case?" />
                    </div>
                </div>
            </StandardDialog>
        </ConversationPage>
    );
}
