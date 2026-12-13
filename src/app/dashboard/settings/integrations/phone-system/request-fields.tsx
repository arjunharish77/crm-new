"use client";
import { useId, useRef } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { SelectItem } from "@/components/ui/select";
import { Textarea } from "@/components/ui/textarea";
import { SelectField } from "@/components/voice-bots/builder/select-field";
import { PhoneTokenHelp, type PhoneTokenHelpRow } from "@/components/common/phone-token-help";
import { HeadersEditor } from "./headers-editor";
import { effectiveRequestType, insertAtCursor, isInsertableToken, methodPatch, REQUEST_METHODS, REQUEST_TYPE_LABELS, requestTypeLocked } from "./custom-connector-helpers";
import type { HeaderRow } from "./telephony-draft";

export type RequestValues = { url: string; method: string; requestType: string; template: string; headers: HeaderRow[] };

// URL, method, request type, headers and body template for one provider request. Used for the
// click-to-call request and for the after-the-call outcome request.
export function RequestFields({ idPrefix, values, baseline, onChange, tokenRows, templateLabel }: {
  idPrefix: string;
  values: RequestValues;
  baseline: HeaderRow[];
  onChange: (patch: Partial<RequestValues>) => void;
  tokenRows: PhoneTokenHelpRow[];
  templateLabel: string;
}) {
  const reactId = useId();
  const id = `${idPrefix}-${reactId}`;
  const area = useRef<HTMLTextAreaElement>(null);
  const locked = requestTypeLocked(values.method);
  const insert = (token: string) => {
    const el = area.current;
    const result = insertAtCursor(values.template, token, el?.selectionStart ?? null, el?.selectionEnd ?? null);
    onChange({ template: result.text });
    requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(result.cursor, result.cursor); });
  };
  return (
    <div className="min-w-0 space-y-4">
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-url`}>Request URL</Label>
        <Input id={`${id}-url`} type="url" inputMode="url" autoComplete="off" spellCheck={false} placeholder="https://api.your-dialler.com/click-to-call" aria-describedby={`${id}-url-help`} value={values.url} onChange={(event) => onChange({ url: event.target.value })} />
        <p id={`${id}-url-help`} className="text-xs text-muted-foreground">Must start with https://. You can use merge fields such as {"{{lead.phone.national}}"} in the address.</p>
      </div>
      <div className="grid min-w-0 gap-4 sm:grid-cols-2">
        <SelectField id={`${id}-method`} label="Method" value={values.method} onValueChange={(method) => onChange(methodPatch(method, values.requestType))}>
          {REQUEST_METHODS.map((method) => <SelectItem key={method} value={method}>{method}</SelectItem>)}
        </SelectField>
        <SelectField
          id={`${id}-type`}
          label="Request type"
          value={effectiveRequestType(values.method, values.requestType)}
          onValueChange={(requestType) => onChange({ requestType })}
          disabled={locked}
          help={locked ? "A GET request has no body, so the fields go in the query string." : "How the fields below are sent."}
        >
          {(Object.keys(REQUEST_TYPE_LABELS) as Array<keyof typeof REQUEST_TYPE_LABELS>).map((type) => <SelectItem key={type} value={type}>{REQUEST_TYPE_LABELS[type]}</SelectItem>)}
        </SelectField>
      </div>
      <HeadersEditor label="Headers" rows={values.headers} baseline={baseline} onChange={(headers) => onChange({ headers })} />
      <div className="space-y-1.5">
        <Label htmlFor={`${id}-template`}>{templateLabel}</Label>
        <Textarea id={`${id}-template`} ref={area} rows={6} spellCheck={false} className="font-mono text-sm" aria-describedby={`${id}-template-help`} value={values.template} onChange={(event) => onChange({ template: event.target.value })} />
        <p id={`${id}-template-help`} className="text-xs text-muted-foreground">JSON for a JSON body, or key/value pairs for form and query. Merge fields in double braces are replaced when the request is sent. Any lead or opportunity custom field works too, as {"{{lead.<field key>}}"}.</p>
      </div>
      <PhoneTokenHelp
        context="clickToCall"
        extraRows={tokenRows.filter((row) => isInsertableToken(row.token))}
        onInsert={insert}
      />
    </div>
  );
}
