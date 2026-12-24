"use client";

import { useRef, type ReactNode } from "react";
import { Activity, BadgeDollarSign, BarChart3, BriefcaseBusiness, CheckSquare, FileText, Handshake, LifeBuoy, Users, type LucideIcon } from "lucide-react";
import { smartViewModuleLabel } from "@/components/views/smart-view-fields";
import { tabSpokenParts } from "@/components/views/view-tabs";
import { TabCount, arrowTarget, tabListClass, tabTriggerClass, useTabRowOverflow } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import type { SmartViewModule } from "@/types/smart-views";

const MODULE_ICONS: Record<SmartViewModule, LucideIcon> = {
    LEADS: Users,
    OPPORTUNITIES: BriefcaseBusiness,
    ACTIVITIES: Activity,
    TASKS: CheckSquare,
    CASES: LifeBuoy,
    APPLICATIONS: FileText,
    PARTNERS: Handshake,
    PAYOUTS: BadgeDollarSign,
    REPORTS: BarChart3,
};

export type ViewTabItem = {
    id: string;
    name: string;
    module: SmartViewModule;
    /** How many records match, in words ("1,204", "…", "Off"); left out in the view editor. */
    count?: string;
};

/**
 * The tabs of one view (owner, 23 Dec 2026: a view holds several tabs, each its own list of any
 * record type, with its count on top). `action` sits after the last tab: "Add tab".
 * The app's one tab look (`ui/tabs.tsx`): the record type's icon before the name, the count in a
 * quiet pill after it; too many tabs scroll sideways with a fade and the open one stays in sight.
 */
export function ViewTabStrip({ tabs, activeId, onSelect, label, idPrefix, action }: {
    tabs: readonly ViewTabItem[];
    activeId: string;
    onSelect: (id: string) => void;
    label: string;
    /** Names the tabs and their panel: `${idPrefix}-tab-…` and `${idPrefix}-panel`. */
    idPrefix: string;
    action?: ReactNode;
}) {
    const refs = useRef(new Map<string, HTMLButtonElement>());
    const row = useTabRowOverflow<HTMLDivElement>();
    return (
        <div className="flex min-w-0 items-stretch gap-2 shadow-[inset_0_-1px_0_var(--color-border)]">
            <div ref={row} role="tablist" aria-label={label} className={cn(tabListClass, "shadow-none")}>
                {tabs.map((tab, index) => {
                    const active = tab.id === activeId;
                    const Icon = MODULE_ICONS[tab.module];
                    const spoken = tabSpokenParts(tab.name, smartViewModuleLabel(tab.module), tab.count);
                    return (
                        <button
                            key={tab.id}
                            ref={(node) => { if (node) refs.current.set(tab.id, node); else refs.current.delete(tab.id); }}
                            type="button"
                            role="tab"
                            id={`${idPrefix}-tab-${tab.id}`}
                            aria-selected={active}
                            aria-controls={`${idPrefix}-panel`}
                            tabIndex={active ? 0 : -1}
                            title={tab.name}
                            onClick={() => onSelect(tab.id)}
                            onKeyDown={(event) => {
                                const target = arrowTarget(event.key, index, tabs.length);
                                if (target === null) return;
                                event.preventDefault();
                                refs.current.get(tabs[target].id)?.focus();
                                onSelect(tabs[target].id);
                            }}
                            className={cn(tabTriggerClass(), "max-w-64 justify-start text-left")}
                        >
                            <Icon aria-hidden />
                            <span className="min-w-0 truncate">{tab.name}</span>
                            {spoken.type ? <span className="sr-only">{spoken.type}</span> : null}
                            {tab.count === undefined ? null : <TabCount className={active ? "text-foreground" : undefined}>{tab.count}{spoken.countUnit ? <span className="sr-only"> {spoken.countUnit}</span> : null}</TabCount>}
                        </button>
                    );
                })}
            </div>
            {action ? <div className="flex shrink-0 items-center">{action}</div> : null}
        </div>
    );
}
