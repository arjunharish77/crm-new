"use client"

import * as React from "react"
import * as TabsPrimitive from "@radix-ui/react-tabs"

import { cn } from "@/lib/utils"

/**
 * The one tab look of the app (second UI review, K4): a row of text tabs on a thin line, the
 * current tab with the accent underline and stronger text. 32 px high on a desktop, 40 px below
 * 768 px. Every tab row draws from the classes here: these Radix tabs, `PageTabs`,
 * `SettingsSections`, the tabs of a view and the dashboard's own tabs.
 *
 * Two levels, same look: the first row on a page ("page"), and a row inside another tab's panel
 * ("section"), which is one step quieter: smaller, regular weight. A row inside an element with
 * `role="tabpanel"` becomes a section row by itself; pass `level="section"` where the panel has
 * no such role. A choice between two or three views of the same thing (List / Calendar) is not
 * a tab row: use `Segmented` from `segmented.tsx`.
 *
 * Too many tabs for the width: the row scrolls sideways and fades at the side that has more.
 */
export type TabLevel = "page" | "section"

/** The row: a thin line under the tabs, drawn inside the row so the current tab's underline covers it. */
export const tabListClass = cn(
    "flex min-w-0 max-w-full flex-nowrap items-stretch justify-start gap-1 overflow-x-auto overflow-y-hidden text-muted-foreground",
    "shadow-[inset_0_-1px_0_var(--color-border)] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden",
    // Written out in full: Tailwind only finds whole class names.
    "data-[fade=end]:[mask-image:linear-gradient(to_right,#000_calc(100%-40px),transparent)]",
    "data-[fade=start]:[mask-image:linear-gradient(to_right,transparent,#000_40px)]",
    "data-[fade=both]:[mask-image:linear-gradient(to_right,transparent,#000_40px,#000_calc(100%-40px),transparent)]",
)

const TAB_BASE = cn(
    "inline-flex h-8 max-md:h-10 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-none border-b-2 border-transparent px-3 text-muted-foreground transition-colors duration-150",
    "hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
    "disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50",
    "aria-selected:border-primary aria-selected:text-foreground data-[state=active]:border-primary data-[state=active]:text-foreground",
    "[&_svg]:size-3.5 [&_svg]:shrink-0",
)
const TAB_PAGE = "text-sm font-medium [[role=tabpanel]_&]:text-[13px] [[role=tabpanel]_&]:font-normal"
const TAB_SECTION = "text-[13px] font-normal"

/**
 * One tab. The current one is marked by `aria-selected="true"` (a real tab) or
 * `data-state="active"` (a button that only looks like one); nothing else is needed.
 */
export function tabTriggerClass(level?: TabLevel) {
    return cn(TAB_BASE, level === "section" ? TAB_SECTION : TAB_PAGE)
}

/** The number after a tab's name: a small quiet pill (see-through, so it shows on a card and on the page background). */
export const tabCountClass = "shrink-0 rounded-full bg-foreground/[0.07] px-1.5 text-xs font-normal leading-5 tabular-nums text-muted-foreground"

export function TabCount({ className, ...props }: React.HTMLAttributes<HTMLSpanElement>) {
    return <span className={cn(tabCountClass, className)} {...props} />
}

// Left/right (and up/down), Home and End move between the choices of a tab row or a radio group.
export function arrowTarget(key: string, index: number, count: number): number | null {
    if (key === "ArrowRight" || key === "ArrowDown") return (index + 1) % count
    if (key === "ArrowLeft" || key === "ArrowUp") return (index - 1 + count) % count
    if (key === "Home") return 0
    if (key === "End") return count - 1
    return null
}

/**
 * For a tab row that can be wider than its place: marks which side has more tabs (`data-fade`,
 * which the row's classes turn into a fade) and keeps the current tab in sight without moving
 * the page. Returns the ref to put on the row; the row may come and go.
 */
export function useTabRowOverflow<T extends HTMLElement>() {
    const stop = React.useRef<(() => void) | null>(null)
    return React.useCallback((row: T | null) => {
        stop.current?.()
        stop.current = null
        if (!row || typeof ResizeObserver === "undefined") return
        const mark = () => {
            const more = row.scrollWidth - row.clientWidth
            const start = more > 1 && row.scrollLeft > 1
            const end = more > 1 && row.scrollLeft < more - 1
            const fade = start && end ? "both" : start ? "start" : end ? "end" : null
            if (fade) row.dataset.fade = fade
            else delete row.dataset.fade
        }
        const reveal = () => {
            if (row.scrollWidth - row.clientWidth <= 1) return
            const current = row.querySelector<HTMLElement>('[aria-selected="true"], [data-state="active"]')
            if (!current) return
            const box = row.getBoundingClientRect()
            const tab = current.getBoundingClientRect()
            const room = 40
            if (tab.left < box.left + room) row.scrollLeft -= box.left + room - tab.left
            else if (tab.right > box.right - room) row.scrollLeft += tab.right - (box.right - room)
        }
        reveal()
        mark()
        row.addEventListener("scroll", mark, { passive: true })
        const sized = new ResizeObserver(mark)
        sized.observe(row)
        // Another tab became the current one: bring it into sight. A new tab or a new count only
        // changes the fade, so a row the person has scrolled stays where they left it.
        const changed = new MutationObserver((records) => {
            if (records.some((record) => record.type === "attributes" && record.target instanceof HTMLElement && record.target.matches('[aria-selected="true"], [data-state="active"]'))) reveal()
            mark()
        })
        changed.observe(row, { childList: true, subtree: true, characterData: true, attributes: true, attributeFilter: ["aria-selected", "data-state"] })
        stop.current = () => { row.removeEventListener("scroll", mark); sized.disconnect(); changed.disconnect() }
    }, [])
}

const Tabs = TabsPrimitive.Root

const TabsList = React.forwardRef<
    React.ElementRef<typeof TabsPrimitive.List>,
    React.ComponentPropsWithoutRef<typeof TabsPrimitive.List>
>(({ className, ...props }, forwarded) => {
    const row = useTabRowOverflow<HTMLDivElement>()
    const ref = React.useCallback((node: HTMLDivElement | null) => {
        row(node)
        if (typeof forwarded === "function") forwarded(node)
        else if (forwarded) forwarded.current = node
    }, [row, forwarded])
    return (
        <TabsPrimitive.List
            ref={ref}
            // One behaviour when there are too many tabs: the row scrolls sideways, it never wraps.
            className={cn(tabListClass, className, "h-auto flex-nowrap")}
            {...props}
        />
    )
})
TabsList.displayName = TabsPrimitive.List.displayName

const TabsTrigger = React.forwardRef<
    React.ElementRef<typeof TabsPrimitive.Trigger>,
    React.ComponentPropsWithoutRef<typeof TabsPrimitive.Trigger> & { level?: TabLevel }
>(({ className, level, ...props }, ref) => (
    <TabsPrimitive.Trigger
        ref={ref}
        className={cn(tabTriggerClass(level), className)}
        {...props}
    />
))
TabsTrigger.displayName = TabsPrimitive.Trigger.displayName

const TabsContent = React.forwardRef<
    React.ElementRef<typeof TabsPrimitive.Content>,
    React.ComponentPropsWithoutRef<typeof TabsPrimitive.Content>
>(({ className, ...props }, ref) => (
    <TabsPrimitive.Content
        ref={ref}
        className={cn(
            "mt-3 ring-offset-background focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2",
            className
        )}
        {...props}
    />
))
TabsContent.displayName = TabsPrimitive.Content.displayName

export { Tabs, TabsList, TabsTrigger, TabsContent }
