"use client";
import { useState, type ReactNode } from "react";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Switch } from "@/components/ui/switch";
import { apiFetch } from "@/lib/api";
import { TELEPHONY_PROVIDER_KINDS, type TelephonyProviderKind } from "@/lib/telephony-config";
import { cn } from "@/lib/utils";
import { ApiBox, FieldInput, FieldTextarea } from "../integrations-shared";
import { CustomRequestEditor } from "./custom-request-editor";
import type { DraftPatch, TelephonyDraft } from "./telephony-draft";

const PROVIDER_OPTIONS: Record<TelephonyProviderKind, { title: string; body: string }> = {
  plivo: { title: "Plivo", body: "Native connector: calls, recordings and inbound routing handled by the CRM." },
  custom: { title: "Custom (HTTP) connector", body: "Any dialler with an HTTP API: MCube, Exotel, Knowlarity, Ozonetel…" },
};

// The custom connector's request and after-the-call editors are mounted here.
export function CustomRequestSlot({ draft, onChange }: { draft: TelephonyDraft; onChange: DraftPatch }) {
  return <div data-slot="custom-request-slot" className="min-w-0"><CustomRequestEditor draft={draft} onChange={onChange} /></div>;
}

function PlivoFields({ draft, onChange, plivoCallbackUrls, plivoCallbackError, onCopy }: {
  draft: TelephonyDraft;
  onChange: DraftPatch;
  plivoCallbackUrls: { answer: string; hangup: string } | null;
  plivoCallbackError: string | null;
  onCopy: (text: string) => void;
}) {
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<string | null>(null);
  const runTest = async () => {
    setTesting(true);
    setTestResult(null);
    try {
      const result = await apiFetch<{ connected: boolean; accountName: string | null }>("/integrations/telephony/plivo/test", { method: "POST" });
      setTestResult(result.connected ? `Connected${result.accountName ? ` to ${result.accountName}` : ""}` : "Connection failed");
    } catch (error) {
      setTestResult((error as { message?: string })?.message || "Connection failed");
    } finally {
      setTesting(false);
    }
  };
  return (
    <>
      <Section layout="split" title="Plivo account" description="The Auth ID and token from the Plivo console.">
        <div className="grid min-w-0 gap-3 md:grid-cols-2">
          <FieldInput label="Plivo Auth ID" value={draft.plivoAuthId} onChange={(value) => onChange({ plivoAuthId: value.trim() })} />
          <FieldInput label="Plivo Auth Token" type="password" value={draft.plivoAuthToken} onChange={(plivoAuthToken) => onChange({ plivoAuthToken })} hint={draft.hasPlivoAuthToken ? "Token saved. Leave blank to keep it." : "Enter the token from Plivo Console."} />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="button" variant="outline" size="sm" disabled={testing || !draft.hasPlivoAuthToken} onClick={runTest}>{testing ? "Checking…" : "Test Plivo connection"}</Button>
          <p role="status" className="text-sm text-muted-foreground">{testResult ?? "Save credentials first; this check does not place a call."}</p>
        </div>
      </Section>
      <Section layout="split" title="How calls ring" description="Click-to-call rings the agent's phone first, then dials the customer. An incoming call rings the owner of the one lead with that number; unknown callers, or a number shared by several leads, ring the default agent phone. If the owner doesn't answer, the default agent phone rings next; if nobody answers, the caller hears the message and the call goes to the missed-call queue. People outside their working hours or at a limit in Agent capacity are passed over while someone else can answer.">
        <FieldInput className="max-w-xs" label="Ring time before a call counts as unanswered (seconds, 10–120)" type="number" value={draft.plivoRingTimeoutSeconds} onChange={(plivoRingTimeoutSeconds) => onChange({ plivoRingTimeoutSeconds })} />
        <FieldTextarea label="Message for inbound callers when nobody answers (blank uses a standard message)" rows={2} value={draft.plivoUnavailableMessage} onChange={(plivoUnavailableMessage) => onChange({ plivoUnavailableMessage })} />
      </Section>
      <Section layout="split" title="Recording" description="Off means Plivo is not instructed to record new calls. On keeps an MP3 of each finished call in the CRM; only people who can open the record can play or download it. Follow your calling-consent policy.">
        <div className="flex items-center gap-3">
          <Switch id="plivo-recording-toggle" checked={draft.plivoRecordingEnabled} onCheckedChange={(plivoRecordingEnabled) => onChange({ plivoRecordingEnabled })} />
          <Label htmlFor="plivo-recording-toggle">Record calls and keep the recordings in the CRM</Label>
        </div>
      </Section>
      <Section layout="split" title="Plivo application URLs" description="Create a Plivo Application with these URLs and assign it to your inbound number. Click-to-call sends its own URLs with each call, so outbound calls work without the Application. If your CRM's web address changes, copy the new URLs here into the Application.">
        {plivoCallbackUrls ? (
          <>
            <div><p className="text-xs text-muted-foreground">Answer URL (POST)</p><ApiBox value={plivoCallbackUrls.answer} onCopy={onCopy} /></div>
            <div><p className="text-xs text-muted-foreground">Hangup URL (POST)</p><ApiBox value={plivoCallbackUrls.hangup} onCopy={onCopy} /></div>
          </>
        ) : (
          <p role="alert" className="text-xs text-destructive">{plivoCallbackError ?? "The URLs aren't available right now. Reload the page; if it stays like this, ask the people who run your CRM."}</p>
        )}
      </Section>
    </>
  );
}

export function ProviderCard({ draft, onChange, plivoCallbackUrls, plivoCallbackError, onCopy, customSlot }: {
  draft: TelephonyDraft;
  onChange: DraftPatch;
  plivoCallbackUrls: { answer: string; hangup: string } | null;
  plivoCallbackError: string | null;
  onCopy: (text: string) => void;
  customSlot?: ReactNode;
}) {
  return (
    <div className="min-w-0">
      <Section layout="split" title="Provider" description="Choose how calls are placed. Only that provider's settings are shown.">
        <RadioGroup aria-label="Phone provider" className="grid gap-3 md:grid-cols-2" value={draft.providerKind ?? ""} onValueChange={(value) => onChange({ providerKind: value as TelephonyProviderKind })}>
          {TELEPHONY_PROVIDER_KINDS.map((kind) => (
            <Label key={kind} htmlFor={`phone-provider-${kind}`} className={cn("flex min-w-0 cursor-pointer items-start gap-3 rounded-lg border bg-card p-3 font-normal has-[[data-state=checked]]:border-primary has-[[data-state=checked]]:bg-primary/5")}>
              <RadioGroupItem id={`phone-provider-${kind}`} value={kind} className="mt-0.5" />
              <span className="min-w-0 space-y-0.5">
                <span className="block text-sm font-medium">{PROVIDER_OPTIONS[kind].title}</span>
                <span className="block text-xs text-muted-foreground">{PROVIDER_OPTIONS[kind].body}</span>
              </span>
            </Label>
          ))}
        </RadioGroup>
        <div className="flex items-center gap-2">
          <Switch id="phone-system-enabled" checked={draft.isActive} disabled={!draft.providerKind} onCheckedChange={(isActive) => onChange({ isActive })} />
          <Label htmlFor="phone-system-enabled">Enabled</Label>
          {!draft.providerKind ? <span className="text-sm text-muted-foreground">Choose a provider to set up calling.</span> : null}
        </div>
      </Section>
      {draft.providerKind === "plivo" ? <PlivoFields draft={draft} onChange={onChange} plivoCallbackUrls={plivoCallbackUrls} plivoCallbackError={plivoCallbackError} onCopy={onCopy} /> : null}
      {draft.providerKind === "custom" ? (
        <>
          <Section layout="split" title="Connector" description="A name for your dialler, shown on its calls.">
            <FieldInput className="max-w-xs" label="Name" value={draft.customProviderName} onChange={(customProviderName) => onChange({ customProviderName })} />
          </Section>
          {customSlot ?? <CustomRequestSlot draft={draft} onChange={onChange} />}
        </>
      ) : null}
    </div>
  );
}
