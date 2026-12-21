"use client";

import { useEffect, useState } from "react";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { PhoneFormatSelect } from "@/components/common/phone-format-select";
import { SamplePayload, type SamplePayloadData } from "@/components/common/sample-payload";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { SelectItem } from "@/components/ui/select";
import type { PhoneFormat } from "@/lib/phone-formats";
import { Plus, Trash2, CheckCircle2, Ban, Info, Loader2, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { StatusBadge } from "@/components/common/status-badge";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card } from "@/components/ui/card";
import { Webhook, webhookEventLabel } from "./integrations-shared";
import type { IntegrationsSettings } from "./use-integrations-settings";

type EventSample = SamplePayloadData & { eventType: string };

// "What each event sends": the server builds these with the code that builds real deliveries.
function WebhookSamples() {
    const [open, setOpen] = useState(false);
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
        <details className="rounded-lg border bg-card" onToggle={(event) => setOpen(event.currentTarget.open)}>
            <summary className="flex min-h-11 cursor-pointer items-center px-4 text-sm font-medium">Sample payloads — what each event sends</summary>
            <div className="min-w-0 space-y-4 border-t p-4">
                <div className="grid gap-4 sm:grid-cols-2">
                    <SelectField id="webhook-sample-event" label="Event" value={eventType} onValueChange={setEventType}>
                        {(samples ?? [{ eventType }]).map((item) => <SelectItem key={item.eventType} value={item.eventType}>{webhookEventLabel(item.eventType)}</SelectItem>)}
                    </SelectField>
                    <PhoneFormatSelect value={phoneFormat} onChange={setPhoneFormat} />
                </div>
                <p className="text-xs text-muted-foreground">Replace YOUR_WEBHOOK_SECRET in the curl with the signing secret you set on the subscription. Verify x-webhook-signature as the HMAC-SHA256 of the timestamp, a dot and the raw body.</p>
                <SamplePayload sample={sample} loading={loading} error={error} />
            </div>
        </details>
    );
}

// The "webhooks" section of Settings › Integrations, moved here from page.tsx.
// UI audit 2026-12-16: IN-06 the URL wraps, IN-07 the delete button is labelled, IN-08 an Active/Paused
// badge (not only icon and colour), IN-10 events in words (code as tooltip), IN-12 sentence case; IN-09
// (21 Dec 2026) the phone format sits after the webhook's name and the token help shows once.
export function WebhooksSection({ s }: { s: IntegrationsSettings }) {
    const [savingFormat, setSavingFormat] = useState<string | null>(null);
    const { setWebhooks, webhooks, loading, setIsAddingWebhook, togglingWebhookId, testingWebhookId, handleDeleteWebhook, handleToggleWebhookActive, handleTestWebhook, openWebhookDeliveries } = s;
    return (
        <div className="min-w-0 space-y-4">
                    <div className="flex min-w-0 flex-wrap items-center justify-between">
                        <h2 className="text-lg font-semibold">Webhook subscriptions</h2>
                        <Button onClick={() => setIsAddingWebhook(true)}>
                            <Plus className="size-4" />
                            Add webhook
                        </Button>
                    </div>

                    <WebhookSamples />
                    {/* IN-09: the phone-token help once, above the list (it used to repeat on every row). */}
                    {webhooks.length ? <PhoneTokenHelp context="webhook" /> : null}

                    {loading ? (
                        <div className="flex justify-center py-8">
                            <Loader2 className="size-6 animate-spin text-primary" />
                        </div>
                    ) : webhooks.length === 0 ? (
                        <Alert variant="info">
                            <Info />
                            <AlertDescription>No webhooks configured. Start by adding one to send events to external systems.</AlertDescription>
                        </Alert>
                    ) : (
                        <Card className="overflow-hidden py-0">
                            <div className="divide-y">
                                {webhooks.map((wh) => (
                                    <div key={wh.id} className="min-w-0 space-y-3 p-4">
                                        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
                                            <div className="flex min-w-0 flex-wrap items-start gap-3">
                                                {wh.isActive ? (
                                                    <CheckCircle2 aria-hidden className="mt-0.5 size-5 shrink-0 text-status-success-foreground" />
                                                ) : (
                                                    <Ban aria-hidden className="mt-0.5 size-5 shrink-0 text-muted-foreground" />
                                                )}
                                                <div className="min-w-0">
                                                    <div className="flex min-w-0 flex-wrap items-center gap-2">
                                                        <span className="font-medium">{wh.name}</span>
                                                        <StatusBadge tone={wh.isActive ? 'success' : 'neutral'} label={wh.isActive ? 'Active' : 'Paused'} />
                                                    </div>
                                                    <div className="min-w-0 break-all text-xs text-muted-foreground">{wh.url}</div>
                                                    <div className="mt-1 flex flex-wrap gap-1">
                                                        {wh.events.map((ev) => (
                                                            <Badge key={ev} variant="outline" title={ev}>{webhookEventLabel(ev)}</Badge>
                                                        ))}
                                                        <Badge variant="outline">{wh.rateLimitPerMinute ?? 60}/min</Badge>
                                                    </div>
                                                    {/* IN-09 (21 Dec 2026): the phone format is one of the row's settings, after its name. */}
                                                    <div className="mt-3 w-full sm:max-w-xs" aria-busy={savingFormat === wh.id}>
                                                        <PhoneFormatSelect value={wh.phoneFormat ?? "E164"} onChange={async phoneFormat => {
                                                            if (savingFormat) return;
                                                            setSavingFormat(wh.id);
                                                            try { const updated = await apiFetch<Webhook>(`/integrations/webhooks/${wh.id}`, { method: "PATCH", body: JSON.stringify({ phoneFormat }) }); setWebhooks(current => current.map(item => item.id === wh.id ? updated : item)); toast.success("Webhook phone format saved"); }
                                                            catch (error: any) { toast.error(error.message || "Could not save phone format"); }
                                                            finally { setSavingFormat(null); }
                                                        }} />
                                                    </div>
                                                </div>
                                            </div>
                                            <div className="flex min-w-0 flex-wrap items-center gap-1">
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
                                        </div>
                                    </div>
                                ))}
                            </div>
                        </Card>
                    )}
                </div>
    );
}
