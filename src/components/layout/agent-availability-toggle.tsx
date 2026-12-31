"use client";

import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useCallback, useEffect, useState } from "react";
import { Circle, CircleHelp, Clock, Coffee, CircleOff } from "lucide-react";
import { toast } from "sonner";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { useAuth } from "@/providers/auth-provider";
import { usePresence, type Presence } from "@/hooks/use-presence";

type Status = "ONLINE" | "OFFLINE" | "BREAK";

const STATUS_META: Record<Status, { label: string; icon: typeof Circle; className: string }> = {
    ONLINE: { label: "Online", icon: Circle, className: "text-status-success-foreground" },
    BREAK: { label: "On break", icon: Coffee, className: "text-status-warning-foreground" },
    OFFLINE: { label: "Offline", icon: CircleOff, className: "text-muted-foreground" },
};

// Self-service status toggle, deliberately placed in the shared Header (not under
// /dashboard/settings, which is gated to Tenant Admins only) so every rep can set their own
// status regardless of admin permissions -- the supervisor override view lives separately
// under Settings > Agent Availability.
function AgentAvailabilityToggleContent() {
    // null until it's known: showing "offline" while loading, or after a failure, would be wrong.
    const [status, setStatus] = useState<Status | null>(null);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState(false);
    const [presence, setPresence] = useState<Presence | null>(null);
    const away = usePresence(status === "ONLINE", presence, setPresence);

    const load = useCallback(() => {
        apiFetch<{ status: Status; presence?: Presence }>("/agent-availability/me")
            .then((data) => { setStatus(data?.status ?? "OFFLINE"); setPresence(data?.presence ?? null); setFailed(false); })
            .catch(() => setFailed(true));
    }, []);
    useEffect(load, [load]);

    const changeStatus = async (next: Status) => {
        if (next === status || saving) return;
        setSaving(true);
        try {
            await apiFetch("/agent-availability/me", { method: "POST", body: JSON.stringify({ status: next }) });
            setStatus(next);
            setFailed(false);
        } catch (error: any) {
            toast.error(error?.message || "Your status couldn't be changed");
        } finally {
            setSaving(false);
        }
    };

    const Meta = away ? { label: "Away", icon: Clock, className: "text-status-warning-foreground" } : status ? STATUS_META[status] : { label: failed ? "Unknown" : "Loading", icon: CircleHelp, className: "text-muted-foreground" };
    const Icon = Meta.icon;

    return (
        <DropdownMenu onOpenChange={(open) => { if (open && failed) load(); }}>
            <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="gap-1.5 px-2 sm:px-3" aria-label={`Taking calls: ${Meta.label}`} disabled={saving}>
                    <Icon className={`size-3 ${status && !away ? "fill-current" : ""} ${Meta.className}`} />
                    <span className="hidden md:inline"><span className="font-normal text-muted-foreground">Calls:</span> {Meta.label.toLowerCase()}</span>
                </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="max-w-64">
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">{failed ? "Your status couldn't be loaded. Choose one to set it." : presence?.watched ? `Your status for calls. After ${presence.awayAfter} minutes without using the CRM you count as away, and new leads go to others until you are back.` : "Your status for calls"}</DropdownMenuLabel>
                {(Object.keys(STATUS_META) as Status[]).map((key) => {
                    const option = STATUS_META[key];
                    const OptionIcon = option.icon;
                    return (
                        <DropdownMenuItem key={key} onSelect={() => changeStatus(key)}>
                            <OptionIcon className={`size-3 fill-current ${option.className}`} />
                            {option.label}
                        </DropdownMenuItem>
                    );
                })}
            </DropdownMenuContent>
        </DropdownMenu>
    );
}

// Renders nothing while the tenant's Telephony module is disabled or suspended (the APIs behind
// it refuse those requests too); hooks stay unconditional inside AgentAvailabilityToggleContent.
export function AgentAvailabilityToggle() {
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const { user } = useAuth();
    // A Super Admin outside a workspace takes no calls, and the API would refuse to say.
    if (!telephonyEnabled || !(user as { tenantId?: string | null } | null)?.tenantId) return null;
    return <AgentAvailabilityToggleContent />;
}
