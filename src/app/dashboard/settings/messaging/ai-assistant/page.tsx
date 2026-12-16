"use client";

import { PageHeader } from "@/components/layout/page-header";

import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Sparkles, CheckCircle2, XCircle, Loader2, Plus } from "lucide-react";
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
import { Tabs, TabsList, TabsTrigger, TabsContent } from "@/components/ui/tabs";
import { formatWorkspaceDateTime } from "@/lib/date-format";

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
export default function AiAssistantSettingsPage() {
    const [settings, setSettings] = useState<AiSettings | null>(null);
    const [saving, setSaving] = useState(false);
    const [savedSettings, setSavedSettings] = useState("");
    const [loadError, setLoadError] = useState(false);
    const [testing, setTesting] = useState(false);
    const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);
    const [apiKeyInput, setApiKeyInput] = useState("");

    const [templates, setTemplates] = useState<any[]>([]);
    const [editingTemplate, setEditingTemplate] = useState<{ key: string; name: string; template: string } | null>(null);

    const [usage, setUsage] = useState<any>(null);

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
        }
    };

    const saveTemplate = async () => {
        if (!editingTemplate?.key || !editingTemplate.template) return;
        try {
            await apiFetch("/ai/prompt-templates", { method: "POST", body: JSON.stringify(editingTemplate) });
            toast.success("New template version saved");
            setEditingTemplate(null);
            loadTemplates();
        } catch (error: any) {
            toast.error(error?.message || "Failed to save template");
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

    return (
        <div className="min-w-0 space-y-4 break-words">
            <PageHeader title={AI_ASSISTANT_TITLE} description={AI_ASSISTANT_DESCRIPTION} />

            <Tabs defaultValue="provider">
                <TabsList className="mb-4">
                    <TabsTrigger value="provider">Provider and guardrails</TabsTrigger>
                    <TabsTrigger value="templates">Prompt templates</TabsTrigger>
                    <TabsTrigger value="usage">Usage and cost</TabsTrigger>
                </TabsList>

                <TabsContent value="provider" className="space-y-4">
                    <Card className="min-w-0 space-y-4 p-4 sm:p-5">
                        <div className="flex min-w-0 flex-wrap items-center justify-between">
                            <div>
                                <Label htmlFor="ai-enabled" className="text-sm font-semibold">Turn on the AI assistant</Label>
                                <p id="ai-enabled-help" className="text-xs text-muted-foreground">Off by default. No AI call is ever made while this is off, whatever the provider mode below.</p>
                            </div>
                            <Switch id="ai-enabled" aria-describedby="ai-enabled-help" checked={settings.enabled} onCheckedChange={(checked) => setSettings({ ...settings, enabled: checked })} />
                        </div>

                        <div className="grid gap-4 md:grid-cols-2">
                            <div className="min-w-0 space-y-2">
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
                            <div className="min-w-0 space-y-2">
                                <Label htmlFor="ai-field-2">Model name</Label>
                                <Input id="ai-field-2" value={settings.model ?? ""} onChange={(e) => setSettings({ ...settings, model: e.target.value || null })} placeholder="e.g. gpt-4o-mini" />
                            </div>
                            <div className="min-w-0 space-y-2 md:col-span-2">
                                <Label htmlFor="ai-field-3">Endpoint URL</Label>
                                <Input id="ai-field-3"
                                    value={settings.endpointUrl ?? ""}
                                    onChange={(e) => setSettings({ ...settings, endpointUrl: e.target.value || null })}
                                    placeholder="https://api.openai.com/v1 or your self-hosted server's URL"
                                />
                                <p className="text-xs text-muted-foreground">
                                    A Chat Completions-compatible endpoint (<code className="break-all">POST {"{endpoint}"}/chat/completions</code>) — supported by OpenAI, Azure OpenAI,
                                    and most self-hosted inference servers (vLLM, Ollama, LM Studio, LocalAI). Same code path for both provider modes; only the endpoint differs.
                                </p>
                            </div>
                            <div className="min-w-0 space-y-2">
                                <Label htmlFor="ai-field-4">API key {settings.secretConfig?.apiKey ? "(configured)" : ""}</Label>
                                <Input id="ai-field-4" type="password" value={apiKeyInput} onChange={(e) => setApiKeyInput(e.target.value)} placeholder={settings.secretConfig?.apiKey || "Leave blank to keep existing"} />
                            </div>
                            <div className="min-w-0 space-y-2">
                                <Label htmlFor="ai-field-5">Max tokens per request</Label>
                                <Input id="ai-field-5" type="number" value={settings.maxTokensPerRequest} onChange={(e) => setSettings({ ...settings, maxTokensPerRequest: Number(e.target.value) || 1024 })} />
                            </div>
                            <div className="min-w-0 space-y-2">
                                <Label htmlFor="ai-field-6">Timeout (ms)</Label>
                                <Input id="ai-field-6" type="number" value={settings.timeoutMs} onChange={(e) => setSettings({ ...settings, timeoutMs: Number(e.target.value) || 30000 })} />
                            </div>
                            <div className="min-w-0 space-y-2">
                                <Label htmlFor="ai-field-7">Daily spend limit (USD, blank = no limit)</Label>
                                <Input id="ai-field-7"
                                    type="number"
                                    value={settings.dailySpendLimitUsd ?? ""}
                                    onChange={(e) => setSettings({ ...settings, dailySpendLimitUsd: e.target.value ? Number(e.target.value) : null })}
                                />
                            </div>
                            <div className="min-w-0 space-y-2">
                                <Label htmlFor="ai-field-8">Monthly spend limit (USD, blank = no limit)</Label>
                                <Input id="ai-field-8"
                                    type="number"
                                    value={settings.monthlySpendLimitUsd ?? ""}
                                    onChange={(e) => setSettings({ ...settings, monthlySpendLimitUsd: e.target.value ? Number(e.target.value) : null })}
                                />
                            </div>
                        </div>

                        <fieldset className="min-w-0 space-y-2" data-ai-modules>
                            <legend className="text-sm font-medium">Allowed modules</legend>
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

                        <div className="flex min-w-0 flex-wrap items-center justify-between border-t pt-4">
                            <div>
                                <Label htmlFor="ai-approval" className="text-sm font-semibold">Require a second admin&apos;s approval for one-off messages</Label>
                                <p className="text-xs text-muted-foreground">Applies to AI-drafted sends and to messages typed with &quot;Send message&quot; on a lead or opportunity. Workspace admins&apos; own messages aren&apos;t held. Campaigns and automations are unaffected.</p>
                            </div>
                            <Switch
                                id="ai-approval"
                                checked={settings.approvalRequiredForExternalSends}
                                onCheckedChange={(checked) => setSettings({ ...settings, approvalRequiredForExternalSends: checked })}
                            />
                        </div>

                        <div className="flex min-w-0 flex-wrap items-center justify-between border-t pt-4">
                            <div className="flex flex-wrap gap-2">
                                <Button variant="outline" onClick={testConnection} disabled={testing || saving || hasUnsavedSettings || !settings.enabled || settings.providerMode === "DISABLED"}>
                                    {testing ? <Loader2 className="size-4 animate-spin" /> : null}
                                    Test connection
                                </Button>
                                <Button onClick={saveSettings} disabled={saving || testing}>{saving ? "Saving…" : "Save settings"}</Button>
                            </div>
                        </div>
                        {hasUnsavedSettings && <p className="text-sm text-muted-foreground">Save settings before testing the connection. The test uses the saved endpoint, model and API key.</p>}
                        {!settings.enabled && <p className="text-sm text-muted-foreground">Turn on the AI assistant and save a provider configuration to test it.</p>}
                        {testResult && (
                            <Alert variant={testResult.ok ? "default" : "destructive"}>
                                {testResult.ok ? <CheckCircle2 className="size-4" /> : <XCircle className="size-4" />}
                                <AlertDescription>{testResult.message}</AlertDescription>
                            </Alert>
                        )}
                    </Card>
                </TabsContent>

                <TabsContent value="templates" className="space-y-4">
                    <Card className="p-5">
                        <div className="mb-3 flex items-center justify-between">
                            <p className="text-sm font-semibold">Prompt templates</p>
                            <Button size="sm" variant="outline" onClick={() => setEditingTemplate({ key: "", name: "", template: "" })}>
                                <Plus className="size-4" />
                                New / edit template
                            </Button>
                        </div>
                        {editingTemplate && (
                            <div className="mb-4 space-y-2 rounded-lg border p-3">
                                <div className="grid gap-2 md:grid-cols-2">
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
                                    <Textarea id="ai-template-text" rows={5} placeholder="{{tokens}} are allowed" value={editingTemplate.template} onChange={(e) => setEditingTemplate({ ...editingTemplate, template: e.target.value })} />
                                </div>
                                <div className="flex justify-end gap-2">
                                    <Button variant="outline" size="sm" onClick={() => setEditingTemplate(null)}>Cancel</Button>
                                    <Button size="sm" onClick={saveTemplate}>Save as new version</Button>
                                </div>
                            </div>
                        )}
                        <div className="space-y-1.5">
                            {templates.length === 0 && <p className="text-xs text-muted-foreground">No custom template versions yet — built-in defaults are used until you edit one.</p>}
                            {templates.map((template) => (
                                <div key={template.id} className="flex min-w-0 flex-wrap items-center justify-between rounded-md border px-3 py-2 text-sm">
                                    <div className="min-w-0 break-all">
                                        <span className="font-semibold">{template.name}</span>{" "}
                                        <span className="text-xs text-muted-foreground">{template.key} v{template.version}</span>
                                    </div>
                                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                                        <StatusBadge tone={template.isActive ? "success" : "neutral"} label={template.isActive ? "Active" : "Inactive"} />
                                        <Switch aria-label={`${template.name} active`} checked={template.isActive} onCheckedChange={(checked) => toggleTemplateActive(template.id, checked)} />
                                    </div>
                                </div>
                            ))}
                        </div>
                    </Card>
                </TabsContent>

                <TabsContent value="usage" className="space-y-4">
                    {usage ? (
                        <>
                            <div className="grid gap-3 md:grid-cols-4">
                                <Card className="p-4"><p className="text-xs text-muted-foreground">Requests</p><p className="text-xl font-semibold">{usage.totals?.requests ?? 0}</p></Card>
                                <Card className="p-4"><p className="text-xs text-muted-foreground">Failures</p><p className="text-xl font-semibold">{usage.totals?.failures ?? 0}</p></Card>
                                <Card className="p-4"><p className="text-xs text-muted-foreground">Est. cost (all time)</p><p className="text-xl font-semibold">${Number(usage.totals?.cost ?? 0).toFixed(2)}</p></Card>
                                <Card className="p-4"><p className="text-xs text-muted-foreground">Avg latency</p><p className="text-xl font-semibold">{Math.round(Number(usage.totals?.avgLatencyMs ?? 0))}ms</p></Card>
                            </div>
                            {usage.budget?.costIsEstimate && (
                                <p className="text-xs text-muted-foreground">Estimated: this model isn&apos;t in the price list, so a high rate is assumed.</p>
                            )}
                            {(usage.budget?.dailyAlert || usage.budget?.monthlyAlert) && (
                                <Alert variant="destructive">
                                    <AlertDescription>
                                        {usage.budget.dailyAlert && `Today's spend ($${Number(usage.budget.spendToday).toFixed(2)}) has reached the daily limit. `}
                                        {usage.budget.monthlyAlert && `This month's spend ($${Number(usage.budget.spendThisMonth).toFixed(2)}) has reached the monthly limit.`}
                                    </AlertDescription>
                                </Alert>
                            )}
                            <Card className="p-4">
                                <p className="mb-2 text-sm font-semibold">By module</p>
                                <div className="space-y-1 text-sm">
                                    {(usage.byModule ?? []).map((row: any) => (
                                        <div key={row.module} className="flex justify-between border-b py-1 last:border-0">
                                            <span>{aiModuleLabel(row.module)}</span>
                                            <span className="text-muted-foreground">{row.requests} requests · ${Number(row.cost).toFixed(2)}</span>
                                        </div>
                                    ))}
                                </div>
                            </Card>
                            <Card className="p-4">
                                <p className="mb-2 text-sm font-semibold">Recent requests</p>
                                <div className="space-y-1 text-xs">
                                    {(usage.recent ?? []).map((row: any) => (
                                        <div key={row.id} className="flex min-w-0 flex-wrap items-center justify-between border-b py-1 last:border-0">
                                            <span>{aiModuleLabel(row.module)} — {formatWorkspaceDateTime(row.createdAt)}</span>
                                            <StatusBadge tone={row.status === "SUCCESS" ? "success" : "danger"} label={row.status === "SUCCESS" ? "Succeeded" : row.status === "FAILED" ? "Failed" : String(row.status ?? "")} />
                                        </div>
                                    ))}
                                </div>
                            </Card>
                        </>
                    ) : (
                        <FormSkeleton rows={2} label="Loading usage" />
                    )}
                </TabsContent>
            </Tabs>
        </div>
    );
}
