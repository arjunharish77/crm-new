"use client";

import { useEffect, useState } from "react";
import { Star } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";
import { Card } from "@/components/ui/card";

type Rating = { id: string; score: number | null; comment: string | null; sentAt: string | null; respondedAt: string | null };

// What the requester answered to "How did we do?" after the case was resolved. Nothing is shown
// until a survey was sent.
export function CaseRatingCard({ caseId }: { caseId: string }) {
    const [ratings, setRatings] = useState<Rating[]>([]);
    useEffect(() => {
        let active = true;
        apiFetch<Rating[]>(`/cases/${encodeURIComponent(caseId)}/survey`)
            .then((rows) => { if (active) setRatings(Array.isArray(rows) ? rows : []); })
            .catch(() => { if (active) setRatings([]); });
        return () => { active = false; };
    }, [caseId]);
    if (!ratings.length) return null;
    return (
        <Card className="gap-2 p-4">
            <h2 className="flex items-center gap-2 text-sm font-semibold"><Star className="size-4 text-muted-foreground" aria-hidden />Customer rating</h2>
            {ratings.map((rating) => rating.respondedAt && rating.score ? (
                <div key={rating.id} className="space-y-1 text-sm">
                    <p className="flex items-center gap-2">
                        <span className="flex" aria-hidden>{[1, 2, 3, 4, 5].map((star) => <Star key={star} className={cn("size-4", star <= rating.score! ? "fill-amber-500 text-amber-500" : "text-muted-foreground/40")} />)}</span>
                        <span className="font-medium">{rating.score} out of 5</span>
                    </p>
                    {rating.comment ? <p className="whitespace-pre-wrap break-words [overflow-wrap:anywhere]">{rating.comment}</p> : null}
                    <p className="text-xs text-muted-foreground">Answered {formatWorkspaceDateTime(rating.respondedAt)}</p>
                </div>
            ) : (
                <p key={rating.id} className="text-sm text-muted-foreground">Asked {formatWorkspaceDateTime(rating.sentAt)}. No answer yet.</p>
            ))}
        </Card>
    );
}
