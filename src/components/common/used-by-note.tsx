"use client";

import { useCallback } from "react";
import { apiFetch } from "@/lib/api";
import { usedByLines, type DeletableThing, type UsedBy } from "@/lib/used-by";
import type { ConfirmRequest } from "@/components/common/confirm-dialog";
import { useConfirm } from "@/components/common/dialogs-provider";

/** "Still used in:" and one line per kind of thing. Nothing when nothing uses it. */
export function UsedByList({ uses, advice }: { uses: UsedBy; advice: string }) {
    const lines = usedByLines(uses);
    if (!lines.length) return null;
    return (
        <>
            <div>
                <p>Still used in:</p>
                <ul className="mt-1 max-h-48 list-disc space-y-0.5 overflow-y-auto pl-5">
                    {lines.map((line) => <li key={line} className="break-words">{line}</li>)}
                </ul>
            </div>
            <p className="text-muted-foreground">{advice}</p>
        </>
    );
}

/**
 * The delete question of a setting, which first looks up what is set up with it and says so in the
 * window. When that can't be read, or nothing uses it, the window is the plain one.
 * `refusedTitle`: what is in use can't be deleted (the server refuses it too), so the window only says why.
 */
export function useConfirmDelete() {
    const confirm = useConfirm();
    return useCallback(async (thing: DeletableThing, id: string, request: ConfirmRequest, advice = "Change these first. They stop using it once it's deleted.", refusedTitle?: string) => {
        const found = await apiFetch<{ uses: UsedBy }>(`/settings/used-by?thing=${thing}&id=${encodeURIComponent(id)}`).catch(() => null);
        const uses = found?.uses ?? [];
        if (uses.length && refusedTitle) return confirm({ title: refusedTitle, body: <div className="space-y-2"><UsedByList uses={uses} advice={advice} /></div> });
        return confirm({ destructive: true, ...request, body: uses.length ? <div className="space-y-2">{request.body}<UsedByList uses={uses} advice={advice} /></div> : request.body });
    }, [confirm]);
}
