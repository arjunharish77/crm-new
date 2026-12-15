"use client";

import { useState } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";

// A visible, keyboard-reachable copy button: the label says what is copied, so a screen-reader
// user hears "Copy host for DKIM record 1" rather than just "Copy".
export function CopyValueButton({ value, label }: { value: string; label: string }) {
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(value);
            setCopied(true);
            toast.success("Copied");
            setTimeout(() => setCopied(false), 1500);
        } catch {
            toast.error("Couldn't copy. Select the text and copy it instead.");
        }
    };
    return (
        <Button type="button" variant="outline" size="sm" onClick={copy} aria-label={label} className="shrink-0">
            {copied ? <Check aria-hidden /> : <Copy aria-hidden />}
            <span>{copied ? "Copied" : "Copy"}</span>
        </Button>
    );
}
