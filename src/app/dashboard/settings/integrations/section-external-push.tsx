"use client";
import { PhoneFormatSelect } from "@/components/common/phone-format-select";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";

import { useEffect, useState } from "react";
import { Plus, Trash2, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { EmptyState } from "@/components/common/empty-state";
import { StandardDialog } from "@/components/common/standard-dialog";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ExternalIntegration, FieldInput, FieldTextarea } from "./integrations-shared";
import type { IntegrationsSettings } from "./use-integrations-settings";
import { UnsavedGuard } from "../components/unsaved-guard";

// The "external-push" section of Settings › Integrations. The endpoint URL is stored sealed and
// the server only ever returns it masked; editing starts with a blank URL field (blank = keep).
// Settings standard (24 Dec 2026): the integrations are a plain table; adding and editing one
// happens in a window (the form used to sit beside the list, always open).
export function ExternalPushSection({ s }: { s: IntegrationsSettings }) {
    const { sectionState, externalIntegrations, externalIntegrationDraft, setExternalIntegrationDraft, editingExternalIntegrationId, savingExternalIntegration, fetchExternal, startEditingExternalIntegration, startNewExternalIntegration, handleSaveExternalIntegration, handleDeleteExternalIntegration } = s;
    const [open, setOpen] = useState(false);
    // What the window opened with (the draft lives in the settings hook and is set as the window opens),
    // so closing it by accident asks before typed text is thrown away.
    const [openedWith, setOpenedWith] = useState<string | null>(null);
    const current = JSON.stringify(externalIntegrationDraft);
    useEffect(() => { if (open && openedWith === null) setOpenedWith(current); }, [open, openedWith, current]);
    const savedIntegration = editingExternalIntegrationId ? externalIntegrations.find((item) => item.id === editingExternalIntegrationId) : undefined;
    const add = () => { startNewExternalIntegration(); setOpenedWith(null); setOpen(true); };
    const edit = (integration: ExternalIntegration) => { startEditingExternalIntegration(integration); setOpenedWith(null); setOpen(true); };
    const save = async () => { if (await handleSaveExternalIntegration()) setOpen(false); };
    return (
        <div className="min-w-0">{sectionState.external === 'loading' ? <p role="status" className="py-4 text-sm text-muted-foreground">Loading external integrations…</p> : sectionState.external === 'error' ? <div role="alert" className="rounded-lg border p-4 text-sm">Unable to load external integrations. <Button variant="outline" size="sm" onClick={fetchExternal}>Retry</Button></div> : <>
                    <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
                        <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">
                            Send a lead&apos;s or opportunity&apos;s data to another system (for example LeadSquared) with &quot;Push to…&quot; on its page. Keys and tokens are stored encrypted and never shown again.
                        </p>
                        <Button size="sm" onClick={add}><Plus className="size-4" />Add integration</Button>
                    </div>

                    {externalIntegrations.length === 0 ? (
                        <div className="rounded-lg border bg-card">
                            <EmptyState variant="inline" title="No external integrations yet" description="Add one to offer “Push to…” on leads and opportunities." action={<Button size="sm" variant="outline" onClick={add}><Plus className="size-4" />Add integration</Button>} />
                        </div>
                    ) : (
                        <div className="overflow-hidden rounded-lg border bg-card">
                            <Table>
                                <TableHeader>
                                    <TableRow>
                                        <TableHead>Integration</TableHead>
                                        <TableHead>Sends to</TableHead>
                                        <TableHead>Status</TableHead>
                                        <TableHead className="w-0"><span className="sr-only">Actions</span></TableHead>
                                    </TableRow>
                                </TableHeader>
                                <TableBody>
                                    {externalIntegrations.map((integration) => (
                                        <TableRow key={integration.id}>
                                            <TableCell className="font-medium">{integration.name}{integration.targetSystem ? <span className="ml-2 text-xs font-normal text-muted-foreground">{integration.targetSystem}</span> : null}</TableCell>
                                            <TableCell className="max-w-0 w-full whitespace-normal break-all font-mono text-xs text-muted-foreground">
                                                {integration.httpMethod} {integration.endpointUrlUnreadable ? 'URL can’t be read. Edit to type it again.' : integration.endpointUrl}
                                            </TableCell>
                                            <TableCell>
                                                <Badge variant={integration.isActive ? 'default' : 'outline'}>
                                                    {integration.isActive ? 'Active' : 'Off'}
                                                </Badge>
                                            </TableCell>
                                            <TableCell>
                                                <div className="flex items-center justify-end gap-1">
                                                    <Button variant="ghost" size="icon" aria-label={`Edit ${integration.name}`} onClick={() => edit(integration)}>
                                                        <Pencil className="size-4" />
                                                    </Button>
                                                    <Button variant="ghost" size="icon" aria-label={`Delete ${integration.name}`} onClick={() => handleDeleteExternalIntegration(integration.id!)}>
                                                        <Trash2 className="size-4 text-destructive" />
                                                    </Button>
                                                </div>
                                            </TableCell>
                                        </TableRow>
                                    ))}
                                </TableBody>
                            </Table>
                        </div>
                    )}

                    <StandardDialog
                        open={open}
                        onClose={() => { if (!savingExternalIntegration) setOpen(false); }}
                        title={editingExternalIntegrationId ? 'Edit integration' : 'Add integration'}
                        maxWidth="md"
                        actions={
                            <>
                                <Button variant="outline" disabled={savingExternalIntegration} onClick={() => setOpen(false)}>Cancel</Button>
                                <Button disabled={savingExternalIntegration} onClick={save}>
                                    {savingExternalIntegration ? 'Saving…' : editingExternalIntegrationId ? 'Save changes' : 'Create integration'}
                                </Button>
                            </>
                        }
                    >
                        <UnsavedGuard dirty={openedWith !== null && current !== openedWith} pending={savingExternalIntegration} />
                        {/* Where it goes and how it signs in on the left; what is sent on the right. */}
                        <div className="grid min-w-0 gap-x-6 gap-y-3 md:grid-cols-2">
                            <div className="min-w-0 space-y-3">
                                <div className="grid gap-3 md:grid-cols-2">
                                    <FieldInput
                                        label="Integration name"
                                        value={externalIntegrationDraft.name}
                                        onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, name: value })}
                                    />
                                    <FieldInput
                                        label="Target system (optional)"
                                        value={externalIntegrationDraft.targetSystem}
                                        onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, targetSystem: value })}
                                    />
                                    <FieldInput
                                        label={editingExternalIntegrationId ? 'New endpoint URL' : 'Endpoint URL'}
                                        className="md:col-span-2"
                                        type="url"
                                        placeholder={editingExternalIntegrationId ? 'Leave blank to keep the saved URL' : 'https://'}
                                        value={externalIntegrationDraft.endpointUrl}
                                        onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, endpointUrl: value })}
                                        hint={editingExternalIntegrationId ? (
                                            savedIntegration?.endpointUrlUnreadable ? (
                                                <span className="text-destructive">The saved URL can&apos;t be read. Type the full URL again.</span>
                                            ) : (
                                                <>Saved: <span className="break-all font-mono">{savedIntegration?.endpointUrl || '—'}</span></>
                                            )
                                        ) : undefined}
                                    />
                                    <div className="space-y-1.5">
                                        <Label htmlFor="integrations-http-method-2">HTTP method</Label>
                                        <Select
                                            value={externalIntegrationDraft.httpMethod}
                                            onValueChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, httpMethod: value })}
                                        >
                                            <SelectTrigger id="integrations-http-method-2" className="w-full">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="POST">POST</SelectItem>
                                                <SelectItem value="PUT">PUT</SelectItem>
                                                <SelectItem value="PATCH">PATCH</SelectItem>
                                                <SelectItem value="GET">GET</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    <div className="space-y-1.5">
                                        <Label htmlFor="integrations-auth-type-1">Auth type</Label>
                                        <Select
                                            value={externalIntegrationDraft.authType}
                                            onValueChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, authType: value as ExternalIntegration['authType'] })}
                                        >
                                            <SelectTrigger id="integrations-auth-type-1" className="w-full">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="NONE">None</SelectItem>
                                                <SelectItem value="API_KEY_HEADER">API key (header)</SelectItem>
                                                <SelectItem value="API_KEY_QUERY">API key (query parameter)</SelectItem>
                                                <SelectItem value="BEARER">Bearer token</SelectItem>
                                                <SelectItem value="BASIC">Basic auth</SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                </div>

                                {externalIntegrationDraft.authType === 'API_KEY_HEADER' && (
                                    <div className="grid gap-3 md:grid-cols-2">
                                        <FieldInput
                                            label="Header name"
                                            value={externalIntegrationDraft.config.apiKeyHeaderName ?? 'X-API-Key'}
                                            onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, config: { ...externalIntegrationDraft.config, apiKeyHeaderName: value } })}
                                        />
                                        <FieldInput
                                            label="API key"
                                            type="password"
                                            value={externalIntegrationDraft.secretConfig?.apiKey ?? ''}
                                            onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, secretConfig: { ...externalIntegrationDraft.secretConfig, apiKey: value } })}
                                        />
                                    </div>
                                )}
                                {externalIntegrationDraft.authType === 'API_KEY_QUERY' && (
                                    <div className="grid gap-3 md:grid-cols-2">
                                        <FieldInput
                                            label="Query param name"
                                            value={externalIntegrationDraft.config.apiKeyQueryParamName ?? 'api_key'}
                                            onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, config: { ...externalIntegrationDraft.config, apiKeyQueryParamName: value } })}
                                        />
                                        <FieldInput
                                            label="API key"
                                            type="password"
                                            value={externalIntegrationDraft.secretConfig?.apiKey ?? ''}
                                            onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, secretConfig: { ...externalIntegrationDraft.secretConfig, apiKey: value } })}
                                        />
                                    </div>
                                )}
                                {externalIntegrationDraft.authType === 'BEARER' && (
                                    <FieldInput
                                        label="Bearer token"
                                        type="password"
                                        value={externalIntegrationDraft.secretConfig?.bearerToken ?? ''}
                                        onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, secretConfig: { ...externalIntegrationDraft.secretConfig, bearerToken: value } })}
                                    />
                                )}
                                {externalIntegrationDraft.authType === 'BASIC' && (
                                    <div className="grid gap-3 md:grid-cols-2">
                                        <FieldInput
                                            label="Username"
                                            value={externalIntegrationDraft.secretConfig?.basicUsername ?? ''}
                                            onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, secretConfig: { ...externalIntegrationDraft.secretConfig, basicUsername: value } })}
                                        />
                                        <FieldInput
                                            label="Password"
                                            type="password"
                                            value={externalIntegrationDraft.secretConfig?.basicPassword ?? ''}
                                            onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, secretConfig: { ...externalIntegrationDraft.secretConfig, basicPassword: value } })}
                                        />
                                    </div>
                                )}
                                {editingExternalIntegrationId && (
                                    <p className="text-xs text-muted-foreground">
                                        Secret fields are write-only and shown blank here; leave blank to keep the saved value.
                                    </p>
                                )}

                                <div className="flex min-w-0 flex-wrap items-center gap-2">
                                    <Switch id="external-integration-enabled"
                                        checked={externalIntegrationDraft.isActive}
                                        onCheckedChange={(checked) => setExternalIntegrationDraft({ ...externalIntegrationDraft, isActive: checked })}
                                    />
                                    <Label htmlFor="external-integration-enabled">Integration enabled</Label>
                                </div>
                            </div>
                            <div className="min-w-0 space-y-3">
                                <FieldTextarea
                                    label="Payload template (JSON)"
                                    rows={8}
                                    value={externalIntegrationDraft.config.payloadTemplate}
                                    onChange={(value) => setExternalIntegrationDraft({ ...externalIntegrationDraft, config: { ...externalIntegrationDraft.config, payloadTemplate: value } })}
                                />

                                <p className="text-xs text-muted-foreground">
                                    Use {'{{lead.field}}'} / {'{{opportunity.field}}'} tokens; they&apos;re replaced with real, typed values
                                    (e.g. {'{{lead.name}}'}, {'{{opportunity.amount}}'}).
                                </p>
                                <PhoneFormatSelect value={externalIntegrationDraft.config.phoneFormat} onChange={phoneFormat => setExternalIntegrationDraft({ ...externalIntegrationDraft, config: { ...externalIntegrationDraft.config, phoneFormat } })} />
                                <PhoneTokenHelp context="externalPush" />
                            </div>
                        </div>
                    </StandardDialog>
                </>}</div>
    );
}
