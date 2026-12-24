"use client";

import { useEffect, useRef, type RefObject } from "react";
import { Copy, EyeOff, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

// G5 §3.6 (credential contract): a stored secret reaches the screen only as the one-time display
// right after it is created or rotated, or through an audited Reveal. Either way it lives only in the
// owning component's state and is hidden again on Hide, when the settings tab is left (visited tabs
// stay mounted but hidden) and when the browser tab is hidden. Same behaviour as the phone system's
// webhook signing secret.
export const SECRET_MASK = "••••••••";

export type ShownSecret = { value: string; once: boolean };

// Calls `hide` when the browser tab is hidden or the settings tabpanel holding `ref` gets `hidden`.
export function useHideSecretOnLeave(active: boolean, hide: () => void, ref: RefObject<HTMLElement | null>) {
    const hideRef = useRef(hide);
    useEffect(() => { hideRef.current = hide; }, [hide]);
    useEffect(() => {
        if (!active) return;
        const hideWhenHidden = () => { if (document.visibilityState === "hidden") hideRef.current(); };
        document.addEventListener("visibilitychange", hideWhenHidden);
        const panel = ref.current?.closest('[role="tabpanel"]');
        const observer = panel && typeof MutationObserver !== "undefined" ? new MutationObserver(() => { if (panel.hasAttribute("hidden")) hideRef.current(); }) : null;
        if (panel && observer) observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
        return () => { document.removeEventListener("visibilitychange", hideWhenHidden); observer?.disconnect(); };
    }, [active, ref]);
}

// The shown value with Copy and Hide, plus the "copy it now" note when it is the one-time display.
export function RevealedSecretValue({ id, label, shown, onceNote, onCopy, onHide }: {
    id: string;
    label: string;
    shown: ShownSecret;
    onceNote: string;
    onCopy: (value: string) => void;
    onHide: () => void;
}) {
    return (
        <>
            {shown.once ? <Alert variant="info"><TriangleAlert /><AlertDescription>{onceNote}</AlertDescription></Alert> : null}
            <div className="flex min-w-0 items-center gap-2">
                <Input id={id} readOnly type="text" value={shown.value} autoComplete="off" spellCheck={false} aria-label={label} className="font-mono text-xs" />
                <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-8" aria-label={`Copy ${label.toLowerCase()}`} onClick={() => onCopy(shown.value)}><Copy className="size-4" aria-hidden /></Button>
                <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-8" aria-label={`Hide ${label.toLowerCase()}`} onClick={onHide}><EyeOff className="size-4" aria-hidden /></Button>
            </div>
        </>
    );
}
