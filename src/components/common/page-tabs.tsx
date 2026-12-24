"use client";

import * as React from "react";
import { cn } from "@/lib/utils";
import { useUrlState } from "@/hooks/use-url-state";
import { Segmented } from "@/components/ui/segmented";
import { TabCount, tabListClass, tabTriggerClass, useTabRowOverflow, type TabLevel } from "@/components/ui/tabs";

// Kept here for the places that already import them from this file.
export { arrowTarget } from "@/components/ui/tabs";
export { moveRadio } from "@/components/ui/segmented";

export type PageTab<T extends string = string> = { value: T; label: React.ReactNode; count?: number; icon?: React.ReactNode; disabled?: boolean };

// Page-level tabs (UI/UX plan Phase 1): one row of underline tabs whose current value lives in the
// URL (?tab=...), so a reload, a shared link or Back keeps the same tab. Proper tab semantics
// with arrow-key movement between tabs. Render the panel for `value` yourself, or use the
// returned value from usePageTab.
export function usePageTab<T extends string>(tabs: readonly PageTab<T>[], fallback: T, key = "tab") {
    return useUrlState<T>(key, fallback, { allowed: tabs.map((tab) => tab.value) });
}

/**
 * The app's tab row (the one look is in `ui/tabs.tsx`). `level="section"` is for a row inside
 * another tab's panel: the same look, one step quieter; a row inside an element with
 * `role="tabpanel"` gets that by itself. Too many tabs scroll sideways with a fade.
 */
export function PageTabs<T extends string>({ tabs, value, onChange, label, className, level, idPrefix = "tab" }: {
    tabs: readonly PageTab<T>[];
    value: T;
    onChange: (value: T) => void;
    label: string;
    className?: string;
    level?: TabLevel;
    /** Each tab's id is `${idPrefix}-${value}`; change it for a second row whose values could repeat the first's. */
    idPrefix?: string;
}) {
    const row = useTabRowOverflow<HTMLDivElement>();
    const refs = React.useRef<Array<HTMLButtonElement | null>>([]);
    const move = (from: number, step: 1 | -1) => {
        // Skips tabs that are switched off; stops after one full round.
        for (let tries = 0, next = from; tries < tabs.length; tries += 1) {
            next = (next + step + tabs.length) % tabs.length;
            if (tabs[next].disabled) continue;
            refs.current[next]?.focus();
            onChange(tabs[next].value);
            return;
        }
    };
    const noneSelected = !tabs.some((tab) => tab.value === value);
    return (
        <div ref={row} role="tablist" aria-label={label} className={cn(tabListClass, className)}>
            {tabs.map((tab, index) => {
                const selected = tab.value === value;
                return (
                    <button
                        key={tab.value}
                        ref={(node) => { refs.current[index] = node; }}
                        type="button"
                        role="tab"
                        id={`${idPrefix}-${tab.value}`}
                        aria-selected={selected}
                        disabled={tab.disabled}
                        tabIndex={selected || (noneSelected && index === 0) ? 0 : -1}
                        onClick={() => onChange(tab.value)}
                        onKeyDown={(event) => {
                            if (event.key === "ArrowRight") { event.preventDefault(); move(index, 1); }
                            if (event.key === "ArrowLeft") { event.preventDefault(); move(index, -1); }
                            if (event.key === "Home") { event.preventDefault(); move(-1, 1); }
                            if (event.key === "End") { event.preventDefault(); move(tabs.length, -1); }
                        }}
                        className={tabTriggerClass(level)}
                    >
                        {tab.icon}
                        {tab.label}
                        {typeof tab.count === "number" ? <TabCount>{tab.count.toLocaleString()}</TabCount> : null}
                    </button>
                );
            })}
        </div>
    );
}

// A small choice between two to five views of the same thing (List / Board, Day / Week): the
// app's one segmented switch, which lives in `ui/segmented.tsx`.
export const SegmentedControl = Segmented;
