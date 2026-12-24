"use client";
import { Section } from "@/components/common/section";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { TELEPHONY_TOKEN_HELP } from "@/lib/phone-token-names";
import { FieldInput } from "../integrations-shared";
import { DISPOSITION_TOKEN_ROWS } from "./custom-connector-helpers";
import { RequestFields } from "./request-fields";
import type { DraftPatch, TelephonyDraft } from "./telephony-draft";

// The custom connector's click-to-call request and the after-the-call outcome request.
// Header values saved earlier never reach the screen (G5 Q4): they stay masked and are kept
// unless replaced.
export function CustomRequestEditor({ draft, onChange }: { draft: TelephonyDraft; onChange: DraftPatch }) {
  return (
    <>
      <Section layout="split" id="custom-click" title="Click-to-call request" description="What the CRM sends to your dialler when a rep clicks a phone number.">
        <RequestFields
          idPrefix="click-to-call"
          templateLabel="Body or fields"
          values={{ url: draft.clickToCallUrl, method: draft.clickToCallMethod, requestType: draft.clickToCallRequestType, template: draft.clickToCallTemplate, headers: draft.clickToCallHeaders }}
          tokenRows={TELEPHONY_TOKEN_HELP}
          onChange={(patch) => onChange({
            ...(patch.url !== undefined ? { clickToCallUrl: patch.url } : {}),
            ...(patch.method !== undefined ? { clickToCallMethod: patch.method } : {}),
            ...(patch.requestType !== undefined ? { clickToCallRequestType: patch.requestType } : {}),
            ...(patch.template !== undefined ? { clickToCallTemplate: patch.template } : {}),
            ...(patch.headers !== undefined ? { clickToCallHeaders: patch.headers } : {}),
          })}
        />
        <div className="space-y-1.5">
          <FieldInput label="API key" type="password" value={draft.connectorApiKey} onChange={(connectorApiKey) => onChange({ connectorApiKey })} />
          <p className="text-xs text-muted-foreground">
            {draft.hasConnectorApiKey ? "Saved. Leave blank to keep it. " : "Optional. "}
            Use it as {"{{connector.apiKey}}"} in the URL, the fields or a header. It is never shown again after you save.
          </p>
        </div>
        <div className="grid min-w-0 gap-4 sm:grid-cols-2">
          <div className="space-y-1.5">
            <FieldInput label="Success word" value={draft.clickToCallResponseKeyword} onChange={(clickToCallResponseKeyword) => onChange({ clickToCallResponseKeyword })} />
            <p className="text-xs text-muted-foreground">The call counts as placed when the dialler&apos;s answer contains this word, for example success.</p>
          </div>
          <div className="space-y-1.5">
            <FieldInput label="Provider call id path" value={draft.clickToCallResponseCallIdPath} onChange={(clickToCallResponseCallIdPath) => onChange({ clickToCallResponseCallIdPath })} />
            <p className="text-xs text-muted-foreground">Where the dialler&apos;s call id is in its answer, for example callid or data.call_id. It lets later call updates find this call.</p>
          </div>
        </div>
      </Section>

      <Section layout="split" id="custom-push" title="After the call: send the outcome" description="When a rep logs the outcome of a call, send it to your dialler.">
        <div className="flex items-center gap-2">
          <Switch id="custom-outcome-push" checked={draft.callDispositionEnabled} onCheckedChange={(callDispositionEnabled) => onChange({ callDispositionEnabled })} />
          <Label htmlFor="custom-outcome-push">Send the outcome</Label>
        </div>
        {draft.callDispositionEnabled ? (
          <>
            <p className="text-sm text-muted-foreground">Sent in the background and retried if your dialler is down. The API key above works here too. Each call&apos;s row in the Recent call logs tab shows whether its outcome was sent.</p>
            <RequestFields
              idPrefix="outcome-push"
              templateLabel="Body or fields"
              values={{ url: draft.callDispositionUrl, method: draft.callDispositionMethod, requestType: draft.callDispositionRequestType, template: draft.callDispositionTemplate, headers: draft.callDispositionHeaders }}
              tokenRows={[...DISPOSITION_TOKEN_ROWS, ...TELEPHONY_TOKEN_HELP]}
              onChange={(patch) => onChange({
                ...(patch.url !== undefined ? { callDispositionUrl: patch.url } : {}),
                ...(patch.method !== undefined ? { callDispositionMethod: patch.method } : {}),
                ...(patch.requestType !== undefined ? { callDispositionRequestType: patch.requestType } : {}),
                ...(patch.template !== undefined ? { callDispositionTemplate: patch.template } : {}),
                ...(patch.headers !== undefined ? { callDispositionHeaders: patch.headers } : {}),
              })}
            />
          </>
        ) : null}
      </Section>
    </>
  );
}
