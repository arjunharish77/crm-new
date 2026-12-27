"use client";
// Browser component: import only from the client-safe token names file (never src/lib/phone.ts or src/lib/server/*).
import { useId, useState } from "react";
import { Check, ChevronDown, Copy } from "lucide-react";
import { Button } from "@/components/ui/button";
import { phoneTokenHelp, type PhoneTokenContext } from "@/lib/phone-token-names";
import { cn } from "@/lib/utils";

export type PhoneTokenHelpField = { object: "lead" | "opportunity"; key: string; label: string };

const ESCAPING_NOTE: Partial<Record<PhoneTokenContext, string>> = {
  externalPush: "Values are escaped for where they sit (URL, JSON or header), so do not add your own encoding.",
  clickToCall: "Values are escaped for where they sit (URL, JSON or header), so do not add your own encoding.",
  messaging: "Values are escaped for where they sit (URL, JSON or header), so do not add your own encoding.",
  automation: "In a webhook body, values are escaped as JSON; in a URL, as URL text.",
  webhook: "Events also carry a phoneFormats block next to each phone, holding these variants. The selected output format still applies to the main value.",
  marketplaceMapping: "These options have a fixed format, so no format choice is shown for them.",
};

export const MARKETPLACE_PHONE_FIELD_LABELS: Record<string, string> = {
  "phone.e164": "Phone — international with + (E.164)",
  "phone.dashed": "Phone — country code, dash, number",
  "phone.digits": "Phone — country code and number (digits)",
  "phone.national": "Phone — number without country code",
  "phone.countryCode": "Phone — country code with +",
  "phone.countryCodeDigits": "Phone — country code (digits)",
  "phone.nationalDial": "Phone — national dialing format",
};

export type PhoneTokenHelpRow = { token: string; description: string; example: string };

export function PhoneTokenHelp({ context, customPhoneFields, extraRows, title = "Phone tokens", onInsert, defaultOpen = false, className }: {
  context: PhoneTokenContext;
  customPhoneFields?: PhoneTokenHelpField[];
  /** Other merge fields (not phone numbers), listed above the phone rows. */
  extraRows?: PhoneTokenHelpRow[];
  /** The heading, when the list holds more than phone numbers. */
  title?: string;
  onInsert?: (token: string) => void;
  defaultOpen?: boolean;
  className?: string;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const [copied, setCopied] = useState<string | null>(null);
  const panelId = useId();
  const rows = phoneTokenHelp(context, customPhoneFields ?? []);
  const current = [...(extraRows ?? []), ...rows.filter(row => !row.alias)];
  const older = rows.filter(row => row.alias);
  // In a message the values go in as they are.
  const note = context === "automation" && extraRows ? undefined : ESCAPING_NOTE[context];

  async function copy(token: string) {
    try { await navigator.clipboard.writeText(token); setCopied(token); setTimeout(() => setCopied(value => value === token ? null : value), 1500); } catch { /* clipboard unavailable: nothing to do */ }
  }

  const action = (token: string) => onInsert
    ? <Button type="button" variant="outline" size="xs" className="min-h-11 sm:min-h-0" aria-label={`Insert ${token}`} onClick={() => onInsert(token)}>Insert</Button>
    : <Button type="button" variant="ghost" size="icon-xs" className="size-11 sm:size-7" aria-label={`Copy ${token}`} onClick={() => copy(token)}>{copied === token ? <Check aria-hidden /> : <Copy aria-hidden />}</Button>;

  // A stacked list rather than a table: token and action share a line, so the action never scrolls out of view in narrow panels.
  const renderTable = (items: typeof rows, heading: string, showExample: boolean) => <ul aria-label={heading} className="divide-y rounded-lg border">
    {items.map(row => <li key={row.token} className="min-w-0 space-y-1 px-3 py-2">
      <div className="flex min-w-0 items-center justify-between gap-2">
        <code className="min-w-0 break-all font-mono text-xs">{row.token}</code>
        <span className="shrink-0">{action(row.token)}</span>
      </div>
      <p className="text-xs text-muted-foreground">{row.description}</p>
      {showExample && row.example ? <p className="min-w-0 break-all text-xs text-muted-foreground">Example: <span className="font-mono text-foreground">{row.example}</span></p> : null}
    </li>)}
  </ul>;

  return <div className={cn("min-w-0 rounded-xl border bg-card", className)}>
    <button type="button" className="flex min-h-11 w-full items-center justify-between gap-2 rounded-xl px-3 text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(value => !value)}>
      <span>{title}</span><ChevronDown aria-hidden className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")} />
    </button>
    {open && <div id={panelId} className="min-w-0 space-y-3 border-t px-3 py-3">
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      {renderTable(current, title, true)}
      {older.length > 0 && <div className="space-y-1.5">
        <p className="text-xs font-medium">Older names (still work)</p>
        {renderTable(older, "Older names (still work)", false)}
      </div>}
    </div>}
  </div>;
}
