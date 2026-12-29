"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Plus } from "lucide-react";
import { ErrorState } from "@/components/common/error-state";
import { ModuleGate } from "@/components/common/module-gate";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { apiFetch } from "@/lib/api";
import type { TicketSettings } from "@/lib/server/internal-tickets/categories";
import { CategoriesTab } from "./categories-tab";
import { WorkingHoursTab } from "./working-hours-tab";

export default function InternalTicketSettingsPage() {
    return <ModuleGate moduleKey="INTERNAL_TICKETS" name="Internal Tickets"><InternalTicketSettings /></ModuleGate>;
}

function InternalTicketSettings() {
    const [settings, setSettings] = useState<TicketSettings | null>(null);
    const [failed, setFailed] = useState(false);
    const load = useCallback(async () => {
        setFailed(false);
        try {
            setSettings(await apiFetch<TicketSettings>("/internal-tickets/settings"));
        } catch {
            setFailed(true);
        }
    }, []);
    useEffect(() => { load(); }, [load]);

    return (
        <div className="min-w-0">
            <PageHeader
                title="Internal tickets"
                description="Tickets your staff raise to each other. A category says who works on them, who sees them and how fast."
                primaryAction={<Button asChild><Link href="/dashboard/settings/service/internal-tickets/new"><Plus className="size-4" />Add category</Link></Button>}
            />
            {failed ? <ErrorState description="The settings couldn't be loaded." onRetry={load} /> : !settings ? <Skeleton className="h-48 w-full" /> : (
                <SettingsSections
                    label="Internal ticket settings"
                    sections={[
                        { id: "categories", label: "Categories", content: <CategoriesTab settings={settings} onChange={(categories) => setSettings((current) => current && { ...current, categories })} onReload={load} /> },
                        { id: "hours", label: "Working hours", content: <WorkingHoursTab saved={settings.workingHours} timeZone={settings.timeZone} onSaved={(workingHours) => setSettings((current) => current && { ...current, workingHours })} /> },
                    ]}
                />
            )}
        </div>
    );
}
