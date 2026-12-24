"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { segmentedItemClass, segmentedListClass } from "@/components/ui/segmented";
import { cn } from "@/lib/utils";

/** Panels remain mounted so switching workspace views never discards an editor draft. */
export function BuilderWorkspace({ children, activePanel, onPanelChange, panels, actions, layout = "form" }: {
    children: ReactNode;
    activePanel: string;
    onPanelChange: (panel: string) => void;
    panels: Array<{ id: string; label: string }>;
    actions?: ReactNode;
    layout?: "form" | "flow";
}) {
    const ref = useRef<HTMLDivElement>(null);
    const [height, setHeight] = useState<number>();
    useEffect(() => {
        const update = () => {
            if (!ref.current) return;
            // Keep a usable panel on short landscape windows; the page can then scroll normally.
            setHeight(Math.max(280, window.innerHeight - (ref.current.getBoundingClientRect().top + window.scrollY) - 16));
        };
        const observer = new ResizeObserver(update);
        if (ref.current?.parentElement) observer.observe(ref.current.parentElement);
        window.addEventListener("resize", update);
        const settled = window.setTimeout(update, 300);
        update();
        return () => { observer.disconnect(); window.removeEventListener("resize", update); window.clearTimeout(settled); };
    }, []);
    return <div ref={ref} data-layout={layout} className="builder-workspace" style={{ height: height ?? "65dvh" }}>
        <div className="flex flex-wrap items-center justify-between gap-2 border-b bg-background p-2">
            <div className={cn("builder-panel-switch", segmentedListClass)} role="group" aria-label="Editor panels">
                {panels.map(panel => <button key={panel.id} type="button" aria-pressed={activePanel === panel.id} onClick={() => onPanelChange(panel.id)} className={segmentedItemClass(activePanel === panel.id)}>{panel.label}</button>)}
            </div>
            {actions}
        </div>
        <div className="builder-workspace-body" data-layout={layout}>{children}</div>
    </div>;
}
