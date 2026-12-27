"use client";

import { useCallback, useEffect, useState } from "react";
import { Plus } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { Section } from "@/components/common/section";
import { StatusBadge } from "@/components/common/status-badge";
import { BlockedNumbers } from "@/components/communications/blocked-numbers";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { RowActionsMenu, type RowAction } from "@/components/communications/shared/row-actions-menu";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { WhatsAppConnectionLog } from "@/components/whatsapp/connection-log";
import { ConnectDialog, CopyField, WebhookDialog } from "@/components/whatsapp/settings/connect-dialog";
import { NUMBER_TEAMS_HELP, NumberTeamsDialog, NumberTemplatesDialog, numberAccessText } from "@/components/whatsapp/settings/number-dialogs";
import { TemplatesTab } from "@/components/whatsapp/settings/templates-tab";
import type { Connection, NumberRow, Webhook, WhatsAppSettings } from "@/components/whatsapp/settings/types";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ChannelMessagingPanel } from "../../integrations/section-messaging";
import { useModuleOn } from "../gates";
import { PartOff } from "../part-off";

// Settings › Messaging & AI › WhatsApp (docs/crm/WHATSAPP_DESIGN.md): the workspace's own accounts and
// numbers, what fills each template's blanks (W6), and what happens with unknown numbers (W4).
// One page, one tab each (owner, 24 Dec 2026). The fourth tab, "Campaign provider", is the provider a
// workspace connects itself for WhatsApp campaigns, journeys and automation messages; it used to be part
// of Settings › Integrations › "Email, SMS & WhatsApp". It is for every workspace, so the page has no
// gate of its own. The three chat tabs need the module COMMUNICATIONS_WHATSAPP: without it they stay in
// their place and say what they are for and how to get them (owner, 25 Dec 2026; they used to be left
// out without a word), and nothing is asked of the chat's API.

const post = (path: string) => apiFetch<any>(path, { method: "POST" });
const messageOf = (error: unknown, otherwise: string) => (error as Error)?.message || otherwise;

export default function WhatsAppSettingsPage() {
    const confirm = useConfirm();
    const chatOn = useModuleOn("COMMUNICATIONS_WHATSAPP");
    const [settings, setSettings] = useState<WhatsAppSettings | null>(null);
    const [failure, setFailure] = useState<string | null>(null);
    const [busy, setBusy] = useState<string | null>(null);
    const [editing, setEditing] = useState<Connection | "new" | null>(null);
    const [webhook, setWebhook] = useState<Webhook | null>(null);
    // A number's windows (W16, W14): who may start chats from it, and the templates it may send.
    const [numberTeams, setNumberTeams] = useState<NumberRow | null>(null);
    const [numberTemplates, setNumberTemplates] = useState<NumberRow | null>(null);
    // The Templates tab stays mounted once visited: it reads its list again after a number's templates changed.
    const [templatesChanged, setTemplatesChanged] = useState(0);

    const load = useCallback(async () => {
        try {
            // The templates are read by their own tab, a page at a time.
            setSettings(await apiFetch<WhatsAppSettings>("/communications/whatsapp/settings"));
            setFailure(null);
        } catch (error) {
            setFailure(messageOf(error, "WhatsApp settings couldn't be loaded"));
        }
    }, []);
    useEffect(() => { if (chatOn) void load(); }, [chatOn, load]);

    /** One action at a time; the page is read again afterwards, also when it failed (health may have changed). */
    const run = async (key: string, action: () => Promise<string | null>, otherwise: string) => {
        setBusy(key);
        try {
            const done = await action();
            if (done) toast.success(done);
        } catch (error) {
            toast.error(messageOf(error, otherwise));
        } finally {
            await load();
            setBusy(null);
        }
    };
    const saveSettings = (key: string, patch: Record<string, unknown>, done: string) => run(key, async () => { await apiFetch("/communications/whatsapp/settings", { method: "PUT", body: JSON.stringify(patch) }); return done; }, "The change couldn't be saved");
    const setStatus = async (connection: Connection, status: "ACTIVE" | "DISABLED") => {
        if (status === "DISABLED" && !(await confirm({ title: `Turn off ${connection.name}?`, description: "Nobody can send from its numbers and new messages from customers won't arrive. Chats and keys are kept, and you can turn it on again.", confirmLabel: "Turn off", destructive: true }))) return;
        await run(connection.id, async () => { await apiFetch(`/communications/whatsapp/connections/${connection.id}`, { method: "PATCH", body: JSON.stringify({ status }) }); return status === "ACTIVE" ? "Account turned on" : "Account turned off"; }, "The change couldn't be saved");
    };
    const newToken = async (connection: Connection) => {
        if (!(await confirm({ title: "Make a new verify token?", description: "The old one stops working for new checks. Messages keep arriving meanwhile.", confirmLabel: "Make a new token" }))) return;
        await run(connection.id, async () => {
            const saved = await apiFetch<{ webhookPath: string; verifyToken: string }>(`/communications/whatsapp/connections/${connection.id}`, { method: "PATCH", body: JSON.stringify({ newVerifyToken: true }) });
            setWebhook({ path: saved.webhookPath, verifyToken: saved.verifyToken });
            return null;
        }, "A new token couldn't be made");
    };

    const actionsFor = (connection: Connection): RowAction[] => connection.status === "DISABLED"
        ? [{ key: "on", label: "Turn on", onSelect: () => void setStatus(connection, "ACTIVE") }, { key: "edit", label: "Edit name or keys", onSelect: () => setEditing(connection) }]
        : [
            { key: "check", label: "Check now", onSelect: () => void run(connection.id, async () => { await post(`/communications/whatsapp/connections/${connection.id}/check`); return "The account works"; }, "The check failed") },
            { key: "edit", label: "Edit name or keys", onSelect: () => setEditing(connection) },
            { key: "token", label: "New verify token", onSelect: () => void newToken(connection) },
            { key: "off", label: "Turn off", destructive: true, onSelect: () => void setStatus(connection, "DISABLED") },
        ];

    const connections = settings?.connections ?? [];
    const connectButton = <Button onClick={() => setEditing("new")}><Plus className="size-4" aria-hidden />Connect an account</Button>;
    /** A chat tab's content once the settings are here; before that, the error or a placeholder. */
    const whenLoaded = (content: (loaded: WhatsAppSettings) => React.ReactNode) =>
        failure && !settings ? <ErrorState title="WhatsApp settings couldn't be loaded" description={failure} onRetry={() => void load()} /> : !settings ? <FormSkeleton rows={4} /> : content(settings);
    const noAccount = <EmptyState variant="inline" title="No WhatsApp account yet" description="Connect a WhatsApp Business account to chat with leads from the CRM." action={connectButton} />;

    const accounts = whenLoaded(() => !connections.length ? noAccount : (
        <div className="min-w-0 space-y-2">
            <p className="text-sm text-muted-foreground">New chats start from the default number, or from the default of the person&apos;s team. People can pick another one in the chat. {NUMBER_TEAMS_HELP}</p>
            <ul className="divide-y border-y">
                {connections.map((connection) => (
                    <li key={connection.id} className="space-y-2 py-2">
                        <div className="flex items-center justify-between gap-2">
                            <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                                <h2 className="break-words text-sm font-semibold">{connection.name}</h2>
                                <ConnectionBadge connection={connection} />
                                <span className="text-sm text-muted-foreground">Account {connection.accountId}{connection.appId ? ` · App ${connection.appId}` : ""}</span>
                                {connection.lastWebhookAt ? <span className="text-xs text-muted-foreground">Last heard from Meta {formatWorkspaceDateTime(connection.lastWebhookAt)}</span> : null}
                            </div>
                            <RowActionsMenu label={`Actions for ${connection.name}`} actions={actionsFor(connection)} disabled={busy !== null} />
                        </div>
                        {connection.status === "ACTIVE" && connection.healthMessage ? <p role="status" className="text-sm text-status-danger-foreground">{connection.healthMessage}</p> : null}
                        {connection.status === "ACTIVE" && !connection.webhookVerifiedAt ? (
                            <div className="max-w-2xl space-y-2">
                                <p className="text-sm text-status-warning-foreground">Meta hasn&apos;t checked the callback address yet, so messages from customers don&apos;t arrive. Add it under WhatsApp › Configuration in your Meta app.</p>
                                <CopyField id={`callback-${connection.id}`} label="Callback URL" value={`${window.location.origin}${connection.webhookPath}`} />
                            </div>
                        ) : null}
                        {connection.numbers.some((number) => number.isActive) ? (
                            <ul className="ml-4 divide-y border-l pl-3">
                                {connection.numbers.filter((number) => number.isActive).map((number) => (
                                    <li key={number.id} className="flex min-h-8 flex-wrap items-center justify-between gap-2 py-0.5">
                                        <p className="min-w-0 text-sm"><span className="font-medium tabular-nums">{number.displayPhone}</span>{number.verifiedName ? <span className="text-muted-foreground"> · {number.verifiedName}</span> : null}</p>
                                        <div className="flex flex-wrap items-center gap-1">
                                            <span className="mr-1 max-w-64 truncate text-xs text-muted-foreground" title={`Can start chats: ${numberAccessText(number, settings?.teams ?? [])}`}>{numberAccessText(number, settings?.teams ?? [])}</span>
                                            <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => setNumberTeams(number)}>Teams</Button>
                                            <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => setNumberTemplates(number)}>Templates</Button>
                                            {number.isDefault ? <StatusBadge tone="info">Default</StatusBadge> : <Button size="xs" variant="ghost" disabled={busy !== null} onClick={() => void saveSettings(number.id, { defaultNumberId: number.id }, "Default number changed")}>Make default</Button>}
                                        </div>
                                    </li>
                                ))}
                            </ul>
                        ) : null}
                    </li>
                ))}
            </ul>
        </div>
    ));

    const templateList = whenLoaded(() => !connections.length ? noAccount : <TemplatesTab connections={connections} onSynced={() => void load()} refreshKey={templatesChanged} />);

    const unknownNumbers = whenLoaded((loaded) => (
        <Section title="Messages from unknown numbers" layout="split" description="When someone who isn't a lead writes to you.">
            <RadioGroup value={loaded.unknownNumbers} disabled={busy !== null} aria-label="Messages from unknown numbers" onValueChange={(unknownNumbers) => void saveSettings("unknown", { unknownNumbers }, "Saved")}>
                <Choice value="LIST" title="Keep them in Not leads yet" hint="Admins, and people who can see every lead, link each chat to a lead." />
                <Choice value="CREATE_LEAD" title="Create a lead" hint="A lead is made from the name and number, and your assignment rules give it an owner." />
            </RadioGroup>
        </Section>
    ));

    // Owner, 24 Dec 2026: each workspace decides whether partner logins get WhatsApp. Off unless turned on.
    const partnerLogins = whenLoaded((loaded) => (
        <Section title="Partner logins" layout="split" description="People who sign in as a partner see only their own leads.">
            <div className="flex items-start gap-3">
                <Switch id="whatsapp-partner-access" aria-describedby="whatsapp-partner-access-hint" checked={loaded.partnerAccess} disabled={busy !== null}
                    onCheckedChange={(partnerAccess) => void saveSettings("partners", { partnerAccess }, partnerAccess ? "Partner logins can now use WhatsApp" : "Partner logins can no longer use WhatsApp")} />
                <div className="min-w-0">
                    <Label htmlFor="whatsapp-partner-access">Let partner logins chat with their own leads</Label>
                    <p id="whatsapp-partner-access-hint" className="text-sm text-muted-foreground">Their messages go out from your business number. They never see other leads&apos; chats, chats from unknown numbers or these settings.</p>
                </div>
            </div>
        </Section>
    ));

    const campaignProvider = (
        <ChannelMessagingPanel
            channel="WHATSAPP"
            providerTitle="Provider for campaigns"
            providerDescription={chatOn
                ? "Sends WhatsApp campaigns, journey messages and automation messages through a provider you connect yourself. Chats with leads use the accounts on the first tab instead."
                : "Sends WhatsApp campaigns, journey messages and automation messages through a provider you connect yourself."}
            templatesDescription="Plain-text messages for campaigns, journeys and automations sent through this provider."
        />
    );

    return (
        <div className="min-w-0">
            <PageHeader title="WhatsApp"
                description="Chat with leads from your own WhatsApp Business account. Meta bills you directly for messages."
                actions={chatOn && settings && connections.length ? connectButton : undefined} />
            <SettingsSections label="WhatsApp settings" sections={[
                { id: "accounts", label: "Accounts and numbers", content: chatOn ? accounts : <PartOff title="Connect your WhatsApp Business account" description="Connect your account from Meta, choose the numbers your team writes from, and chat with leads inside the CRM." /> },
                { id: "templates", label: "Templates", content: chatOn ? templateList : <PartOff title="Message templates for chats" description="Write WhatsApp templates here, send them to Meta for approval, and choose what fills their blanks." /> },
                { id: "unknown-numbers", label: "Chat rules", content: chatOn ? <div className="space-y-4">{unknownNumbers}{partnerLogins}</div> : <PartOff title="Rules for chats" description="Choose what happens when an unknown number writes to you, and whether partner logins can chat with their own leads." /> },
                { id: "connection-log", label: "Connection log", content: chatOn ? <WhatsAppConnectionLog /> : <PartOff title="What Meta sent, and the connection's health" description="See the events Meta sends to your WhatsApp account, whether each was processed, and when the connection stopped or started working." /> },
                { id: "blocked", label: "Blocked numbers", content: <BlockedNumbers channel="WHATSAPP" /> },
                { id: "campaigns", label: "Campaign provider", content: campaignProvider },
            ]} />
            {editing ? <ConnectDialog connection={editing === "new" ? null : editing} onClose={() => setEditing(null)} onSaved={(next) => { setEditing(null); setWebhook(next); toast.success(next ? "Account connected" : "Account saved"); void load(); }} /> : null}
            {webhook ? <WebhookDialog webhook={webhook} onClose={() => { setWebhook(null); void load(); }} /> : null}
            {numberTeams ? <NumberTeamsDialog number={numberTeams} teams={settings?.teams ?? []} onClose={() => setNumberTeams(null)} onSaved={() => { setNumberTeams(null); void load(); }} /> : null}
            {numberTemplates ? <NumberTemplatesDialog number={numberTemplates} onClose={() => setNumberTemplates(null)} onSaved={() => { setNumberTemplates(null); setTemplatesChanged((current) => current + 1); }} /> : null}
        </div>
    );
}

function ConnectionBadge({ connection }: { connection: Connection }) {
    if (connection.status === "DISABLED") return <StatusBadge tone="neutral">Off</StatusBadge>;
    if (connection.health === "ERROR") return <StatusBadge tone="danger">Needs attention</StatusBadge>;
    if (!connection.webhookVerifiedAt) return <StatusBadge tone="warning">One step left</StatusBadge>;
    return <StatusBadge tone="success">Connected</StatusBadge>;
}

function Choice({ value, title, hint }: { value: string; title: string; hint: string }) {
    return <div className="flex items-start gap-3"><RadioGroupItem value={value} id={`unknown-${value}`} className="mt-0.5" aria-describedby={`unknown-${value}-hint`} /><div><Label htmlFor={`unknown-${value}`}>{title}</Label><p id={`unknown-${value}-hint`} className="text-sm text-muted-foreground">{hint}</p></div></div>;
}
