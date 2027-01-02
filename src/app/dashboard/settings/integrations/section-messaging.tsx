"use client";
import { HoverLink } from "@/components/common/hover-link";
import { withArticle } from "@/lib/display/article";
import { PhoneFormatSelect } from "@/components/common/phone-format-select";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";

import { useCallback, useEffect, useRef, useState } from "react";
import { Eye, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/common/status-badge";
import { EmptyState } from "@/components/common/empty-state";
import { ErrorState } from "@/components/common/error-state";
import { Section } from "@/components/common/section";
import { StandardDialog } from "@/components/common/standard-dialog";
import { SendAgainButton } from "@/components/communications/send-again-button";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { outboxStatusLabel } from "@/lib/communication-copy/codes";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { secretBagChanges } from "@/lib/secret-bag";
import { useConfirm } from "@/components/common/dialogs-provider";
import { CHANNELS, FieldInput, FieldTextarea, isDesignedTemplate, type CommunicationChannel, type CommunicationOutboxItem, type CommunicationProvider, type CommunicationTemplate } from "./integrations-shared";
import { RevealedSecretValue, useHideSecretOnLeave } from "./revealed-secret";
import { PlainTemplateList } from "./template-approval-card";
import { ProviderConfigFields } from "./provider-config-fields";
import { SmsConnectorFields, smsProviderProblem } from "./sms-provider-fields";
import { SmsTemplateFields } from "./sms-template-fields";
import { isSmsConnector, SMS_CONNECTORS, SMS_PROVIDERS } from "@/lib/sms/providers";
import { differs, UnsavedGuard } from "../components/unsaved-guard";

// The providers a workspace connects itself to send email (its own mail server), WhatsApp campaigns and
// SMS, and each channel's plain-text templates. Until 24 Dec 2026 this was one screen for the three
// channels (Settings › Integrations › "Email, SMS & WhatsApp"): a form beside "Saved connectors", a
// template editor at the end of the page. It is now one part per channel, shown as a tab of that
// channel's page in Settings › Messaging & AI (Email › Own mail server, WhatsApp › Campaign provider,
// SMS), built to the settings standard: plain rows, and add or edit opens a window.
// The API calls, what is sent and what is kept are unchanged (they were in use-integrations-settings.tsx).
// UI audit 2026-12-16. IN-01 (21 Dec 2026): structured provider fields (provider-config-fields.tsx), JSON
// under Advanced. IN-04 provider types and outbox statuses in words (StatusBadge). IN-13 inline error and
// skeleton.
const PROVIDER_TYPE_LABEL: Record<string, string> = {
    SMTP: "Mail server (SMTP)", GENERIC_HTTP: "Provider's web API",
    ...Object.fromEntries(SMS_CONNECTORS.map((type) => [type, SMS_PROVIDERS[type].label])),
};
const channelLabel = (channel: string) => CHANNELS.find((item) => item.value === channel)?.label ?? channel;
const OUTBOX_TONE: Record<string, "success" | "danger" | "info" | "warning" | "neutral"> = { SENT: "success", DELIVERED: "success", FAILED: "danger", QUEUED: "info", SENDING: "info", PROCESSING: "info", UNKNOWN_ACCEPTANCE: "warning" };

type ShownWebhook = { providerId: string; value: string; once: boolean };

function newProvider(channel: CommunicationChannel): CommunicationProvider {
    return {
        name: channel === 'EMAIL' ? 'Primary Email' : channel === 'WHATSAPP' ? 'Primary WhatsApp' : 'Primary SMS',
        channel,
        providerType: channel === 'EMAIL' ? 'SMTP' : channel === 'SMS' ? 'MSG91' : 'GENERIC_HTTP',
        isActive: true,
        defaultFromName: '',
        defaultFromAddress: '',
        publicConfig: channel === 'EMAIL'
            ? { host: '', port: 587, secure: false }
            : channel === 'SMS' ? {} : newWebApiConfig(),
        secretConfig: channel === 'EMAIL' ? { username: '', password: '' } : channel === 'SMS' ? {} : { token: '' },
        rateLimitPerMinute: channel === 'EMAIL' ? 60 : 30,
    };
}

function newWebApiConfig() {
    return { endpointUrl: '', method: 'POST', headers: {}, bodyTemplate: { to: '{{recipient}}', message: '{{body}}' } };
}

/** Another SMS company starts empty: its fields and keys are its own. Back to the saved one brings its fields back. */
function changeSmsProvider(draft: CommunicationProvider, opened: CommunicationProvider | null, providerType: string): CommunicationProvider {
    const same = opened?.id && opened.providerType === providerType;
    return { ...draft, providerType, publicConfig: same ? opened.publicConfig : providerType === 'GENERIC_HTTP' ? newWebApiConfig() : {}, secretConfig: {} };
}

function newTemplate(channel: CommunicationChannel): CommunicationTemplate {
    return {
        name: channel === 'EMAIL' ? 'Lead Follow-up' : channel === 'WHATSAPP' ? 'WhatsApp Nurture' : 'SMS Nurture',
        channel,
        category: 'NURTURE',
        subject: channel === 'EMAIL' ? 'Next steps for {{leadName}}' : '',
        body: channel === 'SMS'
            ? 'Hi {{leadName}}, thanks for your interest. Our team will call you soon.'
            : 'Hi {{leadName}},\n\nThanks for your interest. Our team will help you with the next step.',
        tokens: ['leadName'],
        isActive: true,
    };
}

/** Every channel's providers, plain-text templates and recent deliveries (three requests, as before). */
export function useChannelMessaging() {
    const [providers, setProviders] = useState<CommunicationProvider[]>([]);
    const [templates, setTemplates] = useState<CommunicationTemplate[]>([]);
    const [outbox, setOutbox] = useState<CommunicationOutboxItem[]>([]);
    const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
    // G5 §3.6: a provider's full webhook URL while it is on screen (one-time display after create or
    // replace, or after Reveal). Never stored in the provider list.
    const [shownWebhook, setShownWebhook] = useState<ShownWebhook | null>(null);
    const load = useCallback(() => {
        setState('loading');
        return Promise.all([
            apiFetch('/communications/providers'),
            apiFetch('/communications/templates'),
            apiFetch('/communications/outbox'),
        ])
            .then(([providerRows, templateRows, outboxRows]) => {
                setProviders(Array.isArray(providerRows) ? providerRows.map((provider: any) => ({ ...provider, publicConfig: provider.config ?? provider.publicConfig ?? {} })) : []);
                setTemplates(Array.isArray(templateRows) ? templateRows : []);
                setOutbox(Array.isArray(outboxRows) ? outboxRows : []);
            })
            .then(() => setState('ready'))
            .catch(() => setState('error'));
    }, []);
    useEffect(() => { void load(); }, [load]);
    // Only the messages: the window they are shown in stays open.
    const loadOutbox = useCallback(() => apiFetch('/communications/outbox').then((rows) => setOutbox(Array.isArray(rows) ? rows : [])).catch(() => undefined), []);
    return { providers, setProviders, templates, setTemplates, outbox, loadOutbox, state, load, shownWebhook, setShownWebhook };
}
export type ChannelMessaging = ReturnType<typeof useChannelMessaging>;

function LoadGate({ m, children }: { m: ChannelMessaging; children: React.ReactNode }) {
    if (m.state === 'loading') return <FormSkeleton rows={3} label="Loading" />;
    if (m.state === 'error') return <ErrorState variant="inline" title="This couldn't be loaded" description="Check your connection and try again." onRetry={() => void m.load()} />;
    return <>{children}</>;
}

/** One channel's providers: plain rows, "Add a provider" and Edit open a window, recent deliveries in another. */
export function ChannelProviders({ channel, m, title = "Provider", description }: { channel: CommunicationChannel; m: ChannelMessaging; title?: string; description: string }) {
    const [draft, setDraft] = useState<CommunicationProvider | null>(null);
    // What the window opened with, so closing it by accident asks before typed text is thrown away.
    const [opened, setOpened] = useState<CommunicationProvider | null>(null);
    const open = (provider: CommunicationProvider) => { setOpened(provider); setDraft(provider); };
    const [saving, setSaving] = useState(false);
    const [showDeliveries, setShowDeliveries] = useState(false);
    const providers = m.providers.filter((provider) => provider.channel === channel);
    const deliveries = m.outbox.filter((item) => item.channel === channel).slice(0, 8);

    const updateJson = (key: 'publicConfig' | 'secretConfig', value: string, fallback: Record<string, any> = {}) => {
        if (!draft) return;
        try {
            setDraft({ ...draft, [key]: JSON.parse(value || '{}') });
        } catch {
            setDraft({ ...draft, [key]: fallback, [`${key}Raw`]: value } as any);
        }
    };

    const connector = isSmsConnector(draft?.providerType) ? draft.providerType : null;
    // Saved keys belong to the company they were saved for.
    const keysSaved = !!draft?.id && draft.providerType === opened?.providerType;

    const save = async () => {
        if (!draft) return;
        const problem = smsProviderProblem(draft, keysSaved);
        if (problem) { toast.error(problem); return; }
        setSaving(true);
        try {
            const { webhookUrl: createdWebhookUrl, ...saved } = await apiFetch('/communications/providers', {
                method: 'PUT',
                // G5 §3.6: saved secret keys are shown as "********"; send only typed/changed keys (or {}),
                // so the server keeps every other stored value.
                body: JSON.stringify({ ...draft, config: draft.publicConfig, secretConfig: secretBagChanges(draft.secretConfig) }),
            });
            // A new provider's webhook URL comes back once; it is shown in the list row, not kept.
            if (createdWebhookUrl && saved.id) m.setShownWebhook({ providerId: saved.id, value: createdWebhookUrl, once: true });
            m.setProviders((current) => [
                { ...saved, publicConfig: saved.config ?? saved.publicConfig ?? {} },
                ...current.filter((provider) => provider.id !== saved.id && !(provider.channel === saved.channel && provider.name === saved.name)),
            ]);
            setDraft(null);
            toast.success('Provider saved');
        } catch (error: any) {
            toast.error(error?.body?.code === 'USER_MESSAGE' ? error.message : 'The provider couldn\'t be saved');
        } finally {
            setSaving(false);
        }
    };

    const addButton = <Button type="button" size="sm" onClick={() => open(newProvider(channel))}><Plus className="size-4" aria-hidden />Add a provider</Button>;

    return (
        <Section title={title} layout="stacked" description={description}
            actions={m.state === 'ready' ? <><Button type="button" size="sm" variant="outline" onClick={() => setShowDeliveries(true)}>Recent deliveries</Button>{providers.length ? addButton : null}</> : undefined}>
            <LoadGate m={m}>
                {providers.length === 0 ? (
                    <EmptyState variant="inline" icon={(() => { const Icon = CHANNELS.find((item) => item.value === channel)?.icon; return Icon ? <Icon /> : undefined; })()} title="No provider yet" description={channel === 'EMAIL' ? "Add your mail server to send email from it." : `Add the provider that sends your ${channelLabel(channel)} messages.`} action={addButton} />
                ) : (
                    <Table aria-label={`${channelLabel(channel)} providers`}>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Name</TableHead>
                                <TableHead>Type</TableHead>
                                <TableHead>{channel === 'EMAIL' ? 'From' : 'Sender or number'}</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {providers.flatMap((provider) => {
                                const key = provider.id ?? `${provider.channel}-${provider.name}`;
                                const from = [provider.defaultFromName, provider.defaultFromAddress || (channel === 'SMS' ? provider.publicConfig?.senderId : '')].filter(Boolean).join(' · ');
                                return [
                                    <TableRow key={key}>
                                        <TableCell className="whitespace-normal break-words font-medium">{provider.name}</TableCell>
                                        <TableCell className="text-muted-foreground">{PROVIDER_TYPE_LABEL[provider.providerType] ?? provider.providerType}</TableCell>
                                        <TableCell className="whitespace-normal break-all text-muted-foreground">{from || '—'}</TableCell>
                                        <TableCell><StatusBadge tone={provider.isActive ? 'success' : 'neutral'} label={provider.isActive ? 'On' : 'Off'} /></TableCell>
                                        <TableCell className="text-right"><Button type="button" size="xs" variant="outline" aria-label={`Edit ${provider.name}`} onClick={() => open({ ...provider, secretConfig: {} })}>Edit</Button></TableCell>
                                    </TableRow>,
                                    provider.id && (provider.webhookConfigured || provider.webhookUrlMasked) ? (
                                        <TableRow key={`${key}-webhook`} className="hover:bg-transparent">
                                            <TableCell colSpan={5} className="whitespace-normal p-0">
                                                <ProviderDeliveryWebhook provider={provider} shown={m.shownWebhook} onShown={m.setShownWebhook} onProviders={m.setProviders} />
                                            </TableCell>
                                        </TableRow>
                                    ) : null,
                                ];
                            })}
                        </TableBody>
                    </Table>
                )}
            </LoadGate>

            <StandardDialog open={!!draft} onClose={() => { if (!saving) setDraft(null); }} maxWidth="sm"
                title={draft?.id ? `Edit ${draft.name}` : `Add ${channel === 'EMAIL' ? 'a mail server' : withArticle(`${channelLabel(channel)} provider`)}`}
                subtitle="Passwords and other secrets are never shown again. Leave one empty to keep the saved value."
                actions={<><Button variant="outline" disabled={saving} onClick={() => setDraft(null)}>Cancel</Button><Button disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save provider'}</Button></>}>
                {draft ? (
                    <div className="min-w-0 space-y-3">
                        <UnsavedGuard dirty={differs(draft, opened)} pending={saving} />
                        <div className="grid gap-3 sm:grid-cols-2">
                            <FieldInput label="Name" value={draft.name} onChange={(value) => setDraft({ ...draft, name: value })} />
                            <div className="space-y-1.5">
                                <Label htmlFor="provider-type">{channel === 'SMS' ? 'SMS provider' : 'How it connects'}</Label>
                                <Select value={draft.providerType} onValueChange={(value) => setDraft(channel === 'SMS' ? changeSmsProvider(draft, opened, value) : { ...draft, providerType: value })}>
                                    <SelectTrigger id="provider-type" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        {channel === 'EMAIL' && <SelectItem value="SMTP">{PROVIDER_TYPE_LABEL.SMTP}</SelectItem>}
                                        {channel === 'SMS' && SMS_CONNECTORS.map((type) => <SelectItem key={type} value={type}>{PROVIDER_TYPE_LABEL[type]}</SelectItem>)}
                                        <SelectItem value="GENERIC_HTTP">{channel === 'SMS' ? 'Another provider (its web API)' : PROVIDER_TYPE_LABEL.GENERIC_HTTP}</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                            {channel === 'SMS' ? (connector ? null : <>
                                <FieldInput label="Sender ID or number" value={String(draft.publicConfig?.senderId ?? '')} onChange={(value) => setDraft({ ...draft, publicConfig: { ...draft.publicConfig, senderId: value } })} hint="Fills {{sender}} in the request." />
                                <FieldInput label="DLT entity ID (optional)" value={String(draft.publicConfig?.dltEntityId ?? '')} onChange={(value) => setDraft({ ...draft, publicConfig: { ...draft.publicConfig, dltEntityId: value.trim() } })} hint="For SMS to India. Put {{dltEntityId}} and {{dltTemplateId}} in the request under Advanced." />
                            </>) : <>
                                <FieldInput label="From name" value={draft.defaultFromName ?? ''} onChange={(value) => setDraft({ ...draft, defaultFromName: value })} />
                                <FieldInput label={channel === 'EMAIL' ? 'From email' : 'Sender or number'} value={draft.defaultFromAddress ?? ''} onChange={(value) => setDraft({ ...draft, defaultFromAddress: value })} />
                                <FieldInput label="Most messages per minute" type="number" className="w-44" value={String(draft.rateLimitPerMinute ?? '')} onChange={(value) => setDraft({ ...draft, rateLimitPerMinute: Number(value || 0) })} />
                            </>}
                            <div className={channel === 'SMS' ? "flex min-w-0 items-center gap-2" : "flex min-w-0 items-center gap-2 sm:pt-6"}>
                                <Switch id="provider-enabled" checked={draft.isActive} onCheckedChange={(checked) => setDraft({ ...draft, isActive: checked })} />
                                <Label htmlFor="provider-enabled">Turned on</Label>
                            </div>
                        </div>
                        {connector ? <SmsConnectorFields type={connector} provider={draft} keysSaved={keysSaved} onChange={setDraft} /> : null}
                        {channel !== 'EMAIL' && !connector && <PhoneFormatSelect value={String(draft.publicConfig?.phoneFormat ?? 'E164')} onChange={phoneFormat => setDraft({ ...draft, publicConfig: { ...draft.publicConfig, phoneFormat } })} />}
                        {channel !== 'EMAIL' && !connector && <PhoneTokenHelp context="messaging" />}
                        {connector ? null : <ProviderConfigFields
                            provider={draft}
                            onChange={setDraft}
                            advanced={
                                <div className="grid gap-3">
                                    <FieldTextarea label="Public config (JSON)" rows={6} value={JSON.stringify(draft.publicConfig ?? {}, null, 2)} onChange={(value) => updateJson('publicConfig', value, draft.publicConfig)} />
                                    <div className="min-w-0 space-y-1">
                                        <FieldTextarea label="Secret config (JSON)" rows={6} value={JSON.stringify(draft.secretConfig ?? {}, null, 2)} onChange={(value) => updateJson('secretConfig', value, draft.secretConfig)} />
                                        <p className="text-xs text-muted-foreground">Saved values show as ******** and are kept when you save. Type a new value to replace one, or set a key to null to remove it.</p>
                                    </div>
                                </div>
                            }
                        />}
                    </div>
                ) : null}
            </StandardDialog>

            <StandardDialog open={showDeliveries} onClose={() => setShowDeliveries(false)} maxWidth="sm" title={`Recent ${channelLabel(channel)} deliveries`}
                subtitle="The latest messages handed to this channel's provider."
                actions={<Button variant="outline" onClick={() => setShowDeliveries(false)}>Close</Button>}>
                {deliveries.length === 0 ? <p className="text-sm text-muted-foreground">No delivery attempts yet.</p> : (
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Recipient</TableHead>
                                <TableHead>Status</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {deliveries.map((item) => (
                                <TableRow key={item.id}>
                                    <TableCell className="max-w-[320px] truncate" title={item.recipient}>{item.recipient}</TableCell>
                                    <TableCell><div className="flex flex-wrap items-center gap-2"><StatusBadge tone={OUTBOX_TONE[item.status] ?? 'neutral'} label={outboxStatusLabel(item.status)} />{item.canSendAgain ? <SendAgainButton messageId={item.id} name={item.recipient} onDone={() => void m.loadOutbox()} /> : null}</div></TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                )}
            </StandardDialog>
        </Section>
    );
}

/** One channel's plain-text templates: rows with their review status; "New template" and Edit open a window. */
export function ChannelTemplates({ channel, m, title = "Plain-text templates", description }: { channel: CommunicationChannel; m: ChannelMessaging; title?: string; description: string }) {
    const [draft, setDraft] = useState<CommunicationTemplate | null>(null);
    // What the window opened with, so closing it by accident asks before typed text is thrown away.
    const [opened, setOpened] = useState<CommunicationTemplate | null>(null);
    const open = (template: CommunicationTemplate) => { setOpened(template); setDraft(template); };
    const [saving, setSaving] = useState(false);
    // Designed email templates (blocks, rich text, HTML) are made and approved in Communications › Email templates (IN-02).
    const templates = m.templates.filter((template) => template.channel === channel && !isDesignedTemplate(template));

    const save = async () => {
        if (!draft) return;
        setSaving(true);
        try {
            const saved = await apiFetch('/communications/templates', { method: 'PUT', body: JSON.stringify(draft) });
            m.setTemplates((current) => [
                saved,
                ...current.filter((template) => template.id !== saved.id && !(template.channel === saved.channel && template.name === saved.name)),
            ]);
            setDraft(null);
            toast.success('Template saved');
        } catch (error: any) {
            toast.error(error?.body?.code === 'USER_MESSAGE' ? error.message : 'The template couldn\'t be saved');
        } finally {
            setSaving(false);
        }
    };

    const addButton = <Button type="button" size="sm" onClick={() => open(newTemplate(channel))}><Plus className="size-4" aria-hidden />New template</Button>;

    return (
        <Section title={title} layout="stacked" description={description} actions={m.state === 'ready' && templates.length ? addButton : undefined}>
            <LoadGate m={m}>
                {templates.length === 0 ? <EmptyState variant="inline" title="No templates yet" description="Write a message once and reuse it in campaigns, journeys and automations." action={addButton} /> : null}
                <PlainTemplateList
                    templates={templates}
                    onUpdated={(updated) => m.setTemplates((current) => current.map((template) => (template.id === updated.id ? { ...template, ...updated } : template)))}
                    onEdit={open}
                />
            </LoadGate>

            <StandardDialog open={!!draft} onClose={() => { if (!saving) setDraft(null); }} maxWidth="sm"
                title={draft?.id ? `Edit ${draft.name}` : `New ${channelLabel(channel)} template`}
                subtitle={`Saving adds a new version. Use fields such as {{leadName}}, {{course}} and {{ownerName}}.`}
                actions={<><Button variant="outline" disabled={saving} onClick={() => setDraft(null)}>Cancel</Button><Button disabled={saving} onClick={save}>{saving ? 'Saving…' : 'Save template'}</Button></>}>
                {draft ? (
                    <div className="min-w-0 space-y-3">
                        <UnsavedGuard dirty={differs(draft, opened)} pending={saving} />
                        <div className="grid gap-3 sm:grid-cols-2">
                            <FieldInput label="Template name" value={draft.name} onChange={(value) => setDraft({ ...draft, name: value })} />
                            <div className="space-y-1.5">
                                <Label htmlFor="template-category">Category</Label>
                                <Select value={draft.category} onValueChange={(value) => setDraft({ ...draft, category: value })}>
                                    <SelectTrigger id="template-category" className="w-full"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value="NURTURE">Nurture</SelectItem>
                                        <SelectItem value="TRANSACTIONAL">Transactional</SelectItem>
                                        <SelectItem value="REPORT">Report</SelectItem>
                                        <SelectItem value="AUTOMATION">Automation</SelectItem>
                                    </SelectContent>
                                </Select>
                            </div>
                        </div>
                        {channel === 'EMAIL' && <FieldInput label="Subject" value={draft.subject ?? ''} onChange={(value) => setDraft({ ...draft, subject: value })} />}
                        <FieldTextarea label="Message" rows={7} value={draft.body} onChange={(value) => setDraft({ ...draft, body: value })} />
                        <PhoneTokenHelp context="messageTemplate" onInsert={(token) => setDraft({ ...draft, body: `${draft.body ?? ''}${token}` })} />
                        {channel === 'SMS' && <SmsTemplateFields template={draft} providers={m.providers} onChange={setDraft} />}
                        {(draft.tokens ?? []).length ? <div className="flex flex-wrap gap-1">{(draft.tokens ?? []).map((token) => <Badge key={token} variant="outline">{token}</Badge>)}</div> : null}
                    </div>
                ) : null}
            </StandardDialog>
        </Section>
    );
}

/** A channel's provider and its plain-text templates, loaded together: one tab of a channel's page. */
export function ChannelMessagingPanel({ channel, providerTitle, providerDescription, templatesDescription }: { channel: CommunicationChannel; providerTitle?: string; providerDescription: string; templatesDescription: string }) {
    const m = useChannelMessaging();
    return (
        <div className="min-w-0">
            <ChannelProviders channel={channel} m={m} title={providerTitle} description={providerDescription} />
            <ChannelTemplates channel={channel} m={m} description={templatesDescription} />
        </div>
    );
}

// G5 §3.6: a provider's delivery-webhook URL carries its token, so the list shows it masked. The full
// URL is shown once right after the provider is created or the URL is replaced, and otherwise only
// after Reveal (audited, 5 a minute). A shown URL is hidden again on Hide, when the tab is left and
// when the browser tab is hidden.
export function ProviderDeliveryWebhook({ provider, shown: shownWebhook, onShown, onProviders }: {
    provider: CommunicationProvider;
    shown: ShownWebhook | null;
    onShown: React.Dispatch<React.SetStateAction<ShownWebhook | null>>;
    onProviders: React.Dispatch<React.SetStateAction<CommunicationProvider[]>>;
}) {
    const confirm = useConfirm();
    const [busy, setBusy] = useState(false);
    const block = useRef<HTMLDivElement>(null);
    const shown = shownWebhook && shownWebhook.providerId === provider.id ? shownWebhook : null;
    // Where this address goes, for an SMS company known by name.
    const where = isSmsConnector(provider.providerType) ? SMS_PROVIDERS[provider.providerType].reports : null;
    const hide = useCallback(() => onShown((current) => (current && current.providerId === provider.id ? null : current)), [provider.id, onShown]);
    useHideSecretOnLeave(!!shown, hide, block);
    const copy = (value: string) => navigator.clipboard.writeText(value).then(() => toast.success("Webhook URL copied"), () => toast.error("Couldn't copy"));

    const reveal = async () => {
        if (!(await confirm({ title: "Reveal this provider's webhook URL?", description: "Anyone with the full URL can post delivery updates for this provider. The reveal is recorded in the audit log with your name.", confirmLabel: "Reveal URL" }))) return;
        setBusy(true);
        try {
            const result = await apiFetch<{ webhookUrl: string }>(`/communications/providers/${provider.id}/webhook-token/reveal`, { method: "POST" });
            onShown({ providerId: provider.id!, value: result.webhookUrl, once: false });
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
            onProviders((current) => current.map((item) => (item.id === updated.id ? { ...item, webhookConfigured: updated.webhookConfigured, webhookUrlMasked: updated.webhookUrlMasked } : item)));
            if (webhookUrl) onShown({ providerId: updated.id, value: webhookUrl, once: true });
            toast.success("New webhook URL ready. Paste it into your provider.");
        } catch (error: any) {
            toast.error(error?.message || "Couldn't make a new webhook URL");
        } finally {
            setBusy(false);
        }
    };

    return (
        <div ref={block} className="min-w-0 space-y-2 px-2 py-1.5 text-xs text-muted-foreground">
            {shown ? (
                <>
                    <span className="block">{where ? `Delivery webhook: ${where}` : "Delivery webhook: paste it into your provider so delivery, read and reply updates reach the right messages."}</span>
                    <RevealedSecretValue id={`provider-webhook-${provider.id}`} label="Delivery webhook URL" shown={shown} onCopy={copy} onHide={hide}
                        onceNote="Copy this URL now and paste it into your provider's dashboard. You won't see it again here; later an admin can Reveal it, and each reveal is recorded in the audit log." />
                </>
            ) : (
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="shrink-0" title={where ?? "Paste it into your provider so delivery, read and reply updates reach the right messages."}>Delivery webhook</span>
                    <code className="min-w-0 flex-1 truncate" title={provider.webhookUrlMasked ?? undefined}>{provider.webhookUrlMasked}</code>
                    <Button type="button" size="xs" variant="ghost" disabled={busy} aria-busy={busy || undefined} onClick={reveal}>
                        <Eye className="size-3.5" aria-hidden />Reveal
                    </Button>
                    <Button type="button" size="xs" variant="ghost" disabled={busy} onClick={replace}>New URL</Button>
                    {where ? <span className="basis-full">{where}</span> : null}
                </div>
            )}
        </div>
    );
}

// Where each channel's provider is set up now.
export const CHANNEL_PROVIDER_PAGES: ReadonlyArray<{ channel: CommunicationChannel; title: string; href: string; description: string }> = [
    { channel: "EMAIL", title: "Email › Own mail server", href: "/dashboard/settings/messaging/email?section=own-server", description: "Your own mail server, and plain-text email templates." },
    { channel: "WHATSAPP", title: "WhatsApp › Campaign provider", href: "/dashboard/settings/messaging/whatsapp?section=campaigns", description: "The provider that sends WhatsApp campaigns, and their templates." },
    { channel: "SMS", title: "SMS", href: "/dashboard/settings/messaging/sms", description: "The provider that sends SMS, and SMS templates." },
];

// What Settings › Integrations shows at its old address (?section=messaging): the three places the one
// screen became. integrations/page.tsx still passes `s`; nothing here reads it.
export function MessagingSection(_props: { s?: unknown }) {
    return (
        <div className="min-w-0 space-y-2">
            <p className="text-sm text-muted-foreground">Each channel now has its own page in Settings › Messaging &amp; AI.</p>
            <ul className="divide-y border-y" aria-label="Where the providers are now">
                {CHANNEL_PROVIDER_PAGES.map((page) => (
                    <li key={page.channel} className="flex min-h-9 min-w-0 flex-wrap items-center gap-x-3 py-1.5 text-sm">
                        <HoverLink href={page.href} className="font-medium text-primary hover:underline">{page.title}</HoverLink>
                        <span className="text-muted-foreground">{page.description}</span>
                    </li>
                ))}
            </ul>
        </div>
    );
}
