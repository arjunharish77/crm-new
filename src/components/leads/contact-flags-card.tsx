"use client";

import { useCallback, useEffect, useState } from "react";
import { BellOff, ChevronDown, CircleCheck } from "lucide-react";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Switch } from "@/components/ui/switch";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { ErrorState } from "@/components/common/error-state";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { emitContactFlagsChanged } from "@/components/communications/composer/use-email-composer";
import {
    CONTACT_FLAGS, CONTACT_FLAG_DESCRIPTIONS, CONTACT_FLAG_LABELS, flagChangeLabel,
    type ContactFlag, type ContactFlags, type FlagChangeSource,
} from "@/lib/contact-flags";

type FieldAccess = "editable" | "readonly" | "hidden";

type Card = {
    leadId: string;
    viaEntityType: "LEAD" | "OPPORTUNITY";
    flags: Partial<ContactFlags>;
    access: Record<ContactFlag, FieldAccess>;
    email: { suppressedReasons: string[]; unsubscribed: boolean } | null;
    blocked?: Partial<Record<ContactFlag, string>>;
    history: Array<{ id: string; flag: ContactFlag; newValue: boolean; source: FlagChangeSource; sourceKind?: string | null; actorUserId: string | null; createdAt: string | null }>;
};

const SUPPRESSION_LABELS: Record<string, string> = {
    HARD_BOUNCE: "an email hard-bounced",
    COMPLAINT: "a spam complaint",
    UNSUBSCRIBE: "an unsubscribe",
    MANUAL: "an admin's suppression",
};

const BLOCKED_AT: Partial<Record<ContactFlag, string>> = { doNotCall: "Settings › Calling › Phone system, under Do-not-call list", doNotSms: "Settings › Messaging & AI › SMS, under Blocked numbers", doNotWhatsapp: "Settings › Messaging & AI › WhatsApp, under Blocked numbers" };
const FLAG_WORDS: Record<ContactFlag, string> = { doNotCall: "calls", doNotEmail: "email", doNotSms: "SMS", doNotWhatsapp: "WhatsApp" };

/** The closed card's one line: "Can be contacted", or what is off: "No email, no calls". */
export function contactFlagsSummary(flags: Partial<ContactFlags>, visible: readonly ContactFlag[], blocked: Card["blocked"] = {}): string {
    const on = visible.filter((flag) => flags[flag] || blocked[flag]).map((flag) => `no ${FLAG_WORDS[flag]}`);
    // A hidden setting may still be on, so only someone who sees all four is told "Can be contacted".
    if (!on.length) return visible.length === CONTACT_FLAGS.length ? "Can be contacted" : "No contact limits shown";
    const text = on.join(", ");
    return text.charAt(0).toUpperCase() + text.slice(1);
}

// One line since 23 Dec 2026: it opens to the switches and their history. An email address that can't
// receive email (suppressed, unsubscribed) is said without opening it.
// Owner decision 14 Dec 2026: the lead's four do-not-contact flags (they replace the consent card). An
// opportunity shows and changes its linked lead's flags. Field-level permissions decide what is shown
// ("hidden") and what can be switched ("readonly"); the server checks them again.
export function ContactFlagsCard({ entityType, entityId }: { entityType: "LEAD" | "OPPORTUNITY"; entityId: string }) {
    const base = entityType === "LEAD" ? `/leads/${encodeURIComponent(entityId)}/contact-flags` : `/opportunities/${encodeURIComponent(entityId)}/contact-flags`;
    const [card, setCard] = useState<Card | null>(null);
    const [failed, setFailed] = useState(false);
    const [saving, setSaving] = useState<ContactFlag | null>(null);
    const [showHistory, setShowHistory] = useState(false);
    const [open, setOpen] = useState(false);

    const load = useCallback(async () => {
        setFailed(false);
        try {
            setCard(await apiFetch<Card>(base));
        } catch {
            setFailed(true);
        }
    }, [base]);

    useEffect(() => { load(); }, [load]);

    const change = async (flag: ContactFlag, value: boolean) => {
        setSaving(flag);
        try {
            const result = await apiFetch<{ card: Card }>(base, { method: "PUT", body: JSON.stringify({ [flag]: value }) });
            setCard(result.card);
            // The record page's "Send email" re-checks Do not Email (piece 2).
            emitContactFlagsChanged();
            toast.success(`${CONTACT_FLAG_LABELS[flag]} ${value ? "turned on" : "turned off"}`);
        } catch (caught: any) {
            toast.error(caught?.message || "The change couldn't be saved");
        } finally {
            setSaving(null);
        }
    };

    const visible = card ? CONTACT_FLAGS.filter((flag) => card.access[flag] !== "hidden") : [];
    const headingId = `contact-flags-${entityId}-heading`;
    const panelId = `contact-flags-${entityId}-panel`;
    const blocked = !!card && visible.some((flag) => card.flags[flag] || card.blocked?.[flag]);
    const emailWarning = card?.email && (card.email.suppressedReasons.length > 0 || card.email.unsubscribed) ? (
        <p role="note" className="rounded-md border border-status-warning bg-status-warning px-2 py-1.5 text-xs text-status-warning-foreground">
            {card.email.suppressedReasons.length > 0
                ? `This email address is on the suppression list (${card.email.suppressedReasons.map((reason) => SUPPRESSION_LABELS[reason] ?? reason.toLowerCase()).join(", ")}), so no email is sent even if Do not Email is off. A workspace admin can lift it in Settings › Messaging & AI › Email, under Suppression list.`
                : "The person unsubscribed this address. Turning Do not Email off records that you may email them again."}
        </p>
    ) : null;

    return (
        <section aria-labelledby={headingId} className="space-y-2 border-b p-4">
            <h2 id={headingId} className="sr-only">Do not contact</h2>
            {failed && !card ? (
                <ErrorState variant="inline" description="The do-not-contact settings couldn't be loaded." onRetry={load} />
            ) : !card ? (
                <p role="status" className="text-sm text-muted-foreground">Loading contact settings…</p>
            ) : visible.length === 0 ? (
                emailWarning ? null : <p className="text-sm text-muted-foreground">You don&apos;t have access to the do-not-contact settings.</p>
            ) : (
                <button type="button" aria-expanded={open} aria-controls={panelId} onClick={() => setOpen((value) => !value)}
                    className="flex w-full items-center gap-2 rounded-sm text-left text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    {blocked ? <BellOff className="size-4 shrink-0 text-destructive" aria-hidden /> : <CircleCheck className="size-4 shrink-0 text-status-success-foreground" aria-hidden />}
                    <span className={cn("min-w-0 flex-1 break-words", blocked && "text-destructive")}>{contactFlagsSummary(card.flags, visible, card.blocked)}</span>
                    <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground transition-transform motion-reduce:transition-none", open && "rotate-180")} aria-hidden />
                </button>
            )}
            {emailWarning}
            {card && visible.length > 0 && open ? (
                <div id={panelId} className="space-y-2 pt-1">
                    {entityType === "OPPORTUNITY" ? <p className="text-xs text-muted-foreground">These are the linked lead&apos;s settings.</p> : null}
                    <ul className="space-y-2">
                        {visible.map((flag) => {
                            const id = `contact-flag-${entityId}-${flag}`;
                            const on = !!card.flags[flag];
                            const readOnly = card.access[flag] !== "editable";
                            return (
                                <li key={flag} className="flex items-start justify-between gap-3">
                                    <div className="min-w-0">
                                        <label htmlFor={id} className="text-sm font-medium">{CONTACT_FLAG_LABELS[flag]}</label>
                                        <p className="text-xs text-muted-foreground">{CONTACT_FLAG_DESCRIPTIONS[flag]}</p>
                                        {card.blocked?.[flag] ? <p className="mt-1 text-xs text-destructive">This number is on the list of blocked numbers ({card.blocked[flag]}), so it stays blocked even with this off. An admin can lift it in {BLOCKED_AT[flag]}.</p> : null}
                                    </div>
                                    <Switch
                                        id={id}
                                        checked={on}
                                        disabled={readOnly || saving !== null}
                                        aria-describedby={readOnly ? `${id}-readonly` : undefined}
                                        onCheckedChange={(value) => change(flag, value)}
                                    />
                                    {readOnly ? <span id={`${id}-readonly`} className="sr-only">Read only</span> : null}
                                </li>
                            );
                        })}
                    </ul>
                    {card.history.length > 0 ? (
                        <div>
                            <Button size="xs" variant="ghost" aria-expanded={showHistory} onClick={() => setShowHistory((value) => !value)}>
                                {showHistory ? "Hide changes" : `Recent changes (${card.history.length})`}
                            </Button>
                            {showHistory ? (
                                <ol className="mt-1 space-y-1">
                                    {card.history.map((entry) => (
                                        <li key={entry.id} className="text-xs">
                                            <span className="font-medium">{CONTACT_FLAG_LABELS[entry.flag]}</span>{" "}
                                            <Badge tone={entry.newValue ? "danger" : "neutral"}>{entry.newValue ? "On" : "Off"}</Badge>{" "}
                                            <span className="text-muted-foreground">{flagChangeLabel(entry.source, entry.sourceKind)}{entry.createdAt ? ` · ${formatWorkspaceDateTime(entry.createdAt)}` : ""}</span>
                                        </li>
                                    ))}
                                </ol>
                            ) : null}
                        </div>
                    ) : null}
                </div>
            ) : null}
        </section>
    );
}
