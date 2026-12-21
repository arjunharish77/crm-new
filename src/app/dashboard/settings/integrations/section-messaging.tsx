"use client";
import Link from "next/link";
import { PhoneFormatSelect } from "@/components/common/phone-format-select";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";

import { useCallback, useRef, useState } from "react";
import { Eye, Info, MessageSquareText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/common/status-badge";
import { ErrorState } from "@/components/common/error-state";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { outboxStatusLabel } from "@/lib/communication-copy/codes";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { useConfirm } from "@/components/common/dialogs-provider";
import { CHANNELS, FieldInput, FieldTextarea, type CommunicationProvider } from "./integrations-shared";
import { RevealedSecretValue, useHideSecretOnLeave } from "./revealed-secret";
import { TemplateApprovalCard } from "./template-approval-card";
import { ProviderConfigFields } from "./provider-config-fields";
import type { IntegrationsSettings } from "./use-integrations-settings";

// The "messaging" section of Settings › Integrations, moved here from page.tsx unchanged.
// UI audit 2026-12-16. IN-01 (21 Dec 2026): structured connector fields (provider-config-fields.tsx), JSON under Advanced.
// IN-03 sentence case and channel names, IN-04 channel/provider labels and outbox statuses in words
// (StatusBadge), IN-05 the "Connector enabled" label toggles its switch, IN-13 inline error and skeleton.
const PROVIDER_TYPE_LABEL: Record<string, string> = { SMTP: "SMTP", GENERIC_HTTP: "Generic HTTP API" };
const channelLabel = (channel: string) => CHANNELS.find((item) => item.value === channel)?.label ?? channel;
const OUTBOX_TONE: Record<string, "success" | "danger" | "info" | "neutral"> = { SENT: "success", DELIVERED: "success", FAILED: "danger", QUEUED: "info", SENDING: "info", PROCESSING: "info" };

export function MessagingSection({ s }: { s: IntegrationsSettings }) {
    const { communicationProviders, communicationTemplates, setCommunicationTemplates, communicationOutbox, communicationChannel, setCommunicationChannel, communicationProvider, setCommunicationProvider, communicationTemplate, setCommunicationTemplate, savingCommunication, loading, sectionState, fetchMessaging, selectCommunicationChannel, updateCommunicationJson, handleSaveCommunicationProvider, handleSaveCommunicationTemplate } = s;
    return (
        <div className="min-w-0 space-y-4">{sectionState.messaging === 'loading' ? <FormSkeleton rows={3} label="Loading messaging" /> : sectionState.messaging === 'error' ? <ErrorState variant="inline" title="Messaging couldn't be loaded" description="Check your connection and try again." onRetry={fetchMessaging} /> : <>
                    <div className="flex flex-col gap-3 md:flex-row md:items-center md:justify-between">
                        <div>
                            <h2 className="text-lg font-semibold">Messaging connectors</h2>
                            <p className="text-sm text-muted-foreground">
                                Set up email, WhatsApp and SMS providers for nurturing, report schedules and workflow sends.
                            </p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                            {CHANNELS.map(({ value, label, icon: Icon }) => (
                                <Button
                                    key={value}
                                    type="button"
                                    variant={communicationChannel === value ? 'default' : 'outline'}
                                    onClick={() => selectCommunicationChannel(value)}
                                >
                                    <Icon className="size-4" />
                                    {label}
                                </Button>
                            ))}
                        </div>
                    </div>

                    <div className="grid gap-4 2xl:grid-cols-[minmax(0,1.1fr)_minmax(0,0.9fr)]">
                        <Card>
                            <CardHeader>
                                <CardTitle>{channelLabel(communicationChannel)} provider</CardTitle>
                                <CardDescription>
                                    Passwords and other secrets are write-only: saved ones are never shown, and an empty field keeps the saved value.
                                </CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-4">
                                {communicationChannel !== 'EMAIL' && <PhoneFormatSelect value={String(communicationProvider.publicConfig?.phoneFormat ?? 'E164')} onChange={phoneFormat => setCommunicationProvider({ ...communicationProvider, publicConfig: { ...communicationProvider.publicConfig, phoneFormat } })} />}
                                {communicationChannel !== 'EMAIL' && <PhoneTokenHelp context="messaging" />}
                                <div className="grid gap-3 md:grid-cols-2">
                                    <FieldInput
                                        label="Connector name"
                                        value={communicationProvider.name}
                                        onChange={(value) => setCommunicationProvider({ ...communicationProvider, name: value })}
                                    />
                                    <div className="space-y-1.5">
                                        <Label htmlFor="integrations-provider-type-1">Provider type</Label>
                                        <Select
                                            value={communicationProvider.providerType}
                                            onValueChange={(value) => setCommunicationProvider({ ...communicationProvider, providerType: value })}
                                        >
                                            <SelectTrigger id="integrations-provider-type-1" className="w-full">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {communicationChannel === 'EMAIL' && <SelectItem value="SMTP">SMTP</SelectItem>}
                                                <SelectItem value="GENERIC_HTTP">Generic HTTP API</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    <FieldInput
                                        label="Default from name"
                                        value={communicationProvider.defaultFromName ?? ''}
                                        onChange={(value) => setCommunicationProvider({ ...communicationProvider, defaultFromName: value })}
                                    />
                                    <FieldInput
                                        label={communicationChannel === 'EMAIL' ? 'From email' : 'Sender or number'}
                                        value={communicationProvider.defaultFromAddress ?? ''}
                                        onChange={(value) => setCommunicationProvider({ ...communicationProvider, defaultFromAddress: value })}
                                    />
                                    <FieldInput
                                        label="Rate limit per minute"
                                        type="number"
                                        value={String(communicationProvider.rateLimitPerMinute ?? '')}
                                        onChange={(value) => setCommunicationProvider({ ...communicationProvider, rateLimitPerMinute: Number(value || 0) })}
                                    />
                                    <div className="flex min-w-0 flex-wrap items-center gap-2 pt-7">
                                        <Switch
                                            id="integrations-connector-enabled"
                                            checked={communicationProvider.isActive}
                                            onCheckedChange={(checked) => setCommunicationProvider({ ...communicationProvider, isActive: checked })}
                                        />
                                        <Label htmlFor="integrations-connector-enabled">Connector enabled</Label>
                                    </div>
                                </div>

                                <ProviderConfigFields
                                    provider={communicationProvider}
                                    onChange={setCommunicationProvider}
                                    advanced={
                                    <div className="grid gap-3 lg:grid-cols-2">
                                        <FieldTextarea
                                            label="Public config (JSON)"
                                            rows={8}
                                            value={JSON.stringify(communicationProvider.publicConfig ?? {}, null, 2)}
                                            onChange={(value) => updateCommunicationJson('publicConfig', value, communicationProvider.publicConfig)}
                                        />
                                        <div className="min-w-0 space-y-1">
                                            <FieldTextarea
                                                label="Secret config (JSON)"
                                                rows={8}
                                                value={JSON.stringify(communicationProvider.secretConfig ?? {}, null, 2)}
                                                onChange={(value) => updateCommunicationJson('secretConfig', value, communicationProvider.secretConfig)}
                                            />
                                            <p className="text-xs text-muted-foreground">Saved values show as ******** and are kept when you save. Type a new value to replace one, or set a key to null to remove it.</p>
                                        </div>
                                    </div>
                                    }
                                />

                                <div className="flex justify-end">
                                    <Button disabled={savingCommunication} onClick={handleSaveCommunicationProvider}>
                                        {savingCommunication ? 'Saving…' : 'Save connector'}
                                    </Button>
                                </div>
                            </CardContent>
                        </Card>

                        <Card>
                            <CardHeader>
                                <CardTitle>Saved connectors</CardTitle>
                                <CardDescription>Active connectors are used by queues, workflows, and report schedules. Paste a connector&apos;s delivery webhook into your provider so delivery, read and reply updates reach the right messages.</CardDescription>
                            </CardHeader>
                            <CardContent className="space-y-3">
                                {communicationProviders.length === 0 ? (
                                    <Alert variant="info">
                                        <Info />
                                        <AlertDescription>No messaging connectors configured yet.</AlertDescription>
                                    </Alert>
                                ) : (
                                    communicationProviders.map((provider) => {
                                        const channel = CHANNELS.find((item) => item.value === provider.channel);
                                        const Icon = channel?.icon ?? MessageSquareText;
                                        return (
                                            <div key={provider.id ?? `${provider.channel}-${provider.name}`} className="min-w-0 rounded-md border">
                                                <button
                                                    type="button"
                                                    onClick={() => {
                                                        setCommunicationChannel(provider.channel);
                                                        setCommunicationProvider({
                                                            ...provider,
                                                            secretConfig: {},
                                                        });
                                                    }}
                                                    className="flex w-full items-center justify-between rounded-t-md p-3 text-left transition-colors hover:bg-accent"
                                                >
                                                    <div className="flex min-w-0 flex-wrap items-center gap-3">
                                                        <Icon className="size-4 text-primary" />
                                                        <div className="min-w-0">
                                                            <div className="break-words font-medium">{provider.name}</div>
                                                            <div className="text-xs text-muted-foreground">{channelLabel(provider.channel)} · {PROVIDER_TYPE_LABEL[provider.providerType] ?? provider.providerType}</div>
                                                        </div>
                                                    </div>
                                                    <StatusBadge tone={provider.isActive ? 'success' : 'neutral'} label={provider.isActive ? 'Active' : 'Off'} />
                                                </button>
                                                {provider.id && (provider.webhookConfigured || provider.webhookUrlMasked) ? <ProviderDeliveryWebhook s={s} provider={provider} /> : null}
                                            </div>
                                        );
                                    })
                                )}
                            </CardContent>
                        </Card>
                    </div>

                    <TemplateApprovalCard
                        templates={communicationTemplates}
                        onUpdated={(updated) => setCommunicationTemplates((current) => current.map((template) => (template.id === updated.id ? { ...template, ...updated } : template)))}
                        onEdit={(template) => { selectCommunicationChannel(template.channel); setCommunicationTemplate(template); toast.info(`${template.name} is open in the template editor below`); }}
                    />

                    <div className="grid gap-4 2xl:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)]">
                        <Card>
                            <CardHeader>
                                <CardTitle>{channelLabel(communicationChannel)} template</CardTitle>
                                <CardDescription>Use double-brace tokens such as {'{{leadName}}'}, {'{{course}}'}, and {'{{ownerName}}'}.</CardDescription>
                                {communicationChannel === 'EMAIL' ? (
                                    // IN-02 (21 Dec 2026): one place for designed email; this editor is for plain text (and SMS / WhatsApp).
                                    <Alert variant="info" className="mt-2">
                                        <Info />
                                        <AlertDescription>This editor is for plain-text email. Designed email templates (blocks, rich text or HTML) are made and approved in <Link className="underline underline-offset-2" href="/dashboard/communications/templates">Communications › Templates</Link>.</AlertDescription>
                                    </Alert>
                                ) : null}
                            </CardHeader>
                            <CardContent className="space-y-4">
                                <div className="grid gap-3 md:grid-cols-2">
                                    <FieldInput
                                        label="Template name"
                                        value={communicationTemplate.name}
                                        onChange={(value) => setCommunicationTemplate({ ...communicationTemplate, name: value })}
                                    />
                                    <div className="space-y-1.5">
                                        <Label htmlFor="integrations-category-1">Category</Label>
                                        <Select
                                            value={communicationTemplate.category}
                                            onValueChange={(value) => setCommunicationTemplate({ ...communicationTemplate, category: value })}
                                        >
                                            <SelectTrigger id="integrations-category-1" className="w-full">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="NURTURE">Nurture</SelectItem>
                                                <SelectItem value="TRANSACTIONAL">Transactional</SelectItem>
                                                <SelectItem value="REPORT">Report</SelectItem>
                                                <SelectItem value="AUTOMATION">Automation</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                </div>
                                {communicationChannel === 'EMAIL' && (
                                    <FieldInput
                                        label="Subject"
                                        value={communicationTemplate.subject ?? ''}
                                        onChange={(value) => setCommunicationTemplate({ ...communicationTemplate, subject: value })}
                                    />
                                )}
                                <FieldTextarea
                                    label="Message body"
                                    rows={8}
                                    value={communicationTemplate.body}
                                    onChange={(value) => setCommunicationTemplate({ ...communicationTemplate, body: value })}
                                />
                                <PhoneTokenHelp context="messageTemplate" onInsert={(token) => setCommunicationTemplate({ ...communicationTemplate, body: `${communicationTemplate.body ?? ''}${token}` })} />
                                <div className="flex min-w-0 flex-wrap items-center justify-between gap-3">
                                    <div className="flex flex-wrap gap-1">
                                        {(communicationTemplate.tokens ?? []).map((token) => (
                                            <Badge key={token} variant="outline">{token}</Badge>
                                        ))}
                                    </div>
                                    <Button disabled={savingCommunication} onClick={handleSaveCommunicationTemplate}>
                                        {savingCommunication ? 'Saving…' : 'Save template'}
                                    </Button>
                                </div>
                            </CardContent>
                        </Card>

                        <Card>
                            <CardHeader>
                                <CardTitle>Recent deliveries</CardTitle>
                                <CardDescription>Queued report emails and workflow messages land here before provider delivery.</CardDescription>
                            </CardHeader>
                            <CardContent>
                                {communicationOutbox.length === 0 ? (
                                    <Alert variant="info">
                                        <Info />
                                        <AlertDescription>No delivery attempts yet.</AlertDescription>
                                    </Alert>
                                ) : (
                                    <Table>
                                        <TableHeader>
                                            <TableRow>
                                                <TableHead>Channel</TableHead>
                                                <TableHead>Recipient</TableHead>
                                                <TableHead>Status</TableHead>
                                            </TableRow>
                                        </TableHeader>
                                        <TableBody>
                                            {communicationOutbox.slice(0, 8).map((item) => (
                                                <TableRow key={item.id}>
                                                    <TableCell>{channelLabel(item.channel)}</TableCell>
                                                    <TableCell className="max-w-[180px] truncate" title={item.recipientAddress}>{item.recipientAddress}</TableCell>
                                                    <TableCell>
                                                        <StatusBadge tone={OUTBOX_TONE[item.status] ?? 'neutral'} label={outboxStatusLabel(item.status)} />
                                                    </TableCell>
                                                </TableRow>
                                            ))}
                                        </TableBody>
                                    </Table>
                                )}
                            </CardContent>
                        </Card>
                    </div>
                </>}</div>
    );
}

// G5 §3.6: a connector's delivery-webhook URL carries its token, so the list shows it masked. The full
// URL is shown once right after the connector is created or the URL is replaced, and otherwise only
// after Reveal (audited, 5 a minute). A shown URL is hidden again on Hide, when the tab is left and
// when the browser tab is hidden.
export function ProviderDeliveryWebhook({ s, provider }: { s: IntegrationsSettings; provider: CommunicationProvider }) {
    const { shownProviderWebhook, setShownProviderWebhook, setCommunicationProviders } = s;
    const confirm = useConfirm();
    const [busy, setBusy] = useState(false);
    const block = useRef<HTMLDivElement>(null);
    const shown = shownProviderWebhook && shownProviderWebhook.providerId === provider.id ? shownProviderWebhook : null;
    const hide = useCallback(() => setShownProviderWebhook((current) => (current && current.providerId === provider.id ? null : current)), [provider.id, setShownProviderWebhook]);
    useHideSecretOnLeave(!!shown, hide, block);
    const copy = (value: string) => navigator.clipboard.writeText(value).then(() => toast.success("Webhook URL copied"), () => toast.error("Couldn't copy"));

    const reveal = async () => {
        if (!(await confirm({ title: "Reveal this connector's webhook URL?", description: "Anyone with the full URL can post delivery updates for this connector. The reveal is recorded in the audit log with your name.", confirmLabel: "Reveal URL" }))) return;
        setBusy(true);
        try {
            const result = await apiFetch<{ webhookUrl: string }>(`/communications/providers/${provider.id}/webhook-token/reveal`, { method: "POST" });
            setShownProviderWebhook({ providerId: provider.id!, value: result.webhookUrl, once: false });
        } catch (error: any) {
            toast.error(error?.status === 429 ? "Too many reveals. Wait a minute and try again." : error?.message || "Couldn't reveal the webhook URL");
        } finally {
            setBusy(false);
        }
    };
    const replace = async () => {
        if (!(await confirm({ title: "Make a new webhook URL?", description: "The current one stops working, so update it in your provider's dashboard. The new URL is shown once.", confirmLabel: "Make new URL" }))) return;
        setBusy(true);
        try {
            const { webhookUrl, ...updated } = await apiFetch<CommunicationProvider & { id: string }>(`/communications/providers/${provider.id}/webhook-token`, { method: "POST" });
            setCommunicationProviders((current) => current.map((item) => (item.id === updated.id ? { ...item, webhookConfigured: updated.webhookConfigured, webhookUrlMasked: updated.webhookUrlMasked } : item)));
            if (webhookUrl) setShownProviderWebhook({ providerId: updated.id, value: webhookUrl, once: true });
            toast.success("New webhook URL ready. Paste it into your provider.");
        } catch (error: any) {
            toast.error(error?.message || "Couldn't make a new webhook URL");
        } finally {
            setBusy(false);
        }
    };

    return (
        <div ref={block} className="min-w-0 space-y-2 border-t px-3 py-2 text-xs text-muted-foreground">
            {shown ? (
                <>
                    <span className="block">Delivery webhook</span>
                    <RevealedSecretValue id={`provider-webhook-${provider.id}`} label="Delivery webhook URL" shown={shown} onCopy={copy} onHide={hide}
                        onceNote="Copy this URL now and paste it into your provider's dashboard. You won't see it again here; later an admin can Reveal it, and each reveal is recorded in the audit log." />
                </>
            ) : (
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="shrink-0">Delivery webhook</span>
                    <code className="min-w-0 flex-1 truncate" title={provider.webhookUrlMasked ?? undefined}>{provider.webhookUrlMasked}</code>
                    <Button type="button" size="sm" variant="ghost" disabled={busy} aria-busy={busy || undefined} onClick={reveal}>
                        <Eye className="size-4" aria-hidden />Reveal
                    </Button>
                    <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={replace}>New URL</Button>
                </div>
            )}
        </div>
    );
}
