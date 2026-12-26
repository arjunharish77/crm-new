"use client";

import { useState } from "react";
import { Bot, Plug } from "lucide-react";
import { toast } from "sonner";
import { useConfirm } from "@/components/common/dialogs-provider";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { CopyField } from "@/components/whatsapp/settings/connect-dialog";
import { useActivityFetch } from "@/app/dashboard/settings/security/activity-shared";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDate, formatWorkspaceDateTime, formatWorkspaceRelativeTime } from "@/lib/date-format";

type Connection = { id: string; appName: string; createdAt: string; lastUsedAt: string | null; expiresAt: string };
type MyAiApps = { available: false } | { available: true; address: string; stopped: boolean; canChange: boolean; apps: Array<{ id: string; name: string }>; connections: Connection[] };

// My account › AI apps: the address to give an AI app, how, and the person's own connections. The server
// answers for the signed-in person only, and closes only their own.
export default function MyAiAppsPage() {
    const mine = useActivityFetch<MyAiApps>("/account/ai-apps");
    const data = mine.data;
    return (
        <div className="min-w-0 space-y-4">
            <PageHeader title="AI apps" description="Use the CRM from your own AI app. It sees only what you can see here." />
            {mine.failed ? <ErrorState variant="inline" description="Your AI apps couldn't be loaded." onRetry={mine.retry} />
                : !data ? <FormSkeleton label="Loading your AI apps" />
                    : !data.available ? <EmptyState icon={<Bot />} title="AI apps aren't turned on for you" description="Ask an admin of your workspace if you need them." />
                        : (
                            <>
                                {data.stopped ? <p role="status" className="rounded-lg bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">AI apps are stopped for every workspace for now. Your connections work again when they are back.</p> : null}
                                <SettingsSections
                                    label="AI apps"
                                    sections={[
                                        { id: "connect", label: "Connect", content: <Connect address={data.address} apps={data.apps} canChange={data.canChange} /> },
                                        { id: "connections", label: "My connections", content: <Connections rows={data.connections} reload={mine.retry} /> },
                                    ]}
                                />
                            </>
                        )}
        </div>
    );
}

const quoted = (text: string) => <code className="break-all rounded bg-muted px-1 py-0.5 font-mono text-xs">{text}</code>;

const external = (href: string, label: string) => <a href={href} target="_blank" rel="noopener noreferrer" className="break-all text-primary underline-offset-4 hover:underline">{label}</a>;

/** The steps by app. An app the platform adds later gets the general ones. */
function stepsFor(id: string, address: string): React.ReactNode[] {
    const allow = "Sign in to the CRM when it asks, and choose Allow.";
    if (id === "claude") return [
        <>Open {external("https://claude.ai/customize/connectors", "claude.ai/customize/connectors")} and choose Add, then Add custom connector.</>,
        "Paste the address above and choose Continue. Keep the sign-in Claude recommends, and choose Add.",
        "Choose Connect.",
        allow,
        "In a chat, turn the CRM on under + › Connectors.",
        "In a Team or Enterprise account, its owner first adds the connector under Organization settings › Connectors. You then only choose Connect.",
    ];
    if (id === "chatgpt") return [
        "You need ChatGPT Business, Enterprise or Edu, in a web browser. An admin may have to do this or allow you to.",
        <>Open {external("https://chatgpt.com/plugins", "chatgpt.com/plugins")}, choose +, then Add custom MCP server.</>,
        "Give it a name, paste the address above as the connection URL, and choose OAuth if it asks how to sign in.",
        "Tick that you understand, choose Create as a plugin, and install it.",
        allow,
        "In a new chat, type @ and choose the CRM.",
    ];
    if (id === "claude-code") return [<>In a terminal, run {quoted(`claude mcp add --transport http crm ${address}`)}</>, <>Start Claude Code, type {quoted("/mcp")} and choose “crm”.</>, allow];
    return ["Add the address above as a connection in the app's settings.", allow];
}

function Connect({ address, apps, canChange }: { address: string; apps: Array<{ id: string; name: string }>; canChange: boolean }) {
    if (!apps.length) return <EmptyState variant="inline" icon={<Bot />} title="No app is allowed yet" description="An admin of your workspace has to choose the apps first." />;
    return (
        <div className="max-w-3xl space-y-3">
            <CopyField id="ai-apps-address" label="CRM address" value={address} />
            <p className="text-sm text-muted-foreground">{canChange ? "Your AI app can read the CRM and make changes for you. They carry your name." : "Your AI app can read the CRM. It can't change anything."} What it reads goes to the company behind the app.</p>
            <Card className="gap-0 divide-y py-0">
                {apps.map((app) => (
                    <section key={app.id} aria-labelledby={`ai-steps-${app.id}`} className="px-4 py-3">
                        <h2 id={`ai-steps-${app.id}`} className="text-sm font-semibold">{app.name}</h2>
                        <ol className="mt-1 list-decimal space-y-1 pl-5 text-sm">{stepsFor(app.id, address).map((step, index) => <li key={index}>{step}</li>)}</ol>
                    </section>
                ))}
            </Card>
            <section aria-labelledby="ai-examples">
                <h2 id="ai-examples" className="text-sm font-semibold">What you can ask</h2>
                <ul className="mt-1 list-disc space-y-1 pl-5 text-sm text-muted-foreground">
                    {EXAMPLES.filter((example) => canChange || !example.changes).map((example) => <li key={example.text}>{example.text}</li>)}
                </ul>
                <p className="mt-2 text-sm text-muted-foreground">{canChange ? "Emails, WhatsApp messages, calls, owner changes, bulk changes and exports wait for you under AI requests in the menu. Nothing goes out until you confirm. " : ""}An AI app can make mistakes: check important facts in the CRM.</p>
            </section>
        </div>
    );
}

const EXAMPLES: ReadonlyArray<{ text: string; changes?: true }> = [
    { text: "“Plan my day: what is overdue, and which new leads should I call first?”" },
    { text: "“Tell me what has happened with this lead, and what I promised.”" },
    { text: "“How did my calls go this week, compared with last week?”" },
    { text: "“Add a note to this lead, and a task to call back tomorrow at 11.”", changes: true },
    { text: "“Write a follow-up email to this lead. I will confirm it.”", changes: true },
];

function Connections({ rows, reload }: { rows: Connection[]; reload: () => void }) {
    const confirm = useConfirm();
    const [closing, setClosing] = useState<string | null>(null);
    const disconnect = async (row: Connection) => {
        if (!(await confirm({ title: `Disconnect ${row.appName}?`, description: "It can't use the CRM for you any more. You can connect it again.", confirmLabel: "Disconnect", destructive: true }))) return;
        setClosing(row.id);
        try {
            await apiFetch(`/account/ai-apps/connections/${encodeURIComponent(row.id)}`, { method: "DELETE" });
            toast.success(`${row.appName} disconnected`);
        } catch (error) {
            toast.error((error as Error)?.message || "The connection couldn't be closed");
        } finally {
            setClosing(null);
            reload();
        }
    };
    return (
        <Card className="max-w-3xl gap-0 overflow-hidden py-0">
            {rows.length ? (
                <ul className="divide-y">
                    {rows.map((row) => (
                        <li key={row.id} className="flex flex-wrap items-center justify-between gap-3 px-3 py-2">
                            <div className="min-w-0">
                                <p className="break-words text-sm font-medium">{row.appName}</p>
                                <p className="text-xs text-muted-foreground">{row.lastUsedAt ? `Last used ${formatWorkspaceRelativeTime(row.lastUsedAt)}` : "Not used yet"} · connected {formatWorkspaceDateTime(row.createdAt)} · ends on {formatWorkspaceDate(row.expiresAt)}</p>
                            </div>
                            <Button variant="outline" size="sm" disabled={closing !== null} isLoading={closing === row.id} aria-label={`Disconnect ${row.appName}`} onClick={() => void disconnect(row)}>Disconnect</Button>
                        </li>
                    ))}
                </ul>
            ) : <EmptyState variant="inline" icon={<Plug />} title="Nothing connected" description="An app you connect shows here." />}
        </Card>
    );
}
