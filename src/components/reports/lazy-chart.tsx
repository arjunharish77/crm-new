"use client";

import type { ComponentType } from "react";
import { lazyWindow } from "@/components/common/lazy-window";
import { Skeleton } from "@/components/ui/skeleton";

// The chart library (recharts, 105 KB) is fetched when the first chart is drawn, not with every page that could show
// one (January 2027 audit, FE-12). The box around a chart has the chart's own height, so nothing jumps when it arrives.
function ChartLoading() {
    return <div role="status" className="size-full min-h-[inherit]"><span className="sr-only">Loading the chart</span><Skeleton className="size-full min-h-[inherit]" /></div>;
}

function ChartFailed() {
    return <p className="flex size-full min-h-[inherit] items-center justify-center text-center text-sm text-muted-foreground">The chart couldn&apos;t be loaded.</p>;
}

/** The part of a chart that imports recharts: `lazyChart(() => import("./my-plot").then((loaded) => loaded.MyPlot))`. Put it in a box with the chart's height. */
export const lazyChart = <Props extends object>(load: () => Promise<ComponentType<Props>>) => lazyWindow<Props>(load, { loading: ChartLoading, failed: ChartFailed });
