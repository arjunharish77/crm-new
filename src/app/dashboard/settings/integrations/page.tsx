"use client";

import { useEffect } from "react";
import { withArticle } from "@/lib/display/article";
import { useUrlState } from "@/hooks/use-url-state";
import { ErrorState } from "@/components/common/error-state";
import { PageHeader } from "@/components/layout/page-header";
import { SettingsSections } from "@/components/layout/settings-sections";
import { Upload, Download, Trash2, Info, AlertTriangle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ArchivedItemsSection } from "@/components/common/archived-items-section";
import { Checkbox } from "@/components/ui/checkbox";
import { StatusBadge } from "@/components/common/status-badge";
import { TableSkeleton } from "@/components/common/skeletons";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { DatePreview } from "@/components/imports/date-preview";
import { StandardDialog } from "@/components/common/standard-dialog";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { NONE_VALUE, WEBHOOK_EVENT_OPTIONS, webhookEventLabel } from "./integrations-shared";
import { useIntegrationsSettings } from "./use-integrations-settings";
import { WebhooksSection } from "./section-webhooks";
import { LeadCaptureSection } from "./section-lead-capture";
import { ImportsSection } from "./section-imports";
import { PhoneSystemSaveButton, PhoneSystemSection } from "./section-phone-system";
import { MessagingSection } from "./section-messaging";
import { ExternalPushSection } from "./section-external-push";
import { ConnectionHealthSection } from "./section-health";

export default function IntegrationsSettingsPage() {
    // State and handlers live in useIntegrationsSettings; each section is its own component.
    const s = useIntegrationsSettings();
    const { templateArchiveToken, reloadImportTemplates, dataPlatformEnabled, telephonyEnabled, isAddingWebhook, setIsAddingWebhook, newWebhook, setNewWebhook, viewingDeliveriesForWebhook, setViewingDeliveriesForWebhook, webhookDeliveries, loadingDeliveries, isImportOpen, setIsImportOpen, importModule, setImportModule, duplicateMode, setDuplicateMode, csvHeaders, setCsvHeaders, csvRows, setCsvRows, mappings, setMappings, importing, importTemplates, selectedTemplateId, saveAsTemplateName, setSaveAsTemplateName, importPreview, previewing, fetchWebhooks, fetchImports, openSection, sectionState, handleAddWebhook, handleCsvFile, handlePreviewImport, handleRunImport, handleLoadImportTemplate, handleDeleteImportTemplate, downloadTemplate } = s;

    // The same URL key SettingsSections uses, read the same way (no Suspense boundary needed).
    const [openedSection] = useUrlState<string>("section", "");
    const alone = openedSection === "phone-system" && telephonyEnabled
        ? { title: "Phone system", description: "Your telephony provider, numbers, agents and call updates.", content: <PhoneSystemSection s={s} /> }
        : openedSection === "messaging"
            ? { title: "Email, SMS & WhatsApp", description: "The providers that send campaign, journey and workflow messages, and their plain-text templates.", content: <MessagingSection s={s} /> }
            : null;
    const aloneId = alone ? openedSection : null;
    useEffect(() => { if (aloneId) openSection(aloneId); }, [aloneId]); // eslint-disable-line react-hooks/exhaustive-deps

    return (
        <div className="min-w-0">
            {/* The phone system is one draft with one Save: it sits in the header, in view on every tab. */}
            <PageHeader title={alone?.title ?? "Integrations"} description={alone?.description ?? "Webhooks, lead capture, imports, external push and connection health."} actions={aloneId === "phone-system" ? <PhoneSystemSaveButton s={s} /> : undefined} />

            {/* Phone system and the message providers have their own places in the Settings menu
                (Calling, Messaging & AI), so they open on their own, not as two more tabs here. */}
            {alone ? alone.content : <SettingsSections label="Integration section" onValueChange={openSection} sections={[
                { id: "webhooks", label: "Webhooks", content: sectionState.webhooks === "error" ? <ErrorState description="The webhooks couldn't be loaded." onRetry={fetchWebhooks} /> : <WebhooksSection s={s} /> },
                { id: "lead-capture", label: "Lead capture", content: <LeadCaptureSection s={s} /> },
                { id: "imports", label: "Imports", content: sectionState.imports === "error" ? <ErrorState description="The imports couldn't be loaded." onRetry={fetchImports} /> : <ImportsSection s={s} /> },
                { id: "external-push", label: "External push", content: <ExternalPushSection s={s} /> },
                { id: "health", label: "Connection health", content: <ConnectionHealthSection s={s} /> },
            ].filter((section) => {
                // Data Platform: outbound webhooks, inbound capture, external push. CSV imports,
                // messaging and connector health stay available (see src/lib/module-dependencies.ts
                // and 2026-09-29 scope decision in LEADSQUARED_GAP_CHECKLIST.md Module 21).
                if (["webhooks", "lead-capture", "external-push"].includes(section.id)) return dataPlatformEnabled;
                return true;
            })} />}

            {/* Add webhook dialog. UI audit 2026-12-16: IN-12 sentence case and "—", IN-10 event names in words. */}
            <StandardDialog
                open={isAddingWebhook}
                onClose={() => setIsAddingWebhook(false)}
                title="Add webhook subscription"
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setIsAddingWebhook(false)}>Cancel</Button>
                        <Button onClick={handleAddWebhook}>Create webhook</Button>
                    </>
                }
            >
                <div className="space-y-4 py-2">
                    <div className="space-y-1.5">
                        <Label htmlFor="integrations-webhook-name-1">Webhook name</Label>
                        <Input id="integrations-webhook-name-1"
                            value={newWebhook.name}
                            onChange={(e) => setNewWebhook({ ...newWebhook, name: e.target.value })}
                            placeholder="e.g. My Zapier Lead Webhook"
                        />
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="integrations-destination-url-1">Destination URL</Label>
                        <Input id="integrations-destination-url-1"
                            value={newWebhook.url}
                            onChange={(e) => setNewWebhook({ ...newWebhook, url: e.target.value })}
                            placeholder="https://hooks.zapier.com/..."
                        />
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="integrations-secret-optional-1">Secret (optional)</Label>
                        <Input id="integrations-secret-optional-1"
                            type="password"
                            value={newWebhook.secret}
                            onChange={(e) => setNewWebhook({ ...newWebhook, secret: e.target.value })}
                            placeholder="HMAC signing secret"
                        />
                        <p className="text-xs text-muted-foreground">
                            If set, deliveries are signed with X-Webhook-Signature (HMAC-SHA256 of timestamp.body) and X-Webhook-Timestamp.
                        </p>
                    </div>
                    <div className="space-y-1.5">
                        <Label id="integrations-webhook-events-1">Events</Label>
                        <div role="group" aria-labelledby="integrations-webhook-events-1" className="flex flex-wrap gap-3">
                            {WEBHOOK_EVENT_OPTIONS.map((event) => (
                                <label key={event} title={event} className="flex min-w-0 flex-wrap items-center gap-1.5 text-sm">
                                    <Checkbox
                                        checked={newWebhook.events.includes(event)}
                                        onCheckedChange={(checked) => setNewWebhook({
                                            ...newWebhook,
                                            events: checked ? [...newWebhook.events, event] : newWebhook.events.filter((ev) => ev !== event),
                                        })}
                                    />
                                    {webhookEventLabel(event)}
                                </label>
                            ))}
                        </div>
                    </div>
                    <div className="space-y-1.5">
                        <Label htmlFor="integrations-rate-limit-deliveries-per-minute-1">Rate limit (deliveries per minute)</Label>
                        <Input id="integrations-rate-limit-deliveries-per-minute-1"
                            type="number"
                            min={1}
                            value={newWebhook.rateLimitPerMinute}
                            onChange={(e) => setNewWebhook({ ...newWebhook, rateLimitPerMinute: Math.max(1, Number(e.target.value) || 60) })}
                        />
                        <p className="text-xs text-muted-foreground">
                            A burst past this limit is delayed a few seconds and retried, not dropped or counted as a failed attempt.
                        </p>
                    </div>
                </div>
            </StandardDialog>

            {/* Webhook deliveries dialog */}
            <StandardDialog
                open={!!viewingDeliveriesForWebhook}
                onClose={() => setViewingDeliveriesForWebhook(null)}
                title={`Deliveries — ${viewingDeliveriesForWebhook?.name ?? ''}`}
                maxWidth="md"
                actions={<Button variant="outline" onClick={() => setViewingDeliveriesForWebhook(null)}>Close</Button>}
            >
                {loadingDeliveries ? (
                    <TableSkeleton rows={4} columns={6} hasToolbar={false} />
                ) : webhookDeliveries.length === 0 ? (
                    <p className="py-4 text-sm text-muted-foreground">No deliveries yet.</p>
                ) : (
                    <Table exportName="Webhook deliveries">
                        <TableHeader>
                            <TableRow>
                                <TableHead>Time</TableHead>
                                <TableHead>Event</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead>Attempts</TableHead>
                                <TableHead>HTTP</TableHead>
                                <TableHead>Error</TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {webhookDeliveries.map((delivery) => (
                                <TableRow key={delivery.id}>
                                    <TableCell className="whitespace-nowrap text-xs">{formatWorkspaceDateTime(delivery.createdAt)}</TableCell>
                                    <TableCell className="text-xs" title={delivery.eventType}>{webhookEventLabel(delivery.eventType)}</TableCell>
                                    <TableCell>
                                        <StatusBadge kind="delivery" value={delivery.status} />
                                    </TableCell>
                                    <TableCell>{delivery.retryCount}</TableCell>
                                    <TableCell>{delivery.httpStatus ?? '-'}</TableCell>
                                    <TableCell className="whitespace-normal text-xs">{delivery.error ?? '-'}</TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                )}
            </StandardDialog>

            {/* Import CSV Dialog */}
            <StandardDialog
                open={isImportOpen}
                onClose={() => setIsImportOpen(false)}
                title="Import CSV"
                maxWidth="sm"
                actions={
                    <>
                        <Button variant="outline" onClick={() => setIsImportOpen(false)}>Cancel</Button>
                        <Button variant="outline" disabled={previewing || csvRows.length === 0} onClick={handlePreviewImport}>
                            {previewing ? 'Checking…' : 'Preview'}
                        </Button>
                        <Button disabled={importing || csvRows.length === 0} onClick={handleRunImport}>
                            {importing ? 'Queuing…' : 'Run import'}
                        </Button>
                    </>
                }
            >
                <div className="space-y-4 py-2">
                    {importTemplates.length > 0 && (
                        <div className="space-y-1.5">
                            <Label htmlFor="integrations-load-saved-mapping-1">Load saved mapping</Label>
                            <div className="flex min-w-0 flex-wrap gap-2">
                                <Select value={selectedTemplateId || NONE_VALUE} onValueChange={(value) => value !== NONE_VALUE && handleLoadImportTemplate(value)}>
                                    <SelectTrigger id="integrations-load-saved-mapping-1" className="w-full">
                                        <SelectValue placeholder="Choose a template" />
                                    </SelectTrigger>
                                    <SelectContent>
                                        <SelectItem value={NONE_VALUE}>None</SelectItem>
                                        {importTemplates.map((template) => (
                                            <SelectItem key={template.id} value={template.id}>{template.name} ({template.module})</SelectItem>
                                        ))}
                                    </SelectContent>
                                </Select>
                                {selectedTemplateId && (
                                    <Button variant="ghost" size="icon" aria-label="Archive this saved mapping" onClick={() => handleDeleteImportTemplate(selectedTemplateId)}>
                                        <Trash2 className="size-4 text-destructive" />
                                    </Button>
                                )}
                            </div>
                        </div>
                    )}
                    <ArchivedItemsSection kind="import-template" basePath="/integrations/csv/templates" noun="import template" title="Archived mappings" refreshToken={templateArchiveToken} onChange={reloadImportTemplates} />
                    <div className="grid grid-cols-1 gap-3 xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto_auto] xl:items-end">
                        <div className="space-y-1.5">
                            <Label htmlFor="integrations-module-1">Module</Label>
                            <Select
                                value={importModule}
                                onValueChange={(value) => { setImportModule(value as any); setCsvHeaders([]); setCsvRows([]); setMappings({}); }}
                            >
                                <SelectTrigger id="integrations-module-1" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="LEAD">Leads</SelectItem>
                                    <SelectItem value="OPPORTUNITY">Opportunities</SelectItem>
                                    <SelectItem value="ACTIVITY">Activities</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        <div className="space-y-1.5">
                            <Label htmlFor="integrations-duplicates-1">Duplicates</Label>
                            <Select value={duplicateMode} onValueChange={(value) => setDuplicateMode(value as any)}>
                                <SelectTrigger id="integrations-duplicates-1" className="w-full">
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="SKIP">Skip matching records</SelectItem>
                                    <SelectItem value="UPDATE">Update matching records</SelectItem>
                                    <SelectItem value="CREATE">Always create</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                        <Button asChild variant="outline" className="whitespace-nowrap">
                            <label className="cursor-pointer">
                                <Upload className="size-4" />
                                Choose CSV
                                <input
                                    type="file"
                                    accept=".csv,text/csv"
                                    className="hidden"
                                    onChange={(event) => handleCsvFile(event.target.files?.[0] ?? null)}
                                />
                            </label>
                        </Button>
                        <Button variant="ghost" className="whitespace-nowrap" onClick={downloadTemplate}>
                            <Download className="size-4" />
                            Template
                        </Button>
                    </div>

                    {csvHeaders.length > 0 && (
                        <>
                            <Alert variant="info">
                                <Info />
                                <AlertDescription>
                                    {csvRows.length} rows detected. Map each CSV column to {withArticle(importModule.toLowerCase())} field before importing.
                                </AlertDescription>
                            </Alert>
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>CSV column</TableHead>
                                        <TableHead>CRM field</TableHead>
                                        <TableHead>Sample value</TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {csvHeaders.map((header) => (
                                        <TableRow key={header}>
                                            <TableCell>{header}</TableCell>
                                            <TableCell className="min-w-[220px]">
                                                <Select
                                                    value={mappings[header] ? mappings[header] : NONE_VALUE}
                                                    onValueChange={(value) => setMappings({ ...mappings, [header]: value === NONE_VALUE ? '' : value })}
                                                >
                                                    <SelectTrigger aria-label={`CRM field for ${header}`} className="w-full">
                                                        <SelectValue />
                                                    </SelectTrigger>
                                                    <SelectContent>
                                                        <SelectItem value={NONE_VALUE}>Do not import</SelectItem>
                                                        {s.importFields.map((field) => (
                                                            <SelectItem key={field.key} value={field.key}>
                                                                {field.label}{field.required ? ' *' : ''}
                                                            </SelectItem>
                                                        ))}
                                                    </SelectContent>
                                                </Select>
                                            </TableCell>
                                            <TableCell>{csvRows[0]?.[header]}</TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>

                            {importPreview && (
                                <Alert variant={importPreview.isDestructive ? "destructive" : "info"}>
                                    {importPreview.isDestructive ? <AlertTriangle /> : <Info />}
                                    <AlertDescription>
                                        {importPreview.wouldCreate} to create, {importPreview.wouldUpdate} to update, {importPreview.wouldSkip} to skip, {importPreview.wouldFail} would fail.
                                        {importPreview.isDestructive && ' This import updates existing records and will require approval before it runs.'}
                                        {(importPreview.failReasons?.length ?? 0) > 0 ? (
                                            <div className="mt-1 text-xs">
                                                {importPreview.failReasons!.slice(0, 3).map((group) => `${group.count} ${group.count === 1 ? 'row' : 'rows'}: ${group.reason} (row ${group.examples.map((item) => item.row).join(', ')})`).join(' | ')}
                                            </div>
                                        ) : importPreview.sampleErrors.length > 0 && (
                                            <div className="mt-1 text-xs">
                                                {importPreview.sampleErrors.slice(0, 3).map((error) => `Row ${error.row}: ${error.message}`).join(' | ')}
                                            </div>
                                        )}
                                        {(importPreview.sampleWarnings?.length ?? 0) > 0 && (
                                            <div className="mt-1 text-xs">
                                                {importPreview.flagCellsSkipped ? `${importPreview.flagCellsSkipped} do-not-contact cell(s) will be skipped. ` : ''}
                                                {importPreview.sampleWarnings!.slice(0, 3).map((warning) => `Row ${warning.row}: ${warning.message}`).join(' | ')}
                                            </div>
                                        )}
                                    </AlertDescription>
                                </Alert>
                            )}
                            <DatePreview dates={s.importDates} />

                            <div className="space-y-1.5">
                                <Label htmlFor="integrations-save-this-mapping-as-a-reusable-template-optional-1">Save this mapping as a reusable template (optional)</Label>
                                <Input id="integrations-save-this-mapping-as-a-reusable-template-optional-1"
                                    placeholder="Template name"
                                    value={saveAsTemplateName}
                                    onChange={(event) => setSaveAsTemplateName(event.target.value)}
                                />
                            </div>
                        </>
                    )}
                </div>
            </StandardDialog>
        </div>
    );
}
