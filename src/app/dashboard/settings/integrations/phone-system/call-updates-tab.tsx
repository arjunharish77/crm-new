"use client";
import { useEffect, useState } from "react";
import { Copy, Eye, EyeOff, RefreshCw } from "lucide-react";
import { SamplePayload } from "@/components/common/sample-payload";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ApiBox } from "../integrations-shared";
import { FieldMappingEditor, StatusMappingEditor } from "./call-update-mapping-editors";
import { samplePayloadData, type SampleFromRoute } from "./custom-connector-helpers";
import type { PhoneSystemTabProps } from "./tab-props";

function Block({ title, help, children }: { title: string; help?: string; children: React.ReactNode }) {
  return (
    <section aria-label={title} className="min-w-0 space-y-3 rounded-lg border p-4">
      <div>
        <h4 className="text-base font-semibold">{title}</h4>
        {help ? <p className="text-sm text-muted-foreground">{help}</p> : null}
      </div>
      {children}
    </section>
  );
}

// Call updates (custom connector): the secret URL the dialler posts to, how its field names and
// status words map to the CRM, copyable samples, and the signed JSON endpoint.
export function CallUpdatesTab({ draft, onChange, hasUnsavedChanges, settings }: PhoneSystemTabProps) {
  const { copyToClipboard, handleRotateCallUpdateUrl, handleRotateTelephonySecret, rotatingTelephonySecret, showTelephonySecret, setShowTelephonySecret } = settings;
  const [rotating, setRotating] = useState(false);
  const [samples, setSamples] = useState<SampleFromRoute[] | null>(null);
  const [samplesError, setSamplesError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setSamples(null);
    setSamplesError(null);
    apiFetch<{ samples: SampleFromRoute[] }>("/integrations/telephony/samples")
      .then((result) => { if (!cancelled) setSamples(result.samples); })
      .catch((error: { message?: string }) => { if (!cancelled) setSamplesError(error?.message || "Samples could not be loaded."); });
    return () => { cancelled = true; };
  }, [draft.callUpdateUrl, draft.webhookSecret]);

  const rotate = async () => {
    setRotating(true);
    try { await handleRotateCallUpdateUrl(); } finally { setRotating(false); }
  };
  const secretSamples = (samples ?? []).filter((sample) => sample.id !== "signed-json");
  const signed = (samples ?? []).find((sample) => sample.id === "signed-json");

  return (
    <div data-slot="phone-tab-call-updates" className="min-w-0 space-y-5">
      <Block title="Call-update URL" help="Give this address to your dialler as its call-status (webhook) URL. It accepts JSON, form fields or a GET query.">
        {draft.callUpdateUrl ? (
          <>
            <ApiBox value={draft.callUpdateUrl} onCopy={copyToClipboard} />
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" variant="outline" className="min-h-11 sm:min-h-9" disabled={rotating} aria-busy={rotating || undefined} onClick={rotate}>
                <RefreshCw className={rotating ? "size-4 animate-spin" : "size-4"} aria-hidden />Get a new URL
              </Button>
              <p className="text-xs text-muted-foreground">Anyone with this address can post call updates for your workspace, so keep it private. A new URL stops the old one at once.</p>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Save the phone system once and your private call-update URL appears here.</p>
        )}
      </Block>

      <Block title="Inbound routing lookup URL" help="Your dialler can call this when a call lands on your number, passing the caller's number as caller. If the caller is a lead, it answers with that lead's owner and their phone; otherwise it answers found: false and the dialler routes the call as usual.">
        {draft.routingLookupUrl ? (
          <>
            <ApiBox value={draft.routingLookupUrl} onCopy={copyToClipboard} />
            <p className="text-xs text-muted-foreground">Example: add ?caller=9876543210 to the address. Add &amp;format=text for a reply that is only the owner&apos;s 10-digit number. It uses the same private token as the call-update URL, so Get a new URL changes both.</p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Save the phone system once and your private routing lookup URL appears here.</p>
        )}
      </Block>

      <Block title="Field names" help="Tell the CRM what your dialler calls each field. Use a dotted name such as data.call_id for a value inside JSON.">
        <FieldMappingEditor map={draft.callUpdateFieldMap} onChange={(callUpdateFieldMap) => onChange({ callUpdateFieldMap })} />
      </Block>

      <Block title="Status words" help="Turn your dialler's status words into CRM call statuses.">
        <StatusMappingEditor rows={draft.callStatusMappings} onChange={(callStatusMappings) => onChange({ callStatusMappings })} />
      </Block>

      <Block title="Samples" help="Copy a sample or its curl command to test the URL from a terminal. Samples use the field names that are saved.">
        {hasUnsavedChanges ? <p role="status" className="text-xs text-muted-foreground">Save your changes to see samples with the new field names.</p> : null}
        {samplesError ? <p role="alert" className="text-sm text-destructive">{samplesError}</p> : null}
        {!samplesError && samples === null ? <SamplePayload sample={null} loading /> : null}
        {samples && secretSamples.length === 0 ? <p className="text-sm text-muted-foreground">Samples for the call-update URL appear once the phone system is saved with the custom connector.</p> : null}
        <div className="space-y-6">
          {secretSamples.map((sample) => (
            <div key={sample.id} className="min-w-0 space-y-2">
              <h5 className="text-sm font-semibold">{sample.title}</h5>
              <SamplePayload sample={samplePayloadData(sample)} />
            </div>
          ))}
        </div>
      </Block>

      <details className="min-w-0 rounded-lg border p-4 [&_summary]:min-h-11">
        <summary className="flex cursor-pointer items-center text-base font-semibold">Signed JSON endpoint (advanced)</summary>
        <div className="mt-3 min-w-0 space-y-4">
          <p className="text-sm text-muted-foreground">For a server that can sign its requests with X-Webhook-Timestamp and X-Webhook-Signature (hex HMAC-SHA256 of timestamp.rawBody) using the secret below. Plivo callbacks use Plivo&apos;s own signature instead.</p>
          <div className="space-y-1.5">
            <label htmlFor="phone-webhook-signing-secret" className="text-sm font-medium">Webhook signing secret</label>
            {draft.webhookSecret ? (
              <>
                <div className="flex min-w-0 items-center gap-2">
                  <Input id="phone-webhook-signing-secret" readOnly type={showTelephonySecret ? "text" : "password"} value={draft.webhookSecret} className="font-mono text-xs" />
                  <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-9" aria-label={showTelephonySecret ? "Hide signing secret" : "Show signing secret"} aria-pressed={showTelephonySecret} onClick={() => setShowTelephonySecret(!showTelephonySecret)}>
                    {showTelephonySecret ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
                  </Button>
                  <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-9" aria-label="Copy signing secret" onClick={() => copyToClipboard(draft.webhookSecret)}><Copy className="size-4" aria-hidden /></Button>
                </div>
                {draft.previousWebhookSecret ? <p className="text-xs text-muted-foreground">Previous secret still valid until {draft.previousWebhookSecretExpiresAt ? formatWorkspaceDateTime(draft.previousWebhookSecretExpiresAt) : "—"}.</p> : null}
              </>
            ) : (
              <p id="phone-webhook-signing-secret" className="text-xs text-muted-foreground">No secret generated yet. Rotate to create one.</p>
            )}
            <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={rotatingTelephonySecret} aria-busy={rotatingTelephonySecret || undefined} onClick={handleRotateTelephonySecret}>
              <RefreshCw className={rotatingTelephonySecret ? "size-4 animate-spin" : "size-4"} aria-hidden />Rotate secret
            </Button>
            <p className="text-xs text-muted-foreground">The old secret keeps working for 24 hours after a rotation. Save the phone system once before the first rotation.</p>
          </div>
          {signed ? <div className="space-y-2"><h5 className="text-sm font-semibold">{signed.title}</h5><SamplePayload sample={samplePayloadData(signed)} /></div> : null}
        </div>
      </details>
    </div>
  );
}
