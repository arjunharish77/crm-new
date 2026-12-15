"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2 } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PageHeader } from "@/components/layout/page-header";
import { ErrorState } from "@/components/common/error-state";
import { useAuth } from "@/providers/auth-provider";
import { PlatformDomainList, type PlatformDomainRow, type PlatformTenantRow } from "@/components/communications/domains/platform-domain-list";

// Platform admin › Email domains (Communications P2 domain setup, Q4): turn the feature on per
// workspace and set its limit; see every domain's state, read only.
export default function PlatformEmailDomainsPage() {
    const { user } = useAuth();
    const [data, setData] = useState<{ tenants: PlatformTenantRow[]; domains: PlatformDomainRow[] } | null>(null);
    const [failed, setFailed] = useState(false);
    const [savingTenantId, setSavingTenantId] = useState<string | null>(null);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            setData(await apiFetch("/platform-admin/communications/domains"));
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { if (user?.isPlatformAdmin) void load(); }, [user?.isPlatformAdmin, load]);

    const save = async (value: { tenantId: string; enabled: boolean; domainLimit: number }) => {
        setSavingTenantId(value.tenantId);
        try {
            await apiFetch("/platform-admin/communications/domains/settings", { method: "PUT", body: JSON.stringify(value) });
            toast.success("Saved");
            await load();
        } catch (caught: any) {
            toast.error(caught?.message || "Couldn't save");
        } finally {
            setSavingTenantId(null);
        }
    };

    if (!user?.isPlatformAdmin) return <div className="p-8 text-center">You do not have permission to view this page.</div>;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="Email domains" description="Client sending domains: who may add them, and how verification is going. Sending is not available yet." />
            {failed ? <ErrorState title="Email domains couldn't be loaded" onRetry={load} /> : !data ? (
                <div className="flex justify-center py-12"><Loader2 className="size-6 animate-spin text-muted-foreground" aria-label="Loading" /></div>
            ) : (
                <PlatformDomainList tenants={data.tenants} domains={data.domains} onSaveSettings={save} savingTenantId={savingTenantId} />
            )}
        </div>
    );
}
