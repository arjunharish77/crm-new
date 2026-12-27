"use client";

import { useVisibleInterval } from "@/hooks/use-visible-interval";
import { useAuth } from "@/providers/auth-provider";
import { useModuleEnabled } from "@/components/auth/feature-gate";
import { useState, useEffect, useRef } from "react";
import { Phone } from "lucide-react";
import { useArchiveActions } from "@/hooks/use-archive-actions";
import { apiFetch } from "@/lib/api";
import { toast } from "sonner";
import { draftFromServer, draftToPayload, validateTelephonyDraft, type TelephonyDraft } from "./phone-system/telephony-draft";
import { useConfirm } from "@/components/common/dialogs-provider";
import { secretBagChanges } from "@/lib/secret-bag";
import { ACTIVE_IMPORT_STATUSES, CallLog, CommunicationChannel, CommunicationOutboxItem, CommunicationProvider, CommunicationTemplate, ConnectorHealthCheck, DEFAULT_EXTERNAL_INTEGRATION, ExternalIntegration, IMPORT_FIELDS, ImportJob, ImportPreview, ImportTemplate, InboundWebhookEvent, InboundWebhookSettings, Webhook, WebhookDelivery, parseCsv } from "./integrations-shared";

// The Integrations settings page's state and handlers, moved here from page.tsx unchanged so the
// page and its sections (section-*.tsx) can share them.
export function useIntegrationsSettings() {
    const confirm = useConfirm();
    const [templateArchiveToken, setTemplateArchiveToken] = useState(0);
    const reloadImportTemplates = () => apiFetch<any[]>('/integrations/csv/templates').then((data) => setImportTemplates(Array.isArray(data) ? data : [])).catch(() => undefined);
    const { archive: archiveImportTemplate } = useArchiveActions({ basePath: '/integrations/csv/templates', archiveKind: 'import-template', noun: 'import template', onChange: () => { reloadImportTemplates(); setTemplateArchiveToken((token) => token + 1); } });
    const dataPlatformEnabled = useModuleEnabled("DATA_PLATFORM");
    const telephonyEnabled = useModuleEnabled("TELEPHONY");
    const [webhooks, setWebhooks] = useState<Webhook[]>([]);
    const [imports, setImports] = useState<ImportJob[]>([]);
    const [communicationProviders, setCommunicationProviders] = useState<CommunicationProvider[]>([]);
    const [communicationTemplates, setCommunicationTemplates] = useState<CommunicationTemplate[]>([]);
    const [communicationOutbox, setCommunicationOutbox] = useState<CommunicationOutboxItem[]>([]);
    const [communicationChannel, setCommunicationChannel] = useState<CommunicationChannel>('EMAIL');
    const [communicationProvider, setCommunicationProvider] = useState<CommunicationProvider>({
        name: 'Primary Email',
        channel: 'EMAIL',
        providerType: 'SMTP',
        isActive: true,
        defaultFromName: '',
        defaultFromAddress: '',
        publicConfig: { host: '', port: 587, secure: false },
        secretConfig: { username: '', password: '' },
        rateLimitPerMinute: 60,
    });
    const [communicationTemplate, setCommunicationTemplate] = useState<CommunicationTemplate>({
        name: 'Lead Follow-up',
        channel: 'EMAIL',
        category: 'NURTURE',
        subject: 'Next steps for {{leadName}}',
        body: 'Hi {{leadName}},\n\nThanks for your interest. Our team will help you with the next step.',
        tokens: ['leadName'],
        isActive: true,
    });
    const [savingCommunication, setSavingCommunication] = useState(false);
    const [loading, setLoading] = useState(true);
    const [sectionState, setSectionState] = useState<Record<string, 'loading' | 'ready' | 'error'>>({ webhooks: 'loading', imports: 'loading', telephony: 'loading', messaging: 'loading', external: 'loading', inbound: 'loading', health: 'loading' });

    const [isAddingWebhook, setIsAddingWebhook] = useState(false);
    const [newWebhook, setNewWebhook] = useState({ name: '', url: '', events: ['LEAD_CREATED'] as string[], secret: '', rateLimitPerMinute: 60 });
    const [togglingWebhookId, setTogglingWebhookId] = useState<string | null>(null);
    const [testingWebhookId, setTestingWebhookId] = useState<string | null>(null);
    const [webhookTestResult, setWebhookTestResult] = useState<Record<string, any>>({});
    const [viewingDeliveriesForWebhook, setViewingDeliveriesForWebhook] = useState<Webhook | null>(null);
    const [webhookDeliveries, setWebhookDeliveries] = useState<WebhookDelivery[]>([]);
    const [loadingDeliveries, setLoadingDeliveries] = useState(false);
    const [isImportOpen, setIsImportOpen] = useState(false);
    const [importModule, setImportModule] = useState<'LEAD' | 'OPPORTUNITY' | 'ACTIVITY'>('LEAD');
    // The import targets: built-in fields plus the module's custom fields ("customFields.<key>").
    const [importCustomFields, setImportCustomFields] = useState<Array<{ key: string; label: string; required?: boolean }>>([]);
    useEffect(() => {
        if (!isImportOpen) return;
        let active = true;
        apiFetch<any[]>(`/custom-fields?objectType=${importModule}`)
            .then((rows) => {
                if (!active) return;
                setImportCustomFields((Array.isArray(rows) ? rows : []).filter((field) => field.isActive !== false).map((field) => ({ key: `customFields.${field.key}`, label: field.label })));
            })
            .catch(() => { if (active) setImportCustomFields([]); });
        return () => { active = false; };
    }, [importModule, isImportOpen]);
    const importFields: Array<{ key: string; label: string; required?: boolean }> = [...IMPORT_FIELDS[importModule], ...importCustomFields];
    const [duplicateMode, setDuplicateMode] = useState<'SKIP' | 'UPDATE' | 'CREATE'>('SKIP');
    const [csvHeaders, setCsvHeaders] = useState<string[]>([]);
    const [csvRows, setCsvRows] = useState<Record<string, string>[]>([]);
    const [csvFileName, setCsvFileName] = useState('');
    const [mappings, setMappings] = useState<Record<string, string>>({});
    const [importing, setImporting] = useState(false);
    const [importTemplates, setImportTemplates] = useState<ImportTemplate[]>([]);
    const [selectedTemplateId, setSelectedTemplateId] = useState('');
    const [saveAsTemplateName, setSaveAsTemplateName] = useState('');
    const [importPreview, setImportPreview] = useState<ImportPreview | null>(null);
    const [previewing, setPreviewing] = useState(false);
    const [telephony, setTelephony] = useState<TelephonyDraft>(() => draftFromServer({}));
    const [savedTelephony, setSavedTelephony] = useState<TelephonyDraft>(() => draftFromServer({}));
    const [savingTelephony, setSavingTelephony] = useState(false);
    const [telephonyProblems, setTelephonyProblems] = useState<string[]>([]);
    const [workspaceUsers, setWorkspaceUsers] = useState<Array<{ id: string; name: string; email: string }>>([]);
    const [workspaceUsersError, setWorkspaceUsersError] = useState(false);
    const [plivoCallbackUrls, setPlivoCallbackUrls] = useState<{ answer: string; hangup: string } | null>(null);
    const [plivoCallbackError, setPlivoCallbackError] = useState<string | null>(null);
    const [rotatingTelephonySecret, setRotatingTelephonySecret] = useState(false);
    const [doNotCallList, setDoNotCallList] = useState<Array<{ id: string; address: string; reason: string | null; createdAt: string }>>([]);
    const [teams, setTeams] = useState<Array<{ id: string; name: string }>>([]);
    const [newDoNotCallNumber, setNewDoNotCallNumber] = useState('');
    const [callLogs, setCallLogs] = useState<CallLog[]>([]);
    const [externalIntegrations, setExternalIntegrations] = useState<ExternalIntegration[]>([]);
    const [externalIntegrationDraft, setExternalIntegrationDraft] = useState<ExternalIntegration>(DEFAULT_EXTERNAL_INTEGRATION);
    const [editingExternalIntegrationId, setEditingExternalIntegrationId] = useState<string | null>(null);
    const [savingExternalIntegration, setSavingExternalIntegration] = useState(false);
    const [connectorHealth, setConnectorHealth] = useState<ConnectorHealthCheck[]>([]);
    const [connectorHealthCheckedAt, setConnectorHealthCheckedAt] = useState<string | null>(null);
    const [loadingHealth, setLoadingHealth] = useState(false);
    const { user } = useAuth();
    // The whole address, ready to give to whoever looks after the website.
    const leadCaptureUrl = user?.tenantId && typeof window !== "undefined" ? `${window.location.origin}/api/integrations/inbound/leads/${user.tenantId}` : null;
    const [inboundSettings, setInboundSettings] = useState<InboundWebhookSettings | null>(null);
    const [inboundEvents, setInboundEvents] = useState<InboundWebhookEvent[]>([]);
    const [rotatingInboundSecret, setRotatingInboundSecret] = useState(false);
    // G5 §3.6: a messaging connector's full webhook URL while it is on screen (one-time display after
    // create/replace, or after Reveal). Never stored in the provider list.
    const [shownProviderWebhook, setShownProviderWebhook] = useState<{ providerId: string; value: string; once: boolean } | null>(null);
    const [testPayload, setTestPayload] = useState('{\n  "name": "Test Lead",\n  "email": "test@example.com"\n}');
    const [testingInbound, setTestingInbound] = useState(false);
    const [testResult, setTestResult] = useState<any>(null);

    // Imports run async now (worker-backed) -- poll while any job is still in flight so the
    // status column reflects real progress without a manual refresh.
    // Paused while the tab is hidden (round-2 plan P9).
    useVisibleInterval(() => {
        apiFetch('/integrations/csv/jobs').then((data) => setImports(data || [])).catch(() => undefined);
    }, 4000, imports.some((job) => ACTIVE_IMPORT_STATUSES.has(job.status)));

    const fetchTelephony = () => {
        setSectionState(current => ({ ...current, telephony: 'loading' }));
        return apiFetch('/integrations/telephony')
                .then((data) => { setPlivoCallbackUrls(data?.plivoCallbackUrls ?? null); setPlivoCallbackError(data?.plivoCallbackError ?? null); { const loaded = draftFromServer(data ?? {}); setTelephony(loaded); setSavedTelephony(loaded); } })
                .then(() => setSectionState(current => ({ ...current, telephony: 'ready' })))
                .catch(() => setSectionState(current => ({ ...current, telephony: 'error' })));
    };

    const fetchMessaging = () => {
        setSectionState(current => ({ ...current, messaging: 'loading' }));
        return Promise.all([
                apiFetch('/communications/providers'),
                apiFetch('/communications/templates'),
                apiFetch('/communications/outbox'),
            ])
                .then(([providers, templates, outbox]) => {
                    setCommunicationProviders(Array.isArray(providers) ? providers.map(provider => ({ ...provider, publicConfig: provider.config ?? provider.publicConfig ?? {} })) : []);
                    setCommunicationTemplates(Array.isArray(templates) ? templates : []);
                    setCommunicationOutbox(Array.isArray(outbox) ? outbox : []);
                })
                .then(() => setSectionState(current => ({ ...current, messaging: 'ready' })))
                .catch(() => setSectionState(current => ({ ...current, messaging: 'error' })));
    };

    const fetchExternal = () => {
        setSectionState(current => ({ ...current, external: 'loading' }));
        return apiFetch('/settings/integrations/external')
                .then((data) => setExternalIntegrations(Array.isArray(data) ? data : []))
                .then(() => setSectionState(current => ({ ...current, external: 'ready' })))
                .catch(() => setSectionState(current => ({ ...current, external: 'error' })));
    };

    const fetchWebhooks = async () => {
        setLoading(true);
        setSectionState(current => ({ ...current, webhooks: 'loading' }));
        try {
            // Tolerate a disabled Data Platform module (e.g. before the session's module statuses are known).
            const data = await apiFetch('/integrations/webhooks').catch((error: any) => (error?.body?.code === 'MODULE_DISABLED' ? [] : Promise.reject(error)));
            setWebhooks(data || []);
            setSectionState(current => ({ ...current, webhooks: 'ready' }));
        } catch {
            setSectionState(current => ({ ...current, webhooks: 'error' }));
        } finally {
            setLoading(false);
        }
    };

    const fetchImports = async () => {
        try {
            const [jobs, templates] = await Promise.all([apiFetch('/integrations/csv/jobs'), apiFetch('/integrations/csv/templates')]);
            setImports(jobs || []);
            setImportTemplates(templates || []);
            setSectionState(current => ({ ...current, imports: 'ready' }));
        } catch {
            // A failed refresh keeps the list on screen.
            setSectionState(current => ({ ...current, imports: current.imports === 'ready' ? 'ready' : 'error' }));
        }
    };

    const fetchPhoneSystem = () => {
        fetchTelephony();
        apiFetch('/integrations/telephony/call-logs')
            .then((data) => setCallLogs(Array.isArray(data) ? data : []))
            .catch(() => undefined);
        apiFetch('/integrations/telephony/suppress')
            .then((data) => setDoNotCallList(Array.isArray(data) ? data : []))
            .catch(() => undefined);
        apiFetch('/teams')
            .then((data) => setTeams(Array.isArray(data) ? data : []))
            .catch(() => undefined);
        apiFetch('/users')
            .then((data) => { setWorkspaceUsers((Array.isArray(data) ? data : []).map((user: any) => ({ id: String(user.id), name: String(user.name ?? ''), email: String(user.email ?? '') }))); setWorkspaceUsersError(false); })
            .catch(() => setWorkspaceUsersError(true));
    };

    // Each section loads the first time it's opened, not all of them with the page.
    const openedSections = useRef(new Set<string>());
    const openSection = (id: string) => {
        if (openedSections.current.has(id)) return;
        const load: Record<string, () => unknown> = {
            webhooks: fetchWebhooks,
            'lead-capture': fetchInboundWebhookData,
            imports: fetchImports,
            'phone-system': fetchPhoneSystem,
            messaging: fetchMessaging,
            'external-push': fetchExternal,
            health: fetchConnectorHealth,
        };
        if (!load[id]) return;
        openedSections.current.add(id);
        load[id]();
    };

    const fetchConnectorHealth = async () => {
        setSectionState(current => ({ ...current, health: 'loading' }));
        setLoadingHealth(true);
        try {
            const data = await apiFetch<{ checks: ConnectorHealthCheck[]; checkedAt: string }>('/settings/integrations/health');
            setConnectorHealth(data.checks);
            setConnectorHealthCheckedAt(data.checkedAt);
            setSectionState(current => ({ ...current, health: 'ready' }));
        } catch (err) {
            setSectionState(current => ({ ...current, health: 'error' }));
        } finally {
            setLoadingHealth(false);
        }
    };

    const fetchInboundWebhookData = async () => {
        setSectionState(current => ({ ...current, inbound: 'loading' }));
        try {
            const [settings, events] = await Promise.all([
                apiFetch<InboundWebhookSettings>('/integrations/inbound/settings'),
                apiFetch<InboundWebhookEvent[]>('/integrations/inbound/events'),
            ]);
            setInboundSettings(settings);
            setInboundEvents(events || []);
            setSectionState(current => ({ ...current, inbound: 'ready' }));
        } catch {
            setSectionState(current => ({ ...current, inbound: 'error' }));
        }
    };

    // G5 §3.6: create/rotate returns the new secret once. It goes to the lead-capture block's own
    // state (shown once, hidden on leave), never into inboundSettings.
    const handleRotateInboundSecret = async (): Promise<string | null> => {
        const creating = !inboundSettings?.configured;
        const ok = await confirm(creating
            ? { title: "Create the inbound webhook signing secret?", description: "It is shown once, so have the sending tool's settings open to paste it in.", confirmLabel: "Create secret" }
            : { title: "Rotate the inbound webhook secret?", description: "The old secret keeps working for 24 hours so you can update callers. The new one is shown once.", confirmLabel: "Rotate secret" });
        if (!ok) return null;
        setRotatingInboundSecret(true);
        try {
            const { currentSecret, ...flags } = await apiFetch<InboundWebhookSettings & { currentSecret: string; created?: boolean }>('/integrations/inbound/settings/rotate', { method: 'POST' });
            setInboundSettings({ configured: true, lastChangedAt: flags.lastChangedAt ?? null, hasPreviousSecret: flags.hasPreviousSecret, previousSecretExpiresAt: flags.previousSecretExpiresAt ?? null, isActive: flags.isActive });
            toast.success(creating ? 'Signing secret created' : 'Secret rotated');
            return currentSecret;
        } catch (error: any) {
            toast.error(error?.message || (creating ? 'Failed to create the signing secret' : 'Failed to rotate secret'));
            fetchInboundWebhookData();
            return null;
        } finally {
            setRotatingInboundSecret(false);
        }
    };

    const handleRevealInboundSecret = async (): Promise<string | null> => {
        if (!(await confirm({ title: "Reveal the inbound webhook signing secret?", description: "Anyone who sees it can send leads and case messages into this workspace. The reveal is recorded in the audit log with your name.", confirmLabel: "Reveal secret" }))) return null;
        try {
            const result = await apiFetch<{ currentSecret: string }>('/integrations/inbound/settings/reveal', { method: 'POST' });
            return result.currentSecret;
        } catch (error: any) {
            toast.error(error?.status === 429 ? 'Too many reveals. Wait a minute and try again.' : error?.message || 'Failed to reveal the signing secret');
            return null;
        }
    };

    const handleSendTestPayload = async () => {
        let parsed: Record<string, unknown>;
        try {
            parsed = JSON.parse(testPayload);
        } catch {
            toast.error('Test payload must be valid JSON');
            return;
        }
        setTestingInbound(true);
        setTestResult(null);
        try {
            const result = await apiFetch('/integrations/inbound/settings/test', { method: 'POST', body: JSON.stringify(parsed) });
            setTestResult(result);
            fetchInboundWebhookData();
        } catch {
            toast.error('Failed to send test payload');
        } finally {
            setTestingInbound(false);
        }
    };

    const handleRetryInboundEvent = async (eventId: string) => {
        try {
            await apiFetch(`/integrations/inbound/events/${eventId}/retry`, { method: 'POST' });
            toast.success('Retry attempted');
            fetchInboundWebhookData();
        } catch {
            toast.error('Retry failed');
        }
    };

    const handleAddWebhook = async () => {
        try {
            const created = await apiFetch('/integrations/webhooks', {
                method: 'POST',
                body: JSON.stringify(newWebhook),
            });
            setWebhooks([...webhooks, created]);
            setIsAddingWebhook(false);
            setNewWebhook({ name: '', url: '', events: ['LEAD_CREATED'], secret: '', rateLimitPerMinute: 60 });
            toast.success('Webhook created successfully');
        } catch (err) {
            toast.error('Failed to create webhook');
        }
    };

    const handleDeleteWebhook = async (id: string) => {
        if (!(await confirm({ title: "Delete this webhook?", description: "It stops receiving events.", confirmLabel: "Delete webhook", destructive: true }))) return;
        try {
            await apiFetch(`/integrations/webhooks/${id}`, { method: 'DELETE' });
            setWebhooks(webhooks.filter(w => w.id !== id));
            toast.success('Webhook deleted');
        } catch (err) {
            toast.error('Failed to delete webhook');
        }
    };

    const handleToggleWebhookActive = async (webhook: Webhook) => {
        setTogglingWebhookId(webhook.id);
        try {
            const updated = await apiFetch<Webhook>(`/integrations/webhooks/${webhook.id}`, {
                method: 'PATCH',
                body: JSON.stringify({ isActive: !webhook.isActive }),
            });
            setWebhooks(webhooks.map((wh) => (wh.id === webhook.id ? updated : wh)));
            toast.success(updated.isActive ? 'Webhook resumed' : 'Webhook paused');
        } catch {
            toast.error('Failed to update webhook');
        } finally {
            setTogglingWebhookId(null);
        }
    };

    const handleTestWebhook = async (webhookId: string) => {
        setTestingWebhookId(webhookId);
        try {
            const result = await apiFetch(`/integrations/webhooks/${webhookId}/test`, { method: 'POST' });
            setWebhookTestResult({ ...webhookTestResult, [webhookId]: result });
            toast[result.error ? 'error' : 'success'](result.error ? `Test failed: ${result.error}` : `Test delivered (HTTP ${result.httpStatus})`);
        } catch {
            toast.error('Failed to send test delivery');
        } finally {
            setTestingWebhookId(null);
        }
    };

    const openWebhookDeliveries = async (webhook: Webhook) => {
        setViewingDeliveriesForWebhook(webhook);
        setLoadingDeliveries(true);
        try {
            const deliveries = await apiFetch<WebhookDelivery[]>(`/integrations/webhooks/${webhook.id}/deliveries`);
            setWebhookDeliveries(deliveries || []);
        } catch {
            toast.error('Failed to load delivery log');
        } finally {
            setLoadingDeliveries(false);
        }
    };

    const copyToClipboard = (text: string) => {
        navigator.clipboard.writeText(text);
        toast.info('Copied to clipboard');
    };

    const handleCsvFile = async (file: File | null) => {
        if (!file) return;
        const parsed = parseCsv(await file.text());
        if (parsed.headers.length === 0 || parsed.rows.length === 0) {
            toast.error('CSV must include a header row and at least one data row');
            return;
        }
        const autoMappings = Object.fromEntries(
            parsed.headers.map((header) => {
                const normalized = header.toLowerCase().replace(/[^a-z0-9]/g, '');
                const match = importFields.find((field) => field.key.toLowerCase() === normalized || field.label.toLowerCase().replace(/[^a-z0-9]/g, '') === normalized);
                return [header, match?.key ?? ''];
            })
        );
        setCsvHeaders(parsed.headers);
        setCsvRows(parsed.rows);
        setCsvFileName(file.name);
        setMappings(autoMappings);
    };

    const currentImportMappings = () => Object.entries(mappings).filter(([, target]) => target).map(([source, target]) => ({ source, target }));

    const validateImportMapping = () => {
        const mappedTargets = Object.values(mappings).filter((value) => typeof value === "string" && value.length > 0);
        const missingRequired = importFields.filter((field) => field.required && !mappedTargets.includes(field.key));
        if (missingRequired.length > 0) {
            toast.error(`Map required fields: ${missingRequired.map((field) => field.label).join(', ')}`);
            return false;
        }
        return true;
    };

    const handlePreviewImport = async () => {
        if (!validateImportMapping()) return;
        setPreviewing(true);
        try {
            const preview = await apiFetch<ImportPreview>('/integrations/csv/preview', {
                method: 'POST',
                body: JSON.stringify({ module: importModule, duplicateMode, rows: csvRows, mappings: currentImportMappings() }),
            });
            setImportPreview(preview);
        } catch {
            toast.error('Failed to preview import');
        } finally {
            setPreviewing(false);
        }
    };

    const handleRunImport = async () => {
        if (!validateImportMapping()) return;
        setImporting(true);
        try {
            if (saveAsTemplateName.trim()) {
                await apiFetch('/integrations/csv/templates', {
                    method: 'POST',
                    body: JSON.stringify({ name: saveAsTemplateName.trim(), module: importModule, duplicateMode, mappings: currentImportMappings() }),
                }).catch(() => toast.error('Import will proceed, but saving the template failed'));
            }
            const job = await apiFetch<ImportJob>('/integrations/csv/jobs', {
                method: 'POST',
                body: JSON.stringify({ module: importModule, duplicateMode, rows: csvRows, mappings: currentImportMappings(), fileName: csvFileName }),
            });
            toast.success(job.status === 'PENDING_APPROVAL' ? 'Import queued; awaiting approval (overwrites existing records)' : 'Import queued');
            setIsImportOpen(false);
            setCsvHeaders([]);
            setCsvRows([]);
            setCsvFileName('');
            setMappings({});
            setImportPreview(null);
            setSaveAsTemplateName('');
            setSelectedTemplateId('');
            fetchImports();
        } catch {
            toast.error('Failed to queue import');
        } finally {
            setImporting(false);
        }
    };

    const handleLoadImportTemplate = (templateId: string) => {
        setSelectedTemplateId(templateId);
        const template = importTemplates.find((item) => item.id === templateId);
        if (!template) return;
        setImportModule(template.module as 'LEAD' | 'OPPORTUNITY' | 'ACTIVITY');
        setDuplicateMode(template.duplicateMode);
        setMappings(Object.fromEntries((template.mapping?.fields ?? []).map((field) => [field.source, field.target])));
    };

    // Delete archives the template (decision 31): Undo in the toast, restore for 30 days.
    const handleDeleteImportTemplate = async (templateId: string) => {
        const template = importTemplates.find((item) => item.id === templateId);
        if (!template) return;
        if (selectedTemplateId === templateId) setSelectedTemplateId('');
        await archiveImportTemplate({ id: templateId, name: template.name });
    };

    const handleCancelImportJob = async (jobId: string) => {
        try {
            await apiFetch(`/integrations/csv/jobs/${jobId}/cancel`, { method: 'POST' });
            toast.success('Cancel requested');
            fetchImports();
        } catch {
            toast.error('Failed to cancel import');
        }
    };

    const handleApproveImportJob = async (jobId: string) => {
        try {
            await apiFetch(`/integrations/csv/jobs/${jobId}/approve`, { method: 'POST' });
            toast.success('Import approved and queued');
            fetchImports();
        } catch {
            toast.error('Failed to approve import');
        }
    };

    const handleRejectImportJob = async (jobId: string) => {
        if (!(await confirm({ title: "Reject this import?", description: "It won't run.", confirmLabel: "Reject import", destructive: true }))) return;
        try {
            await apiFetch(`/integrations/csv/jobs/${jobId}/reject`, { method: 'POST' });
            toast.success('Import rejected');
            fetchImports();
        } catch {
            toast.error('Failed to reject import');
        }
    };

    const downloadTemplate = () => {
        const headers = importFields.map((field) => field.key);
        const sample = importFields.map((field) => field.required ? `sample_${field.key}` : '');
        const blob = new Blob([`${headers.join(',')}\n${sample.join(',')}\n`], { type: 'text/csv' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `${importModule.toLowerCase()}_import_template.csv`;
        link.click();
        URL.revokeObjectURL(url);
    };

    const handleSaveTelephony = async () => {
        const problems = validateTelephonyDraft(telephony);
        setTelephonyProblems(problems);
        if (problems.length > 0) {
            toast.error(problems[0]);
            return;
        }
        setSavingTelephony(true);
        try {
            const saved = await apiFetch<any>('/integrations/telephony', {
                method: 'POST',
                body: JSON.stringify(draftToPayload(telephony)),
            });
            setPlivoCallbackUrls(saved?.plivoCallbackUrls ?? null);
            setPlivoCallbackError(saved?.plivoCallbackError ?? null);
            // The server normalises numbers and fills defaults; show what it saved.
            const reloaded = draftFromServer(saved ?? {});
            setTelephony(reloaded);
            setSavedTelephony(reloaded);
            toast.success('Phone system saved');
        } catch (error: any) {
            const message = error?.message || 'Failed to save the phone system';
            setTelephonyProblems([message]);
            toast.error(message);
        } finally {
            setSavingTelephony(false);
        }
    };

    // Creates or rotates the signing secret and hands the new one to the Call updates tab, which
    // shows it once (G5 Q4). The secret is never put in the draft or kept here.
    const handleRotateTelephonySecret = async (): Promise<string | null> => {
        const creating = !telephony.hasWebhookSecret;
        const ok = await confirm(creating
            ? { title: "Create the phone system webhook signing secret?", description: "It is shown once, so have your provider's settings open to paste it in.", confirmLabel: "Create secret" }
            : { title: "Rotate the phone system webhook secret?", description: "The old secret keeps working for 24 hours so you can update your provider. The new one is shown once.", confirmLabel: "Rotate secret" });
        if (!ok) return null;
        setRotatingTelephonySecret(true);
        try {
            const result = await apiFetch<{ webhookSecret: string; hasPreviousSecret: boolean; previousWebhookSecretExpiresAt: string | null; webhookSecretChangedAt?: string | null }>(
                '/integrations/telephony/webhook-secret/rotate',
                { method: 'POST' },
            );
            const flags = {
                hasWebhookSecret: true,
                webhookSecretChangedAt: result.webhookSecretChangedAt ?? null,
                hasPreviousWebhookSecret: result.hasPreviousSecret,
                previousWebhookSecretExpiresAt: result.previousWebhookSecretExpiresAt,
            };
            setTelephony((current) => ({ ...current, ...flags }));
            setSavedTelephony((current) => ({ ...current, ...flags }));
            toast.success(creating ? 'Webhook signing secret created' : 'Webhook secret rotated');
            return result.webhookSecret;
        } catch (error: any) {
            toast.error(error?.status === 429 ? 'Too many rotations. Wait a minute and try again.' : creating ? 'Failed to create the webhook secret; save the phone system once first' : 'Failed to rotate webhook secret');
            return null;
        } finally {
            setRotatingTelephonySecret(false);
        }
    };

    // The audited Reveal (G5 Q4): asks first, and every reveal is written to the audit log.
    const handleRevealTelephonySecret = async (): Promise<string | null> => {
        if (!(await confirm({ title: "Reveal the webhook signing secret?", description: "Anyone who sees it can sign call updates for this workspace. The reveal is recorded in the audit log with your name.", confirmLabel: "Reveal secret" }))) return null;
        try {
            const result = await apiFetch<{ webhookSecret: string }>('/integrations/telephony/webhook-secret/reveal', { method: 'POST' });
            return result.webhookSecret;
        } catch (error: any) {
            toast.error(error?.status === 429 ? 'Too many reveals. Wait a minute and try again.' : error?.message || 'Failed to reveal the webhook secret');
            return null;
        }
    };

    // "Get a new URL": hands the new URLs to the Call updates tab, which shows them once (G5 review
    // fix 7). They are never put in the draft, which only holds the masked URLs from the server.
    const handleRotateCallUpdateUrl = async (): Promise<{ callUpdateUrl: string; routingLookupUrl: string | null } | null> => {
        if (!(await confirm({ title: "Get a new call-update URL?", description: "The old call-update URL and routing lookup URL stop working at once. The new ones are shown once: update your dialler with them.", confirmLabel: "Get new URL" }))) return null;
        try {
            const result = await apiFetch<{ callUpdateUrl: string; routingLookupUrl?: string }>('/integrations/telephony/call-update-token/rotate', { method: 'POST' });
            toast.success('New call-update URL ready');
            return { callUpdateUrl: result.callUpdateUrl, routingLookupUrl: result.routingLookupUrl ?? null };
        } catch (error: any) {
            toast.error(error?.status === 429 ? 'Too many new URLs. Wait a minute and try again.' : error?.message || 'Failed to get a new call-update URL');
            return null;
        }
    };

    // The audited reveal of the private URLs: asks first; each reveal is written to the audit log.
    const handleRevealCallUpdateUrls = async (): Promise<{ callUpdateUrl: string; routingLookupUrl: string | null } | null> => {
        if (!(await confirm({ title: "Reveal the private call-update URLs?", description: "Anyone with these addresses can post call updates and look up callers for this workspace. The reveal is recorded in the audit log with your name.", confirmLabel: "Reveal URLs" }))) return null;
        try {
            const result = await apiFetch<{ callUpdateUrl: string; routingLookupUrl?: string }>('/integrations/telephony/call-update-token/reveal', { method: 'POST' });
            return { callUpdateUrl: result.callUpdateUrl, routingLookupUrl: result.routingLookupUrl ?? null };
        } catch (error: any) {
            toast.error(error?.status === 429 ? 'Too many reveals. Wait a minute and try again.' : error?.message || 'Failed to reveal the call-update URL');
            return null;
        }
    };

    // Answers true when the number is on the list, so the window that asked can close.
    const handleAddDoNotCallNumber = async (): Promise<boolean> => {
        if (!newDoNotCallNumber.trim()) {
            toast.error('Enter a phone number');
            return false;
        }
        try {
            const created = await apiFetch<{ id: string; address: string; reason: string | null; createdAt: string }>('/integrations/telephony/suppress', {
                method: 'POST',
                body: JSON.stringify({ phoneNumber: newDoNotCallNumber.trim(), reason: 'MANUAL' }),
            });
            setDoNotCallList([created, ...doNotCallList.filter((entry) => entry.address !== created.address)]);
            setNewDoNotCallNumber('');
            toast.success('Number added to do-not-call list');
            return true;
        } catch {
            toast.error('Failed to add number');
            return false;
        }
    };

    const handleRemoveDoNotCallNumber = async (id: string) => {
        try {
            await apiFetch(`/integrations/telephony/suppress/${id}`, { method: 'DELETE' });
            setDoNotCallList(doNotCallList.filter((entry) => entry.id !== id));
        } catch {
            toast.error('Failed to remove number');
        }
    };

    const selectCommunicationChannel = (channel: CommunicationChannel) => {
        setCommunicationChannel(channel);
        const existingProvider = communicationProviders.find((provider) => provider.channel === channel);
        const existingTemplate = communicationTemplates.find((template) => template.channel === channel);
        setCommunicationProvider(existingProvider ?? {
            name: channel === 'EMAIL' ? 'Primary Email' : channel === 'WHATSAPP' ? 'Primary WhatsApp' : 'Primary SMS',
            channel,
            providerType: channel === 'EMAIL' ? 'SMTP' : 'GENERIC_HTTP',
            isActive: true,
            defaultFromName: '',
            defaultFromAddress: '',
            publicConfig: channel === 'EMAIL'
                ? { host: '', port: 587, secure: false }
                : { endpointUrl: '', method: 'POST', headers: {}, bodyTemplate: { to: '{{recipient}}', message: '{{body}}' } },
            secretConfig: channel === 'EMAIL' ? { username: '', password: '' } : { token: '' },
            rateLimitPerMinute: channel === 'EMAIL' ? 60 : 30,
        });
        setCommunicationTemplate(existingTemplate ?? {
            name: channel === 'EMAIL' ? 'Lead Follow-up' : channel === 'WHATSAPP' ? 'WhatsApp Nurture' : 'SMS Nurture',
            channel,
            category: 'NURTURE',
            subject: channel === 'EMAIL' ? 'Next steps for {{leadName}}' : '',
            body: channel === 'SMS'
                ? 'Hi {{leadName}}, thanks for your interest. Our team will call you soon.'
                : 'Hi {{leadName}},\n\nThanks for your interest. Our team will help you with the next step.',
            tokens: ['leadName'],
            isActive: true,
        });
    };

    const updateCommunicationJson = (
        key: 'publicConfig' | 'secretConfig',
        value: string,
        fallback: Record<string, any> = {},
    ) => {
        try {
            setCommunicationProvider({ ...communicationProvider, [key]: JSON.parse(value || '{}') });
        } catch {
            setCommunicationProvider({ ...communicationProvider, [key]: fallback, [`${key}Raw`]: value } as any);
        }
    };

    const handleSaveCommunicationProvider = async () => {
        setSavingCommunication(true);
        try {
            const { webhookUrl: createdWebhookUrl, ...saved } = await apiFetch('/communications/providers', {
                method: 'PUT',
                // G5 §3.6: saved secret keys are shown as "********"; send only typed/changed keys (or {}),
                // so the server keeps every other stored value.
                body: JSON.stringify({ ...communicationProvider, config: communicationProvider.publicConfig, secretConfig: secretBagChanges(communicationProvider.secretConfig) }),
            });
            // A new connector's webhook URL comes back once; it is shown in the list row, not kept.
            if (createdWebhookUrl && saved.id) setShownProviderWebhook({ providerId: saved.id, value: createdWebhookUrl, once: true });
            setCommunicationProviders((current) => [
                { ...saved, publicConfig: saved.config ?? saved.publicConfig ?? {} },
                ...current.filter((provider) => provider.id !== saved.id && !(provider.channel === saved.channel && provider.name === saved.name)),
            ]);
            setCommunicationProvider({ ...saved, publicConfig: saved.config ?? saved.publicConfig ?? {} });
            toast.success('Messaging connector saved');
        } catch {
            toast.error('Failed to save messaging connector');
        } finally {
            setSavingCommunication(false);
        }
    };

    const startEditingExternalIntegration = (integration: ExternalIntegration) => {
        setEditingExternalIntegrationId(integration.id ?? null);
        setExternalIntegrationDraft({
            ...integration,
            targetSystem: integration.targetSystem ?? '',
            config: integration.config ?? { payloadTemplate: '{}' },
            // The saved URL is sealed and only ever shown masked: the field starts blank (blank = keep it).
            endpointUrl: '',
            secretConfig: {},
        });
    };

    const startNewExternalIntegration = () => {
        setEditingExternalIntegrationId(null);
        setExternalIntegrationDraft(DEFAULT_EXTERNAL_INTEGRATION);
    };

    // Answers true when the integration is saved, so the window that asked can close.
    const handleSaveExternalIntegration = async (): Promise<boolean> => {
        const typedUrl = externalIntegrationDraft.endpointUrl.trim();
        if (!externalIntegrationDraft.name.trim() || (!editingExternalIntegrationId && !typedUrl)) {
            toast.error('Name and endpoint URL are required');
            return false;
        }
        setSavingExternalIntegration(true);
        try {
            // Editing: a blank URL is left out so the server keeps the saved (sealed) one.
            const { endpointUrl: _endpointUrl, endpointUrlUnreadable: _unreadable, ...rest } = externalIntegrationDraft;
            const saved = editingExternalIntegrationId
                ? await apiFetch(`/settings/integrations/external/${editingExternalIntegrationId}`, {
                    method: 'PATCH',
                    body: JSON.stringify(typedUrl ? { ...rest, endpointUrl: typedUrl } : rest),
                })
                : await apiFetch('/settings/integrations/external', {
                    method: 'POST',
                    body: JSON.stringify(externalIntegrationDraft),
                });
            setExternalIntegrations((current) => [saved, ...current.filter((item) => item.id !== saved.id)]);
            startEditingExternalIntegration(saved);
            toast.success('Integration saved');
            return true;
        } catch (error: any) {
            toast.error(error?.message || 'Failed to save integration');
            return false;
        } finally {
            setSavingExternalIntegration(false);
        }
    };

    const handleDeleteExternalIntegration = async (id: string) => {
        if (!(await confirm({ title: "Delete this integration?", description: "Its push history is kept for auditing.", confirmLabel: "Delete integration", destructive: true }))) return;
        try {
            await apiFetch(`/settings/integrations/external/${id}`, { method: 'DELETE' });
            setExternalIntegrations((current) => current.filter((item) => item.id !== id));
            if (editingExternalIntegrationId === id) startNewExternalIntegration();
            toast.success('Integration deleted');
        } catch {
            toast.error('Failed to delete integration');
        }
    };

    const handleSaveCommunicationTemplate = async () => {
        setSavingCommunication(true);
        try {
            const saved = await apiFetch('/communications/templates', {
                method: 'PUT',
                body: JSON.stringify(communicationTemplate),
            });
            setCommunicationTemplates((current) => [
                saved,
                ...current.filter((template) => template.id !== saved.id && !(template.channel === saved.channel && template.name === saved.name)),
            ]);
            setCommunicationTemplate(saved);
            toast.success('Messaging template saved');
        } catch {
            toast.error('Failed to save messaging template');
        } finally {
            setSavingCommunication(false);
        }
    };

    return {
        importFields,
        confirm,
        templateArchiveToken,
        setTemplateArchiveToken,
        reloadImportTemplates,
        archiveImportTemplate,
        dataPlatformEnabled,
        telephonyEnabled,
        webhooks,
        setWebhooks,
        imports,
        setImports,
        communicationProviders,
        setCommunicationProviders,
        communicationTemplates,
        setCommunicationTemplates,
        communicationOutbox,
        setCommunicationOutbox,
        communicationChannel,
        setCommunicationChannel,
        communicationProvider,
        setCommunicationProvider,
        communicationTemplate,
        setCommunicationTemplate,
        savingCommunication,
        setSavingCommunication,
        loading,
        setLoading,
        sectionState,
        setSectionState,
        isAddingWebhook,
        setIsAddingWebhook,
        newWebhook,
        setNewWebhook,
        togglingWebhookId,
        setTogglingWebhookId,
        testingWebhookId,
        setTestingWebhookId,
        webhookTestResult,
        setWebhookTestResult,
        viewingDeliveriesForWebhook,
        setViewingDeliveriesForWebhook,
        webhookDeliveries,
        setWebhookDeliveries,
        loadingDeliveries,
        setLoadingDeliveries,
        isImportOpen,
        setIsImportOpen,
        importModule,
        setImportModule,
        duplicateMode,
        setDuplicateMode,
        csvHeaders,
        setCsvHeaders,
        csvRows,
        setCsvRows,
        mappings,
        setMappings,
        importing,
        setImporting,
        importTemplates,
        setImportTemplates,
        selectedTemplateId,
        setSelectedTemplateId,
        saveAsTemplateName,
        setSaveAsTemplateName,
        importPreview,
        setImportPreview,
        previewing,
        setPreviewing,
        telephony,
        setTelephony,
        savedTelephony,
        savingTelephony,
        handleRotateCallUpdateUrl,
        handleRevealCallUpdateUrls,
        telephonyProblems,
        workspaceUsers,
        workspaceUsersError,
        plivoCallbackUrls,
        plivoCallbackError,
        rotatingTelephonySecret,
        setRotatingTelephonySecret,
        doNotCallList,
        setDoNotCallList,
        teams,
        setTeams,
        newDoNotCallNumber,
        setNewDoNotCallNumber,
        callLogs,
        setCallLogs,
        externalIntegrations,
        setExternalIntegrations,
        externalIntegrationDraft,
        setExternalIntegrationDraft,
        editingExternalIntegrationId,
        setEditingExternalIntegrationId,
        savingExternalIntegration,
        setSavingExternalIntegration,
        connectorHealth,
        setConnectorHealth,
        connectorHealthCheckedAt,
        setConnectorHealthCheckedAt,
        loadingHealth,
        setLoadingHealth,
        inboundSettings,
        leadCaptureUrl,
        setInboundSettings,
        inboundEvents,
        setInboundEvents,
        rotatingInboundSecret,
        setRotatingInboundSecret,
        testPayload,
        setTestPayload,
        testingInbound,
        setTestingInbound,
        testResult,
        setTestResult,
        fetchTelephony,
        fetchMessaging,
        fetchExternal,
        fetchWebhooks,
        fetchImports,
        openSection,
        fetchConnectorHealth,
        fetchInboundWebhookData,
        handleRotateInboundSecret,
        handleRevealInboundSecret,
        shownProviderWebhook,
        setShownProviderWebhook,
        handleSendTestPayload,
        handleRetryInboundEvent,
        handleAddWebhook,
        handleDeleteWebhook,
        handleToggleWebhookActive,
        handleTestWebhook,
        openWebhookDeliveries,
        copyToClipboard,
        handleCsvFile,
        currentImportMappings,
        validateImportMapping,
        handlePreviewImport,
        handleRunImport,
        handleLoadImportTemplate,
        handleDeleteImportTemplate,
        handleCancelImportJob,
        handleApproveImportJob,
        handleRejectImportJob,
        downloadTemplate,
        handleSaveTelephony,
        handleRotateTelephonySecret,
        handleRevealTelephonySecret,
        handleAddDoNotCallNumber,
        handleRemoveDoNotCallNumber,
        selectCommunicationChannel,
        updateCommunicationJson,
        handleSaveCommunicationProvider,
        startEditingExternalIntegration,
        startNewExternalIntegration,
        handleSaveExternalIntegration,
        handleDeleteExternalIntegration,
        handleSaveCommunicationTemplate,
    };
}

export type IntegrationsSettings = ReturnType<typeof useIntegrationsSettings>;
