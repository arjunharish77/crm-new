"use client";

import { useEffect, useState } from "react";
import { Headset, Minus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { sharedGet } from "@/lib/shared-lists";
import { useAuth } from "@/providers/auth-provider";

type PanelView = { enabled: false } | { enabled: true; title: string; width: number; height: number; frameUrl: string };

// The provider's web softphone, docked bottom-left above the active-call chip. The frame stays
// mounted while the panel is collapsed so a call in progress isn't dropped.
export function AgentPanelDock() {
    const { user } = useAuth();
    const telephonyOn = useModuleEnabled("TELEPHONY");
    const signedIn = Boolean(user);
    const [view, setView] = useState<PanelView | null>(null);
    const [open, setOpen] = useState(false);

    useEffect(() => {
        if (!signedIn || !telephonyOn) { setView(null); return; }
        let cancelled = false;
        sharedGet<PanelView>("/integrations/telephony/agent-panel")
            .then((next) => { if (!cancelled) setView(next); })
            .catch(() => { if (!cancelled) setView(null); });
        return () => { cancelled = true; };
    }, [signedIn, telephonyOn]);

    if (!view?.enabled) return null;

    return (
        <>
            <Button
                type="button"
                variant="outline"
                size="sm"
                className="fixed bottom-16 left-4 z-40 rounded-full bg-card shadow-dialog"
                aria-expanded={open}
                aria-controls="agent-panel-dock"
                onClick={() => setOpen((current) => !current)}
            >
                <Headset className="size-4" aria-hidden />
                Phone
            </Button>
            <aside
                id="agent-panel-dock"
                aria-label={view.title}
                style={{ width: `min(${view.width}px, calc(100vw - 32px))`, height: `min(${view.height}px, calc(100dvh - 10rem))` }}
                className={`fixed bottom-28 left-4 z-40 ${open ? "flex" : "hidden"} flex-col overflow-hidden rounded-xl border bg-card shadow-dialog`}
            >
                <div className="flex items-center justify-between gap-2 border-b px-3 py-1.5">
                    <p className="min-w-0 truncate text-sm font-medium">{view.title}</p>
                    <Button type="button" size="icon-sm" variant="ghost" aria-label={`Minimise ${view.title}`} onClick={() => setOpen(false)}>
                        <Minus className="size-4" aria-hidden />
                    </Button>
                </div>
                <iframe src={view.frameUrl} title={view.title} allow="microphone; autoplay" className="min-h-0 w-full flex-1 border-0" />
            </aside>
        </>
    );
}
