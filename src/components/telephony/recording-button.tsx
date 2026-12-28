"use client";

import { useState } from "react";
import { Volume2 } from "lucide-react";
import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { IconButton } from "@/components/ui/icon-button";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { cn } from "@/lib/utils";

const RecordingDialog = lazyWindow(() => import("./recording-dialog").then((loaded) => loaded.RecordingDialog));

/**
 * The one way to a call's recording, everywhere (owner, 28 Dec 2026): a speaker that opens the player.
 * Put it only on an answered call with a recording to play; the server refuses every other call. It takes
 * no height of its own, so a line or table row stays as tall as it was.
 */
export function RecordingButton({ callId, incoming, at, className }: { callId: string; incoming: boolean; at: string; className?: string }) {
    const [open, setOpen] = useState(false);
    const mounted = useOpenedOnce(open);
    const about = `${incoming ? "Incoming" : "Outgoing"} · ${formatWorkspaceDateTime(at)}`;
    return (
        <>
            <IconButton label="Play recording" aria-haspopup="dialog" className={cn("-my-2 text-primary hover:text-primary", className)} onClick={() => setOpen(true)}>
                <Volume2 aria-hidden />
            </IconButton>
            {mounted ? <RecordingDialog open={open} onClose={() => setOpen(false)} callId={callId} about={about} /> : null}
        </>
    );
}
