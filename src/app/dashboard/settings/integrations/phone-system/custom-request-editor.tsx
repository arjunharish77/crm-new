"use client";
import { useRef } from "react";
import { Info } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { TELEPHONY_TOKEN_HELP } from "@/lib/phone-token-names";
import { FieldInput } from "../integrations-shared";
import { DISPOSITION_TOKEN_ROWS } from "./custom-connector-helpers";
import { RequestFields } from "./request-fields";
import type { DraftPatch, HeaderRow, TelephonyDraft } from "./telephony-draft";

// The custom connector's click-to-call request and the after-the-call outcome request.
// Header values saved earlier stay masked and are kept unless replaced; the baseline is what was
// loaded when this editor appeared.
export function CustomRequestEditor({ draft, onChange }: { draft: TelephonyDraft; onChange: DraftPatch }) {
  const clickBaseline = useRef<HeaderRow[]>(draft.clickToCallHeaders);
  const pushBaseline = useRef<HeaderRow[]>(draft.callDispositionHeaders);
  return (
    <div className="min-w-0 space-y-6">
      <section aria-labelledby="custom-click-heading" className="min-w-0 space-y-4 rounded-lg border p-4">
        <div>
          <h4 id="custom-click-heading" className="text-base font-semibold">Click-to-call request</h4>
          <p className="text-sm text-muted-foreground">What the CRM sends to your dialler when a rep clicks a phone number.</p>
        </div>
        <RequestFields
          idPrefix="click-to-call"
          templateLabel="Body or fields"
          values={{ url: draft.clickToCallUrl, method: draft.clickToCallMethod, requestType: draft.clickToCallRequestType, template: draft.clickToCallTemplate, headers: draft.clickToCallHeaders }}
          baseline={clickBaseline.current}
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
      </section>

      <section aria-labelledby="custom-push-heading" className="min-w-0 space-y-4 rounded-lg border p-4">
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-3">
          <div>
            <h4 id="custom-push-heading" className="text-base font-semibold">After the call: send the outcome</h4>
            <p className="text-sm text-muted-foreground">When a rep logs the outcome of a call, send it to your dialler.</p>
          </div>
          <div className="flex items-center gap-2">
            <Switch id="custom-outcome-push" checked={draft.callDispositionEnabled} onCheckedChange={(callDispositionEnabled) => onChange({ callDispositionEnabled })} />
            <Label htmlFor="custom-outcome-push">Send the outcome</Label>
          </div>
        </div>
        {draft.callDispositionEnabled ? (
          <>
            <Alert variant="info"><Info /><AlertDescription>Sent in the background and retried if your dialler is down. The API key above works here too. Each call&apos;s row in Recent Call Logs shows whether its outcome was sent.</AlertDescription></Alert>
            <RequestFields
              idPrefix="outcome-push"
              templateLabel="Body or fields"
              values={{ url: draft.callDispositionUrl, method: draft.callDispositionMethod, requestType: draft.callDispositionRequestType, template: draft.callDispositionTemplate, headers: draft.callDispositionHeaders }}
              baseline={pushBaseline.current}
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
      </section>
    </div>
  );
}
