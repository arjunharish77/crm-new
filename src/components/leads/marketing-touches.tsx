"use client";

import { useEffect, useState } from "react";
import { Badge } from "@/components/ui/badge";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import type { MarketingTouch } from "@/lib/server/marketing-journeys";

const CHANNELS: Record<string, string> = { FORM_SUBMISSION: "Sent a form", WEBSITE_VISIT: "Visited the website", JOURNEY_ENROLLMENT: "Joined a journey", COMMUNICATION_CLICK: "Clicked a link in a message", MANUAL: "Added by hand", LEAD_SOURCE: "Came through a lead source" };

export function touchTitle(touch: Pick<MarketingTouch, "channel" | "touchType">) {
    return touch.touchType === "CONVERSION" ? "Opportunity created" : CHANNELS[touch.channel] ?? "Other";
}

export function touchDetail(touch: Pick<MarketingTouch, "source" | "medium" | "campaign" | "campaignName" | "journeyName" | "formName">) {
    return [touch.formName, touch.journeyName, touch.campaignName ?? touch.campaign, touch.source, touch.medium].filter(Boolean).join(" · ");
}

// Details tab: how marketing reached this lead, newest first. Nothing is shown for a lead without any.
export function MarketingTouches({ leadId, className }: { leadId: string; className?: string }) {
    const [touches, setTouches] = useState<MarketingTouch[]>([]);
    useEffect(() => {
        let active = true;
        apiFetch<MarketingTouch[]>(`/leads/${encodeURIComponent(leadId)}/marketing-touches`)
            .then((rows) => { if (active) setTouches(Array.isArray(rows) ? rows : []); })
            .catch(() => { if (active) setTouches([]); });
        return () => { active = false; };
    }, [leadId]);
    if (!touches.length) return null;
    return (
        <div className={className}>
            <h3 className="mb-1 mt-4 text-sm font-medium">Marketing history</h3>
            <ul className="divide-y rounded-lg border">
                {touches.map((touch) => (
                    <li key={touch.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-3 py-2 text-sm">
                        <span className="min-w-0 break-words"><span className="font-medium">{touchTitle(touch)}</span>{touchDetail(touch) ? <span className="text-muted-foreground"> · {touchDetail(touch)}</span> : null}{touch.first && touches.length > 1 ? <Badge variant="outline" className="ml-2 align-middle">First</Badge> : null}</span>
                        <span className="text-xs text-muted-foreground">{formatWorkspaceDateTime(touch.occurredAt)}</span>
                    </li>
                ))}
            </ul>
            {touches.length === 50 ? <p className="mt-1 text-xs text-muted-foreground">The newest 50 are shown.</p> : null}
        </div>
    );
}
