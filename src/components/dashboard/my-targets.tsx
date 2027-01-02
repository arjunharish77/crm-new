"use client";

import { useCallback, useEffect, useState } from "react";
import { HoverLink } from "@/components/common/hover-link";
import { CircleCheck } from "lucide-react";
import { TargetBar } from "@/components/targets/progress-bar";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { useModuleAccess } from "@/hooks/use-module-access";
import { apiFetch } from "@/lib/api";
import { formatCount } from "@/lib/display/format";
import { useRecordsChanged } from "@/lib/records-events";
import type { MyTarget } from "@/lib/server/targets/progress";
import { formatTargetValue } from "@/lib/target-words";
import { useAuth } from "@/providers/auth-provider";

const FIRST = 6;
const href = (item: MyTarget) => `/dashboard/targets/${item.targetId}?period=${item.periodType}&start=${item.periodStart}`;
const left = (item: MyTarget) => (item.daysLeft <= 1 ? "Last day" : `${item.daysLeft} days left`);

/** What the next step still needs, and what it gives. */
export function nextStep(item: MyTarget): string | null {
    if (!item.next) return item.given ? `${formatCount(item.given)} points earned` : null;
    const gives = [item.next.points ? `${formatCount(item.next.points)} points` : null, item.next.badge ? `the badge ${item.next.badge}` : null].filter(Boolean).join(" and ");
    const more = formatTargetValue(Math.round((item.next.needs - item.value) * 100) / 100, item.unit);
    return gives ? `${more} more for ${gives}` : `${more} more to reach ${item.next.percent}%`;
}

/** The targets running now; null until it is known. They are an extra here: a failure leaves the rest of the day as it is. */
export function useMyTargets(): MyTarget[] | null {
    const [items, setItems] = useState<MyTarget[] | null>(null);
    const load = useCallback(() => { apiFetch<MyTarget[]>("/targets/mine").then((list) => setItems(Array.isArray(list) ? list : []), () => setItems((current) => current ?? [])); }, []);
    useEffect(() => { load(); }, [load]);
    useRecordsChanged(["task", "activity", "lead", "opportunity"], load);
    return items;
}

/** The weeks and months running now, at the top of My day. Nothing is shown to somebody without a target. */
export function MyTargets({ items }: { items: MyTarget[] }) {
    const [all, setAll] = useState(false);
    const { user } = useAuth();
    const reports = useModuleAccess()("reports") && (user as any)?.features?.advancedReporting !== false;
    if (!items.length) return null;
    const shown = all ? items : items.slice(0, FIRST);
    return (
        <section aria-labelledby="my-day-targets">
            <div className="mb-2 flex items-baseline justify-between gap-2">
                <h3 id="my-day-targets" className="text-sm font-semibold">Targets</h3>
                {reports ? <HoverLink href="/dashboard/reports/standard/targets" className="text-sm text-primary hover:underline">All results</HoverLink> : null}
            </div>
            <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                {shown.map((item) => {
                    const step = item.goal ? nextStep(item) : null;
                    return (
                        <Card key={`${item.targetId}:${item.periodType}`} className="gap-0 py-0">
                            <HoverLink href={href(item)} className="block min-w-0 rounded-lg px-4 py-3 hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" title={item.counts}>
                                <span className="flex min-w-0 items-baseline justify-between gap-2">
                                    <span className="truncate text-sm font-medium">{item.name}</span>
                                    <span className="shrink-0 text-xs text-muted-foreground">{item.periodType === "WEEK" ? "This week" : "This month"} · {left(item)}</span>
                                </span>
                                {item.goal ? (
                                    <>
                                        <span className="mt-1 flex items-baseline justify-between gap-2 text-sm tabular-nums">
                                            <span><strong className="text-base font-semibold">{formatTargetValue(item.value, item.unit)}</strong> <span className="whitespace-nowrap text-muted-foreground">of {formatTargetValue(item.goal, item.unit)}</span></span>
                                            <span className="flex shrink-0 items-center gap-1">{item.reached ? <CircleCheck className="size-4 text-status-success-foreground" aria-hidden /> : null}{item.reached ? <span className="sr-only">Reached, </span> : null}{formatCount(item.share)}%</span>
                                        </span>
                                        <TargetBar share={item.share} label={`${item.name}: share reached`} className="mt-1.5" />
                                    </>
                                ) : null}
                                {step || item.people ? (
                                    <span className="mt-1.5 flex flex-wrap justify-between gap-x-3 text-xs text-muted-foreground">
                                        {step ? <span>{step}</span> : null}
                                        {item.people ? <span>{formatCount(item.people.reached)} of {formatCount(item.people.total)} {item.goal ? "of your people" : "people"} reached theirs</span> : null}
                                    </span>
                                ) : null}
                            </HoverLink>
                        </Card>
                    );
                })}
            </div>
            {items.length > FIRST ? <Button variant="ghost" size="sm" className="mt-2" onClick={() => setAll((on) => !on)}>{all ? "Show fewer" : `Show all ${items.length}`}</Button> : null}
        </section>
    );
}
