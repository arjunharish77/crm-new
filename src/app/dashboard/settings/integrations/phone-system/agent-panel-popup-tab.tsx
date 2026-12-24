"use client";
import { useSyncExternalStore } from "react";
import { Copy } from "lucide-react";
import { Section } from "@/components/common/section";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { agentPopupApiUrl, panelErrors, panelPermissionFlags, panelPermissionsFromFlags, popupUrlError, PANEL_MAX, PANEL_MIN } from "./panel-teams-helpers";
import type { PhoneSystemTabProps } from "./tab-props";

const noSubscribe = () => () => {};
const browserOrigin = () => window.location.origin;
const serverOrigin = () => "";

function Field({ id, label, help, error, children }: { id: string; label: string; help?: string; error?: string | null; children: React.ReactNode }) {
  return (
    <div className="min-w-0 space-y-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {error ? <p id={`${id}-error`} className="text-xs text-destructive">{error}</p> : null}
      {help ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p> : null}
    </div>
  );
}

function Check({ id, checked, onChange, label, help, disabled }: { id: string; checked: boolean; onChange: (checked: boolean) => void; label: string; help?: string; disabled?: boolean }) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <Checkbox id={id} className="mt-0.5" checked={checked} disabled={disabled} aria-describedby={help ? `${id}-help` : undefined} onCheckedChange={(value) => onChange(value === true)} />
      <div className="min-w-0 space-y-0.5">
        <Label htmlFor={id} className="leading-snug">{label}</Label>
        {help ? <p id={`${id}-help`} className="text-xs text-muted-foreground">{help}</p> : null}
      </div>
    </div>
  );
}

export function AgentPanelPopupTab({ draft, onChange, settings }: PhoneSystemTabProps) {
  // The switch is the draft's agentPanelEnabled, so Save refuses "on, with no URL". The address
  // stays in the draft while off (turning it back on restores it); a switched-off panel is saved
  // with no address, which the server reads as off.
  const panelOn = draft.agentPanelEnabled;
  const origin = useSyncExternalStore(noSubscribe, browserOrigin, serverOrigin);
  const errors = panelErrors(draft, panelOn);
  const permissions = panelPermissionFlags(draft.agentPanelPermissions);
  const setPermission = (patch: Partial<typeof permissions>) => onChange({ agentPanelPermissions: panelPermissionsFromFlags({ ...permissions, ...patch }) });
  const external = draft.useExternalAgentPopupUrl;
  const externalError = popupUrlError(draft.agentPopupUrl, external);
  const apiUrl = agentPopupApiUrl(origin || "https://your-crm-address");
  return (
    <div data-slot="phone-tab-agent-panel-popup" className="min-w-0">
      <Section layout="split" id="agent-panel" title="Agent panel" description="Your dialler's web softphone, opened from a Phone button on every page.">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Switch id="agent-panel-enabled" checked={panelOn} onCheckedChange={(agentPanelEnabled) => onChange({ agentPanelEnabled })} />
          <Label htmlFor="agent-panel-enabled">Show a phone panel to agents</Label>
        </div>
        {panelOn ? (
          <div className="min-w-0 space-y-4">
            <Field id="agent-panel-url" label="Panel URL" error={errors.url} help="Your dialler's web softphone or agent panel. You can use {{agent.extension}}, {{agent.id}}, {{agent.email}} and {{agent.phone.national}}.">
              <Input aria-label="Panel URL" id="agent-panel-url" type="url" inputMode="url" autoComplete="off" placeholder="https://softphone.example.com/agent?ext={{agent.extension}}" value={draft.agentPanelUrl} aria-invalid={errors.url ? true : undefined} aria-describedby={[errors.url ? "agent-panel-url-error" : "", "agent-panel-url-help"].filter(Boolean).join(" ")} onChange={(event) => onChange({ agentPanelUrl: event.target.value })} />
            </Field>
            <div className="grid min-w-0 gap-3 md:grid-cols-[minmax(0,1fr)_8rem_8rem]">
              <Field id="agent-panel-title" label="Title">
                <Input aria-label="Title" id="agent-panel-title" autoComplete="off" maxLength={60} value={draft.agentPanelTitle} onChange={(event) => onChange({ agentPanelTitle: event.target.value })} />
              </Field>
              <Field id="agent-panel-width" label="Width (px)" error={errors.width} help={`${PANEL_MIN} to ${PANEL_MAX}`}>
                <Input aria-label="Width (px)" id="agent-panel-width" type="number" inputMode="numeric" min={PANEL_MIN} max={PANEL_MAX} value={draft.agentPanelWidth} aria-invalid={errors.width ? true : undefined} aria-describedby={errors.width ? "agent-panel-width-error agent-panel-width-help" : "agent-panel-width-help"} onChange={(event) => onChange({ agentPanelWidth: event.target.value })} />
              </Field>
              <Field id="agent-panel-height" label="Height (px)" error={errors.height} help={`${PANEL_MIN} to ${PANEL_MAX}`}>
                <Input aria-label="Height (px)" id="agent-panel-height" type="number" inputMode="numeric" min={PANEL_MIN} max={PANEL_MAX} value={draft.agentPanelHeight} aria-invalid={errors.height ? true : undefined} aria-describedby={errors.height ? "agent-panel-height-error agent-panel-height-help" : "agent-panel-height-help"} onChange={(event) => onChange({ agentPanelHeight: event.target.value })} />
              </Field>
            </div>
            <fieldset className="min-w-0 space-y-2">
              <legend className="text-sm font-medium">Permissions</legend>
              <Check id="agent-panel-microphone" checked={permissions.microphone} onChange={(microphone) => setPermission({ microphone })} label="Microphone" />
              <Check id="agent-panel-autoplay" checked={permissions.autoplay} onChange={(autoplay) => setPermission({ autoplay })} label="Play sound automatically (autoplay)" />
            </fieldset>
            <p className="text-xs text-muted-foreground">The panel opens from a Phone button on every page. The browser asks each agent for microphone access the first time.</p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Off: agents see no Phone button, unless their team has its own panel URL on the Teams tab.</p>
        )}
      </Section>

      <Section layout="split" id="agent-popup" title="Incoming call popup" description="A small window that tells an agent who is calling.">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Switch id="agent-popup-enabled" checked={draft.enableAgentPopup} onCheckedChange={(enableAgentPopup) => onChange({ enableAgentPopup })} />
          <Label htmlFor="agent-popup-enabled">Show a popup for incoming calls</Label>
        </div>
        {draft.enableAgentPopup ? (
          <div className="min-w-0 space-y-4">
            <Check id="agent-popup-hide-close" checked={draft.hideAgentPopupClose} onChange={(hideAgentPopupClose) => onChange({ hideAgentPopupClose })} label="Agents can't close the popup; it closes when the call ends" />
            <Check id="agent-popup-external" checked={external} onChange={(useExternalAgentPopupUrl) => onChange({ useExternalAgentPopupUrl })} label="Add a button that opens the caller in another system" />
            <Field id="agent-popup-url" label="Address to open" error={externalError} help="Use {{phone}}, {{call.id}} and {{lead.id}} for the caller. Must start with https://.">
              <Input aria-label="Address to open" id="agent-popup-url" type="url" inputMode="url" autoComplete="off" placeholder="https://crm.example.com/caller?phone={{phone}}" disabled={!external} value={draft.agentPopupUrl} aria-invalid={externalError ? true : undefined} aria-describedby={[externalError ? "agent-popup-url-error" : "", "agent-popup-url-help"].filter(Boolean).join(" ")} onChange={(event) => onChange({ agentPopupUrl: event.target.value })} />
            </Field>
            <p className="text-sm text-muted-foreground">Who gets the popup: the agent the call is mapped to; otherwise the team of the number that was dialled, then the caller&apos;s lead owner, then the default call-queue team, then the workspace admins.</p>
          </div>
        ) : (
          <p className="text-sm text-muted-foreground">Off: incoming calls still ring and are logged, but nobody sees a popup.</p>
        )}
      </Section>

      <Section layout="split" id="agent-popup-api" title="Caller lookup address" description="For a dialler that looks callers up in the CRM. Send the caller's number as phoneNumber; it answers with the matching lead, their opportunities and recent calls. The request must be signed in to the CRM.">
        <div className="flex min-w-0 items-center gap-2">
          <Input readOnly aria-label="Caller lookup address" className="min-w-0 font-mono text-xs" value={apiUrl} onFocus={(event) => event.currentTarget.select()} />
          <Button type="button" variant="outline" size="sm" aria-label="Copy caller lookup address" onClick={() => settings.copyToClipboard(apiUrl)}>
            <Copy className="size-4" aria-hidden />
            <span className="sr-only sm:not-sr-only">Copy</span>
          </Button>
        </div>
      </Section>
    </div>
  );
}
