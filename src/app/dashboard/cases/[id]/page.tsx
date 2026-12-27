"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { SlaBadge } from "@/components/cases/sla-badge";
import { reassignWarning } from "@/components/cases/case-visibility";
import { BookOpen, History, LifeBuoy, Lock, MessageSquare, Pause, Paperclip, Play, Sparkles, ThumbsDown, ThumbsUp, UserCog } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { PageSkeleton } from "@/components/common/skeletons";
import { ErrorState } from "@/components/common/error-state";
import { formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { COMMENT_DELIVERY_LABELS, type CommentDelivery } from "@/lib/case-comment-delivery";
import { CaseEmailAnswer } from "@/components/cases/case-email-answer";
import { DetailPageHeader } from "@/components/detail-shell/detail-page-header";
import { HistoryCard } from "@/components/governance/history-card";
import { CaseRatingCard } from "@/components/cases/case-rating-card";
import { useBackToList } from "@/hooks/use-back-to-list";
import { useRecordTitle } from "@/components/app-states/page-title";
import { PhoneText } from "@/components/common/phone-text";
import type { CaseCreateOptions } from "@/lib/case-defaults";
import { humanizeEnum, statusLabel } from "@/lib/display/status";
import { useAuth } from "@/providers/auth-provider";
import { personName } from "@/lib/person-name";

const NOT_FOUND_STATUS = new Set([403, 404]);
// A long conversation shows ten comments at a time (owner, 23 Dec 2026: no list should be a long scroll).
const COMMENTS_PER_PAGE = 10;
const SIDE_LIST_PAGE = 5;
const NONE: any[] = [];

function channelLabel(channel: unknown) {
    return String(channel ?? "").toUpperCase() === "WHATSAPP" ? "WhatsApp" : humanizeEnum(channel);
}

export default function CaseDetailPage() {
    const params = useParams<{ id: string }>();
    const router = useRouter();
    const goBack = useBackToList("/dashboard/cases");
    const { user } = useAuth();
    const [record, setRecord] = useState<any>(null);
    useRecordTitle(record ? [record.caseNumber ? `#${record.caseNumber}` : "", record.subject].filter(Boolean).join(" ") : null);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    // Missing and not theirs look the same (the server doesn't say which).
    const [unavailable, setUnavailable] = useState(false);

    const [statuses, setStatuses] = useState<any[]>([]);
    const [priorities, setPriorities] = useState<any[]>([]);
    const [users, setUsers] = useState<any[]>([]);

    const [commentBody, setCommentBody] = useState("");
    const [commentInternal, setCommentInternal] = useState(true);
    const [commentSubmitting, setCommentSubmitting] = useState(false);

    const [assignOpen, setAssignOpen] = useState(false);
    const [assignUserId, setAssignUserId] = useState("");
    const [assignReason, setAssignReason] = useState("");
    const [assignSubmitting, setAssignSubmitting] = useState(false);

    const [slaBusy, setSlaBusy] = useState(false);
    const [suggestedArticles, setSuggestedArticles] = useState<any[]>([]);
    const [openArticleId, setOpenArticleId] = useState<string | null>(null);
    // "Was this helpful?" per suggested article: "sending" while posting, "sent" once recorded.
    const [articleFeedback, setArticleFeedback] = useState<Record<string, "sending" | "sent">>({});
    const [macros, setMacros] = useState<any[]>([]);
    const [selectedMacroId, setSelectedMacroId] = useState("");
    const [macroApplying, setMacroApplying] = useState(false);
    const [historyOpen, setHistoryOpen] = useState(false);
    const attachmentInput = useRef<HTMLInputElement>(null);
    const [history, setHistory] = useState<any>(null);
    const [attachments, setAttachments] = useState<any[]>([]);
    const [attachmentUploading, setAttachmentUploading] = useState(false);

    const fetchCase = useCallback(async () => {
        setLoading(true);
        setFetchError(null);
        try {
            const data = await apiFetch<any>(`/cases/${params.id}`);
            setUnavailable(!data);
            setRecord(data ?? null);
        } catch (error: any) {
            if (NOT_FOUND_STATUS.has(error?.status)) { setUnavailable(true); setRecord(null); }
            else setFetchError("The case couldn't be loaded.");
        } finally {
            setLoading(false);
        }
    }, [params.id]);

    useEffect(() => {
        fetchCase();
        apiFetch<CaseCreateOptions>("/cases/options").then((data) => {
            setStatuses(Array.isArray(data?.statuses) ? data.statuses : []);
            setPriorities(Array.isArray(data?.priorities) ? data.priorities : []);
        }).catch(() => undefined);
        apiFetch<any[]>("/users").then((data) => setUsers(Array.isArray(data) ? data : [])).catch(() => undefined);
        apiFetch<any[]>("/case-macros").then((data) => setMacros(Array.isArray(data) ? data : [])).catch(() => undefined);
        apiFetch<any[]>(`/cases/${params.id}/suggested-articles`).then((data) => setSuggestedArticles(Array.isArray(data) ? data : [])).catch(() => undefined);
        apiFetch<any[]>(`/cases/${params.id}/attachments`).then((data) => setAttachments(Array.isArray(data) ? data : [])).catch(() => undefined);
    }, [fetchCase, params.id]);

    const loadHistory = () => {
        setHistoryOpen((open) => !open);
        if (!history) {
            apiFetch<any>(`/cases/${params.id}/communication-history`).then(setHistory).catch(() => {
                setHistoryOpen(false);
                toast.error("The communication history couldn't be loaded");
            });
        }
    };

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

    const applyMacro = async () => {
        if (!selectedMacroId) return;
        setMacroApplying(true);
        try {
            const outcome = await apiFetch<any>(`/cases/${params.id}/apply-macro`, { method: "POST", body: JSON.stringify({ macroId: selectedMacroId }) });
            toast.success(outcome?.sent?.pendingApproval ? "Macro applied. The reply is waiting for approval." : "Macro applied");
            fetchCase().then(() => setShowNewest(true));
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

    const comments: any[] = record?.comments ?? NONE;
    const assignmentLog: any[] = record?.assignmentLog ?? NONE;
    const commentPages = usePagedList(comments, COMMENTS_PER_PAGE, params.id);
    const attachmentPages = usePagedList(attachments, SIDE_LIST_PAGE, params.id);
    const assignmentPages = usePagedList(assignmentLog, SIDE_LIST_PAGE, params.id);
    // Comments read oldest to newest, so the list opens on its last page, and goes there again when
    // a comment was just added. (Adjusting state while rendering: nothing is painted in between.)
    const [showNewest, setShowNewest] = useState(true);
    if (showNewest && record) {
        setShowNewest(false);
        if (commentPages.page !== commentPages.pages - 1) commentPages.setPage(commentPages.pages - 1);
    }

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
            toast.success(commentInternal ? "Note saved" : "Saved, not sent");
            fetchCase().then(() => setShowNewest(true));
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
                toast.success(name ? `Case reassigned to ${name}` : "Case reassigned", { description: "It isn't in your list any more." });
                router.push("/dashboard/cases");
                return;
            }
            toast.success(name ? `Case reassigned to ${name}` : "Case reassigned");
            fetchCase();
        } catch (error: any) {
            toast.error(error?.message || "The case couldn't be reassigned");
        } finally {
            setAssignSubmitting(false);
        }
    };

    if (loading && !record) return <div className="p-4"><PageSkeleton /></div>;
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

    return (
        <div className="mx-auto min-w-0 max-w-[1400px]">
            <DetailPageHeader
                onBack={goBack}
                backLabel="Back to cases"
                title={record.subject}
                meta={<><span className="shrink-0 text-sm text-muted-foreground">Case #{record.caseNumber}</span><Badge tone="neutral">{statuses.find((status) => status.id === record.statusId)?.name || "Status unavailable"}</Badge></>}
                quickActions={<Button variant="outline" size="sm" onClick={() => setAssignOpen(true)}><UserCog className="size-4" />Reassign</Button>}
            />
                    {/* The requester and what the case is about, in one place and never folded away on a phone. */}
                    {record.requesterName || record.requesterEmail || record.requesterPhone || record.relatedLeadId || record.relatedOpportunityId ? (
                        <dl aria-label="Requester" className="mb-4 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1 text-sm">
                            {record.requesterName ? <div className="flex min-w-0 gap-1.5"><dt className="text-muted-foreground">Requester</dt><dd className="break-words font-medium">{record.requesterName}</dd></div> : null}
                            {record.requesterPhone ? <div className="flex gap-1.5"><dt className="text-muted-foreground">Phone</dt><dd><PhoneText value={record.requesterPhone} /></dd></div> : null}
                            {record.requesterEmail ? <div className="flex min-w-0 gap-1.5"><dt className="text-muted-foreground">Email</dt><dd className="break-all">{record.requesterEmail}</dd></div> : null}
                            {record.openLeadId ? <div><dt className="sr-only">Lead</dt><dd><Link href={`/dashboard/leads/${record.openLeadId}`} className="text-primary hover:underline">Open lead</Link></dd></div> : null}
                            {record.relatedOpportunityId ? <div><dt className="sr-only">Opportunity</dt><dd><Link href={`/dashboard/opportunities/${record.relatedOpportunityId}`} className="text-primary hover:underline">Open opportunity</Link></dd></div> : null}
                        </dl>
                    ) : null}

            {/* Status, priority, owner and the deadlines as one block across the page (UI review 23 Dec 2026, L9). */}
            <Card className="mb-4 flex min-w-0 flex-row flex-wrap items-start gap-x-6 gap-y-3 p-3">
                <div className="w-full space-y-1 sm:w-44">
                    <Label htmlFor="case-status" className="text-xs text-muted-foreground">Status</Label>
                    <Select value={record.statusId} onValueChange={(value) => handleFieldChange({ statusId: value })}>
                        <SelectTrigger id="case-status" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            {statuses.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </div>
                <div className="w-full space-y-1 sm:w-40">
                    <Label htmlFor="case-priority" className="text-xs text-muted-foreground">Priority</Label>
                    <Select value={record.priorityId} onValueChange={(value) => handleFieldChange({ priorityId: value })}>
                        <SelectTrigger id="case-priority" className="w-full"><SelectValue /></SelectTrigger>
                        <SelectContent>
                            {priorities.map((p) => <SelectItem key={p.id} value={p.id}>{p.name}</SelectItem>)}
                        </SelectContent>
                    </Select>
                </div>
                <div className="min-w-0 max-w-full space-y-1 sm:max-w-52">
                    <p className="text-xs text-muted-foreground">Owner</p>
                    <div className="flex min-h-8 flex-wrap items-center gap-2">
                        <span className="min-w-0 break-words text-sm font-medium">{personName(userById.get(record.ownerId), "Unassigned")}</span>
                        {/* Wider screens have Reassign in the header. */}
                        <Button variant="outline" size="sm" className="md:hidden" onClick={() => setAssignOpen(true)}>
                            <UserCog className="size-4" />
                            Reassign
                        </Button>
                    </div>
                </div>
                <dl className="grid min-w-0 grid-cols-[auto_minmax(0,1fr)] items-center gap-x-3 gap-y-1 text-xs">
                    <dt className="text-muted-foreground">First response</dt>
                    <dd className="flex min-h-6 items-center"><SlaBadge due={record.firstResponseDueAt} resolvedAt={record.firstRespondedAt ?? record.resolvedAt} /></dd>
                    <dt className="text-muted-foreground">Resolution</dt>
                    <dd className="flex min-h-6 items-center"><SlaBadge due={record.resolutionDueAt} resolvedAt={record.resolvedAt} /></dd>
                </dl>
                <div className="min-w-0 space-y-1 text-xs">
                    <div className="flex min-h-6 flex-wrap items-center gap-2">
                        {record.slaPausedAt ? (
                            <Badge variant="outline" className="gap-1"><Pause className="size-3" />SLA paused</Badge>
                        ) : (
                            <span className="text-muted-foreground">SLA running</span>
                        )}
                        <Button variant="outline" size="xs" onClick={toggleSla} disabled={slaBusy}>
                            {record.slaPausedAt ? <Play className="size-3.5" /> : <Pause className="size-3.5" />}
                            {record.slaPausedAt ? "Resume" : "Pause"}
                        </Button>
                    </div>
                    {record.escalatedAt && <p className="text-destructive">Escalated {formatWorkspaceRelativeTime(record.escalatedAt)}</p>}
                </div>
            </Card>

            <div className="grid items-start gap-4 lg:grid-cols-[minmax(0,1fr)_320px]">
                <div className="min-w-0 space-y-4">
                    {record.description && (
                        <Card className="gap-1 p-4">
                            <p className="text-sm font-bold">Description</p>
                            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm">{record.description}</p>
                        </Card>
                    )}

                    <Card className="gap-0 p-4">
                        <div className="mb-2 flex flex-wrap items-center gap-2">
                            <MessageSquare className="size-4 text-muted-foreground" />
                            <p className="text-sm font-bold">Comments</p>
                            {comments.length ? <span className="text-xs text-muted-foreground tabular-nums">{comments.length}</span> : null}
                            {macros.length > 0 && (
                                <div className="ml-auto flex min-w-0 items-center gap-2">
                                    <Select value={selectedMacroId} onValueChange={setSelectedMacroId}>
                                        <SelectTrigger aria-label="Macro" className="w-52 max-w-full"><SelectValue placeholder="Apply a macro…" /></SelectTrigger>
                                        <SelectContent>
                                            {macros.map((macro) => <SelectItem key={macro.id} value={macro.id}>{macro.name}</SelectItem>)}
                                        </SelectContent>
                                    </Select>
                                    <Button variant="outline" size="sm" onClick={applyMacro} disabled={!selectedMacroId || macroApplying}>
                                        <Sparkles className="size-3.5" />
                                        Apply
                                    </Button>
                                </div>
                            )}
                        </div>
                        {comments.length === 0 ? (
                            <p className="text-sm text-muted-foreground">No comments yet.</p>
                        ) : (
                            <>
                                {/* Oldest to newest, ten at a time; the page opens on the newest. */}
                                <ListPager paging={commentPages} label="Comments" className="mb-2" />
                                <ul className="divide-y rounded-md border">
                                    {commentPages.items.map((comment: any) => (
                                        <li key={comment.id} className={cn("px-3 py-1.5", comment.isInternal && "bg-muted/40")}>
                                            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                                                <span className="text-xs font-bold">{authorName(comment.authorId)}</span>
                                                <span className="text-xs text-muted-foreground" title={formatWorkspaceDateTime(comment.createdAt)}>{formatWorkspaceRelativeTime(comment.createdAt)}</span>
                                                {comment.isInternal ? (
                                                    <Badge variant="outline" className="ml-auto gap-1 text-xs">
                                                        <Lock className="size-3" />
                                                        Internal
                                                    </Badge>
                                                ) : comment.delivery ? (
                                                    <span className="ml-auto text-xs text-muted-foreground">{COMMENT_DELIVERY_LABELS[comment.delivery as CommentDelivery]}</span>
                                                ) : null}
                                            </div>
                                            <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-sm">{comment.body}</p>
                                        </li>
                                    ))}
                                </ul>
                            </>
                        )}
                        <div className="mt-3 space-y-2">
                            <Textarea id="case-comment" aria-label="Comment" rows={2} placeholder="Add a comment…" value={commentBody} aria-describedby={commentInternal ? undefined : "case-comment-help"} onChange={(e) => setCommentBody(e.target.value)} />
                            {commentInternal ? null : (
                                <p id="case-comment-help" role="status" className="text-xs text-muted-foreground">
                                    {record.openLeadId ? "“Email this answer” sends it to the lead and keeps it here. “Save without sending” only saves it." : "This is saved on the case, not sent to the requester."}
                                    {record.firstRespondedAt ? "" : " A saved answer counts as the first reply, because you may have answered by phone."}
                                </p>
                            )}
                            <div className="flex flex-wrap items-center justify-between gap-2">
                                <label className="flex items-center gap-2 text-sm">
                                    <Checkbox checked={commentInternal} onCheckedChange={(checked) => setCommentInternal(!!checked)} />
                                    Internal note
                                </label>
                                <div className="flex flex-wrap items-center gap-2">
                                    {!commentInternal && record.openLeadId ? <CaseEmailAnswer record={record} text={commentBody} onSent={() => { setCommentBody(""); fetchCase(); }} /> : null}
                                    <Button size="sm" onClick={handleAddComment} disabled={commentSubmitting || !commentBody.trim()}>
                                        {commentSubmitting ? "Saving…" : commentInternal ? "Save note" : "Save without sending"}
                                    </Button>
                                </div>
                            </div>
                        </div>
                    </Card>
                </div>

                {/* Looked at now and then: beside the conversation on a wide screen, under it on a narrow one. */}
                <div className="flex min-w-0 flex-col gap-3">
                    <CaseRatingCard caseId={record.id} />

                    {suggestedArticles.length > 0 && (
                        <Card className="gap-2 p-4">
                            <div className="flex items-center gap-2">
                                <BookOpen className="size-4 text-muted-foreground" />
                                <p className="text-sm font-bold">Suggested articles</p>
                            </div>
                            {suggestedArticles.map((article) => {
                                const open = openArticleId === article.id;
                                return (
                                    <div key={article.id} className="rounded-md border p-2 text-sm">
                                        <button
                                            type="button"
                                            aria-expanded={open}
                                            aria-controls={`article-${article.id}`}
                                            onClick={() => setOpenArticleId(open ? null : article.id)}
                                            className="w-full rounded-sm text-left font-medium hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                                        >
                                            {article.title}
                                        </button>
                                        {open ? (
                                            <div id={`article-${article.id}`} className="mt-2 space-y-2">
                                                <p className="max-h-48 overflow-y-auto whitespace-pre-wrap text-xs text-muted-foreground">{article.body}</p>
                                                <Button size="sm" variant="outline" onClick={() => insertArticle(article)}>Insert in reply</Button>
                                                {articleFeedback[article.id] === "sent" ? (
                                                    <p role="status" className="text-xs text-muted-foreground">Thanks for the feedback</p>
                                                ) : (
                                                    <div role="group" aria-label={`Was ${article.title} helpful?`} className="flex flex-wrap items-center gap-1 text-xs text-muted-foreground">
                                                        <span className="mr-1">Was this helpful?</span>
                                                        <Button size="xs" variant="ghost" disabled={articleFeedback[article.id] === "sending"} onClick={() => sendArticleFeedback(article.id, true)}>
                                                            <ThumbsUp className="size-3.5" />Yes
                                                        </Button>
                                                        <Button size="xs" variant="ghost" disabled={articleFeedback[article.id] === "sending"} onClick={() => sendArticleFeedback(article.id, false)}>
                                                            <ThumbsDown className="size-3.5" />No
                                                        </Button>
                                                    </div>
                                                )}
                                            </div>
                                        ) : null}
                                    </div>
                                );
                            })}
                        </Card>
                    )}

                    <Card className="gap-2 p-4">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="flex items-center gap-2">
                                <Paperclip className="size-4 text-muted-foreground" />
                                <p className="text-sm font-bold">Attachments</p>
                            </div>
                            {/* A real button that opens the file picker, so it works from the keyboard (UI/UX plan §5.15). */}
                            <Button size="xs" variant="outline" isLoading={attachmentUploading} onClick={() => attachmentInput.current?.click()}>
                                <Paperclip className="size-3.5" />Add file
                            </Button>
                            <input
                                ref={attachmentInput}
                                type="file"
                                className="sr-only"
                                tabIndex={-1}
                                aria-hidden
                                disabled={attachmentUploading}
                                onChange={(e) => { const file = e.target.files?.[0]; if (file) uploadAttachment(file); e.target.value = ""; }}
                            />
                        </div>
                        {attachments.length === 0 ? (
                            <p className="text-sm text-muted-foreground">No attachments yet.</p>
                        ) : (
                            <div className="space-y-1">
                                {attachmentPages.items.map((attachment) => (
                                    <a
                                        key={attachment.id}
                                        href={`/api/case-attachments/${attachment.id}/download`}
                                        target="_blank"
                                        rel="noreferrer"
                                        className="block break-words text-sm text-primary [overflow-wrap:anywhere] hover:underline"
                                    >
                                        {attachment.filename}
                                    </a>
                                ))}
                                <ListPager paging={attachmentPages} label="Attachments" className="pt-1" />
                            </div>
                        )}
                    </Card>

                    <Card className="gap-2 p-4">
                        <p className="text-sm font-bold">Assignment history</p>
                        {assignmentLog.length === 0 ? (
                            <p className="text-sm text-muted-foreground">No assignment history yet.</p>
                        ) : (
                            <div className="space-y-1.5">
                                {assignmentPages.items.map((entry: any) => (
                                    <div key={entry.id} className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs">
                                        <span className="min-w-0 break-words">
                                            Assigned to <span className="font-semibold">{authorName(entry.assignedToId)}</span>
                                            {entry.reason ? ` — ${entry.reason}` : ""}
                                        </span>
                                        <span className="text-muted-foreground">{formatWorkspaceRelativeTime(entry.assignedAt)}</span>
                                    </div>
                                ))}
                                <ListPager paging={assignmentPages} label="Assignment history" className="pt-1" />
                            </div>
                        )}
                    </Card>

                    <Card className="gap-2 p-4">
                        <button type="button" aria-expanded={historyOpen} className="flex w-full items-center justify-between rounded-sm text-sm font-bold focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={loadHistory}>
                            <span className="flex items-center gap-2"><History className="size-4 text-muted-foreground" />Communication history</span>
                            <span className="text-xs font-normal text-muted-foreground">{historyOpen ? "Hide" : "Show"}</span>
                        </button>
                        {historyOpen && (
                            history ? (
                                <div className="space-y-2 text-xs">
                                    {history.previousCases?.length > 0 && (
                                        <div>
                                            <p className="font-semibold text-muted-foreground">Previous cases from this requester</p>
                                            {history.previousCases.map((prev: any) => (
                                                <Link key={prev.id} href={`/dashboard/cases/${prev.id}`} className="block text-primary hover:underline">#{prev.caseNumber} · {prev.subject}</Link>
                                            ))}
                                        </div>
                                    )}
                                    {[...(history.events ?? []), ...(history.outbox ?? [])].length === 0 ? (
                                        <p className="text-muted-foreground">No earlier messages found.</p>
                                    ) : (
                                        [...(history.events ?? []), ...(history.outbox ?? [])].slice(0, 20).map((item: any, index: number) => (
                                            <div key={item.id ?? index} className="flex flex-wrap items-center justify-between border-b pb-1">
                                                <span>{channelLabel(item.channel)} · {item.subject || statusLabel("delivery", item.eventType ?? item.status)}</span>
                                                <span className="text-muted-foreground">{formatWorkspaceRelativeTime(item.createdAt ?? item.occurredAt)}</span>
                                            </div>
                                        ))
                                    )}
                                    {history.leftOut ? <p className="text-muted-foreground">Messages of leads and other records you can&apos;t open are left out.</p> : null}
                                </div>
                            ) : (
                                <p className="text-xs text-muted-foreground">Loading…</p>
                            )
                        )}
                    </Card>

                    <HistoryCard entityType="CASE" entityId={record.id} refreshKey={record.updatedAt} />
                </div>
            </div>

            <StandardDialog
                open={assignOpen}
                onClose={() => setAssignOpen(false)}
                title="Reassign case"
                icon={<LifeBuoy className="size-5" />}
                maxWidth="xs"
                actions={
                    <>
                        <Button variant="ghost" onClick={() => setAssignOpen(false)}>Cancel</Button>
                        <Button onClick={handleAssign} disabled={assignSubmitting || !assignUserId || !assignReason.trim()}>
                            {assignSubmitting ? "Saving…" : "Reassign"}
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
                        <Label htmlFor="case-reassign-reason">Reason</Label>
                        <Textarea id="case-reassign-reason" rows={2} value={assignReason} onChange={(e) => setAssignReason(e.target.value)} placeholder="Why is this case being reassigned?" />
                    </div>
                </div>
            </StandardDialog>
        </div>
    );
}
