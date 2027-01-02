"use client";

import { createContext, useCallback, useContext, useMemo, useState, type ComponentProps, type MouseEvent, type ReactNode } from "react";
import Link from "next/link";
import { HoverLink } from "@/components/common/hover-link";
import { lazyWindow } from "@/components/common/lazy-window";
import { usePathname } from "next/navigation";
import { drilldownTitle, parseDrilldown, type Drill } from "@/lib/drilldown";

// Drill-downs open in a window over the page they were opened from. Anything opened inside the window
// takes its place, with a way back; a single record opens in a new tab, so the list stays where it was.

export type DrillView = { id: number; title: string; href: string; drill: Drill };
type Drilldown = { open: (href: string, label?: string) => boolean; inside: boolean };
const DrilldownContext = createContext<Drilldown | null>(null);
export const useDrilldown = () => useContext(DrilldownContext);

// Downloaded when a figure is first opened. lazyWindow shows "Loading…" at once and, when the code can't
// be fetched, a message with Reload: this provider wraps every page, so a failed load must not throw.
const DrilldownDialog = lazyWindow(() => import("./drilldown-dialog").then((loaded) => loaded.DrilldownDialog));

let nextId = 0;

export function DrilldownProvider({ children }: { children: ReactNode }) {
    const [views, setViews] = useState<DrillView[]>([]);
    const pathname = usePathname();
    // Going to another page closes it (while rendering, so a page may open one as it arrives).
    const [shownOn, setShownOn] = useState(pathname);
    if (shownOn !== pathname) {
        setShownOn(pathname);
        setViews([]);
    }
    const add = useCallback((href: string, label: string | undefined, keep: boolean) => {
        const drill = parseDrilldown(href);
        if (!drill) return false;
        const view = { id: ++nextId, title: drilldownTitle(label, "Records"), href, drill };
        setViews((current) => (keep ? [...current, view] : [view]));
        return true;
    }, []);
    const outside = useMemo<Drilldown>(() => ({ open: (href, label) => add(href, label, false), inside: false }), [add]);
    const inside = useMemo<Drilldown>(() => ({ open: (href, label) => add(href, label, true), inside: true }), [add]);
    return (
        <DrilldownContext.Provider value={outside}>
            {children}
            {views.length ? (
                <DrilldownContext.Provider value={inside}>
                    <DrilldownDialog views={views} onBack={() => setViews((current) => current.slice(0, -1))} onClose={() => setViews([])} />
                </DrilldownContext.Provider>
            ) : null}
        </DrilldownContext.Provider>
    );
}

/** A link in a report. Records open in the window; a click meant for a new tab still opens the page. */
export function DrillLink({ href, label, ...props }: Omit<ComponentProps<typeof HoverLink>, "href"> & { href: string; label?: string }) {
    const drilldown = useDrilldown();
    const opens = useMemo(() => !!drilldown && !!parseDrilldown(href), [drilldown, href]);
    if (!opens) return <HoverLink href={href} title={label} {...(drilldown?.inside ? { target: "_blank", rel: "noopener" } : {})} {...props} />;
    const click = (event: MouseEvent<HTMLAnchorElement>) => {
        if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
        event.preventDefault();
        drilldown!.open(href, label);
    };
    // A window opens in place of the page, so the page is never fetched beforehand.
    return <Link href={href} title={label} prefetch={false} aria-haspopup="dialog" onClick={click} {...props} />;
}
