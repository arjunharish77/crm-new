"use client";

import { useEffect, useState } from "react";
import { withArticle } from "@/lib/display/article";
import { toast } from "sonner";
import { apiFetch } from "@/lib/api";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { StandardDialog } from "@/components/common/standard-dialog";
import { plural, showBulkResult } from "@/lib/bulk-selection";
import {
    BULK_CONTACT_FLAGS_MAX, BULK_SKIP_REASON_LABELS, CONTACT_FLAGS, CONTACT_FLAG_LABELS,
    type BulkSkipReason, type ContactFlag, type ContactFlagChanges,
} from "@/lib/contact-flags";

type Choice = "keep" | "on" | "off";

type BulkResult = { requested: number; updated: number; unchanged: number; leadsUpdated: number; skipped: Array<{ id: string; reason: BulkSkipReason }> };

// Owner decision 14 Dec 2026 (Q5): set or clear any of the four do-not-contact flags on the selected
// records. Opportunities change their linked leads (the server dedupes them). Records the user can't change
// are skipped by the server and listed in the result.
export function BulkContactFlagsDialog({
    open, onClose, count, entityType, resolveIds, onDone, recordLabel,
}: {
    open: boolean;
    onClose: () => void;
    count: number;
    entityType: "LEAD" | "OPPORTUNITY";
    resolveIds: () => Promise<string[]>;
    onDone: () => void;
    recordLabel?: (id: string) => string | undefined;
}) {
    const [choices, setChoices] = useState<Record<ContactFlag, Choice>>({ doNotEmail: "keep", doNotCall: "keep", doNotSms: "keep", doNotWhatsapp: "keep" });
    const [busy, setBusy] = useState(false);
    const noun: [string, string] = entityType === "LEAD" ? ["lead", "leads"] : ["opportunity", "opportunities"];

    useEffect(() => {
        if (open) setChoices({ doNotEmail: "keep", doNotCall: "keep", doNotSms: "keep", doNotWhatsapp: "keep" });
    }, [open]);

    const changes: ContactFlagChanges = Object.fromEntries(
        CONTACT_FLAGS.filter((flag) => choices[flag] !== "keep").map((flag) => [flag, choices[flag] === "on"]),
    );
    const hasChanges = Object.keys(changes).length > 0;

    const submit = async () => {
        if (!hasChanges) return;
        setBusy(true);
        try {
            const ids = await resolveIds();
            if (!ids.length) { toast.error(`Choose at least one ${noun[0]}`); return; }
            if (ids.length > BULK_CONTACT_FLAGS_MAX) { toast.error(`At most ${BULK_CONTACT_FLAGS_MAX.toLocaleString()} ${noun[1]} can be changed at once. Narrow the selection.`); return; }
            const path = entityType === "LEAD" ? "/leads/bulk/contact-flags" : "/opportunities/bulk/contact-flags";
            const result = await apiFetch<BulkResult>(path, { method: "POST", body: JSON.stringify({ ids, changes }) });
            showBulkResult({
                done: "updated",
                succeeded: result.updated,
                noun,
                failures: result.skipped.map((item) => ({ label: recordLabel?.(item.id) ?? withArticle(noun[0]).replace(/^a/, "A"), reason: BULK_SKIP_REASON_LABELS[item.reason] ?? item.reason })),
                skipped: result.unchanged ? { count: result.unchanged, why: "already set" } : undefined,
            });
            onClose();
            onDone();
        } catch (error: any) {
            toast.error(error?.message || "Couldn't change the do-not-contact settings");
        } finally {
            setBusy(false);
        }
    };

    return (
        <StandardDialog
            open={open}
            onClose={() => { if (!busy) onClose(); }}
            title={`Do not contact: ${plural(count, noun[0], noun[1])}`}
            subtitle={entityType === "OPPORTUNITY" ? "Changes apply to each opportunity's linked lead." : "Set or clear the do-not-contact flags."}
            maxWidth="xs"
            actions={<>
                <Button variant="outline" onClick={onClose} disabled={busy}>Cancel</Button>
                <Button disabled={!hasChanges} isLoading={busy} onClick={submit}>Apply</Button>
            </>}
        >
            <div className="space-y-3 pb-1">
                {CONTACT_FLAGS.map((flag) => {
                    const id = `bulk-${entityType.toLowerCase()}-${flag}`;
                    return (
                        <div key={flag} className="space-y-1.5">
                            <Label htmlFor={id}>{CONTACT_FLAG_LABELS[flag]}</Label>
                            <Select value={choices[flag]} onValueChange={(value) => setChoices((current) => ({ ...current, [flag]: value as Choice }))}>
                                <SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger>
                                <SelectContent>
                                    <SelectItem value="keep">No change</SelectItem>
                                    <SelectItem value="on">Turn on</SelectItem>
                                    <SelectItem value="off">Turn off</SelectItem>
                                </SelectContent>
                            </Select>
                        </div>
                    );
                })}
            </div>
        </StandardDialog>
    );
}
