"use client";

import { useEffect, useState } from "react";
import { apiFetch } from "@/lib/api";
import { useDebouncedValue } from "@/hooks/use-debounced-value";
import { LeadStatusBadge } from "@/components/leads/lead-status";
import { DUPLICATE_DRAFT_FIELDS, type LeadDraft, type LeadDuplicateCheck } from "@/lib/lead-duplicate-check";
import { splitE164 } from "@/lib/phone-client";

/**
 * The part of the draft worth checking, as the request body: whole email addresses and phone numbers
 * only, and only `fields` (the ones the rules use) once the server has named them. "" when there is
 * nothing to check.
 */
export function duplicateDraft(draft: LeadDraft, fields: readonly string[] | null): string {
    const ready: LeadDraft = {};
    for (const name of DUPLICATE_DRAFT_FIELDS) {
        const value = typeof draft[name] === "string" ? draft[name]!.trim() : "";
        if (!value || (fields && !fields.includes(name))) continue;
        if (name === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) continue;
        if (name === "phone" && !splitE164(value)) continue;
        ready[name] = value;
    }
    // A source or status alone identifies nobody.
    return ready.name || ready.email || ready.phone || ready.company ? JSON.stringify(ready) : "";
}

const quoted = (names: string[]) => names.map((name) => `“${name}”`).join(", ");

/** What the notice says above the leads, or null when nothing matches. */
export function duplicateNoticeText(check: Pick<LeadDuplicateCheck, "rules" | "leads" | "hiddenMatch">): { title: string; lines: string[] } | null {
    if (!check.rules.length && !check.leads.length) return null;
    const blocking = check.rules.filter((rule) => rule.blocks).map((rule) => rule.name);
    const warning = check.rules.filter((rule) => !rule.blocks).map((rule) => rule.name);
    const lines: string[] = [];
    if (blocking.length) lines.push(`Your workspace doesn't allow this duplicate (rule ${quoted(blocking)}), so it can't be saved as it is.`);
    else if (warning.length) lines.push(`You can still save it. It will be marked as a possible duplicate (rule ${quoted(warning)}).`);
    if (check.hiddenMatch) lines.push("There is a matching lead you can't open.");
    return { title: blocking.length ? "This lead already exists" : check.leads.length > 1 ? "These may already be this lead" : "This may already be a lead", lines };
}

// While a lead is being created: says at once what the workspace's duplicate rules will say on save,
// and names the matching leads this person can open.
export function DuplicateLeadNotice({ draft }: { draft: LeadDraft }) {
    const [found, setFound] = useState<{ key: string; check: LeadDuplicateCheck } | null>(null);
    const current = duplicateDraft(draft, found?.check.fields ?? null);
    const key = useDebouncedValue(current, 500);
    const foundKey = found?.key;

    useEffect(() => {
        if (!key || foundKey === key) return;
        const controller = new AbortController();
        apiFetch<LeadDuplicateCheck>("/leads/duplicate-check", { method: "POST", body: key, signal: controller.signal })
            .then((check) => { if (!controller.signal.aborted) setFound({ key: duplicateDraft(JSON.parse(key), check.fields), check }); })
            .catch(() => undefined); // Only a hint: the save still checks.
        return () => controller.abort();
    }, [key, foundKey]);

    const check = current && found?.key === current ? found.check : null;
    const notice = check ? duplicateNoticeText(check) : null;
    return (
        <div aria-live="polite">
            {check && notice ? (
                <div className="mt-2 rounded-md border border-status-warning bg-status-warning px-3 py-2 text-sm text-status-warning-foreground">
                    <p className="font-medium">{notice.title}</p>
                    {notice.lines.map((line) => <p key={line} className="mt-1">{line}</p>)}
                    {check.leads.length ? (
                        <ul className="mt-1 space-y-1">
                            {check.leads.map((lead) => (
                                <li key={lead.id} className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                    <a href={`/dashboard/leads/${lead.id}`} target="_blank" rel="noopener noreferrer" className="font-medium underline underline-offset-2">{lead.name}<span className="sr-only"> (opens in a new tab)</span></a>
                                    {lead.status ? <LeadStatusBadge value={lead.status} /> : null}
                                    <span>{[lead.ownerShown ? lead.ownerName ?? "Unassigned" : null, lead.same ? `same ${lead.same}` : null].filter(Boolean).join(" · ")}</span>
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            ) : null}
        </div>
    );
}
