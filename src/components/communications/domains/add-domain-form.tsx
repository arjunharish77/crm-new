"use client";

import { useState } from "react";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";

// Step 1 of the wizard (owner decision Q5): the domain used in From, apex or subdomain. Only DKIM
// records and two records on the bounce subdomain are needed; the client's own mail is untouched.
// Shown in a window (Email › Domains, "Add a domain"); `onCancel` adds the Cancel button.
export function AddDomainForm({ onSubmit, disabled, saving, error, onCancel }: {
    onSubmit: (input: { domain: string; mailFromPrefix: string }) => void;
    disabled?: boolean;
    saving?: boolean;
    error?: string | null;
    onCancel?: () => void;
}) {
    const [domain, setDomain] = useState("");
    const [prefix, setPrefix] = useState("bounce");
    const [showPrefix, setShowPrefix] = useState(false);
    // The form sits in a window: a typed domain isn't thrown away by Escape or a click outside without asking.
    useEditorDismissGuard(!!domain.trim() || prefix.trim() !== "bounce", !!saving);
    return (
        <form
            className="min-w-0 space-y-3"
            onSubmit={(event) => {
                event.preventDefault();
                if (!domain.trim() || disabled || saving) return;
                onSubmit({ domain: domain.trim(), mailFromPrefix: prefix.trim() || "bounce" });
            }}
        >
            <div className="space-y-1.5">
                <Label htmlFor="email-domain">Domain you send from</Label>
                <Input
                    id="email-domain"
                    value={domain}
                    onChange={(event) => setDomain(event.target.value)}
                    placeholder="acme.com or mail.acme.com"
                    autoComplete="off"
                    spellCheck={false}
                    aria-describedby="email-domain-help"
                    aria-invalid={error ? true : undefined}
                    disabled={disabled}
                />
                <p id="email-domain-help" className="text-xs text-muted-foreground">
                    The part after the @ in the address your emails come from. You can use your main domain or a subdomain.
                    You&apos;ll add three DKIM records and two records on a bounce subdomain; your existing email keeps working.
                </p>
            </div>
            {showPrefix ? (
                <div className="space-y-1.5">
                    <Label htmlFor="email-domain-prefix">Bounce subdomain</Label>
                    <div className="flex min-w-0 items-center gap-2">
                        <Input id="email-domain-prefix" className="max-w-40" value={prefix} onChange={(event) => setPrefix(event.target.value)} autoComplete="off" spellCheck={false} />
                        <span className="min-w-0 break-all text-sm text-muted-foreground">.{domain.trim() || "your-domain"}</span>
                    </div>
                    <p className="text-xs text-muted-foreground">Change this only if that subdomain is already used for something else.</p>
                </div>
            ) : (
                <Button type="button" variant="link" className="h-auto p-0" onClick={() => setShowPrefix(true)}>Use a different bounce subdomain</Button>
            )}
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            <div className="flex flex-row-reverse flex-wrap gap-2 pt-1">
                <Button type="submit" disabled={disabled || saving || !domain.trim()}>
                    {saving ? <Loader2 className="animate-spin" aria-hidden /> : null}
                    Add domain
                </Button>
                {onCancel ? <Button type="button" variant="outline" disabled={saving} onClick={onCancel}>Cancel</Button> : null}
            </div>
        </form>
    );
}
