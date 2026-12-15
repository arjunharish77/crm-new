import type { DnsAdvisory, DnsRecord, RecordStatus } from "@/lib/communication-domains/records";

// Shapes returned by /api/communications/domains (src/lib/server/comm-domains.ts).
export type DomainSummary = {
    id: string;
    domain: string;
    displayDomain: string;
    mailFromDomain: string;
    state: string;
    dkimStatus: string | null;
    mailFromStatus: string | null;
    verifiedAt: string | null;
    lastCheckedAt: string | null;
    nextCheckAt: string | null;
    driftCodes: string[];
    createdAt: string | null;
    sendingAvailable: false;
};

export type DomainRecordView = DnsRecord & { status: RecordStatus };

/** DKIM verification restart (timed-out domains): from GET detail and the "Check again" reply. */
export type DomainDkimRestartView = {
    lastRestartAt: string | null;
    nextAllowedAt: string | null;
    /** Only on a "Check again" reply: whether a restart was queued, and why not. */
    requested?: boolean;
    code?: string | null;
    retryAfterSeconds?: number | null;
};

export type DomainDetailView = DomainSummary & {
    recordsReady: boolean;
    records: DomainRecordView[];
    advisory: DnsAdvisory | null;
    advisoryAt: string | null;
    lastErrorCode: string | null;
    verificationStartedAt: string | null;
    removalRequestedAt: string | null;
    history: Array<{ kind: string; outcome: string; errorCode: string | null; fromState: string | null; toState: string | null; recordedAt: string | null }>;
    dkimRestart?: DomainDkimRestartView | null;
};

export type DomainListView = { enabled: true; domainLimit: number; used: number; domains: DomainSummary[] };
