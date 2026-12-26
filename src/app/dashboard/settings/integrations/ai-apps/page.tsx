"use client";

import { useCallback, useEffect, useState } from "react";
import { OctagonAlert } from "lucide-react";
import { toast } from "sonner";
import { ErrorState } from "@/components/common/error-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { Button } from "@/components/ui/button";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate } from "@/lib/date-format";
import { MCP_NOTICE } from "@/lib/mcp/words";
import { useModuleOn } from "../../messaging/gates";
import { PartOff } from "../../messaging/part-off";
import { ActivityTab } from "./activity-tab";
import { AgentsTab } from "./agents-tab";
import { AppsTab } from "./apps-tab";
import { ConnectionsTab } from "./connections-tab";
import { PeopleTab } from "./people-tab";
import { PromptsTab } from "./prompts-tab";
import { SettingsTab } from "./settings-tab";
import type { Overview, SettingsChange, TabProps } from "./shared";

// Settings › Integrations › AI apps and agents (docs/crm/modules/mcp.md): who may use the CRM from an AI app,
// which apps, the open connections, what was done, and the workspace's switches. Workspace admins only, and
// only with the module on; the API checks both again. A new tab is one line here.
const TABS: Array<{ id: string; label: string; Tab: (props: TabProps) => React.ReactNode }> = [
    { id: "people", label: "People", Tab: PeopleTab },
    { id: "apps", label: "Apps", Tab: AppsTab },
    { id: "agents", label: "Agents", Tab: AgentsTab },
    { id: "prompts", label: "Prompts", Tab: PromptsTab },
    { id: "connections", label: "Connections", Tab: ConnectionsTab },
    { id: "activity", label: "Activity", Tab: ActivityTab },
    { id: "settings", label: "Settings", Tab: SettingsTab },
];

export default function AiAppsSettingsPage() {
    const moduleOn = useModuleOn("MCP");
    const [overview, setOverview] = useState<Overview | null>(null);
    const [failed, setFailed] = useState(false);
    // The tab SettingsSections opens with, so its list isn't read twice.
    const [active, setActive] = useState(TABS[0].id);
    const [notice, setNotice] = useState(false);
    const [accepting, setAccepting] = useState(false);

    const load = useCallback(() => {
        setFailed(false);
        apiFetch<Overview>("/settings/ai-apps").then(setOverview).catch(() => setFailed(true));
    }, []);
    useEffect(() => { if (moduleOn) load(); }, [moduleOn, load]);

    const save = useCallback(async (change: SettingsChange, done: string) => {
        try {
            setOverview(await apiFetch<Overview>("/settings/ai-apps", { method: "PATCH", body: JSON.stringify(change) }));
            toast.success(done);
            return true;
        } catch (error) {
            toast.error((error as Error)?.message || "The change couldn't be saved");
            return false;
        }
    }, []);
    const accept = async () => {
        setAccepting(true);
        if (await save({ acceptNotice: true }, "Notice accepted")) setNotice(false);
        setAccepting(false);
    };

    const acceptedAt = overview?.settings.noticeAcceptedAt;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="AI apps and agents" description="Let people use the CRM from Claude or ChatGPT, inside their own CRM access." />
            {!moduleOn ? <PartOff title="AI apps and agents" description="People can read and update the CRM from their own AI app, and you decide who, with which app and how much." />
                : failed ? <ErrorState variant="inline" description="The AI app settings couldn't be loaded." onRetry={load} />
                    : !overview ? <FormSkeleton label="Loading the AI app settings" /> : (
                        <>
                            {overview.stopped ? (
                                <p role="status" className="flex items-start gap-2 rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">
                                    <OctagonAlert aria-hidden className="mt-0.5 size-4 shrink-0" />
                                    <span>Unnatify has stopped AI apps for every workspace for now. Your settings are kept.</span>
                                </p>
                            ) : null}
                            {acceptedAt ? null : (
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border bg-muted px-3 py-2 text-sm">
                                    <span className="min-w-0 flex-1">Before you open this for anyone, read what is sent to the AI companies.</span>
                                    <Button size="sm" onClick={() => setNotice(true)}>Read the notice</Button>
                                </div>
                            )}
                            <SettingsSections
                                label="AI apps and agents"
                                onValueChange={setActive}
                                sections={TABS.map(({ id, label, Tab }) => ({ id, label, content: <Tab overview={overview} save={save} shown={active === id} openNotice={() => setNotice(true)} /> }))}
                            />
                            <StandardDialog
                                open={notice}
                                onClose={() => setNotice(false)}
                                title="Before you use AI apps"
                                subtitle={acceptedAt ? `Accepted on ${formatWorkspaceDate(acceptedAt)}` : undefined}
                                actions={acceptedAt ? <Button variant="outline" onClick={() => setNotice(false)}>Close</Button> : (
                                    <>
                                        <Button variant="outline" onClick={() => setNotice(false)}>Not now</Button>
                                        <Button onClick={() => void accept()} isLoading={accepting}>I have read this and accept</Button>
                                    </>
                                )}
                            >
                                <ul className="list-disc space-y-2 pl-5 text-sm">{MCP_NOTICE.map((line) => <li key={line}>{line}</li>)}</ul>
                            </StandardDialog>
                        </>
                    )}
        </div>
    );
}
