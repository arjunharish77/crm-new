"use client";

import { Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";

export async function copyText(value: string, what: string) {
    try { await navigator.clipboard.writeText(value); toast.success(`${what} copied`); } catch { toast.error("Couldn't copy it. Select it and copy it by hand."); }
}

/** A value that is copied into another system: an address, a key. */
export function CopyValue({ id, label, value }: { id: string; label: string; value: string }) {
    return (
        <div className="space-y-1">
            <label htmlFor={id} className="text-sm font-medium">{label}</label>
            <div className="flex min-w-0 items-center gap-2">
                <Input id={id} readOnly value={value} className="font-mono text-xs" onFocus={(event) => event.target.select()} />
                <Button type="button" variant="outline" size="icon" aria-label={`Copy ${label.toLowerCase()}`} onClick={() => void copyText(value, label)}><Copy className="size-4" aria-hidden /></Button>
            </div>
        </div>
    );
}
