"use client";

import { useEffect, useState } from "react";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PhoneFormatSelect } from "@/components/common/phone-format-select";
import { SamplePayload, type SamplePayloadData } from "@/components/common/sample-payload";
import { StandardDialog } from "@/components/common/standard-dialog";
import { EmptyState } from "@/components/common/empty-state";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { SelectItem } from "@/components/ui/select";
import type { PhoneFormat } from "@/lib/phone-formats";
import { Plus, Trash2, Loader2, Send, FileJson } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/common/status-badge";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Webhook, webhookEventLabel } from "./integrations-shared";
import type { IntegrationsSettings } from "./use-integrations-settings";

type EventSample = SamplePayloadData & { eventType: string };

// "What each event sends": the server builds these with the code that builds real deliveries.
// A window since 24 Dec 2026 (it used to open in place under the heading and push the list down).
function WebhookSamplesDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
    const [phoneFormat, setPhoneFormat] = useState<PhoneFormat>("E164");
    const [eventType, setEventType] = useState("LEAD_CREATED");
    const [samples, setSamples] = useState<EventSample[] | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);
    useEffect(() => {
        if (!open) return;
        let cancelled = false;
        setLoading(true);
        setError(null);
        apiFetch<{ samples: EventSample[] }>(`/integrations/webhooks/samples?phoneFormat=${phoneFormat}`)
            .then((data) => { if (!cancelled) setSamples(data.samples); })
            .catch((e: any) => { if (!cancelled) setError(e?.message || "Could not load the samples"); })
            .finally(() => { if (!cancelled) setLoading(false); });
        return () => { cancelled = true; };
    }, [open, phoneFormat]);
    const sample = samples?.find((item) => item.eventType === eventType) ?? null;
    return (
        <StandardDialog open={open} onClose={onClose} title="Sample payloads" subtitle="What each event sends to your address." maxWidth="sm" actions={<Button variant="outline" onClick={onClose}>Close</Button>}>
            <div className="min-w-0 space-y-3">
                <div className="grid gap-3 sm:grid-cols-2">
                    <SelectField id="webhook-sample-event" label="Event" value={eventType} onValueChange={setEventType}>
                        {(samples ?? [{ eventType }]).map((item) => <SelectItem key={item.eventType} value={item.eventType}>{webhookEventLabel(item.eventType)}</SelectItem>)}
                    </SelectField>
                    <PhoneFormatSelect value={phoneFormat} onChange={setPhoneFormat} />
                </div>
                <p className="text-xs text-muted-foreground">Replace YOUR_WEBHOOK_SECRET in the curl with the signing secret you set on the subscription. Verify x-webhook-signature as the HMAC-SHA256 of the timestamp, a dot and the raw body.</p>
                <SamplePayload sample={sample} loading={loading} error={error} />
                {/* IN-09: the phone-token help once (it used to repeat on every row). */}
                <PhoneTokenHelp context="webhook" />
            </div>
        </StandardDialog>
    );
}

// The "webhooks" section of Settings › Integrations.
// UI audit 2026-12-16: IN-06 the URL wraps, IN-07 the delete button is labelled, IN-08 an Active/Paused
// badge (not only icon and colour), IN-10 events in words (code as tooltip), IN-12 sentence case; IN-09
// (21 Dec 2026) the phone format sits after the webhook's name and the token help shows once.
// Settings standard (24 Dec 2026): one line per webhook in a plain table; samples open in a window.
export function WebhooksSection({ s }: { s: IntegrationsSettings }) {
    const [savingFormat, setSavingFormat] = useState<string | null>(null);
    const [showSamples, setShowSamples] = useState(false);
    const { setWebhooks, webhooks, loading, setIsAddingWebhook, togglingWebhookId, testingWebhookId, handleDeleteWebhook, handleToggleWebhookActive, handleTestWebhook, openWebhookDeliveries } = s;
    const addButton = (
        <Button size="sm" onClick={() => setIsAddingWebhook(true)}>
            <Plus className="size-4" />
            Add webhook
        </Button>
    );
    return (
        <div className="min-w-0">
            <div className="mb-2 flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
                <p className="min-w-0 flex-1 basis-72 text-sm text-muted-foreground">Webhook subscriptions send lead, case and message events to another system as they happen.</p>
                <div className="flex shrink-0 flex-wrap items-center gap-2">
                    <Button size="sm" variant="outline" onClick={() => setShowSamples(true)}><FileJson className="size-4" />Sample payloads</Button>
                    {addButton}
                </div>
            </div>

            {loading ? (
                <div className="flex justify-center py-5">
                    <Loader2 className="size-6 animate-spin text-primary" />
                </div>
            ) : webhooks.length === 0 ? (
                <div className="rounded-lg border bg-card">
                    <EmptyState variant="inline" title="No webhooks yet" description="Add one to send events to another system." action={<Button size="sm" variant="outline" onClick={() => setIsAddingWebhook(true)}><Plus className="size-4" />Add webhook</Button>} />
                </div>
            ) : (
                <div className="overflow-hidden rounded-lg border bg-card">
                    <Table>
                        <TableHeader>
                            <TableRow>
                                <TableHead>Webhook</TableHead>
                                <TableHead>Events</TableHead>
                                <TableHead>Phone format</TableHead>
                                <TableHead>Status</TableHead>
                                <TableHead className="w-0"><span className="sr-only">Actions</span></TableHead>
                            </TableRow>
                        </TableHeader>
                        <TableBody>
                            {webhooks.map((wh) => (
                                <TableRow key={wh.id}>
                                    <TableCell className="min-w-56 max-w-0 w-1/2 whitespace-normal">
                                        <div className="font-medium wrap-anywhere">{wh.name}</div>
                                        <div className="min-w-0 break-all text-xs text-muted-foreground">{wh.url}</div>
                                    </TableCell>
                                    <TableCell className="whitespace-normal">
                                        <div className="flex min-w-40 flex-wrap gap-1">
                                            {wh.events.map((ev) => (
                                                <Badge key={ev} variant="outline" title={ev}>{webhookEventLabel(ev)}</Badge>
                                            ))}
                                            <Badge variant="outline" title="Most deliveries a minute">{wh.rateLimitPerMinute ?? 60}/min</Badge>
                                        </div>
                                    </TableCell>
                                    {/* IN-09 (21 Dec 2026): the phone format is one of the row's settings, after its name.
                                        The shared pick list brings a label and an example line; in a table cell only the list shows. */}
                                    <TableCell>
                                        <div className="w-56 [&_label]:sr-only [&_p]:hidden" aria-busy={savingFormat === wh.id}>
                                            <PhoneFormatSelect value={wh.phoneFormat ?? "E164"} label={`Phone format of ${wh.name}`} onChange={async phoneFormat => {
                                                if (savingFormat) return;
                                                setSavingFormat(wh.id);
                                                try { const updated = await apiFetch<Webhook>(`/integrations/webhooks/${wh.id}`, { method: "PATCH", body: JSON.stringify({ phoneFormat }) }); setWebhooks(current => current.map(item => item.id === wh.id ? updated : item)); toast.success("Webhook phone format saved"); }
                                                catch (error: any) { toast.error(error.message || "Could not save phone format"); }
                                                finally { setSavingFormat(null); }
                                            }} />
                                        </div>
                                    </TableCell>
                                    <TableCell><StatusBadge tone={wh.isActive ? 'success' : 'neutral'} label={wh.isActive ? 'Active' : 'Paused'} /></TableCell>
                                    <TableCell>
                                        <div className="flex items-center justify-end gap-1">
                                            <Button variant="ghost" size="sm" disabled={togglingWebhookId === wh.id} onClick={() => handleToggleWebhookActive(wh)}>
                                                {wh.isActive ? 'Pause' : 'Resume'}
                                            </Button>
                                            <Button variant="ghost" size="sm" disabled={testingWebhookId === wh.id} onClick={() => handleTestWebhook(wh.id)}>
                                                <Send className="size-4" />
                                                {testingWebhookId === wh.id ? 'Sending…' : 'Test'}
                                            </Button>
                                            <Button variant="ghost" size="sm" onClick={() => openWebhookDeliveries(wh)}>
                                                Deliveries
                                            </Button>
                                            <Button variant="ghost" size="icon" aria-label={`Delete ${wh.name}`} onClick={() => handleDeleteWebhook(wh.id)}>
                                                <Trash2 aria-hidden className="size-4 text-destructive" />
                                            </Button>
                                        </div>
                                    </TableCell>
                                </TableRow>
                            ))}
                        </TableBody>
                    </Table>
                </div>
            )}
            <WebhookSamplesDialog open={showSamples} onClose={() => setShowSamples(false)} />
        </div>
    );
}
