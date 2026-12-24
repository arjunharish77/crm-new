"use client";

import { useState } from "react";
import { Check, Copy, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";

export type SamplePayloadData = { method?: string; url?: string; headers: Record<string, string>; body: string | null; curl: string };

function prettyBody(body: string | null) {
  if (body === null) return "";
  try { return JSON.stringify(JSON.parse(body), null, 2); } catch { return body; }
}

function CopyBlock({ label, text, copyText }: { label: string; text: string; copyText?: string }) {
  const [copied, setCopied] = useState(false);
  async function copy() {
    try {
      await navigator.clipboard.writeText(copyText ?? text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch { /* clipboard unavailable: the text stays selectable */ }
  }
  return (
    <div className="min-w-0 space-y-1.5">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{label}</h4>
        <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-0" aria-label={`Copy ${label.toLowerCase()}`} onClick={copy}>
          {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      <pre className="max-h-72 overflow-auto rounded-md border bg-muted p-3 font-mono text-xs break-all whitespace-pre-wrap">{text}</pre>
    </div>
  );
}

// A sample request: what the receiver gets (headers and body) and a curl that sends the same.
// The data comes from the server code that builds real requests; this only displays it.
export function SamplePayload({ sample, loading, error }: { sample: SamplePayloadData | null; loading?: boolean; error?: string | null }) {
  if (error) return <p role="alert" className="text-sm text-destructive">{error}</p>;
  if (loading && !sample) return <div className="flex justify-center py-4"><Loader2 className="size-5 animate-spin text-primary" aria-label="Loading sample" /></div>;
  if (!sample) return null;
  const headerText = Object.entries(sample.headers).map(([name, value]) => `${name}: ${value}`).join("\n");
  return (
    <div className="min-w-0 space-y-4" aria-busy={loading || undefined}>
      {sample.method || sample.url ? <p className="font-mono text-xs break-all text-muted-foreground">{[sample.method, sample.url].filter(Boolean).join(" ")}</p> : null}
      <CopyBlock label="Headers" text={headerText} />
      {sample.body !== null ? <CopyBlock label="Body" text={prettyBody(sample.body)} copyText={sample.body} /> : <p className="text-sm text-muted-foreground">A GET request has no body.</p>}
      <CopyBlock label="curl" text={sample.curl} />
    </div>
  );
}
