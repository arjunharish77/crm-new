"use client";
import { useEffect, useRef, useState } from "react";
import { Copy, Eye, EyeOff, RefreshCw, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { SamplePayload } from "@/components/common/sample-payload";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SelectItem } from "@/components/ui/select";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { apiFetch } from "@/lib/api";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ApiBox } from "../integrations-shared";
import { FieldMappingEditor, StatusMappingEditor } from "./call-update-mapping-editors";
import { HEADER_MASK, samplePayloadData, type SampleFromRoute } from "./custom-connector-helpers";
import type { PhoneSystemTabProps } from "./tab-props";

// One topic of the tab: its name and help on the left, the controls on the right, no box.
function Block({ title, help, children }: { title: string; help?: string; children: React.ReactNode }) {
  return <Section layout="split" title={title} description={help}>{children}</Section>;
}

// Call updates (custom connector): the secret URL the dialler posts to, how its field names and
// status words map to the CRM, copyable samples, and the signed JSON endpoint.
export function CallUpdatesTab({ draft, onChange, hasUnsavedChanges, settings }: PhoneSystemTabProps) {
  const [samples, setSamples] = useState<SampleFromRoute[] | null>(null);
  const [samplesError, setSamplesError] = useState<string | null>(null);
  const [sampleId, setSampleId] = useState("");

  useEffect(() => {
    let cancelled = false;
    setSamples(null);
    setSamplesError(null);
    apiFetch<{ samples: SampleFromRoute[] }>("/integrations/telephony/samples")
      .then((result) => { if (!cancelled) setSamples(result.samples); })
      .catch((error: { message?: string }) => { if (!cancelled) setSamplesError(error?.message || "Samples could not be loaded."); });
    return () => { cancelled = true; };
  }, [draft.callUpdateUrl]);

  const secretSamples = (samples ?? []).filter((sample) => sample.id !== "signed-json");
  const signed = (samples ?? []).find((sample) => sample.id === "signed-json");
  const shownSample = secretSamples.find((sample) => sample.id === sampleId) ?? secretSamples[0] ?? null;

  return (
    <div data-slot="phone-tab-call-updates" className="min-w-0">
      <PrivateUrls draft={draft} settings={settings} />

      <Block title="Field names" help="Tell the CRM what your dialler calls each field. Use a dotted name such as data.call_id for a value inside JSON.">
        <FieldMappingEditor map={draft.callUpdateFieldMap} onChange={(callUpdateFieldMap) => onChange({ callUpdateFieldMap })} />
      </Block>

      <Block title="Status words" help="Turn your dialler's status words into CRM call statuses.">
        <StatusMappingEditor rows={draft.callStatusMappings} onChange={(callStatusMappings) => onChange({ callStatusMappings })} />
      </Block>

      <Block title="Samples" help="Copy a sample or its curl command to test the URL from a terminal. Samples use the field names that are saved. They show YOUR_TOKEN in place of your private token: Reveal the call-update URL above and put its last part there.">
        {hasUnsavedChanges ? <p role="status" className="text-xs text-muted-foreground">Save your changes to see samples with the new field names.</p> : null}
        {samplesError ? <p role="alert" className="text-sm text-destructive">{samplesError}</p> : null}
        {!samplesError && samples === null ? <SamplePayload sample={null} loading /> : null}
        {samples && secretSamples.length === 0 ? <p className="text-sm text-muted-foreground">Samples for the call-update URL appear once the phone system is saved with the custom connector.</p> : null}
        {/* One sample at a time, chosen from a list: three in a row made the tab very long. */}
        {shownSample ? (
          <div className="min-w-0 space-y-3">
            {secretSamples.length > 1 ? (
              <SelectField id="call-update-sample" label="Sample" className="w-72 max-w-full" value={shownSample.id} onValueChange={setSampleId}>
                {secretSamples.map((sample) => <SelectItem key={sample.id} value={sample.id}>{sample.title}</SelectItem>)}
              </SelectField>
            ) : <h5 className="text-sm font-semibold">{shownSample.title}</h5>}
            <SamplePayload sample={samplePayloadData(shownSample)} />
          </div>
        ) : null}
      </Block>

      {/* Was a block that opened in place at the end of the tab; now a topic like the others. */}
      <Block title="Signed JSON endpoint (advanced)" help="For a server that can sign its requests with X-Webhook-Timestamp and X-Webhook-Signature (hex HMAC-SHA256 of timestamp.rawBody) using this secret. Plivo callbacks use Plivo's own signature instead.">
        <SigningSecret draft={draft} settings={settings} open />
        {signed ? <div className="space-y-2"><h5 className="text-sm font-semibold">{signed.title}</h5><p className="text-xs text-muted-foreground">The sample reads the secret from $WEBHOOK_SECRET, so it never contains the secret itself.</p><SamplePayload sample={samplePayloadData(signed)} /></div> : null}
      </Block>
    </div>
  );
}

type ShownSecret = { value: string; once: boolean };

// The webhook signing secret (G5 Q4). The page data never holds it: after Create/Rotate it is shown
// once with a copy button, and otherwise only after Reveal (asks first, audited by the server).
// Whatever is shown is dropped again when the block is closed, the tab is left, the browser tab is
// hidden, or Hide is pressed.
function SigningSecret({ draft, settings, open }: Pick<PhoneSystemTabProps, "draft" | "settings"> & { open: boolean }) {
  const { copyToClipboard, handleRotateTelephonySecret, handleRevealTelephonySecret, rotatingTelephonySecret } = settings;
  const [shown, setShown] = useState<ShownSecret | null>(null);
  const [revealing, setRevealing] = useState(false);
  const block = useRef<HTMLDivElement>(null);

  useEffect(() => { if (!open) setShown(null); }, [open]);
  useHideOnLeave(!!shown, () => setShown(null), block);

  const rotate = async () => {
    const secret = await handleRotateTelephonySecret();
    if (secret) setShown({ value: secret, once: true });
  };
  const reveal = async () => {
    setRevealing(true);
    try {
      const secret = await handleRevealTelephonySecret();
      if (secret) setShown({ value: secret, once: false });
    } finally { setRevealing(false); }
  };

  return (
    <div ref={block} className="space-y-1.5">
      <label htmlFor="phone-webhook-signing-secret" className="text-sm font-medium">Webhook signing secret</label>
      {shown ? (
        <>
          {shown.once ? (
            <Alert variant="info"><TriangleAlert /><AlertDescription>Copy this secret now and paste it into your provider. You won&apos;t see it again here; later an admin can Reveal it, and each reveal is recorded in the audit log.</AlertDescription></Alert>
          ) : null}
          <div className="flex min-w-0 items-center gap-2">
            <Input id="phone-webhook-signing-secret" readOnly type="text" value={shown.value} autoComplete="off" spellCheck={false} className="font-mono text-xs" />
            <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-8" aria-label="Copy signing secret" onClick={() => copyToClipboard(shown.value)}><Copy className="size-4" aria-hidden /></Button>
            <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-8" aria-label="Hide signing secret" onClick={() => setShown(null)}><EyeOff className="size-4" aria-hidden /></Button>
          </div>
        </>
      ) : draft.hasWebhookSecret ? (
        <div className="flex min-w-0 items-center gap-2">
          <Input id="phone-webhook-signing-secret" readOnly type="password" value={HEADER_MASK} aria-label="Webhook signing secret (saved, hidden)" className="font-mono text-xs" />
          <Button type="button" variant="outline" className="min-h-11 shrink-0 sm:min-h-8" disabled={revealing} aria-busy={revealing || undefined} onClick={reveal}>
            <Eye className="size-4" aria-hidden />Reveal
          </Button>
        </div>
      ) : (
        <p id="phone-webhook-signing-secret" className="text-xs text-muted-foreground">No secret created yet. Create one, then paste it into your provider.</p>
      )}
      {draft.hasWebhookSecret && draft.webhookSecretChangedAt ? <p className="text-xs text-muted-foreground">Last changed {formatWorkspaceDateTime(draft.webhookSecretChangedAt)}.</p> : null}
      {draft.hasPreviousWebhookSecret ? <p className="text-xs text-muted-foreground">Previous secret still valid until {draft.previousWebhookSecretExpiresAt ? formatWorkspaceDateTime(draft.previousWebhookSecretExpiresAt) : "—"}.</p> : null}
      <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={rotatingTelephonySecret} aria-busy={rotatingTelephonySecret || undefined} onClick={rotate}>
        <RefreshCw className={rotatingTelephonySecret ? "size-4 animate-spin" : "size-4"} aria-hidden />{draft.hasWebhookSecret ? "Rotate secret" : "Create secret"}
      </Button>
      <p className="text-xs text-muted-foreground">The new secret is shown once. The old secret keeps working for 24 hours after a rotation. Save the phone system once before creating the first secret. Reveal is for admins only and is recorded in the audit log.</p>
    </div>
  );
}

// Whatever secret a block shows is dropped again when the browser tab is hidden or the admin leaves
// this settings tab (visited tabs stay mounted but hidden, so the panel's hidden attribute is watched).
function useHideOnLeave(active: boolean, hide: () => void, block: React.RefObject<HTMLElement | null>) {
  const hideRef = useRef(hide);
  useEffect(() => { hideRef.current = hide; });
  useEffect(() => {
    if (!active) return;
    const hideWhenHidden = () => { if (document.visibilityState === "hidden") hideRef.current(); };
    document.addEventListener("visibilitychange", hideWhenHidden);
    const panel = block.current?.closest('[role="tabpanel"]');
    const observer = panel && typeof MutationObserver !== "undefined" ? new MutationObserver(() => { if (panel.hasAttribute("hidden")) hideRef.current(); }) : null;
    if (panel && observer) observer.observe(panel, { attributes: true, attributeFilter: ["hidden"] });
    return () => { document.removeEventListener("visibilitychange", hideWhenHidden); observer?.disconnect(); };
  }, [active, block]);
}

type ShownUrls = { callUpdateUrl: string; routingLookupUrl: string | null; once: boolean };

// The private call-update URL and routing lookup URL (G5 review fix 7). They share one token, which
// the page data never holds: the server sends them masked (…/u/<setting>/********). "Get a new URL"
// shows the new ones once; Reveal (asks first, audited by the server) shows the current ones.
function PrivateUrls({ draft, settings }: Pick<PhoneSystemTabProps, "draft" | "settings">) {
  const { copyToClipboard, handleRotateCallUpdateUrl, handleRevealCallUpdateUrls } = settings;
  const [shown, setShown] = useState<ShownUrls | null>(null);
  const [busy, setBusy] = useState<"rotate" | "reveal" | null>(null);
  const block = useRef<HTMLDivElement>(null);
  useHideOnLeave(!!shown, () => setShown(null), block);

  const run = async (kind: "rotate" | "reveal") => {
    setBusy(kind);
    try {
      const urls = kind === "rotate" ? await handleRotateCallUpdateUrl() : await handleRevealCallUpdateUrls();
      if (urls) setShown({ ...urls, once: kind === "rotate" });
    } finally { setBusy(null); }
  };
  const urlBox = (masked: string | null, real: string | null | undefined, label: string) => (shown && real ? (
    <div className="flex min-w-0 items-center gap-2">
      <div className="min-w-0 flex-1"><ApiBox value={real} onCopy={copyToClipboard} /></div>
      <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-8" aria-label={`Hide ${label}`} onClick={() => setShown(null)}><EyeOff className="size-4" aria-hidden /></Button>
    </div>
  ) : (
    <div className="flex min-w-0 items-center gap-2">
      <Input readOnly value={masked ?? ""} aria-label={`${label} (private token hidden)`} className="font-mono text-xs" />
      <Button type="button" variant="outline" className="min-h-11 shrink-0 sm:min-h-8" disabled={busy !== null} aria-busy={busy === "reveal" || undefined} onClick={() => run("reveal")}>
        <Eye className="size-4" aria-hidden />Reveal
      </Button>
    </div>
  ));

  return (
    <div ref={block} className="min-w-0">
      <Block title="Call-update URL" help="Give this address to your dialler as its call-status (webhook) URL. It accepts JSON, form fields or a GET query.">
        {draft.callUpdateUrl ? (
          <>
            {shown?.once ? <Alert variant="info"><TriangleAlert /><AlertDescription>Copy the new URLs now and paste them into your dialler. You won&apos;t see them again here; later an admin can Reveal them, and each reveal is recorded in the audit log.</AlertDescription></Alert> : null}
            {urlBox(draft.callUpdateUrl, shown?.callUpdateUrl, "call-update URL")}
            <div className="flex flex-wrap items-center gap-3">
              <Button type="button" variant="outline" className="min-h-11 sm:min-h-8" disabled={busy !== null} aria-busy={busy === "rotate" || undefined} onClick={() => run("rotate")}>
                <RefreshCw className={busy === "rotate" ? "size-4 animate-spin" : "size-4"} aria-hidden />Get a new URL
              </Button>
              <p className="text-xs text-muted-foreground">Anyone with this address can post call updates for your workspace, so keep it private. The last part (hidden here) is its password. A new URL stops the old one at once. Reveal is for admins only and is recorded in the audit log.</p>
            </div>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Save the phone system once and your private call-update URL appears here.</p>
        )}
      </Block>

      <Block title="Inbound routing lookup URL" help="Your dialler can call this when a call lands on your number, passing the caller's number as caller. If the caller is a lead, it answers with that lead's owner and their phone; otherwise it answers found: false and the dialler routes the call as usual.">
        {draft.routingLookupUrl ? (
          <>
            {urlBox(draft.routingLookupUrl, shown?.routingLookupUrl, "routing lookup URL")}
            <p className="text-xs text-muted-foreground">Example: add ?caller=9876543210 to the address. Add &amp;format=text for a reply that is only the owner&apos;s 10-digit number. It uses the same private token as the call-update URL, so Reveal and Get a new URL work on both.</p>
          </>
        ) : (
          <p className="text-sm text-muted-foreground">Save the phone system once and your private routing lookup URL appears here.</p>
        )}
      </Block>
    </div>
  );
}
