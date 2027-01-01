"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { AlertTriangle, History, ListFilter, Lock, Send, UserCheck } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { auditLogKeptText } from "@/lib/audit-log-period";
import { formatWorkspaceDate, formatWorkspaceDateTime, workspaceDateInputToIso } from "@/lib/date-format";
import { auditActionLabel, auditFieldChanges, auditHref, auditSentenceText, auditTypeLabel } from "@/lib/display/audit";
import { useAuth } from "@/providers/auth-provider";
import { PageHeader } from "@/components/layout/page-header";
import { AuditLogTable, REVIEW_LABELS, auditActor, useAuditPage, type AuditEntry, type AuditReviewStatus } from "@/components/audit/audit-log-table";
import { ListToolbar, type FilterChip } from "@/components/common/list-toolbar";
import { SavedFiltersMenu } from "@/components/common/saved-filters-menu";
import { DescriptionList } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { OptionSelect } from "@/components/communications/shared/option-select";
import { QueueExportButton } from "@/components/exports/queue-export-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

type AuditLogComment = { id: string; body: string; createdAt: string; authorName: string | null; authorEmail: string | null };
type Filters = { entityType: string; action: string; userId: string; reviewStatus: string; flagged: boolean; legalHold: boolean; privacy: boolean; dateFrom: string; dateTo: string };
type QuickView = "all" | "privacy" | "flagged" | "hold";
type Options = { people: Array<{ id: string; name: string }>; actions: string[]; entityTypes: string[]; /** Workspace admins only; null: no end date. */ keptForDays?: number | null };

const DEFAULT_FILTERS: Filters = { entityType: "", action: "", userId: "", reviewStatus: "", flagged: false, legalHold: false, privacy: false, dateFrom: "", dateTo: "" };
const QUICK_VIEWS: ReadonlyArray<{ value: QuickView; label: string }> = [
    { value: "all", label: "Everything" },
    { value: "privacy", label: "Privacy" },
    { value: "flagged", label: "Unusual" },
    { value: "hold", label: "Legal hold" },
];
const PRIVACY_TYPES = ["EXPORT_REQUEST", "COMMUNICATION_CONSENT", "COMMUNICATION_SUPPRESSION", "PRIVACY_REQUEST"];
const REVIEW_OPTIONS = (Object.keys(REVIEW_LABELS) as AuditReviewStatus[]).map((value) => ({ value, label: REVIEW_LABELS[value] }));

/** The start of the day after a yyyy-mm-dd day, so "To" includes that whole day. */
function dayAfterIso(day: string) {
    const next = new Date(`${day}T00:00:00Z`);
    if (Number.isNaN(next.getTime())) return null;
    next.setUTCDate(next.getUTCDate() + 1);
    return workspaceDateInputToIso(next.toISOString().slice(0, 10));
}

/** Stored values that read the same ("LEAD", "Lead") are one choice. A saved filter's value stays choosable. */
function choices(values: string[], label: (value: string) => string, selected: string) {
    const groups = new Map<string, string[]>();
    for (const value of values) groups.set(label(value), [...(groups.get(label(value)) ?? []), value]);
    const options = [...groups].map(([text, stored]) => ({ value: stored.sort().join(","), label: text })).sort((a, b) => a.label.localeCompare(b.label));
    if (selected && !options.some((option) => option.value === selected)) options.unshift({ value: selected, label: label(selected.split(",")[0]) });
    return options;
}

function queryFor(filters: Filters) {
    const params = new URLSearchParams();
    if (filters.privacy) params.set("category", "privacy");
    else if (filters.entityType) params.set("entityType", filters.entityType);
    if (filters.action) params.set("action", filters.action);
    if (filters.userId) params.set("userId", filters.userId);
    if (filters.reviewStatus) params.set("reviewStatus", filters.reviewStatus);
    if (filters.flagged) params.set("flagged", "true");
    if (filters.legalHold) params.set("legalHold", "true");
    const from = workspaceDateInputToIso(filters.dateFrom);
    const before = filters.dateTo ? dayAfterIso(filters.dateTo) : null;
    if (from) params.set("dateFrom", from);
    if (before) params.set("dateBefore", before);
    return params.toString();
}

/** The same filters for the export, in the shape the export reads. */
function exportFilters(filters: Filters) {
    const conditions: Array<{ field: string; operator: string; value: unknown }> = [];
    const types = filters.privacy ? PRIVACY_TYPES : filters.entityType.split(",").filter(Boolean);
    if (types.length) conditions.push({ field: "entityType", operator: "in", value: types });
    if (filters.action) conditions.push({ field: "action", operator: "in", value: filters.action.split(",") });
    if (filters.userId) conditions.push({ field: "userId", operator: "equals", value: filters.userId });
    if (filters.reviewStatus) conditions.push({ field: "reviewStatus", operator: "equals", value: filters.reviewStatus });
    const from = workspaceDateInputToIso(filters.dateFrom);
    const before = filters.dateTo ? dayAfterIso(filters.dateTo) : null;
    if (from) conditions.push({ field: "createdAt", operator: "gte", value: from });
    if (before) conditions.push({ field: "createdAt", operator: "less_than", value: before });
    return { ...(conditions.length ? { logic: "AND", conditions } : {}), flagged: filters.flagged || undefined, legalHold: filters.legalHold || undefined };
}

export default function AuditLogPage() {
    const { user } = useAuth();
    const isAdmin = !!(user?.isTenantAdmin || user?.isPlatformAdmin);
    const [filters, setFilters] = useState<Filters>(DEFAULT_FILTERS);
    const [paging, setPaging] = useState({ pageIndex: 0, pageSize: 25 });
    const [options, setOptions] = useState<Options>({ people: [], actions: [], entityTypes: [] });
    const [selected, setSelected] = useState<AuditEntry | null>(null);

    const query = useMemo(() => queryFor(filters), [filters]);
    const page = useAuditPage(query, paging.pageIndex, paging.pageSize);

    useEffect(() => {
        apiFetch<Options>("/governance/audit-logs/options").then((data) => setOptions({ people: data?.people ?? [], actions: data?.actions ?? [], entityTypes: data?.entityTypes ?? [], keptForDays: data?.keptForDays })).catch(() => undefined);
    }, []);

    const change = (patch: Partial<Filters>) => {
        setFilters((current) => ({ ...current, ...patch }));
        setPaging((current) => ({ ...current, pageIndex: 0 }));
    };
    const clear = () => change(DEFAULT_FILTERS);
    const quickView: QuickView = filters.privacy ? "privacy" : filters.flagged ? "flagged" : filters.legalHold ? "hold" : "all";
    const updateEntry = (id: string, patch: Partial<AuditEntry>) => {
        setSelected((current) => (current?.id === id ? { ...current, ...patch } : current));
        page.update(id, patch);
    };

    const people = options.people.map((person) => ({ value: person.id, label: person.name }));
    if (filters.userId && !people.some((person) => person.value === filters.userId)) people.unshift({ value: filters.userId, label: "A former user" });
    const actionOptions = choices(options.actions, auditActionLabel, filters.action);
    const typeOptions = choices(options.entityTypes, auditTypeLabel, filters.entityType);
    const nameOf = (list: Array<{ value: string; label: string }>, value: string) => list.find((option) => option.value === value)?.label ?? value;
    // What is filtered right now, each removable on its own (the quick views are not repeated here).
    const chips: FilterChip[] = [
        ...(filters.userId ? [{ id: "person", label: `Person: ${nameOf(people, filters.userId)}`, onRemove: () => change({ userId: "" }) }] : []),
        ...(filters.action ? [{ id: "action", label: `Action: ${nameOf(actionOptions, filters.action)}`, onRemove: () => change({ action: "" }) }] : []),
        ...(filters.entityType && !filters.privacy ? [{ id: "type", label: `Type: ${nameOf(typeOptions, filters.entityType)}`, onRemove: () => change({ entityType: "" }) }] : []),
        ...(filters.reviewStatus ? [{ id: "review", label: `Review: ${nameOf(REVIEW_OPTIONS, filters.reviewStatus)}`, onRemove: () => change({ reviewStatus: "" }) }] : []),
        ...(filters.dateFrom ? [{ id: "from", label: `From ${formatWorkspaceDate(workspaceDateInputToIso(filters.dateFrom) ?? filters.dateFrom)}`, onRemove: () => change({ dateFrom: "" }) }] : []),
        ...(filters.dateTo ? [{ id: "to", label: `To ${formatWorkspaceDate(workspaceDateInputToIso(filters.dateTo) ?? filters.dateTo)}`, onRemove: () => change({ dateTo: "" }) }] : []),
    ];

    return (
        <div className="min-w-0">
            <PageHeader
                title="Audit log"
                description="Who changed what, and when."
                meta={options.keptForDays === undefined ? undefined : auditLogKeptText(options.keptForDays)}
                actions={<QueueExportButton moduleName="AUDIT_LOGS" filters={exportFilters(filters)} label="Export" />}
            />
            <AuditLogTable
                page={page}
                {...paging}
                onPaginationChange={setPaging}
                onOpen={setSelected}
                isAdmin={isAdmin}
                showActor
                storageKey="audit-log"
                filtered={query !== ""}
                onClearFilters={clear}
                emptyTitle="Nothing recorded yet"
                emptyDescription="Changes people make in this workspace show here."
                toolbar={
                    // One line: the quick views, what is filtered, and a Filters button whose choices open beside it.
                    <ListToolbar
                        quickFilters={QUICK_VIEWS}
                        quickFilter={quickView}
                        onQuickFilterChange={(view) => change({ privacy: view === "privacy", flagged: view === "flagged", legalHold: view === "hold", ...(view === "privacy" ? { entityType: "" } : {}) })}
                        chips={chips}
                        onClearAll={clear}
                        actions={<>
                            <Popover>
                                <PopoverTrigger asChild>
                                    <Button variant="outline" size="sm"><ListFilter className="size-4" />Filters{chips.length ? <span className="rounded-full bg-muted px-1.5 text-xs tabular-nums">{chips.length}</span> : null}</Button>
                                </PopoverTrigger>
                                <PopoverContent align="end" className="w-[min(30rem,calc(100vw-2rem))] p-3">
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        <div className="space-y-1"><Label htmlFor="audit-filter-person">Person</Label><OptionSelect id="audit-filter-person" className="w-full" emptyLabel="Anyone" value={filters.userId} onValueChange={(userId) => change({ userId })} options={people} /></div>
                                        <div className="space-y-1"><Label htmlFor="audit-filter-action">Action</Label><OptionSelect id="audit-filter-action" className="w-full" emptyLabel="Any action" value={filters.action} onValueChange={(action) => change({ action })} options={actionOptions} /></div>
                                        {filters.privacy ? null : <div className="space-y-1"><Label htmlFor="audit-filter-type">Record type</Label><OptionSelect id="audit-filter-type" className="w-full" emptyLabel="Any record type" value={filters.entityType} onValueChange={(entityType) => change({ entityType })} options={typeOptions} /></div>}
                                        <div className="space-y-1"><Label htmlFor="audit-filter-review">Review</Label><OptionSelect id="audit-filter-review" className="w-full" emptyLabel="Any review status" value={filters.reviewStatus} onValueChange={(reviewStatus) => change({ reviewStatus })} options={REVIEW_OPTIONS} /></div>
                                        <div className="space-y-1"><Label htmlFor="audit-filter-from">From</Label><Input id="audit-filter-from" type="date" max={filters.dateTo || undefined} value={filters.dateFrom} onChange={(event) => change({ dateFrom: event.target.value })} /></div>
                                        <div className="space-y-1"><Label htmlFor="audit-filter-to">To</Label><Input id="audit-filter-to" type="date" min={filters.dateFrom || undefined} value={filters.dateTo} onChange={(event) => change({ dateTo: event.target.value })} /></div>
                                    </div>
                                </PopoverContent>
                            </Popover>
                            <SavedFiltersMenu module="AUDIT_LOGS" activeFilter={query ? filters : {}} onApply={(saved) => change({ ...DEFAULT_FILTERS, ...saved })} onClear={clear} />
                            {query && chips.length < 2 ? <Button variant="ghost" size="sm" onClick={clear}>Clear filters</Button> : null}
                        </>}
                    />
                }
            />
            {selected ? <EntryDialog key={selected.id} entry={selected} isAdmin={isAdmin} me={user} onChange={(patch) => updateEntry(selected.id, patch)} onClose={() => setSelected(null)} /> : null}
        </div>
    );
}

function EntryDialog({ entry, isAdmin, me, onChange, onClose }: { entry: AuditEntry; isAdmin: boolean; me: { id?: string; name?: string | null; email: string } | null; onChange: (patch: Partial<AuditEntry>) => void; onClose: () => void }) {
    const [note, setNote] = useState(entry.reviewNote || "");
    const [comments, setComments] = useState<AuditLogComment[] | null>(null);
    const [newComment, setNewComment] = useState("");
    const [busy, setBusy] = useState<"" | "review" | "hold" | "comment">("");
    const open = useRef(true);
    const changes = auditFieldChanges(entry.changes, entry.names);
    const href = auditHref(entry, { isAdmin });

    const loadComments = useCallback(async () => {
        const data = await apiFetch<AuditLogComment[]>(`/governance/audit-logs/${entry.id}/comments`).catch(() => []);
        if (open.current) setComments(Array.isArray(data) ? data : []);
    }, [entry.id]);
    useEffect(() => {
        open.current = true;
        void loadComments();
        return () => { open.current = false; };
    }, [loadComments]);

    const review = async (body: Record<string, unknown>, patch: Partial<AuditEntry>, done: string) => {
        setBusy("review");
        try {
            await apiFetch(`/governance/audit-logs/${entry.id}/review`, { method: "PATCH", body: JSON.stringify(body) });
            onChange(patch);
            toast.success(done);
        } catch (error: any) {
            toast.error(error?.message || "Couldn't save the review");
        } finally {
            setBusy("");
        }
    };
    const toggleHold = async () => {
        const legalHold = !entry.legalHold;
        setBusy("hold");
        try {
            await apiFetch(`/governance/audit-logs/${entry.id}/legal-hold`, { method: "PATCH", body: JSON.stringify({ legalHold }) });
            onChange({ legalHold });
            toast.success(legalHold ? "Kept on legal hold" : "Legal hold removed");
        } catch (error: any) {
            toast.error(error?.message || "Couldn't change the legal hold");
        } finally {
            setBusy("");
        }
    };
    const postComment = async () => {
        if (!newComment.trim() || busy) return;
        setBusy("comment");
        try {
            await apiFetch(`/governance/audit-logs/${entry.id}/comments`, { method: "POST", body: JSON.stringify({ body: newComment.trim() }) });
            setNewComment("");
            await loadComments();
        } catch (error: any) {
            toast.error(error?.message || "Couldn't add the comment");
        } finally {
            setBusy("");
        }
    };

    return (
        <StandardDialog
            open
            onClose={onClose}
            title={auditSentenceText(auditActor(entry), entry)}
            subtitle={formatWorkspaceDateTime(entry.createdAt, { seconds: true })}
            icon={<History className="size-4" />}
            maxWidth="md"
            actions={<>
                {href ? <Button variant="outline" asChild><Link href={href}>Open {entry.recordName ? "record" : "page"}</Link></Button> : null}
                <Button variant="outline" onClick={onClose}>Close</Button>
            </>}
        >
            <div className="flex flex-col gap-5 pb-1">
                {entry.flagged ? (
                    <div className="flex items-start gap-2 rounded-lg bg-status-warning p-3 text-sm text-status-warning-foreground">
                        <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0" />
                        <span>{entry.flagReason || "This looks unusual for this person."}</span>
                    </div>
                ) : null}

                <section aria-labelledby="audit-changes" className="space-y-2">
                    <h3 id="audit-changes" className="text-sm font-semibold">What changed</h3>
                    {changes.length ? (
                        <DescriptionList items={changes.map((change) => ({
                            label: change.label,
                            value: change.before === "—" ? change.after : <><span className="text-muted-foreground line-through">{change.before}</span> <span aria-hidden>→</span><span className="sr-only">changed to</span> {change.after}</>,
                        }))} />
                    ) : <p className="text-sm text-muted-foreground">No field changes were saved with this entry.</p>}
                </section>

                <section aria-labelledby="audit-review" className="space-y-3 border-t pt-4">
                    <h3 id="audit-review" className="text-sm font-semibold">Review</h3>
                    <div className="grid gap-3 sm:grid-cols-2">
                        <div className="space-y-1.5">
                            <Label htmlFor="audit-review-status">Status</Label>
                            <OptionSelect id="audit-review-status" value={entry.reviewStatus} disabled={busy === "review"} options={REVIEW_OPTIONS} onValueChange={(status) => review({ reviewStatus: status, reviewNote: note || null }, { reviewStatus: status as AuditReviewStatus, reviewNote: note }, "Review status saved")} />
                        </div>
                        <div className="space-y-1.5">
                            <p className="text-sm font-medium">Reviewer</p>
                            <div className="flex min-h-9 flex-wrap items-center gap-2">
                                <span className="text-sm">{entry.reviewer?.name || "Nobody yet"}</span>
                                {me?.id ? <Button variant="outline" size="sm" disabled={busy === "review"} onClick={() => review({ reviewerId: me.id, reviewStatus: "IN_REVIEW" }, { reviewer: { name: me.name || me.email, email: me.email }, reviewStatus: "IN_REVIEW" }, "Assigned to you")}><UserCheck className="size-3.5" />Assign to me</Button> : null}
                            </div>
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="audit-review-note">Review note</Label>
                        <Textarea id="audit-review-note" value={note} onChange={(event) => setNote(event.target.value)} rows={2} placeholder="What you found or decided" />
                        <Button size="sm" variant="outline" disabled={busy === "review" || note === (entry.reviewNote || "")} onClick={() => review({ reviewStatus: entry.reviewStatus, reviewNote: note || null }, { reviewNote: note }, "Note saved")}>Save note</Button>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                            <p className="text-sm font-medium">Legal hold</p>
                            <p className="text-sm text-muted-foreground">Keeps this entry when old audit entries are removed.</p>
                        </div>
                        <Button variant="outline" size="sm" onClick={toggleHold} disabled={busy === "hold"}><Lock className="size-3.5" />{entry.legalHold ? "Remove hold" : "Keep on hold"}</Button>
                    </div>
                </section>

                <section aria-labelledby="audit-comments" className="space-y-2 border-t pt-4">
                    <h3 id="audit-comments" className="text-sm font-semibold">Comments</h3>
                    {comments === null ? <p className="text-sm text-muted-foreground">Loading…</p> : comments.length === 0 ? <p className="text-sm text-muted-foreground">No comments yet.</p> : (
                        <ul className="divide-y">
                            {comments.map((comment) => (
                                <li key={comment.id} className="min-w-0 break-words py-2 text-sm">
                                    <p className="flex flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground"><span className="font-medium text-foreground">{comment.authorName || comment.authorEmail || "A former user"}</span><span>{formatWorkspaceDateTime(comment.createdAt)}</span></p>
                                    {comment.body}
                                </li>
                            ))}
                        </ul>
                    )}
                    <form className="flex gap-2" onSubmit={(event) => { event.preventDefault(); void postComment(); }}>
                        <Input aria-label="Add a comment" value={newComment} onChange={(event) => setNewComment(event.target.value)} placeholder="Add a comment" />
                        <Button type="submit" size="icon" aria-label="Post comment" disabled={busy === "comment" || !newComment.trim()}><Send className="size-4" /></Button>
                    </form>
                </section>

                <details className="border-t pt-4 text-sm">
                    <summary className="cursor-pointer font-medium">Technical details</summary>
                    <pre className="mt-2 max-w-full overflow-auto rounded-lg bg-muted p-3 font-mono text-xs">{JSON.stringify({ action: entry.action, recordType: entry.entityType, recordId: entry.entityId, changes: entry.changes, metadata: entry.metadata }, null, 2)}</pre>
                </details>
            </div>
        </StandardDialog>
    );
}
