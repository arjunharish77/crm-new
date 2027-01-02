"use client";

import { lazyWindow, useOpenedOnce } from "@/components/common/lazy-window";
import { useAuth } from "@/providers/auth-provider";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { canBulkCallWithVoiceBots, voiceBotAccess } from "@/lib/voice-bot-access-level";

// "Call with voice bot" (voice bot plan wave F): from a lead or opportunity, or a selection of
// them (up to 5,000). The bot calls within its calling hours and daily limit; records it can't
// call (no phone, asked for no bot calls, already waiting) are listed with the reason.

export type VoiceBotTarget = { leadId?: string | null; opportunityId?: string | null };
export type CallWithVoiceBotProps = {
    open: boolean;
    onClose: () => void;
    count: number;
    noun: [string, string];
    // For one record: its name, for the messages.
    recordName?: string | null;
    resolveTargets: () => Promise<VoiceBotTarget[]>;
    onQueued?: () => void;
};

const CallWindow = lazyWindow(() => import("./call-with-voice-bot-dialog").then((loaded) => loaded.CallWithVoiceBotWindow));

export function CallWithVoiceBotDialog(props: CallWithVoiceBotProps) {
    return useOpenedOnce(props.open) ? <CallWindow {...props} /> : null;
}

// Whether this person may start bot calls here: the module (and the phone system it needs) is on,
// and their role's Voice bots level is Use or Manage. Several at once also needs the bulk switch.
export function useVoiceBotCalling() {
    const { user } = useAuth();
    const voiceBotsOn = useModuleEnabled("VOICE_BOT");
    const telephonyOn = useModuleEnabled("TELEPHONY");
    const enabled = voiceBotsOn && telephonyOn;
    const access = voiceBotAccess(user as any);
    const canCall = enabled && (access === "use" || access === "manage");
    return { canCall, canBulkCall: canCall && canBulkCallWithVoiceBots(user as any), canManage: enabled && access === "manage" };
}
