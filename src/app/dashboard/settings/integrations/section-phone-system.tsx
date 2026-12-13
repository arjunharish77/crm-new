"use client";
import type { ReactNode } from "react";
import { Info } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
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

// Settings › Integrations › Phone system: pick the provider, then the tab for what to set up.
export function PhoneSystemSection({ s }: { s: IntegrationsSettings }) {
    const { user } = useAuth();
    const { sectionState, telephony, setTelephony, savedTelephony, plivoCallbackUrls, plivoCallbackError, callLogs, fetchTelephony, copyToClipboard, savingTelephony, telephonyProblems, handleSaveTelephony } = s;
    const patch: DraftPatch = (changes) => setTelephony((current) => ({ ...current, ...changes }));
    const tabs = phoneSystemTabs(telephony.providerKind);
    return (
        <div className="min-w-0 space-y-4">{sectionState.telephony === 'loading' ? <p role="status" className="py-4 text-sm text-muted-foreground">Loading telephony…</p> : sectionState.telephony === 'error' ? <div role="alert" className="rounded-lg border p-4 text-sm">Unable to load telephony. <Button variant="outline" size="sm" onClick={fetchTelephony}>Retry</Button></div> : <>
                    <ProviderCard draft={telephony} onChange={patch} plivoCallbackUrls={plivoCallbackUrls} plivoCallbackError={plivoCallbackError} onCopy={copyToClipboard} />
                    {tabs.length === 0 ? (
                        <Alert variant="info"><Info /><AlertDescription>Choose a provider to set up calling.</AlertDescription></Alert>
                    ) : (
                        <>
                            <SettingsSections label="Phone system section" urlKey="phoneTab" sections={tabs.map((tab) => {
                                const Tab = TAB_COMPONENTS[tab.id];
                                return { id: tab.id, label: tab.label, content: <Tab draft={telephony} onChange={patch} providerKind={telephony.providerKind!} savedDraft={savedTelephony} hasUnsavedChanges={isDraftDirty(savedTelephony, telephony)} tenantId={user?.tenantId ?? null} settings={s} /> };
                            })} />
                            <div className="flex min-w-0 flex-wrap items-center justify-end gap-3 border-t pt-4">
                                {telephonyProblems.length > 0 ? <ul role="alert" className="mr-auto min-w-0 list-disc space-y-0.5 pl-5 text-sm text-destructive">{telephonyProblems.map((problem) => <li key={problem}>{problem}</li>)}</ul> : null}
                                <Button type="button" onClick={handleSaveTelephony} disabled={savingTelephony} aria-busy={savingTelephony}>{savingTelephony ? "Saving…" : "Save phone system"}</Button>
                            </div>
                        </>
                    )}

                    <RecentCallsCard callLogs={callLogs} />
                </>}</div>
    );
}
