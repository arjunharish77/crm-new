"use client";
import { useEffect, useId, useState } from "react";
import { CheckCircle2, Copy, Info, Phone, TriangleAlert } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { useConfirmDialog } from "@/components/common/confirm-dialog";
import { apiFetch } from "@/lib/api";
import { CRM_CALL_STATUS_LABELS, CRM_CALL_STATUSES, type CrmCallStatus } from "@/lib/telephony-config";
import { FieldInput } from "../integrations-shared";
import type { PhoneSystemTabProps } from "./tab-props";
import {
  addStatusMapping, canPreview, confirmCallRequest, describeMatch, describeRouteError, describeStatus, describeTestCall, describeUnmapped,
  formatProviderResponse, formatRequestText, normalizedRows, previewHasContent, previewRequestBody, sampleToSimulatorInput, simulateRequestBody,
  testCallBody, testCallDisabledReason,
  type BuiltRequest, type CallUpdateSample, type PreviewResponse, type SimulationResponse, type SimulatorContentType, type TestCallResponse,
} from "./test-tab-helpers";

const CONTENT_TYPES: Array<{ value: SimulatorContentType; label: string }> = [
  { value: "json", label: "JSON" }, { value: "form", label: "Form (key=value)" }, { value: "query", label: "Query string" },
];

function CodeBlock({ label, text, onCopy }: { label: string; text: string; onCopy?: () => void }) {
  return (
    <div className="min-w-0 space-y-1">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm font-medium">{label}</p>
        {onCopy ? <Button type="button" variant="ghost" size="sm" onClick={onCopy}><Copy className="size-4" aria-hidden />Copy<span className="sr-only"> {label}</span></Button> : null}
      </div>
      <pre tabIndex={0} aria-label={label} className="max-h-72 overflow-auto whitespace-pre-wrap break-all rounded-md border bg-muted/40 p-3 font-mono text-xs">{text}</pre>
    </div>
  );
}

function copyText(text: string) {
  navigator.clipboard?.writeText(text).then(() => toast.success("Copied"), () => toast.error("Could not copy"));
}

function RequestBlock({ title, request }: { title: string; request: BuiltRequest }) {
  const text = formatRequestText(request);
  return (
    <div className="min-w-0 space-y-2">
      <CodeBlock label={title} text={text} onCopy={() => copyText(text)} />
      {request.unresolved?.length ? <p className="text-xs text-muted-foreground">Not filled in: {request.unresolved.join(", ")}</p> : null}
    </div>
  );
}

function Section({ id, title, intro, children }: { id: string; title: string; intro: string; children: React.ReactNode }) {
  return (
    <section aria-labelledby={id} className="min-w-0 space-y-3 rounded-lg border bg-card p-4">
      <div>
        <h3 id={id} className="text-base font-semibold">{title}</h3>
        <p className="text-sm text-muted-foreground">{intro}</p>
      </div>
      {children}
    </section>
  );
}

function PreviewCard({ draft, providerKind }: Pick<PhoneSystemTabProps, "draft" | "providerKind">) {
  const [phone, setPhone] = useState("");
  const [leadId, setLeadId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<PreviewResponse | null>(null);
  const run = async () => {
    setBusy(true); setError(null);
    try {
      setPreview(await apiFetch<PreviewResponse>("/integrations/telephony/test/preview", { method: "POST", body: JSON.stringify(previewRequestBody(draft, phone, leadId)) }));
    } catch (err) { setPreview(null); setError(describeRouteError(err, "preview")); } finally { setBusy(false); }
  };
  return (
    <Section id="test-preview-heading" title="Preview the request" intro="Shows exactly what the provider would be sent with your current edits, saved or not. Nothing is sent and no call is logged. Secrets are hidden.">
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <FieldInput className="min-w-0 flex-1 basis-48" label="Phone number to preview" type="tel" value={phone} onChange={setPhone} />
        <FieldInput className="min-w-0 flex-1 basis-48" label="Lead ID (optional)" value={leadId} onChange={setLeadId} />
        <Button type="button" variant="outline" onClick={run} disabled={busy || !canPreview(phone)} aria-busy={busy}>{busy ? "Building…" : "Preview"}</Button>
      </div>
      <div aria-live="polite" className="min-w-0 space-y-3">
        {error ? <Alert variant="destructive"><TriangleAlert /><AlertDescription>{error}</AlertDescription></Alert> : null}
        {preview?.warnings.length ? (
          <Alert variant="default"><TriangleAlert /><AlertTitle>Check before saving</AlertTitle><AlertDescription><ul className="list-disc pl-4">{preview.warnings.map((w) => <li key={w}>{w}</li>)}</ul></AlertDescription></Alert>
        ) : null}
        {preview?.request ? <RequestBlock title="Call request" request={preview.request} /> : null}
        {preview?.plivo ? (
          <dl className="grid gap-2 rounded-md border p-3 text-sm sm:grid-cols-3">
            <div><dt className="text-muted-foreground">Calls from</dt><dd className="break-all font-medium">{preview.plivo.from || "-"}</dd></div>
            <div><dt className="text-muted-foreground">Rings the agent at</dt><dd className="break-all font-medium">{preview.plivo.agent || "-"}</dd></div>
            <div><dt className="text-muted-foreground">Then connects</dt><dd className="break-all font-medium">{preview.plivo.customer || "-"}</dd></div>
          </dl>
        ) : null}
        {preview?.outcomePush ? <RequestBlock title="Outcome push (sent after a call is logged, sample outcome)" request={preview.outcomePush} /> : null}
        {preview && !previewHasContent(preview) && !preview.warnings.length ? <p className="text-sm text-muted-foreground">Nothing to show yet. Choose a provider and fill in its settings.</p> : null}
        {providerKind === "custom" && !preview && !error ? <p className="text-xs text-muted-foreground">The outcome push block appears when it is turned on in the provider settings.</p> : null}
      </div>
    </Section>
  );
}

function TestCallCard({ hasUnsavedChanges }: Pick<PhoneSystemTabProps, "hasUnsavedChanges">) {
  const [phone, setPhone] = useState("");
  const [leadId, setLeadId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TestCallResponse | null>(null);
  const [confirmDialog, askConfirm] = useConfirmDialog();
  const disabledReason = testCallDisabledReason(hasUnsavedChanges, phone);
  const reasonId = useId();
  const place = async () => {
    if (!(await askConfirm(confirmCallRequest(phone)))) return;
    setBusy(true); setError(null); setResult(null);
    try {
      setResult(await apiFetch<TestCallResponse>("/integrations/telephony/test/call", { method: "POST", body: JSON.stringify(testCallBody(phone, leadId)) }));
    } catch (err) { setError(describeRouteError(err, "test call")); } finally { setBusy(false); }
  };
  const outcome = result ? describeTestCall(result) : null;
  const answer = result ? formatProviderResponse(result.providerResponse) : "";
  return (
    <Section id="test-call-heading" title="Place a test call" intro="Really dials the number below using your saved settings. The usual checks apply (do-not-call, opt-out, quiet hours). Limit: 5 test calls a minute.">
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <FieldInput className="min-w-0 flex-1 basis-48" label="Phone number to call" type="tel" value={phone} onChange={setPhone} />
        <FieldInput className="min-w-0 flex-1 basis-48" label="Lead ID (optional)" value={leadId} onChange={setLeadId} />
        <Button type="button" onClick={place} disabled={busy || !!disabledReason} aria-busy={busy} aria-describedby={disabledReason ? reasonId : undefined}><Phone className="size-4" aria-hidden />{busy ? "Calling…" : "Place test call"}</Button>
      </div>
      {disabledReason ? <p id={reasonId} className="text-xs text-muted-foreground">{disabledReason}</p> : null}
      <div aria-live="polite" className="min-w-0 space-y-3">
        {error ? <Alert variant="destructive"><TriangleAlert /><AlertDescription>{error}</AlertDescription></Alert> : null}
        {outcome ? (
          <Alert variant={outcome.tone === "error" ? "destructive" : "default"}>
            {outcome.tone === "success" ? <CheckCircle2 /> : <TriangleAlert />}
            <AlertTitle>{outcome.title}</AlertTitle>
            <AlertDescription>{outcome.detail}{result?.callLogId ? <> Call log id: <span className="break-all font-mono">{result.callLogId}</span> (see Recent call logs below).</> : null}</AlertDescription>
          </Alert>
        ) : null}
        {answer ? <CodeBlock label="Provider answer" text={answer} onCopy={() => copyText(answer)} /> : null}
        {result?.request?.url ? <CodeBlock label="Request that was sent" text={formatRequestText({ url: result.request.url, method: result.request.method ?? "POST", headers: result.request.headers ?? {}, body: result.request.body ?? null })} /> : null}
      </div>
      {confirmDialog}
    </Section>
  );
}

function SimulatorCard({ draft, onChange }: Pick<PhoneSystemTabProps, "draft" | "onChange">) {
  const [samples, setSamples] = useState<CallUpdateSample[]>([]);
  const [sampleId, setSampleId] = useState("");
  const [contentType, setContentType] = useState<SimulatorContentType>("json");
  const [payload, setPayload] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SimulationResponse | null>(null);
  const [mapTo, setMapTo] = useState<CrmCallStatus>("completed");
  const payloadId = useId();

  const choose = (sample: CallUpdateSample) => {
    const input = sampleToSimulatorInput(sample);
    setSampleId(sample.id); setContentType(input.contentType); setPayload(input.payload); setResult(null); setError(null);
  };
  useEffect(() => {
    let cancelled = false;
    apiFetch<{ samples: CallUpdateSample[] }>("/integrations/telephony/samples").then((data) => {
      if (cancelled || !Array.isArray(data?.samples)) return;
      setSamples(data.samples);
      if (data.samples[0]) {
        const input = sampleToSimulatorInput(data.samples[0]);
        setSampleId(data.samples[0].id); setContentType(input.contentType); setPayload((current) => current || input.payload);
      }
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, []);

  const run = async () => {
    setBusy(true); setError(null);
    try {
      setResult(await apiFetch<SimulationResponse>("/integrations/telephony/test/simulate-update", { method: "POST", body: JSON.stringify(simulateRequestBody(draft, payload, contentType)) }));
    } catch (err) { setResult(null); setError(describeRouteError(err, "simulation")); } finally { setBusy(false); }
  };
  const unmapped = describeUnmapped(result?.unmappedStatus ?? null);
  const rows = result ? normalizedRows(result.normalized) : [];
  return (
    <Section id="test-simulator-heading" title="Try a call update" intro="Paste or pick a payload your provider would send and see how it would be read. This is read-only: nothing is recorded, no call is created or changed. It uses your unsaved field map and status table.">
      <div className="grid min-w-0 gap-3 sm:grid-cols-2">
        {samples.length ? (
          <SelectField id="simulator-sample" label="Sample payload" value={sampleId} onValueChange={(id) => { const s = samples.find((x) => x.id === id); if (s) choose(s); }}>
            {samples.map((s) => <SelectItem key={s.id} value={s.id}>{s.title}</SelectItem>)}
          </SelectField>
        ) : null}
        <SelectField id="simulator-content-type" label="Payload format" value={contentType} onValueChange={(v) => setContentType(v as SimulatorContentType)}>
          {CONTENT_TYPES.map((t) => <SelectItem key={t.value} value={t.value}>{t.label}</SelectItem>)}
        </SelectField>
      </div>
      <div className="space-y-1.5">
        <Label htmlFor={payloadId}>Payload</Label>
        <Textarea id={payloadId} className="min-h-40 font-mono text-xs" spellCheck={false} value={payload} onChange={(e) => setPayload(e.target.value)} />
      </div>
      <Button type="button" variant="outline" onClick={run} disabled={busy || !payload.trim()} aria-busy={busy}>{busy ? "Checking…" : "Check this payload"}</Button>
      <div aria-live="polite" className="min-w-0 space-y-3">
        {error ? <Alert variant="destructive"><TriangleAlert /><AlertDescription>{error}</AlertDescription></Alert> : null}
        {result ? (
          <div className="min-w-0 space-y-3">
            <dl className="grid gap-3 rounded-md border p-3 text-sm sm:grid-cols-2">
              <div><dt className="text-muted-foreground">Would match an existing call</dt><dd className="font-medium">{result.wouldMatch.matchedBy === "new" ? "No" : "Yes"}</dd><dd className="text-xs text-muted-foreground">{describeMatch(result.wouldMatch)}</dd></div>
              <div><dt className="text-muted-foreground">Resulting CRM status</dt><dd className="font-medium">{describeStatus(result.resultingStatus)}</dd></div>
            </dl>
            {unmapped ? (
              <Alert variant="default">
                <TriangleAlert /><AlertTitle>Unmapped status</AlertTitle>
                <AlertDescription>
                  <p>{unmapped}</p>
                  <div className="mt-2 flex min-w-0 flex-wrap items-end gap-2">
                    <SelectField id="simulator-map-to" label="Treat it as" className="w-44" value={mapTo} onValueChange={(v) => setMapTo(v as CrmCallStatus)}>
                      {CRM_CALL_STATUSES.map((s) => <SelectItem key={s} value={s}>{CRM_CALL_STATUS_LABELS[s]}</SelectItem>)}
                    </SelectField>
                    <Button type="button" size="sm" onClick={() => { onChange({ callStatusMappings: addStatusMapping(draft.callStatusMappings, result.unmappedStatus ?? "", mapTo) }); toast.success("Row added to the status table. Save to keep it."); }}>Add a mapping for {result.unmappedStatus}</Button>
                  </div>
                </AlertDescription>
              </Alert>
            ) : null}
            {rows.length ? (
              <dl className="grid min-w-0 gap-x-4 gap-y-2 rounded-md border p-3 text-sm sm:grid-cols-2">
                {rows.map((row) => <div key={row.label} className="min-w-0"><dt className="text-xs text-muted-foreground">{row.label}</dt><dd className="break-words">{row.value}</dd></div>)}
              </dl>
            ) : null}
            <p className="flex items-center gap-1.5 text-xs text-muted-foreground"><Info className="size-3.5" aria-hidden />Read-only check. Nothing was recorded.</p>
          </div>
        ) : null}
      </div>
    </Section>
  );
}

export function TestTab({ draft, onChange, providerKind, hasUnsavedChanges }: PhoneSystemTabProps) {
  return (
    <div data-slot="phone-tab-test" className="min-w-0 space-y-6">
      {hasUnsavedChanges ? <Alert variant="info"><Info /><AlertDescription>You have unsaved changes. Preview and the call update check use them; Place a test call uses what is saved.</AlertDescription></Alert> : null}
      <PreviewCard draft={draft} providerKind={providerKind} />
      <TestCallCard hasUnsavedChanges={hasUnsavedChanges} />
      {providerKind === "custom" ? <SimulatorCard draft={draft} onChange={onChange} /> : null}
    </div>
  );
}
