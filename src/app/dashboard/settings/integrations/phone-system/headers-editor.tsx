"use client";
import { useState } from "react";
import { Eye, EyeOff, Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { addHeaderRow, canRestoreHeader, HEADER_MASK, isHeaderKept, removeHeaderRow, restoreHeaderValue, setHeaderKey, setHeaderValue } from "./custom-connector-helpers";
import type { HeaderRow } from "./telephony-draft";

// Request headers as name/value rows. A saved value is shown as a mask and goes back unchanged
// unless "Replace" is used; a value typed here is hidden too, with a per-row show toggle.
export function HeadersEditor({ label, rows, baseline, onChange }: {
  label: string;
  rows: HeaderRow[];
  baseline: HeaderRow[];
  onChange: (rows: HeaderRow[]) => void;
}) {
  const [shown, setShown] = useState<Set<number>>(new Set());
  // Only a value typed in this session can be revealed; one that came from the server stays hidden.
  const [typed, setTyped] = useState<Set<string>>(new Set());
  const toggle = (index: number) => setShown((current) => {
    const next = new Set(current);
    if (next.has(index)) next.delete(index); else next.add(index);
    return next;
  });
  return (
    <fieldset className="min-w-0 space-y-2">
      <legend className="text-sm font-medium">{label}</legend>
      {rows.length === 0 ? <p className="text-xs text-muted-foreground">No headers. Add one if your dialler wants its key in a header, for example Authorization.</p> : null}
      {rows.map((row, index) => {
        const n = index + 1;
        const kept = isHeaderKept(row, baseline);
        const visible = shown.has(index);
        return (
          <div key={index} className="grid min-w-0 gap-2 rounded-lg border p-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.4fr)_auto] sm:items-start sm:border-0 sm:p-0">
            <Input autoComplete="off" spellCheck={false} placeholder="Header name" aria-label={`Header name, row ${n}`} value={row.key} onChange={(event) => onChange(setHeaderKey(rows, index, event.target.value))} />
            <div className="flex min-w-0 gap-2">
              {kept ? (
                <>
                  <Input readOnly value={HEADER_MASK} aria-label={`Header value, row ${n} (saved, hidden)`} className="font-mono" />
                  <Button type="button" variant="outline" className="min-h-11 shrink-0 sm:min-h-9" onClick={() => onChange(setHeaderValue(rows, index, ""))}>Replace</Button>
                </>
              ) : (
                <>
                  <Input type={visible && (typed.has(row.value) || row.value === "") ? "text" : "password"} autoComplete="new-password" spellCheck={false} placeholder="Header value" aria-label={`Header value, row ${n}`} value={row.value} className="font-mono" onChange={(event) => { const value = event.target.value; setTyped((current) => new Set(current).add(value)); onChange(setHeaderValue(rows, index, value)); }} />
                  {typed.has(row.value) || row.value === "" ? (
                    <Button type="button" variant="ghost" size="icon" className="size-11 shrink-0 sm:size-9" aria-label={`${visible ? "Hide" : "Show"} header value, row ${n}`} aria-pressed={visible} onClick={() => toggle(index)}>
                      {visible ? <EyeOff className="size-4" aria-hidden /> : <Eye className="size-4" aria-hidden />}
                    </Button>
                  ) : null}
                  {canRestoreHeader(rows, index, baseline) ? <Button type="button" variant="outline" className="min-h-11 shrink-0 sm:min-h-9" onClick={() => onChange(restoreHeaderValue(rows, index, baseline))}>Keep saved</Button> : null}
                </>
              )}
            </div>
            <Button type="button" variant="ghost" className="min-h-11 sm:size-9 sm:min-h-0 sm:px-0" aria-label={`Remove header, row ${n}`} onClick={() => onChange(removeHeaderRow(rows, index))}>
              <Trash2 className="size-4" aria-hidden /><span className="sm:hidden">Remove</span>
            </Button>
          </div>
        );
      })}
      <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" onClick={() => onChange(addHeaderRow(rows))}><Plus className="size-4" aria-hidden />Add header</Button>
    </fieldset>
  );
}
