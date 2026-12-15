"use client";

import { useState } from "react";
import { Button } from "@/components/ui/button";
import { CopyValueButton } from "./copy-value-button";
import { RecordStatusBadge } from "./domain-status-badge";
import { dmarcExplanation, HINT_TEXT, type AdvisoryHint, type DnsAdvisory } from "@/lib/communication-domains/records";
import type { DomainRecordView } from "./types";

// Step 2 of the wizard (p2-1 task 1.8): the exact records to add, one card each so long values wrap
// on a phone instead of scrolling sideways. Each cell has its own copy button. The Host column can
// show the short form most DNS editors want, or the full name.

const GROUP_TITLE: Record<DomainRecordView["group"], string> = {
    DKIM: "DKIM (3 CNAME records)",
    MAIL_FROM: "Bounce subdomain (1 MX and 1 TXT record)",
};

function recordLabel(record: DomainRecordView) {
    if (record.group === "DKIM") return `DKIM record ${record.key.replace("dkim-", "")}`;
    return record.type === "MX" ? "Bounce MX record" : "Bounce SPF record";
}

export function DnsRecordsList({ domain, records, advisory }: { domain: string; records: DomainRecordView[]; advisory: DnsAdvisory | null }) {
    const [fullNames, setFullNames] = useState(false);
    const groups = (["DKIM", "MAIL_FROM"] as const).map((group) => ({ group, items: records.filter((record) => record.group === group) })).filter((entry) => entry.items.length);
    return (
        <div className="min-w-0 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-muted-foreground">
                    Add these records at the company that hosts DNS for <span className="font-medium text-foreground break-all">{domain}</span>.
                    Don&apos;t change your existing MX, SPF or DMARC records.
                </p>
                <Button type="button" variant="ghost" size="sm" aria-pressed={fullNames} onClick={() => setFullNames((value) => !value)}>
                    {fullNames ? "Show short host names" : "Show full host names"}
                </Button>
            </div>
            {groups.map(({ group, items }) => (
                <section key={group} aria-label={GROUP_TITLE[group]} className="space-y-2">
                    <h3 className="text-sm font-semibold">{GROUP_TITLE[group]}</h3>
                    <ul className="space-y-2">
                        {items.map((record) => {
                            const host = fullNames ? record.name : record.relativeName;
                            const label = recordLabel(record);
                            return (
                                <li key={record.key} className="min-w-0 rounded-xl border p-3" data-record={record.key}>
                                    <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                                        <span className="text-sm font-medium">{label}</span>
                                        <RecordStatusBadge status={record.status} />
                                    </div>
                                    <dl className="grid min-w-0 gap-2 text-sm sm:grid-cols-[6rem_minmax(0,1fr)]">
                                        <dt className="text-muted-foreground">Type</dt>
                                        <dd className="font-mono">{record.type}</dd>
                                        <dt className="text-muted-foreground">Host</dt>
                                        <dd className="flex min-w-0 items-start gap-2">
                                            <code className="min-w-0 flex-1 break-all">{host}</code>
                                            <CopyValueButton value={host} label={`Copy host for ${label}`} />
                                        </dd>
                                        <dt className="text-muted-foreground">Value</dt>
                                        <dd className="flex min-w-0 items-start gap-2">
                                            <code className="min-w-0 flex-1 break-all">{record.value}</code>
                                            <CopyValueButton value={record.value} label={`Copy value for ${label}`} />
                                        </dd>
                                        {record.priority !== undefined ? (
                                            <>
                                                <dt className="text-muted-foreground">Priority</dt>
                                                <dd className="flex min-w-0 items-start gap-2">
                                                    <code className="flex-1">{record.priority}</code>
                                                    <CopyValueButton value={String(record.priority)} label={`Copy priority for ${label}`} />
                                                </dd>
                                            </>
                                        ) : null}
                                    </dl>
                                    <p className="mt-2 text-xs text-muted-foreground">{record.purpose}</p>
                                </li>
                            );
                        })}
                    </ul>
                </section>
            ))}
            <ul className="list-disc space-y-1 pl-5 text-xs text-muted-foreground">
                <li>If your DNS provider adds the domain automatically, use the short host names.</li>
                <li>Set the DKIM records to DNS only (not proxied).</li>
                <li>DNS changes can take a few hours to show. We keep checking automatically.</li>
            </ul>
            <AdvisoryHints advisory={advisory} />
        </div>
    );
}

export function AdvisoryHints({ advisory }: { advisory: DnsAdvisory | null }) {
    if (!advisory) return null;
    const hints = (advisory.hints ?? []) as AdvisoryHint[];
    return (
        <div className="space-y-2" aria-live="polite">
            {hints.map((hint) => (
                <p key={hint} role="note" className="rounded-xl border border-status-warning-foreground/30 bg-status-warning p-3 text-sm" data-hint={hint}>
                    {HINT_TEXT[hint]}
                </p>
            ))}
            {advisory.dmarc ? <p className="text-sm text-muted-foreground" data-dmarc>{dmarcExplanation(advisory.dmarc)}</p> : null}
        </div>
    );
}
