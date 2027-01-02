"use client";

import { useEffect, useMemo, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { toast } from "sonner";
import { CheckCircle2, ExternalLink, Inbox, XCircle } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { PAGE_NARROW } from "@/components/layout/page-width";
import { PageHeader } from "@/components/layout/page-header";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { ListToolbar } from "@/components/common/list-toolbar";
import { useAskText, useConfirm } from "@/components/common/dialogs-provider";
import { TableSkeleton } from "@/components/common/skeletons";
import { useUrlState } from "@/hooks/use-url-state";
import { formatWorkspaceRelativeTime } from "@/lib/date-format";
import { formatCount } from "@/lib/display/format";
import { rejectReasonRequest, reviewHrefFor } from "@/lib/approval-inbox-ui";
import { canSeeApprovals } from "@/lib/navigation-access";
import { useAuth } from "@/providers/auth-provider";
import { MESSAGING_MOVED_HREF, templateReviewHref } from "@/app/dashboard/settings/messaging/channel-pages";

type ApprovalEntityType = "PAYOUT" | "CAMPAIGN" | "TEMPLATE" | "EXPORT_REQUEST" | "SCORING_MODEL_VERSION" | "PARTNER_CHANGE_REQUEST" | "POINTS_REVIEW";

type ApprovalInboxItem = {
    entityType: ApprovalEntityType;
    entityId: string;
    title: string;
    summary: string;
    requestedByName: string | null;
    requestedAt: string;
    canReject: boolean;
    // P3 WP-3O: engine email campaigns need a reason to reject and have their own review page.
    reasonRequired?: boolean;
    reviewHref?: string;
};

const TYPES: Record<ApprovalEntityType, { label: string; href: string }> = {
    PAYOUT: { label: "Payout", href: "/dashboard/payouts" },
    CAMPAIGN: { label: "Campaign", href: "/dashboard/communications/campaigns" },
    // Each channel's templates have their own page; an item's own channel picks it (templateReviewHref below).
    TEMPLATE: { label: "Message template", href: MESSAGING_MOVED_HREF },
    EXPORT_REQUEST: { label: "Export", href: "/dashboard/exports" },
    // Model versions are a tab of Lead scoring, which opens on Rules.
    SCORING_MODEL_VERSION: { label: "Scoring model", href: "/dashboard/settings/automation/lead-scoring?section=models" },
    PARTNER_CHANGE_REQUEST: { label: "Partner change", href: "/dashboard/settings/access/partners" },
    // Review opens the record the points were earned on; an activity has no page of its own.
    POINTS_REVIEW: { label: "Points", href: "" },
};

// My work › Approvals (UI/UX plan §5.17): one inbox for every request waiting on you, filterable
// by type, each with a link to where it's reviewed. Approving says what you're approving;
// rejecting asks for a reason (it was window.prompt): optional, except where the item requires one
// (engine email campaigns, P3 WP-3H/3O).
export default function ApprovalInboxPage() {
    const confirm = useConfirm();
    const askText = useAskText();
    const [items, setItems] = useState<ApprovalInboxItem[]>([]);
    const [loading, setLoading] = useState(true);
    const [fetchError, setFetchError] = useState<string | null>(null);
    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [type, setType] = useUrlState<string>("type", "all");
    // The API refuses everyone else, so the request isn't made for them (UI review 23 Dec 2026, B5).
    const { user } = useAuth();
    const allowed = canSeeApprovals(user as any);

    const fetchItems = async () => {
        setLoading(true);
        setFetchError(null);
        try {
            const data = await apiFetch<ApprovalInboxItem[]>("/approvals");
            setItems(Array.isArray(data) ? data : []);
        } catch {
            setFetchError("The approvals couldn't be loaded.");
        } finally {
            setLoading(false);
        }
    };
    useEffect(() => { if (allowed) fetchItems(); }, [allowed]);

    const decide = async (item: ApprovalInboxItem, decision: "APPROVE" | "REJECT") => {
        let comment: string | null = null;
        if (decision === "REJECT") {
            comment = await askText(rejectReasonRequest(item));
            if (comment === null) return;
        } else {
            const ok = await confirm({ title: `Approve ${item.title}?`, description: item.summary, confirmLabel: "Approve" });
            if (!ok) return;
        }
        const key = `${item.entityType}:${item.entityId}`;
        setBusyKey(key);
        try {
            await apiFetch("/approvals/decide", {
                method: "POST",
                body: JSON.stringify({ entityType: item.entityType, entityId: item.entityId, decision, comment: comment || undefined }),
            });
            toast.success(decision === "APPROVE" ? `Approved: ${item.title}` : `Rejected: ${item.title}`);
            setItems((current) => current.filter((i) => !(i.entityType === item.entityType && i.entityId === item.entityId)));
        } catch (error: any) {
            toast.error(error?.message || "Your decision couldn't be saved");
        } finally {
            setBusyKey(null);
        }
    };

    const counts = useMemo(() => {
        const result: Record<string, number> = { all: items.length };
        for (const item of items) result[item.entityType] = (result[item.entityType] ?? 0) + 1;
        return result;
    }, [items]);
    const typesPresent = (Object.keys(TYPES) as ApprovalEntityType[]).filter((key) => counts[key]);
    const visible = type === "all" ? items : items.filter((item) => item.entityType === type);

    if (user && !allowed) {
        return <div className={PAGE_NARROW}><PageHeader title="Approvals" /><ErrorState kind="permission" description="Approvals are for workspace admins, people who may approve email campaigns, and managers when your workspace gives points. A workspace admin can change this in Settings › Roles & permissions." /></div>;
    }
    return (
        <div className={PAGE_NARROW}>
            <PageHeader title="Approvals" meta={loading || fetchError ? undefined : <span className="tabular-nums">{formatCount(items.length)} waiting for you</span>} />

            {loading ? (
                <TableSkeleton rows={4} columns={1} hasToolbar={false} />
            ) : fetchError ? (
                <ErrorState description={fetchError} onRetry={fetchItems} />
            ) : items.length === 0 ? (
                <EmptyState icon={<Inbox />} title="Nothing waiting for you" description="Requests you may decide on appear here, such as campaigns, exports, payouts and points above the review limit." />
            ) : (
                <div className="space-y-3">
                    {typesPresent.length > 1 ? (
                        <ListToolbar
                            quickFilters={[{ value: "all", label: "All", count: counts.all }, ...typesPresent.map((key) => ({ value: key, label: TYPES[key].label, count: counts[key] }))]}
                            quickFilter={type}
                            onQuickFilterChange={setType}
                        />
                    ) : null}
                    <ul className="divide-y rounded-xl border bg-card">
                        {visible.map((item) => {
                            const key = `${item.entityType}:${item.entityId}`;
                            const busy = busyKey === key;
                            return (
                                <li key={key} className="flex flex-wrap items-center justify-between gap-3 p-3">
                                    <div className="min-w-0 flex-1 basis-64 break-words">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <Badge tone="neutral">{TYPES[item.entityType]?.label ?? item.entityType}</Badge>
                                            <p data-slot="approval-title" className="min-w-0 break-words text-sm font-medium">{item.title}</p>
                                        </div>
                                        <p className="text-sm text-muted-foreground">{item.summary}</p>
                                        <p className="text-xs text-muted-foreground">
                                            {item.requestedByName ? `Requested by ${item.requestedByName} · ` : null}
                                            {formatWorkspaceRelativeTime(item.requestedAt)}
                                        </p>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        {(() => {
                                            const href = item.entityType === "CAMPAIGN" && !item.reviewHref ? `/dashboard/marketing/campaigns/${encodeURIComponent(item.entityId)}` : reviewHrefFor(item, item.entityType === "TEMPLATE" ? templateReviewHref(item.summary) : TYPES[item.entityType]?.href);
                                            return href ? <Button variant="ghost" size="sm" asChild><HoverLink href={href} aria-label={`Review ${item.title}`}><ExternalLink className="size-3.5" />Review</HoverLink></Button> : null;
                                        })()}
                                        {item.canReject && (
                                            <Button variant="outline" size="sm" disabled={busy} onClick={() => decide(item, "REJECT")}>
                                                <XCircle className="size-3.5" />Reject
                                            </Button>
                                        )}
                                        <Button size="sm" isLoading={busy} onClick={() => decide(item, "APPROVE")}>
                                            <CheckCircle2 className="size-3.5" />Approve
                                        </Button>
                                    </div>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            )}
        </div>
    );
}
