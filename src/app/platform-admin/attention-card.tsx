"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { ChevronRight, RefreshCw } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { StatusBadge } from "@/components/common/status-badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceTime } from "@/lib/date-format";
import type { AttentionItem, AttentionState } from "@/lib/server/platform-attention";

const BADGE: Record<Exclude<AttentionState, "ok">, { label: string; tone: "danger" | "warning" | "neutral" }> = {
    problem: { label: "Problem", tone: "danger" },
    attention: { label: "Look at this", tone: "warning" },
    unknown: { label: "Not checked", tone: "neutral" },
};

// Everything that needs a look, worst first, each line a link to its page. What is fine takes one line.
export function AttentionCard() {
    const [data, setData] = useState<{ checkedAt: string; items: AttentionItem[] } | null>(null);
    const [failed, setFailed] = useState(false);
    const [loading, setLoading] = useState(true);
    const load = useCallback(() => {
        setLoading(true);
        setFailed(false);
        apiFetch<{ checkedAt: string; items: AttentionItem[] }>("/platform-admin/attention")
            .then((next) => { if (!Array.isArray(next?.items)) throw new Error("UNEXPECTED_ANSWER"); setData(next); })
            .catch(() => setFailed(true))
            .finally(() => setLoading(false));
    }, []);
    useEffect(() => { load(); }, [load]);

    const open = data?.items.filter((item) => item.state !== "ok") ?? [];
    const fine = data?.items.filter((item) => item.state === "ok") ?? [];
    return (
        <Card className="min-w-0 gap-0 py-0">
            <div className="flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2.5">
                <h2 className="font-semibold">What needs attention</h2>
                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    {data ? <span>Checked at {formatWorkspaceTime(data.checkedAt)}</span> : null}
                    <Button variant="ghost" size="icon-sm" aria-label="Check again" title="Check again" onClick={load} disabled={loading}><RefreshCw className={loading ? "size-4 animate-spin motion-reduce:animate-none" : "size-4"} /></Button>
                </div>
            </div>
            {failed ? <div className="p-4"><ErrorState variant="inline" description="This couldn't be loaded." onRetry={load} /></div>
                : !data ? <div role="status" aria-label="Checking…" className="space-y-2 p-4"><Skeleton className="h-5 w-2/3" /><Skeleton className="h-5 w-1/2" /></div>
                : (
                    <>
                        {open.length ? (
                            <ul className="divide-y">
                                {open.map((item) => {
                                    const badge = BADGE[item.state as Exclude<AttentionState, "ok">];
                                    return (
                                        <li key={item.key}>
                                            <HoverLink href={item.href} className="flex min-w-0 items-center gap-3 px-4 py-2.5 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring">
                                                <span className="min-w-0 flex-1">
                                                    <span className="flex flex-wrap items-center gap-2 text-sm font-medium">{item.area}<StatusBadge tone={badge.tone} label={badge.label} /></span>
                                                    <span className="block break-words text-sm text-muted-foreground">{item.text}</span>
                                                </span>
                                                <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                                            </HoverLink>
                                        </li>
                                    );
                                })}
                            </ul>
                        ) : <p className="px-4 py-3 text-sm">Nothing needs your attention.</p>}
                        {fine.length ? <p className="border-t px-4 py-2.5 text-sm text-muted-foreground"><span className="font-medium text-foreground">Fine:</span> {fine.map((item) => item.area).join(", ")}.</p> : null}
                    </>
                )}
        </Card>
    );
}
