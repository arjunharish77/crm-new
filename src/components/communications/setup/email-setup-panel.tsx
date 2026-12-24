"use client";

import { useCallback, useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { ErrorState } from "@/components/common/error-state";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useAuth } from "@/providers/auth-provider";
import { EmailSetupChecklist, type EmailSetupView } from "@/components/communications/setup/email-setup-checklist";

// The checklist's shape while it loads: the status line, then two groups of rows the size of real
// ones (an icon, a name with its status, a sentence, and a button on some), so the tab keeps about
// the height it will have. The checklist has nine items.
function ChecklistSkeleton() {
    const group = (rows: number, startsAt: number) => (
        <div aria-hidden>
            <Skeleton className="h-5 w-36" />
            <ul>
                {Array.from({ length: rows }).map((_, index) => (
                    <li key={index} className="flex min-w-0 gap-3 border-b py-2.5 last:border-b-0">
                        <Skeleton className="mt-0.5 size-5 shrink-0 rounded-full" />
                        <div className="min-w-0 flex-1 space-y-1">
                            <Skeleton className="h-[22px] w-56 max-w-full" />
                            <Skeleton className="h-5 max-w-full" style={{ width: `${45 + (((startsAt + index) * 17) % 35)}%` }} />
                        </div>
                        {(startsAt + index) % 2 === 0 ? <Skeleton className="h-8 w-28 shrink-0" /> : null}
                    </li>
                ))}
            </ul>
        </div>
    );
    return (
        <div role="status" className="min-w-0 space-y-3" data-loading>
            <span className="sr-only">Loading the email setup</span>
            <Skeleton className="h-8 w-72 max-w-full" />
            {group(4, 0)}
            {group(5, 4)}
        </div>
    );
}

// Settings › Messaging & AI › Email, Setup tab (Communications P2 WP-M; a page of its own under
// Communications until 24 Dec 2026, whose address redirects here): what this workspace needs before it
// can send email through Unnatify, and who fixes each item. Workspace admins only (the API checks again).
// The other email settings are the tabs beside this one, so they aren't listed again under the checklist.
export function EmailSetupPanel() {
    const { user } = useAuth();
    const isAdmin = Boolean(user?.isTenantAdmin || user?.isPlatformAdmin);
    const [view, setView] = useState<EmailSetupView | null>(null);
    const [failed, setFailed] = useState(false);
    const load = useCallback(async () => {
        setFailed(false);
        try {
            setView(await apiFetch<EmailSetupView>("/communications/email-setup"));
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { if (isAdmin) void load(); }, [isAdmin, load]);

    if (!isAdmin) return <ErrorState kind="permission" title="Only workspace admins can see the email setup" />;
    if (failed) return <ErrorState title="The email setup couldn't be loaded" onRetry={load} />;
    if (!view) return <ChecklistSkeleton />;
    return <EmailSetupChecklist view={view} showCodes={Boolean(user?.isPlatformAdmin)} action={<Button variant="outline" size="sm" onClick={() => void load()}>Check again</Button>} />;
}
