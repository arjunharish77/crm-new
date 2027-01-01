"use client";

import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, CircleMinus, XCircle, Loader2, Plus } from "lucide-react";
import { apiFetch } from "@/lib/api";
import { StatusBadge } from "@/components/common/status-badge";
import { Checkbox } from "@/components/ui/checkbox";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { AI_ASSISTANT_DESCRIPTION, AI_ASSISTANT_TITLE, AI_MODULES, AiAssistantLoadState, aiModuleLabel, aiSettingsGate } from "./load-state";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SettingsSections } from "@/components/layout/settings-sections";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { ListPager, usePagedList } from "@/components/common/list-pager";
import { differs, UnsavedGuard } from "../../components/unsaved-guard";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { AI_MONTHLY_LIMIT_USD, AI_REQUEST_STATUS_WORDS, limitAlert, spendOfLimit, usd } from "@/lib/ai-spend-words";

type AiSettings = {
    enabled: boolean;
    providerMode: "DISABLED" | "EXTERNAL_API" | "SELF_HOSTED";
    endpointUrl: string | null;
    model: string | null;
    secretConfig: Record<string, string>;
    maxTokensPerRequest: number;
    timeoutMs: number;
    dailySpendLimitUsd: number | null;
    monthlySpendLimitUsd: number | null;
    allowedModules: string[];
    approvalRequiredForExternalSends: boolean;
};

// Gap checklist Module 7: tenant AI settings (provider connector, spend guardrails, approval
// requirements), prompt governance, and the usage/cost dashboard -- all 3 in one settings page,
// matching this codebase's existing tabbed-settings-page convention (e.g. Integrations).
// UI audit 2026-12-16: AI-01 (bug) a failed load shows an error with retry instead of "Loading…" forever;
// AI-02/AI-03 the allowed modules are a labelled fieldset of checkboxes (keyboard operable, plain names,
// no duplicate id); AI-04 sentence case and punctuation; AI-05 labels on the prompt-template inputs.
// Settings standard (24 Dec 2026): the three parts are the shared settings tabs (?section=), values sit in
// rows with short boxes, and a prompt template is written in a window instead of a form above the list.
export default function AiAssistantSettingsPage() {
    const [settings, setSettings] = useState<AiSettings | null>(null);
    const [saving, setSaving] = useState(false);
    const [savedSettings, setSavedSettings] = useState("");
    const [loadError, setLoadError] = useState(false);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<{ ok: boolean; message: string; blocked?: boolean } | null>(null);
    const [apiKeyInput, setApiKeyInput] = useState("");

    const [templates, setTemplates] = useState<any[]>([]);
    const [editingTemplate, setEditingTemplate] = useState<{ key: string; name: string; template: string } | null>(null);
    // What the template window opened with (closing it by accident asks before typed text is lost), and its save.
    const [openedTemplate, setOpenedTemplate] = useState<{ key: string; name: string; template: string } | null>(null);
    const [savingTemplate, setSavingTemplate] = useState(false);
    const openTemplate = (template: { key: string; name: string; template: string }) => { setOpenedTemplate(template); setEditingTemplate(template); };

    const [usage, setUsage] = useState<any>(null);

    // The list of recent requests shows twelve at a time, so the tab stays on one screen.

    const recentPages = usePagedList<any>(usage?.recent ?? [], 12);

    const loadSettings = () => {
        setLoadError(false);
        return apiFetch<AiSettings>("/ai/settings").then(data => {
            setSettings(data);
            setSavedSettings(JSON.stringify(data));
        }).catch(() => setLoadError(true));
    };
    const hasUnsavedSettings = !!apiKeyInput || JSON.stringify(settings) !== savedSettings;
    useEffect(() => { setTestResult(null); }, [settings, apiKeyInput]);
    const loadTemplates = () => apiFetch<any[]>("/ai/prompt-templates").then(setTemplates).catch(() => setTemplates([]));
    const loadUsage = () => apiFetch<any>("/ai/usage").then(setUsage).catch(() => setUsage(null));

    useEffect(() => {
        loadSettings();
        loadTemplates();
        loadUsage();
    }, []);

    const saveSettings = async () => {
        if (!settings) return;
        setSaving(true);
        try {
            const payload = { ...settings, secretConfig: apiKeyInput ? { apiKey: apiKeyInput } : {} };
            const updated = await apiFetch<AiSettings>("/ai/settings", { method: "PATCH", body: JSON.stringify(payload) });
            setSettings(updated);
            setSavedSettings(JSON.stringify(updated));
            setApiKeyInput("");
            toast.success("AI settings saved");
        } catch (error: any) {
            toast.error(error?.message || "Failed to save AI settings");
        } finally {
            setSaving(false);
        }
    };

    const testConnection = async () => {
        if (hasUnsavedSettings || !settings?.enabled || settings.providerMode === "DISABLED") return;
        setTesting(true);
        setTestResult(null);
        try {
            setTestResult(await apiFetch("/ai/settings/test", { method: "POST" }));
        } catch (error: any) {
            setTestResult({ ok: false, message: error?.message || "Connection test failed" });
        } finally {
            setTesting(false);
            // The test is a request like any other: Usage and cost shows it (or its refusal) at once.
            void loadUsage();
        }
    };

    const saveTemplate = async () => {
        if (!editingTemplate?.key || !editingTemplate.template || savingTemplate) return;
        setSavingTemplate(true);
        try {
            await apiFetch("/ai/prompt-templates", { method: "POST", body: JSON.stringify(editingTemplate) });
            toast.success("New template version saved");
            setEditingTemplate(null);
            loadTemplates();
        } catch (error: any) {
            toast.error(error?.message || "Failed to save template");
        } finally {
            setSavingTemplate(false);
        }
    };

    const toggleTemplateActive = async (id: string, isActive: boolean) => {
        try {
            await apiFetch(`/ai/prompt-templates/${id}`, { method: "PATCH", body: JSON.stringify({ isActive }) });
            loadTemplates();
        } catch {
            toast.error("Failed to update template");
        }
    };

    const gate = aiSettingsGate(settings, loadError);
    if (gate !== "ready" || !settings) return <AiAssistantLoadState gate={gate === "ready" ? "loading" : gate} onRetry={() => void loadSettings()} />;

    const providerTab = (
        <div className="min-w-0">
            <Section title="AI assistant" layout="split" description="Off by default. No AI call is ever made while this is off, whatever the provider below.">
                <div className="flex items-center gap-3">
                    <Switch id="ai-enabled" checked={settings.enabled} onCheckedChange={(checked) => setSettings({ ...settings, enabled: checked })} />
                    <Label htmlFor="ai-enabled">Turn on the AI assistant</Label>
                </div>
            </Section>
            <Section title="Provider" layout="split" description="Any service that speaks the Chat Completions format: OpenAI, Azure OpenAI, or your own server (vLLM, Ollama, LM Studio, LocalAI).">
                <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-3">
                    <div className="w-64 min-w-0 max-w-full space-y-1.5">
                        <Label htmlFor="ai-field-1">Provider mode</Label>
                        <Select value={settings.providerMode} onValueChange={(value) => setSettings({ ...settings, providerMode: value as AiSettings["providerMode"] })}>
                            <SelectTrigger id="ai-field-1" className="w-full"><SelectValue /></SelectTrigger>
                            <SelectContent>
                                <SelectItem value="DISABLED">Disabled</SelectItem>
                                <SelectItem value="EXTERNAL_API">External API (e.g. OpenAI-compatible)</SelectItem>
                                <SelectItem value="SELF_HOSTED">Self-hosted (your own inference server)</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                    <div className="w-64 min-w-0 max-w-full space-y-1.5">
                        <Label htmlFor="ai-field-2">Model name</Label>
                        <Input id="ai-field-2" value={settings.model ?? ""} onChange={(e) => setSettings({ ...settings, model: e.target.value || null })} placeholder="e.g. gpt-4o-mini" />
                    </div>
                    <div className="w-64 min-w-0 max-w-full space-y-1.5">
                        <Label htmlFor="ai-field-4">API key {settings.secretConfig?.apiKey ? "(configured)" : ""}</Label>
                        <Input id="ai-field-4" type="password" value={apiKeyInput} onChange={(e) => setApiKeyInput(e.target.value)} placeholder={settings.secretConfig?.apiKey || "Leave blank to keep existing"} />
                    </div>
                </div>
                <div className="max-w-[49rem] min-w-0 space-y-1.5">
                    <Label htmlFor="ai-field-3">Endpoint URL</Label>
                    <Input id="ai-field-3"
                        value={settings.endpointUrl ?? ""}
                        onChange={(e) => setSettings({ ...settings, endpointUrl: e.target.value || null })}
                        placeholder="https://api.openai.com/v1 or your self-hosted server's URL"
                    />
                    <p className="text-xs text-muted-foreground">The assistant calls <code className="break-all">POST {"{endpoint}"}/chat/completions</code>. Both provider modes work the same way; only the address differs.</p>
                </div>
            </Section>
            <Section title="Limits" layout="split" description={<>An empty monthly limit is the standard one of {usd(AI_MONTHLY_LIMIT_USD)}; an empty daily one is no limit. A request is refused when what is left doesn&apos;t cover its expected cost. Days and months follow the workspace&apos;s time zone. Voice bots have their own limits.</>}>
                <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-3">
                    <div className="w-32 space-y-1.5">
                        <Label htmlFor="ai-field-5">Max tokens</Label>
                        <Input id="ai-field-5" type="number" value={settings.maxTokensPerRequest} onChange={(e) => setSettings({ ...settings, maxTokensPerRequest: Number(e.target.value) || 1024 })} aria-describedby="ai-field-5-help" />
                        <p id="ai-field-5-help" className="text-xs text-muted-foreground">Per request</p>
                    </div>
                    <div className="w-32 space-y-1.5">
                        <Label htmlFor="ai-field-6">Timeout (ms)</Label>
                        <Input id="ai-field-6" type="number" value={settings.timeoutMs} onChange={(e) => setSettings({ ...settings, timeoutMs: Number(e.target.value) || 30000 })} />
                    </div>
                    <div className="w-32 space-y-1.5">
                        <Label htmlFor="ai-field-7">Daily spend (USD)</Label>
                        <Input id="ai-field-7"
                            type="number"
                            placeholder="No limit"
                            value={settings.dailySpendLimitUsd ?? ""}
                            onChange={(e) => setSettings({ ...settings, dailySpendLimitUsd: e.target.value ? Number(e.target.value) : null })}
                        />
                    </div>
                    <div className="w-36 space-y-1.5">
                        <Label htmlFor="ai-field-8">Monthly spend (USD)</Label>
                        <Input id="ai-field-8"
                            type="number"
                            placeholder={`${AI_MONTHLY_LIMIT_USD} (standard)`}
                            value={settings.monthlySpendLimitUsd ?? ""}
                            onChange={(e) => setSettings({ ...settings, monthlySpendLimitUsd: e.target.value ? Number(e.target.value) : null })}
                        />
                    </div>
                </div>
            </Section>
            <Section title="Where it can be used" layout="split">
                <fieldset className="min-w-0 space-y-2" data-ai-modules>
                    <legend className="sr-only">Allowed modules</legend>
                    <div className="flex flex-wrap gap-x-5 gap-y-2">
                        {AI_MODULES.map(({ key: moduleKey, label }) => {
                            const active = settings.allowedModules.includes(moduleKey);
                            return (
                                <div key={moduleKey} className="flex items-center gap-2">
                                    <Checkbox
                                        id={`ai-module-${moduleKey.toLowerCase()}`}
                                        checked={active}
                                        onCheckedChange={(checked) =>
                                            setSettings({
                                                ...settings,
                                                allowedModules: checked === true ? [...settings.allowedModules.filter((m) => m !== moduleKey), moduleKey] : settings.allowedModules.filter((m) => m !== moduleKey),
                                            })
                                        }
                                    />
                                    <Label htmlFor={`ai-module-${moduleKey.toLowerCase()}`} className="font-normal">{label}</Label>
                                </div>
                            );
                        })}
                    </div>
                </fieldset>
            </Section>
            <Section title="Approval for one-off messages" layout="split" description="Applies to AI-drafted sends and to messages typed with &quot;Send message&quot; on a lead or opportunity. Workspace admins' own messages aren't held. Campaigns and automations are unaffected.">
                <div className="flex items-center gap-3">
                    <Switch
                        id="ai-approval"
                        checked={settings.approvalRequiredForExternalSends}
                        onCheckedChange={(checked) => setSettings({ ...settings, approvalRequiredForExternalSends: checked })}
                    />
                    <Label htmlFor="ai-approval">Require a second admin&apos;s approval</Label>
                </div>
            </Section>
            <div className="space-y-2 pt-3">
                <div className="flex flex-wrap gap-2">
                    <Button onClick={saveSettings} disabled={saving || testing}>{saving ? "Saving…" : "Save settings"}</Button>
                    <Button variant="outline" onClick={testConnection} disabled={testing || saving || hasUnsavedSettings || !settings.enabled || settings.providerMode === "DISABLED"}>
                        {testing ? <Loader2 className="size-4 animate-spin" /> : null}
                        Test connection
                    </Button>
                </div>
                {hasUnsavedSettings && <p className="text-sm text-muted-foreground">Save settings before testing the connection. The test uses the saved endpoint, model and API key.</p>}
                {!settings.enabled && <p className="text-sm text-muted-foreground">Turn on the AI assistant and save a provider configuration to test it.</p>}
                {settings.enabled && settings.providerMode !== "DISABLED" && !hasUnsavedSettings ? <p className="text-sm text-muted-foreground">A test is a small request to the provider. It counts towards the spend limits and shows in Usage and cost.</p> : null}
                {testResult && (
                    // A test that a spend limit refused is neither a good nor a broken connection, so it isn't red.
                    <Alert variant={testResult.ok ? "default" : testResult.blocked ? "info" : "destructive"}>
                        {testResult.ok ? <CheckCircle2 className="size-4" /> : testResult.blocked ? <CircleMinus className="size-4" /> : <XCircle className="size-4" />}
                        <AlertDescription>{testResult.message}</AlertDescription>
                    </Alert>
                )}
            </div>
        </div>
    );

    const templatesTab = (
        <div className="min-w-0 space-y-2">
            <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">The instructions the assistant is given for each task. The built-in ones are used until you save your own version.</p>
                <Button size="sm" onClick={() => openTemplate({ key: "", name: "", template: "" })}>
                    <Plus className="size-4" />
                    New template version
                </Button>
            </div>
            {templates.length === 0 ? <p className="text-sm text-muted-foreground">No custom template versions yet.</p> : (
                <ul className="divide-y border-y">
                    {templates.map((template) => (
                        <li key={template.id} className="flex min-h-9 min-w-0 flex-wrap items-center justify-between gap-x-3 py-1 text-sm">
                            <div className="min-w-0 break-all">
                                <span className="font-medium">{template.name}</span>{" "}
                                <span className="text-xs text-muted-foreground">{template.key} v{template.version}</span>
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                                <StatusBadge tone={template.isActive ? "success" : "neutral"} label={template.isActive ? "Active" : "Inactive"} />
                                <Button size="xs" variant="outline" aria-label={`Edit ${template.name}`} onClick={() => openTemplate({ key: template.key ?? "", name: template.name ?? "", template: template.template ?? "" })}>Edit</Button>
                                <Switch aria-label={`${template.name} active`} checked={template.isActive} onCheckedChange={(checked) => toggleTemplateActive(template.id, checked)} />
                            </div>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );

    const usageTab = usage ? (
        <div className="min-w-0 space-y-3">
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <Card className="p-3"><p className="text-xs text-muted-foreground">Requests</p><p className="text-xl font-semibold">{usage.totals?.requests ?? 0}</p></Card>
                <Card className="p-3"><p className="text-xs text-muted-foreground">Failures</p><p className="text-xl font-semibold">{usage.totals?.failures ?? 0}</p></Card>
                <Card className="p-3"><p className="text-xs text-muted-foreground">Est. cost (all time)</p><p className="text-xl font-semibold">${Number(usage.totals?.cost ?? 0).toFixed(2)}</p></Card>
                <Card className="p-3"><p className="text-xs text-muted-foreground">Avg latency</p><p className="text-xl font-semibold">{Math.round(Number(usage.totals?.avgLatencyMs ?? 0))}ms</p></Card>
            </div>
            {usage.budget?.costIsEstimate && (
                <p className="text-xs text-muted-foreground">Estimated: this model isn&apos;t in the price list, so a high rate is assumed.</p>
            )}
            {/* What the spend limits count (owner decision 9, 25 Dec 2026): every request that cost something,
                failed ones included, and the amounts set aside for requests running now, since the workspace's own midnight. */}
            {usage.budget ? (
                <p className="text-xs text-muted-foreground" data-ai-spend-counted>
                    Counted towards the limits: today {spendOfLimit(usage.budget.spendToday, usage.budget.dailySpendLimitUsd)}; this month {spendOfLimit(usage.budget.spendThisMonth, usage.budget.monthlySpendLimitUsd)}.
                    {Number(usage.budget.reservedNow) > 0 ? ` ${usd(usage.budget.reservedNow)} of it is set aside for requests running now.` : ""}
                    {" "}Days and months follow the workspace&apos;s time zone{usage.budget.timeZone ? ` (${usage.budget.timeZone})` : ""}.
                </p>
            ) : null}
            {(usage.budget?.dailyAlert || usage.budget?.monthlyAlert) && (
                <Alert variant="destructive">
                    <AlertDescription>
                        {usage.budget.dailyAlert && `${limitAlert("Today's", usage.budget.spendToday, usage.budget.dailySpendLimitUsd, "daily")} `}
                        {usage.budget.monthlyAlert && `${limitAlert("This month's", usage.budget.spendThisMonth, usage.budget.monthlySpendLimitUsd, "monthly")} `}
                        {Number(usage.budget.refusedToday) > 0 ? `${usage.budget.refusedToday} request${Number(usage.budget.refusedToday) === 1 ? " was" : "s were"} refused today.` : ""}
                    </AlertDescription>
                </Alert>
            )}
            <div className="grid min-w-0 gap-x-8 gap-y-3 lg:grid-cols-2">
                <div className="min-w-0">
                    <h2 className="mb-1 text-sm font-semibold">By feature</h2>
                    <div className="text-sm">
                        {(usage.byModule ?? []).length === 0 ? <p className="text-muted-foreground">Nothing yet.</p> : null}
                        {(usage.byModule ?? []).map((row: any) => (
                            <div key={row.module} className="flex justify-between border-b py-1 last:border-0">
                                <span>{aiModuleLabel(row.module)}</span>
                                <span className="text-muted-foreground">{row.requests} {Number(row.requests) === 1 ? "request" : "requests"} · ${Number(row.cost).toFixed(2)}</span>
                            </div>
                        ))}
                    </div>
                </div>
                <div className="min-w-0">
                    <h2 className="mb-1 text-sm font-semibold">Recent requests</h2>
                    <div className="text-sm">
                        {(usage.recent ?? []).length === 0 ? <p className="text-muted-foreground">Nothing yet.</p> : null}
                        {recentPages.items.map((row: any) => (
                            <div key={row.id} className="flex min-w-0 flex-wrap items-center justify-between border-b py-1 last:border-0">
                                <span>{aiModuleLabel(row.module)} · {formatWorkspaceDateTime(row.createdAt)}</span>
                                <StatusBadge tone={row.status === "SUCCESS" ? "success" : row.status === "IN_PROGRESS" ? "neutral" : "danger"} label={AI_REQUEST_STATUS_WORDS[String(row.status ?? "")] ?? String(row.status ?? "")} />
                            </div>
                        ))}
                    </div>
                    <ListPager paging={recentPages} label="Recent requests" className="mt-2" />
                </div>
            </div>
        </div>
    ) : (
        <FormSkeleton rows={2} label="Loading usage" />
    );

    return (
        <div className="min-w-0 break-words">
            <PageHeader title={AI_ASSISTANT_TITLE} description={AI_ASSISTANT_DESCRIPTION} />
            <SettingsSections label="AI assistant settings" sections={[
                { id: "provider", label: "Provider and guardrails", content: providerTab },
                { id: "templates", label: "Prompt templates", content: templatesTab },
                { id: "usage", label: "Usage and cost", content: usageTab },
            ]} />

            <StandardDialog open={!!editingTemplate} onClose={() => { if (!savingTemplate) setEditingTemplate(null); }} maxWidth="sm" title="Prompt template" subtitle="Saving adds a new version for this key. Earlier versions are kept."
                actions={<><Button variant="outline" disabled={savingTemplate} onClick={() => setEditingTemplate(null)}>Cancel</Button><Button onClick={saveTemplate} disabled={savingTemplate || !editingTemplate?.key || !editingTemplate?.template}>{savingTemplate ? "Saving…" : "Save as new version"}</Button></>}>
                {editingTemplate ? (
                    <div className="space-y-3">
                        <UnsavedGuard dirty={differs(editingTemplate, openedTemplate)} pending={savingTemplate} />
                        <div className="grid gap-3 sm:grid-cols-2">
                            <div className="min-w-0 space-y-1.5">
                                <Label htmlFor="ai-template-key">Key</Label>
                                <Input id="ai-template-key" placeholder="For example summarize_record" value={editingTemplate.key} onChange={(e) => setEditingTemplate({ ...editingTemplate, key: e.target.value })} />
                            </div>
                            <div className="min-w-0 space-y-1.5">
                                <Label htmlFor="ai-template-name">Display name</Label>
                                <Input id="ai-template-name" value={editingTemplate.name} onChange={(e) => setEditingTemplate({ ...editingTemplate, name: e.target.value })} />
                            </div>
                        </div>
                        <div className="min-w-0 space-y-1.5">
                            <Label htmlFor="ai-template-text">Template text</Label>
                            <Textarea id="ai-template-text" rows={8} placeholder="{{tokens}} are allowed" value={editingTemplate.template} onChange={(e) => setEditingTemplate({ ...editingTemplate, template: e.target.value })} />
                        </div>
                    </div>
                ) : null}
            </StandardDialog>
        </div>
    );
}
