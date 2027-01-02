"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { apiFetch } from "@/lib/api";
import { recommendationsPath } from "@/lib/record-page-paths";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Sparkles, Check, Clock3, X, ThumbsDown } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { NBA_ACTION_LABELS, type NbaOutcome } from "@/lib/next-best-action-labels";

type NbaRecommendation = {
    id: string;
    actionType: string;
    actionConfig: Record<string, unknown>;
    score: number;
    reason: string | null;
    status: string;
};

type NbaPanelProps = {
    recordType: "LEAD" | "OPPORTUNITY";
    recordId: string;
    title?: string;
};

// Labels say what Accept really does (shared with the server's outcome text).
export const ACTION_LABELS = NBA_ACTION_LABELS;

// Self-fetching by (recordType, recordId), same convention as RelatedTasksPanel -- lets
// this panel refresh independently of the parent Lead/Opportunity fetch (e.g. after an
// accept/dismiss, without a full page reload).
export function NextBestActionPanel({ recordType, recordId, title = "Recommended Next Actions" }: NbaPanelProps) {
    const moduleEnabled = useModuleEnabled("NEXT_BEST_ACTION");
    const [recommendations, setRecommendations] = useState<NbaRecommendation[]>([]);
    const [loading, setLoading] = useState(true);
    const [respondingId, setRespondingId] = useState<string | null>(null);
    const [lastOutcome, setLastOutcome] = useState<NbaOutcome | null>(null);

    const fetchRecommendations = useCallback(() => {
        setLoading(true);
        return apiFetch<NbaRecommendation[]>(recommendationsPath(recordType, recordId))
            .then((data) => setRecommendations(Array.isArray(data) ? data : []))
            .catch(() => setRecommendations([]))
            .finally(() => setLoading(false));
    }, [recordType, recordId]);

    useEffect(() => {
        if (moduleEnabled) fetchRecommendations();
        else setLoading(false);
    }, [fetchRecommendations, moduleEnabled]);

    const respond = async (id: string, status: "ACCEPTED" | "SNOOZED" | "DISMISSED" | "NOT_USEFUL") => {
        setRespondingId(id);
        try {
            // Snoozing needs a real wake-up time -- without one the recommendation would
            // just reappear on the very next fetch, making the button a no-op.
            const snoozedUntil = status === "SNOOZED" ? new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString() : undefined;
            const updated = await apiFetch<{ outcome?: NbaOutcome }>(`/next-best-action/recommendations/${id}/respond`, {
                method: "POST",
                body: JSON.stringify({ status, snoozedUntil }),
            });
            const messages: Record<string, string> = {
                SNOOZED: "Recommendation snoozed",
                DISMISSED: "Recommendation dismissed",
                NOT_USEFUL: "Thanks, we'll factor that in",
            };
            // After Accept, say what was created and keep a link to it on the panel.
            setLastOutcome(status === "ACCEPTED" ? updated?.outcome ?? null : null);
            toast.success(status === "ACCEPTED" ? updated?.outcome?.message ?? "Done" : messages[status]);
            await fetchRecommendations();
        } catch (error: any) {
            toast.error(error.message || "Failed to respond to recommendation");
        } finally {
            setRespondingId(null);
        }
    };

    if (!moduleEnabled || loading || (recommendations.length === 0 && !lastOutcome)) return null;

    return (
        <Card className="rounded-xl p-3">
            <div className="mb-2 flex items-center gap-2">
                <Sparkles className="size-4 text-primary" />
                <span className="text-sm font-bold">{title}</span>
            </div>
            {lastOutcome ? (
                <p role="status" className="mb-2 rounded-md bg-muted px-2.5 py-1.5 text-xs">
                    {lastOutcome.message}{" "}
                    {lastOutcome.href ? <Link href={lastOutcome.href} className="font-semibold text-primary underline underline-offset-2">{lastOutcome.linkLabel}</Link> : null}
                </p>
            ) : null}
            <div className="space-y-2.5">
                {recommendations.map((rec) => (
                    <div key={rec.id} className="rounded-lg border bg-surface-container-low p-2.5">
                        <div className="flex items-start justify-between gap-2">
                            <p className="text-sm font-semibold">{ACTION_LABELS[rec.actionType] ?? rec.actionType}</p>
                            <Badge variant="outline" className="shrink-0 rounded-md text-xs font-semibold">
                                {Math.round(rec.score)}
                            </Badge>
                        </div>
                        {rec.reason && <p className="mt-0.5 text-xs text-muted-foreground">{rec.reason}</p>}
                        <div className="mt-2 flex flex-wrap gap-1.5">
                            <Button
                                size="sm"
                                variant="outline"
                                className={cn("h-7 rounded-md px-2 text-xs")}
                                disabled={respondingId === rec.id}
                                onClick={() => respond(rec.id, "ACCEPTED")}
                            >
                                <Check className="size-3.5" />
                                Accept
                            </Button>
                            <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 rounded-md px-2 text-xs"
                                disabled={respondingId === rec.id}
                                onClick={() => respond(rec.id, "SNOOZED")}
                            >
                                <Clock3 className="size-3.5" />
                                Snooze
                            </Button>
                            <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 rounded-md px-2 text-xs"
                                disabled={respondingId === rec.id}
                                onClick={() => respond(rec.id, "DISMISSED")}
                            >
                                <X className="size-3.5" />
                                Dismiss
                            </Button>
                            <Button
                                size="sm"
                                variant="ghost"
                                className="h-7 rounded-md px-2 text-xs text-muted-foreground"
                                disabled={respondingId === rec.id}
                                onClick={() => respond(rec.id, "NOT_USEFUL")}
                            >
                                <ThumbsDown className="size-3.5" />
                                Not useful
                            </Button>
                        </div>
                    </div>
                ))}
            </div>
        </Card>
    );
}
