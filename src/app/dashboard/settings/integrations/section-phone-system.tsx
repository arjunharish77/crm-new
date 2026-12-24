"use client";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { SettingsSections } from "@/components/layout/settings-sections";
import type { IntegrationsSettings } from "./use-integrations-settings";
import { useAuth } from "@/providers/auth-provider";
import { ProviderCard } from "./phone-system/provider-card";
import { NumbersAgentsTab } from "./phone-system/numbers-agents-tab";
import { CallUpdatesTab } from "./phone-system/call-updates-tab";
import { AgentPanelPopupTab } from "./phone-system/agent-panel-popup-tab";
import { TeamsTab } from "./phone-system/teams-tab";
import { ComplianceQueuesTab } from "./phone-system/compliance-queues-tab";
import { TestTab } from "./phone-system/test-tab";
import { RecentCallsCard } from "./phone-system/recent-calls";
import type { PhoneSystemTabProps } from "./phone-system/tab-props";
import { isDraftDirty, phoneSystemTabs, type DraftPatch, type PhoneSystemTabId } from "./phone-system/telephony-draft";

// Each tab lives in its own file and takes the same props.
const TAB_COMPONENTS: Record<PhoneSystemTabId, (props: PhoneSystemTabProps) => ReactNode> = {
    numbers: NumbersAgentsTab,
    "call-updates": CallUpdatesTab,
    "panel-popup": AgentPanelPopupTab,
    teams: TeamsTab,
    compliance: ComplianceQueuesTab,
    test: TestTab,
};

// The one Save of the phone system, shown in the page header so it is in view on every tab.
// Everything on the tabs is one draft; the do-not-call list and the secrets save on their own.
export function PhoneSystemSaveButton({ s }: { s: IntegrationsSettings }) {
    const { sectionState, telephony, savedTelephony, savingTelephony, handleSaveTelephony } = s;
    if (sectionState.telephony !== "ready" || !telephony.providerKind) return null;
    return (
        <>
            {isDraftDirty(savedTelephony, telephony) ? <span className="text-sm text-muted-foreground">Unsaved changes</span> : null}
            <Button type="button" onClick={handleSaveTelephony} disabled={savingTelephony} aria-busy={savingTelephony}>{savingTelephony ? "Saving…" : "Save phone system"}</Button>
        </>
    );
}

// Settings › Calling › Phone system: one topic per tab. Provider first, then what that provider
// needs, and the call log last.
export function PhoneSystemSection({ s }: { s: IntegrationsSettings }) {
    const { user } = useAuth();
    const { sectionState, telephony, setTelephony, savedTelephony, plivoCallbackUrls, plivoCallbackError, callLogs, fetchTelephony, copyToClipboard, telephonyProblems } = s;
    const patch: DraftPatch = (changes) => setTelephony((current) => ({ ...current, ...changes }));
    const tabs = phoneSystemTabs(telephony.providerKind);
    if (sectionState.telephony === "loading") return <p role="status" className="py-4 text-sm text-muted-foreground">Loading telephony…</p>;
    if (sectionState.telephony === "error") return <div role="alert" className="rounded-lg border p-4 text-sm">Unable to load telephony. <Button variant="outline" size="sm" onClick={fetchTelephony}>Retry</Button></div>;
    return (
        <div className="min-w-0 space-y-3">
            {telephonyProblems.length > 0 ? (
                <ul role="alert" className="list-disc space-y-0.5 rounded-lg border border-status-danger bg-status-danger/40 py-2 pl-8 pr-3 text-sm">
                    {telephonyProblems.map((problem) => <li key={problem}>{problem}</li>)}
                </ul>
            ) : null}
            <SettingsSections label="Phone system section" urlKey="phoneTab" sections={[
                { id: "provider", label: "Provider", content: <ProviderCard draft={telephony} onChange={patch} plivoCallbackUrls={plivoCallbackUrls} plivoCallbackError={plivoCallbackError} onCopy={copyToClipboard} /> },
                ...tabs.map((tab) => {
                    const Tab = TAB_COMPONENTS[tab.id];
                    return { id: tab.id, label: tab.label, content: <Tab draft={telephony} onChange={patch} providerKind={telephony.providerKind!} savedDraft={savedTelephony} hasUnsavedChanges={isDraftDirty(savedTelephony, telephony)} tenantId={user?.tenantId ?? null} settings={s} /> };
                }),
                { id: "calls", label: "Recent call logs", content: <RecentCallsCard callLogs={callLogs} /> },
            ]} />
        </div>
    );
}
