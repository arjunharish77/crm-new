"use client";

import Link from "next/link";
import { Loader2, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { codesText } from "@/lib/communication-copy/codes";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { domainStateText } from "@/lib/communication-domains/records";
import { DnsRecordsList } from "./dns-records-list";
import { DomainStatusBadge } from "./domain-status-badge";
import type { DomainDetailView } from "./types";
import { emailSettingsHref } from "@/components/communications/email-settings-links";

// Step 3 of the wizard: progress, the next automatic check, "Check now", and, once verified, the next
// step (add a sender on this domain). UI audit 2026-12-16 (DO-01/02/03): no stale "sending isn't
// available" note, no vendor name, and drift codes in words.
// DKIM restart (14 Dec 2026, G-W6): a timed-out domain says "Verification timed out — add the
// records, then Check again"; the button reads "Check again", and "Check again" restarts verification
// at most once every 6 hours (the reply's dkimRestart says whether it did and when it can next).

const STEPS = [
    { key: "setup", label: "Domain added" },
    { key: "records", label: "DNS records ready" },
    { key: "dns", label: "Records found by our email service" },
    { key: "verified", label: "Verified" },
] as const;

function progressIndex(state: string) {
    if (state === "REQUESTED" || state === "PROVISIONING") return 0;
    if (state === "AWAITING_DNS" || state === "VERIFICATION_TIMED_OUT") return 1;
    if (state === "VERIFIED") return 3;
    if (state === "DRIFTED") return 2;
    return 0;
}

export function DomainDetail({ domain, checking, onCheck, onRequestRemoval, retrying, onRetrySetup }: {
    domain: DomainDetailView;
    checking?: boolean;
    onCheck?: () => void;
    onRequestRemoval?: () => void;
    retrying?: boolean;
    onRetrySetup?: () => void;
}) {
    const text = domainStateText(domain.state);
    const reached = progressIndex(domain.state);
    const canCheck = domain.recordsReady && ["AWAITING_DNS", "VERIFIED", "DRIFTED", "VERIFICATION_TIMED_OUT"].includes(domain.state);
    const canRemove = !["REMOVAL_REQUESTED", "REMOVED"].includes(domain.state);
    const timedOut = domain.state === "VERIFICATION_TIMED_OUT";
    const setupFailed = domain.state === "FAILED";
    const restart = domain.dkimRestart ?? null;
    return (
        <div className="min-w-0 space-y-3" data-domain-state={domain.state}>
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 space-y-1">
                    <h2 className="break-all text-sm font-semibold">{domain.displayDomain}</h2>
                    {domain.displayDomain !== domain.domain ? <p className="break-all text-xs text-muted-foreground">{domain.domain}</p> : null}
                    <p className="text-sm text-muted-foreground">Bounce subdomain: <span className="break-all">{domain.mailFromDomain}</span></p>
                </div>
                <DomainStatusBadge state={domain.state} />
            </div>

            <p className="text-sm" role="status">{text.help}</p>
            {domain.state === "VERIFIED" ? (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border p-3 text-sm" data-sending-note>
                    <p className="min-w-0">Verified. Next: add a sender on this domain.</p>
                    <Button asChild size="sm" variant="outline"><Link href={emailSettingsHref("senders")}>Add a sender</Link></Button>
                </div>
            ) : null}
            {timedOut ? (
                <div className="space-y-1 rounded-xl border p-3 text-sm" data-dkim-restart>
                    <p className="font-medium">Verification timed out — add the records, then Check again.</p>
                    {restart?.requested ? (
                        <p>Verification restarted. Our email service is checking your DNS records again for the next 72 hours.</p>
                    ) : restart?.code === "CHECK_IN_PROGRESS" ? (
                        <p className="text-muted-foreground">A check is running right now. Try Check again in a minute.</p>
                    ) : restart?.nextAllowedAt ? (
                        <p className="text-muted-foreground">Verification was restarted {restart.lastRestartAt ? formatWorkspaceDateTime(restart.lastRestartAt) : "recently"}. You can restart it again after {formatWorkspaceDateTime(restart.nextAllowedAt)}.</p>
                    ) : (
                        <p className="text-muted-foreground">Check again restarts verification. We also look every few hours and restart it once your DKIM records appear.</p>
                    )}
                </div>
            ) : null}
            {domain.driftCodes.length && domain.state === "DRIFTED" ? (
                <div className="text-sm text-muted-foreground" data-drift>
                    <p>What changed:</p>
                    <ul className="list-disc pl-5">{codesText(domain.driftCodes).map((text) => <li key={text}>{text}</li>)}</ul>
                </div>
            ) : null}

            <ol className="grid gap-2 sm:grid-cols-4" aria-label="Progress">
                {STEPS.map((step, index) => (
                    <li key={step.key} className="flex items-center gap-2 text-sm" aria-current={index === reached ? "step" : undefined}>
                        <span aria-hidden className={index <= reached ? "size-2 rounded-full bg-primary" : "size-2 rounded-full bg-muted-foreground/30"} />
                        <span className={index <= reached ? "font-medium" : "text-muted-foreground"}>{step.label}</span>
                    </li>
                ))}
            </ol>

            <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
                {domain.nextCheckAt ? <span>Next automatic check: {formatWorkspaceDateTime(domain.nextCheckAt)}</span> : null}
                {domain.lastCheckedAt ? <span>Last checked: {formatWorkspaceDateTime(domain.lastCheckedAt)}</span> : null}
            </div>

            <div className="flex flex-wrap gap-2">
                {onRetrySetup && setupFailed ? (
                    <Button type="button" onClick={onRetrySetup} disabled={retrying} data-retry-setup>
                        {retrying ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
                        Retry setup
                    </Button>
                ) : null}
                {onCheck && !setupFailed ? (
                    <Button type="button" onClick={onCheck} disabled={!canCheck || checking}>
                        {checking ? <Loader2 className="animate-spin" aria-hidden /> : <RefreshCw aria-hidden />}
                        {timedOut ? "Check again" : "Check now"}
                    </Button>
                ) : null}
                {onRequestRemoval && canRemove ? (
                    <Button type="button" variant="outline" onClick={onRequestRemoval}>Request removal</Button>
                ) : null}
            </div>

            {domain.recordsReady ? (
                <DnsRecordsList domain={domain.domain} records={domain.records} advisory={domain.advisory} />
            ) : domain.state === "REQUESTED" || domain.state === "PROVISIONING" ? (
                <p className="text-sm text-muted-foreground">The DNS records will appear here once our email service has created them, usually within a few minutes.</p>
            ) : null}
        </div>
    );
}
