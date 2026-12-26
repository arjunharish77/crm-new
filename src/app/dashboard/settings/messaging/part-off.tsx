"use client";

import Link from "next/link";
import { Lock } from "lucide-react";
import { EmptyState } from "@/components/common/empty-state";
import { Button } from "@/components/ui/button";
import { useAuth } from "@/providers/auth-provider";

/**
 * A tab whose module or switch is off for this workspace. The tab stays in its place and says what the
 * part is for and who switches it on (owner, 25 Dec 2026: a page that silently left its tabs out read as
 * if they had been lost). Nothing is asked of the part's API while it is off.
 * Only a Super Admin switches these on, and Settings › Modules doesn't list them while they are off
 * (module-availability.ts), so a workspace admin is told to ask; a Super Admin gets the link.
 */
export function PartOff({ title, description, superAdminHref }: { title: string; description: string; superAdminHref?: string }) {
    const { user } = useAuth();
    const tenantId = (user as { tenantId?: string | null } | null)?.tenantId;
    const href = !user?.isPlatformAdmin ? null
        : superAdminHref ?? (tenantId ? `/platform-admin/tenants/${encodeURIComponent(tenantId)}?section=modules` : "/platform-admin/tenants");
    return (
        <EmptyState
            variant="inline"
            icon={<Lock />}
            title={title}
            description={`${description} It isn't switched on for this workspace yet${href ? "." : ": ask Unnatify support to turn it on."}`}
            action={href ? <Button asChild size="sm" variant="outline"><Link href={href}>Switch it on</Link></Button> : undefined}
        />
    );
}
