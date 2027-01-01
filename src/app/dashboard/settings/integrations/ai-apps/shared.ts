import { useEffect, useRef } from "react";
import type { AgentRecords, AgentState } from "@/lib/mcp/agents";
import type { McpLimits } from "@/lib/mcp/limits";

// What the tabs of Settings › AI apps and agents share.

export const AI_APPS_PATH = "/dashboard/settings/integrations/ai-apps";

export type AiApp = { id: string; name: string; isActive: boolean; onOwnComputer: boolean };
export type Overview = {
    settings: {
        changesEnabled: boolean;
        showContacts: boolean;
        allowAiNetworks: boolean;
        /** Off: what an AI app's change would send or call waits for a person. */
        aiMayContact: boolean;
        allowedAppIds: string[];
        limits: { PERSON?: Partial<McpLimits>; AGENT?: Partial<McpLimits> };
        noticeAcceptedAt: string | null;
    };
    apps: AiApp[];
    ceilings: McpLimits;
    /** The Super Admin's emergency switch. */
    stopped: boolean;
    usesNetworkRule: boolean;
};

type Named = { id: string; name: string | null } | null;
export type Agent = {
    id: string; name: string; state: AgentState; responsible: Named; confirmer: Named; records: AgentRecords; recordsOf: Named; template: Named;
    tools: string[]; showContacts: boolean; limits: Partial<McpLimits>; expiresAt: string; lastUsedAt: string | null; createdAt: string; previousKeyUntil: string | null;
};
/** What the agent window can offer in this workspace. */
export type AgentChoices = { templates: Array<{ id: string; name: string }>; tools: Array<{ name: string; title: string; level: "read" | "everyday" | "sensitive"; group: string }> };

export type SettingsChange = Partial<Omit<Overview["settings"], "noticeAcceptedAt">> & { acceptNotice?: true };

/** `shown`: the tab is the one on screen. Tabs stay mounted, so each reads its list again when it comes back. */
export type TabProps = {
    overview: Overview;
    /** Saves, shows the message and gives back whether it worked. */
    save: (change: SettingsChange, done: string) => Promise<boolean>;
    shown: boolean;
    openNotice: () => void;
};

/** Reads a tab's list again each time the tab is opened, except the first: it has just loaded then. */
export function useReloadWhenShown(shown: boolean, reload: () => void) {
    const seen = useRef(shown);
    const latest = useRef(reload);
    useEffect(() => { latest.current = reload; });
    useEffect(() => {
        if (shown && !seen.current) latest.current();
        seen.current = shown;
    }, [shown]);
}
