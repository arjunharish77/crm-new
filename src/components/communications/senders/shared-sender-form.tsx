"use client";

import { useState } from "react";
import Link from "next/link";
import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import type { SenderCategory } from "@/lib/communication-senders/constants";
import { CategoryCheckboxes } from "./category-checkboxes";
import { PrincipalPicker } from "./principal-picker";
import { OptionSelect } from "@/components/communications/shared/option-select";
import type { SenderPrincipal, SendersAdminView, SenderView } from "./types";
import { emailSettingsHref } from "@/components/communications/email-settings-links";
import { useEditorDismissGuard } from "@/hooks/use-editor-dismiss-guard";

export type SharedSenderInput = {
    name: string;
    localPart?: string;
    domainId?: string;
    categories: SenderCategory[];
    replyToAddress: string | null;
    permissions: SenderPrincipal[];
};

// Add or edit a shared sender, in a window (Email › Senders). New senders use only domains verified for sending; the address and
// domain can't change later (archive and add a new one instead).
export function SharedSenderForm({ data, sender, saving, error, onSubmit, onCancel }: {
    data: SendersAdminView;
    sender?: SenderView | null;
    saving?: boolean;
    error?: string | null;
    onSubmit: (input: SharedSenderInput) => void;
    onCancel?: () => void;
}) {
    const verified = data.domains.filter((d) => !d.blockedReason);
    const idPrefix = sender ? `edit-${sender.id}` : "new-sender";
    const [name, setName] = useState(sender?.name ?? "");
    const [localPart, setLocalPart] = useState("");
    const [domainId, setDomainId] = useState(verified[0]?.id ?? "");
    const [categories, setCategories] = useState<SenderCategory[]>(sender?.categories ?? ["TRANSACTIONAL", "BUSINESS_COMMUNICATION"]);
    const [replyTo, setReplyTo] = useState(sender?.replyToAddress ?? "");
    const [permissions, setPermissions] = useState<SenderPrincipal[]>(sender?.permissions ?? []);
    const domainLabel = verified.find((d) => d.id === domainId)?.displayDomain ?? "";
    const canSubmit = !!name.trim() && categories.length > 0 && (sender ? true : !!localPart.trim() && !!domainId);
    // The form sits in a window: with something changed, Escape, a click outside and the close button
    // ask before closing, and nothing closes the window while the sender saves.
    const fieldsNow = JSON.stringify([name, localPart, domainId, categories, replyTo, permissions]);
    const [openedWith] = useState(fieldsNow);
    useEditorDismissGuard(fieldsNow !== openedWith, !!saving);

    if (!sender && !verified.length) {
        return <p className="text-sm text-muted-foreground">Verify a domain in <Link className="underline underline-offset-2" href={emailSettingsHref("domains")}>Domains</Link> first. Shared senders can only use domains that are verified for sending.</p>;
    }
    return (
        <form
            className="min-w-0 space-y-4"
            onSubmit={(event) => {
                event.preventDefault();
                if (!canSubmit || saving) return;
                onSubmit({
                    name: name.trim(),
                    ...(sender ? {} : { localPart: localPart.trim(), domainId }),
                    categories,
                    replyToAddress: replyTo.trim() || null,
                    permissions,
                });
            }}
        >
            <div className="grid min-w-0 gap-3 sm:grid-cols-2">
                <div className="space-y-1.5">
                    <Label htmlFor={`${idPrefix}-name`}>Sender name</Label>
                    <Input id={`${idPrefix}-name`} value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="Acme Support" autoComplete="off" />
                </div>
                {sender ? (
                    <div className="space-y-1.5">
                        <span className="text-sm font-medium">Address</span>
                        <p className="break-all text-sm text-muted-foreground">{sender.address}</p>
                    </div>
                ) : (
                    <div className="space-y-1.5">
                        <Label htmlFor={`${idPrefix}-local`}>Address</Label>
                        <div className="flex min-w-0 items-center gap-2">
                            <Input id={`${idPrefix}-local`} className="min-w-0" value={localPart} onChange={(e) => setLocalPart(e.target.value)} placeholder="support" autoComplete="off" spellCheck={false} aria-describedby={`${idPrefix}-local-help`} />
                            <span aria-hidden className="text-sm text-muted-foreground">@</span>
                            <OptionSelect aria-label="Domain" className="w-auto min-w-0 max-w-[60%]" value={domainId} onValueChange={setDomainId}
                                options={verified.map((d) => ({ value: d.id, label: d.displayDomain }))} />
                        </div>
                        <p id={`${idPrefix}-local-help`} className="break-all text-xs text-muted-foreground">{localPart.trim() ? `${localPart.trim()}@${domainLabel}` : "Not a team member's own sign-in email: they can turn that on as a personal sender."}</p>
                    </div>
                )}
            </div>
            <CategoryCheckboxes idPrefix={idPrefix} value={categories} onChange={setCategories} />
            <div className="space-y-1.5">
                <Label htmlFor={`${idPrefix}-reply`}>Reply-To (optional)</Label>
                <Input id={`${idPrefix}-reply`} type="email" value={replyTo} onChange={(e) => setReplyTo(e.target.value)} placeholder="sales@acme.com" autoComplete="off" spellCheck={false} aria-describedby={`${idPrefix}-reply-help`} />
                <p id={`${idPrefix}-reply-help`} className="text-xs text-muted-foreground">An address on one of your verified domains, or an outside mailbox confirmed under Outside Reply-To addresses.</p>
            </div>
            <div className="space-y-2">
                <span className="text-sm font-medium">Who can use this sender</span>
                <p className="text-xs text-muted-foreground">Workspace admins can always use it. Choose nobody to keep it for admins only.</p>
                <PrincipalPicker idPrefix={idPrefix} principals={data.principals} value={permissions} onChange={setPermissions} />
            </div>
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            <div className="flex flex-row-reverse flex-wrap gap-2">
                <Button type="submit" disabled={!canSubmit || saving}>
                    {saving ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
                    {sender ? "Save sender" : "Add sender"}
                </Button>
                {onCancel ? <Button type="button" variant="outline" onClick={onCancel}>Cancel</Button> : null}
            </div>
        </form>
    );
}
