"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { describeDevice } from "@/lib/display/device";
import { Card } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { ErrorState } from "@/components/common/error-state";

type SignIn = { id: string; userAgent: string | null; ipAddress: string | null; createdAt: string; isImpersonation: boolean };

// Sign-in & security › Sign-in history: the last 20 sign-ins to this account, ended ones included.
export function SignInHistorySection() {
    const [rows, setRows] = useState<SignIn[] | null>(null);
    const [failed, setFailed] = useState(false);
    const load = useCallback(() => {
        setFailed(false);
        apiFetch<SignIn[]>("/sessions/history").then((data) => setRows(Array.isArray(data) ? data : [])).catch(() => setFailed(true));
    }, []);
    useEffect(load, [load]);
    if (failed) return <ErrorState variant="inline" description="The sign-in history couldn't be loaded." onRetry={load} />;
    return (
        <div className="min-w-0 space-y-3">
            <p className="text-sm text-muted-foreground">If you don&apos;t recognise one, change your password and sign out your other devices.</p>
            <Card className="overflow-hidden py-0">
                {!rows ? (
                    // The sentence above and the card are there from the start; rows the size of real ones stand in.
                    <div role="status">
                        <span className="sr-only">Loading your sign-in history</span>
                        <ul aria-hidden className="divide-y">
                            {Array.from({ length: 5 }).map((_, index) => (
                                <li key={index} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-3 py-1.5">
                                    <Skeleton className="h-5 w-40" />
                                    <Skeleton className="h-5 max-w-full" style={{ width: `${14 + ((index * 5) % 9)}rem` }} />
                                </li>
                            ))}
                        </ul>
                    </div>
                ) : rows.length ? (
                    <ul className="divide-y">
                        {rows.map((row) => (
                            <li key={row.id} className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5 px-3 py-1.5 text-sm">
                                <span className="min-w-0 break-words">{formatWorkspaceDateTime(row.createdAt)}</span>
                                <span className="min-w-0 break-words text-muted-foreground">{row.isImpersonation ? "Support, signed in as you" : describeDevice(row.userAgent)} · {row.ipAddress || "Unknown IP"}</span>
                            </li>
                        ))}
                    </ul>
                ) : <p className="px-3 py-2 text-sm text-muted-foreground">No sign-ins recorded yet.</p>}
            </Card>
        </div>
    );
}
