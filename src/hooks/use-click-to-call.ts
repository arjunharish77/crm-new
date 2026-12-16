"use client";

import { useCallback, useState } from "react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useActiveCall } from "@/providers/active-call-provider";
import { useConfirm } from "@/components/common/dialogs-provider";

type ClickToCallInput = {
    leadId?: string | null;
    opportunityId?: string | null;
    // Call back the customer on this call (the number may be hidden from this user).
    callLogId?: string | null;
    label?: string | null;
    // Screens that run their own outcome flow (campaign queue) opt out of the shared tracker.
    track?: boolean;
};

// Shared across every click-to-call surface (Lead detail, Opportunity detail, and any future
// call site) so the same audit-logged, record-access-scoped server path
// (buildClickToCallPayloadForTenant) backs all of them -- no surface reimplements the fetch.
//
// Every call asks first (owner decision, 16 Dec 2026): "Do you want to initiate a call with <name>?"
// Yes / No; nothing is sent until Yes. Without a number (hidden from this user by field
// permissions) the call goes by record or call id and the server dials the stored number.
export function useClickToCall() {
    const [calling, setCalling] = useState(false);
    const { trackCall } = useActiveCall();
    const confirm = useConfirm();

    const call = useCallback(async (phoneNumber: string | null | undefined, context: ClickToCallInput = {}) => {
        if (!phoneNumber && !context.leadId && !context.opportunityId && !context.callLogId) {
            toast.error("No phone number on this record");
            return;
        }
        const who = context.label?.trim() || "this contact";
        const confirmed = await confirm({ title: `Do you want to initiate a call with ${who}?`, confirmLabel: "Yes", cancelLabel: "No" });
        if (!confirmed) return;
        setCalling(true);
        try {
            const result = await apiFetch<{ success: boolean; executed: boolean; blocked?: boolean; blockReason?: string | null; callLogId?: string | null }>(
                "/integrations/telephony/click-to-call",
                { method: "POST", body: JSON.stringify({ ...(phoneNumber ? { phoneNumber } : {}), leadId: context.leadId, opportunityId: context.opportunityId, callLogId: context.callLogId ?? undefined, execute: true }) },
            );
            if (result?.blocked) {
                const reasonLabel = result.blockReason === "TELEPHONY_NOT_ACTIVE"
                    ? "phone calling is switched off in Phone system settings"
                    : result.blockReason === "SUPPRESSED"
                    ? "this number is on the do-not-call list"
                    : result.blockReason === "OPTED_OUT"
                        ? "this contact has opted out of phone contact"
                        : result.blockReason === "DO_NOT_CALL"
                        ? "the lead is marked Do not Call"
                        : result.blockReason === "QUIET_HOURS"
                            ? "it's currently within configured quiet hours"
                            : "compliance rules";
                toast.error(`Call blocked -- ${reasonLabel}`);
            } else {
                toast.success(result?.success ? "Call request sent" : "Click-to-call request created");
                // Watch this call and ask for its outcome when it ends.
                if (context.track !== false && result?.callLogId && result.executed) trackCall({ callLogId: result.callLogId, leadId: context.leadId ?? null, opportunityId: context.opportunityId ?? null, label: context.label ?? null });
            }
            return result;
        } catch (error: any) {
            toast.error(error?.message || "Failed to start click-to-call");
        } finally {
            setCalling(false);
        }
    }, [trackCall, confirm]);

    return { call, calling };
}
