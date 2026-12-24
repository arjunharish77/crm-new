"use client";

import Link from "next/link";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";

export type RecordLoadError = "no-access" | "failed";

/** The API answers 404 both for a record someone else owns and for one that doesn't exist (403 for a role that can't read the module). */
export function recordLoadError(error: unknown): RecordLoadError {
    const status = (error as { status?: number } | null)?.status;
    return status === 403 || status === 404 ? "no-access" : "failed";
}

// A record page that couldn't open. No access: a plain sentence and the way back, no "Try again" (it
// can't help). Anything else (network, server) keeps the retry.
export function RecordLoadErrorState({ error, noun, listHref, listLabel, onRetry }: { error: RecordLoadError; noun: string; listHref: string; listLabel: string; onRetry: () => void }) {
    if (error === "failed") return <ErrorState description={`This ${noun} couldn't be loaded.`} onRetry={onRetry} />;
    return (
        <ErrorState
            kind="permission"
            title={`You don't have access to this ${noun}`}
            description="It may belong to someone else, or it may have been deleted or merged."
            action={<Button variant="outline" asChild><Link href={listHref}>{listLabel}</Link></Button>}
        />
    );
}
