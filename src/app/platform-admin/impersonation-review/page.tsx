"use client";

import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { apiFetch } from "@/lib/api";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/common/status-badge";
import { countOf } from "@/lib/display/labels";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { StandardDialog } from "@/components/common/standard-dialog";
import { formatWorkspaceDateTime } from "@/lib/date-format";

type ImpersonationSession = {
    id: string;
    userName: string;
    userEmail: string;
    impersonatedByName: string | null;
    tenantName: string | null;
    reason: string | null;
    createdAt: string;
    revokedAt: string | null;
    expiresAt: string;
    actionCount: number;
    reviewedAt: string | null;
    reviewedBy: string | null;
    reviewNote: string | null;
};

export default function ImpersonationReviewPage() {
    const [sessions, setSessions] = useState<ImpersonationSession[]>([]);
    const [loadError, setLoadError] = useState(false);
    const requestVersion = useRef(0);
    const [loading, setLoading] = useState(true);
    const [filter, setFilter] = useState<"pending" | "reviewed" | "all">("pending");
    const [reviewingSession, setReviewingSession] = useState<ImpersonationSession | null>(null);
    const [reviewNote, setReviewNote] = useState("");
    const [submitting, setSubmitting] = useState(false);

    const load = () => {
        const version = ++requestVersion.current;
        setLoading(true);
        setLoadError(false);
        const query = filter === "pending" ? "?reviewed=false" : filter === "reviewed" ? "?reviewed=true" : "";
        apiFetch<ImpersonationSession[]>(`/platform-admin/impersonation-sessions${query}`)
            .then((data) => { if (version === requestVersion.current) setSessions(Array.isArray(data) ? data : []); })
            .catch(() => version === requestVersion.current && setLoadError(true))
            .finally(() => { if (version === requestVersion.current) setLoading(false); });
    };

    useEffect(load, [filter]);

    const submitReview = async () => {
        if (!reviewingSession) return;
        setSubmitting(true);
        try {
            await apiFetch(`/platform-admin/impersonation-sessions/${reviewingSession.id}/review`, {
                method: "POST",
                body: JSON.stringify({ note: reviewNote || null }),
            });
            toast.success("Marked reviewed");
            setReviewingSession(null);
            setReviewNote("");
            load();
        } catch (error: any) {
            toast.error(error?.message || "The session couldn't be marked as reviewed");
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <div className="min-w-0 space-y-3">
            <PageHeader title="Impersonation" description="Sessions where a Super Admin signed in as someone else, to review." />

            <Tabs value={filter} onValueChange={(v) => setFilter(v as typeof filter)}>
                <TabsList className="h-auto flex-wrap">
                    <TabsTrigger value="pending">To review</TabsTrigger>
                    <TabsTrigger value="reviewed">Reviewed</TabsTrigger>
                    <TabsTrigger value="all">All</TabsTrigger>
                </TabsList>
            </Tabs>

            <Card className="min-w-0 overflow-hidden py-0">
                {loadError ? <ErrorState description="The impersonation sessions couldn't be loaded." onRetry={load} /> : loading ? (
                    <p className="p-4 text-sm text-muted-foreground">Loading…</p>
                ) : sessions.length === 0 ? (
                    <p className="p-4 text-sm text-muted-foreground">{filter === "pending" ? "No sessions are waiting for review." : "No impersonation sessions."}</p>
                ) : (
                    <div className="divide-y">
                        {sessions.map((session) => (
                            <div key={session.id} className="flex min-w-0 flex-wrap items-start justify-between gap-3 px-4 py-2.5">
                                <div className="min-w-0 flex-1 basis-64 break-words">
                                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                                        <p className="min-w-0 max-w-full break-words text-sm font-medium">
                                            {session.impersonatedByName ?? "An admin who isn't known"} signed in as {session.userName} ({session.userEmail})
                                        </p>
                                        {session.reviewedAt && <StatusBadge tone="success" label="Reviewed" />}
                                        <Badge variant="outline">{countOf(session.actionCount, "action")} taken</Badge>
                                    </div>
                                    <p className="text-xs text-muted-foreground">Workspace: {session.tenantName ?? "Not known"} · started {formatWorkspaceDateTime(session.createdAt)}{session.revokedAt ? `; ended ${formatWorkspaceDateTime(session.revokedAt)}` : ""}</p>
                                    <p className="mt-1 text-sm">
                                        <span className="text-muted-foreground">Reason: </span>
                                        {session.reason || <span className="italic text-muted-foreground">No reason recorded</span>}
                                    </p>
                                    {session.reviewNote && (
                                        <p className="mt-1 text-xs text-muted-foreground">Review note: {session.reviewNote}</p>
                                    )}
                                </div>
                                {!session.reviewedAt && (
                                    <Button variant="outline" size="sm" onClick={() => { setReviewingSession(session); setReviewNote(""); }}>
                                        Mark reviewed
                                    </Button>
                                )}
                            </div>
                        ))}
                    </div>
                )}
            </Card>

            <StandardDialog
                open={!!reviewingSession}
                onClose={() => setReviewingSession(null)}
                title="Mark this session as reviewed"
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setReviewingSession(null)}>Cancel</Button>
                        <Button onClick={submitReview} disabled={submitting}>{submitting ? "Saving…" : "Mark reviewed"}</Button>
                    </>
                }
            >
                <div className="space-y-2 py-2">
                    <p className="text-sm text-muted-foreground">Optional note, for example that the actions taken match the reason given.</p>
                    <Textarea aria-label="Review note" rows={3} value={reviewNote} onChange={(e) => setReviewNote(e.target.value)} placeholder="Reviewed; the actions match the reason given." />
                </div>
            </StandardDialog>
        </div>
    );
}
