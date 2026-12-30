"use client";

import { useId, type ReactNode } from "react";
import { Copy, Phone, Mail, MessageSquareText, Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { cn } from "@/lib/utils";
import { humanizeEnum, type StatusTone } from "@/lib/display/status";

// G5 §3.6: never the secret itself; it is shown once at create/rotate, then only through Reveal.
export interface InboundWebhookSettings {
    configured: boolean;
    lastChangedAt: string | null;
    hasPreviousSecret: boolean;
    previousSecretExpiresAt: string | null;
    isActive: boolean;
}


export interface InboundWebhookEvent {
    id: string;
    idempotencyKey: string | null;
    status: 'ACCEPTED' | 'DUPLICATE' | 'REJECTED' | 'FAILED';
    payload: any;
    leadId: string | null;
    errorMessage: string | null;
    createdAt: string;
}


// UI audit 2026-12-16 (IN-10): inbound lead-capture statuses in words, as a StatusBadge.
export const INBOUND_EVENT_STATUS: Record<string, { label: string; tone: StatusTone }> = {
    ACCEPTED: { label: 'Accepted', tone: 'success' },
    DUPLICATE: { label: 'Duplicate', tone: 'neutral' },
    REJECTED: { label: 'Rejected', tone: 'warning' },
    FAILED: { label: 'Failed', tone: 'danger' },
};
export function inboundEventStatus(status: string) {
    return INBOUND_EVENT_STATUS[status] ?? { label: humanizeEnum(status) || '—', tone: 'neutral' as const };
}


export interface ConnectorHealthCheck {
    key: string;
    label: string;
    status: 'ok' | 'degraded' | 'error' | 'not_configured';
    detail?: string;
    latencyMs?: number;
}

// UI audit 2026-12-16 (IN-11): connector health in words, and the Integrations tab that sets each
// connector up (only the ones a workspace admin configures here; database, Redis, queues, ML and
// storage are run by Unnatify).
export const CONNECTOR_HEALTH_STATUS: Record<ConnectorHealthCheck['status'], { label: string; tone: StatusTone }> = {
    ok: { label: 'Working', tone: 'success' },
    degraded: { label: 'Needs attention', tone: 'warning' },
    error: { label: 'Not working', tone: 'danger' },
    not_configured: { label: 'Not set up', tone: 'neutral' },
};
export function connectorHealthStatus(status: string) {
    return CONNECTOR_HEALTH_STATUS[status as ConnectorHealthCheck['status']] ?? { label: humanizeEnum(status) || '—', tone: 'neutral' as const };
}
export type IntegrationSectionId = 'webhooks' | 'lead-capture' | 'imports' | 'phone-system' | 'messaging' | 'external-push' | 'health';
export function connectorFixSection(key: string): IntegrationSectionId | null {
    if (key.startsWith('channel_')) return 'messaging';
    if (key === 'telephony') return 'phone-system';
    if (key === 'webhooks') return 'webhooks';
    return null;
}


export interface Webhook {
    phoneFormat?: string;
    id: string;
    name: string;
    url: string;
    events: string[];
    isActive: boolean;
    secret?: string;
    rateLimitPerMinute?: number;
}


export interface WebhookDelivery {
    id: string;
    eventType: string;
    status: 'PENDING' | 'SENDING' | 'DELIVERED' | 'FAILED' | 'CANCELLED';
    retryCount: number;
    httpStatus: number | null;
    responseBody: string | null;
    error: string | null;
    createdAt: string;
    processedAt: string | null;
}


export const WEBHOOK_EVENT_OPTIONS = [
    'LEAD_CREATED', 'LEAD_UPDATED', 'OPPORTUNITY_CREATED', 'OPPORTUNITY_UPDATED', 'STAGE_CHANGED', 'ACTIVITY_CREATED', 'ACTIVITY_UPDATED',
    'TASK_CREATED', 'TASK_UPDATED',
    'CASE_CREATED', 'CASE_ASSIGNED', 'CASE_UPDATED', 'CASE_COMMENTED', 'CASE_RESOLVED', 'CASE_REOPENED', 'CASE_STATUS_CHANGED', 'CASE_SLA_WARNING', 'CASE_SLA_BREACHED',
    'COMMUNICATION_SENT', 'COMMUNICATION_FAILED',
];


// UI audit 2026-12-16 (IN-10): "LEAD_CREATED" -> "Lead created", "CASE_SLA_WARNING" -> "Case SLA warning".
// The code itself is what a receiver sees as eventType, so screens keep it as a tooltip.
export function webhookEventLabel(event: string): string {
    return humanizeEnum(event) || event;
}


export interface ImportJob {
    id: string;
    module: string;
    filePath?: string | null;
    status: string;
    /** `undone`: how many of the created records "Undo" has moved to the recycle bin. */
    stats: { total: number; processed: number; created: number; updated: number; skipped: number; failed: number; undone?: number };
    errors?: { row: number; message: string }[];
    createdAt: string;
    /** Prepared by an AI app: which one, and what it would do. It waits until a person starts it. */
    prepared?: { app: string; add: number; skip: number; fail?: number } | null;
    preparedBy?: string | null;
}


export interface ImportTemplate {
    id: string;
    name: string;
    module: string;
    mapping: { fields?: { source: string; target: string }[] };
    duplicateMode: 'SKIP' | 'UPDATE' | 'CREATE';
}


export interface ImportPreview {
    total: number;
    wouldCreate: number;
    wouldUpdate: number;
    wouldSkip: number;
    wouldFail: number;
    isDestructive: boolean;
    sampleErrors: { row: number; message: string }[];
    // Every row that won't be imported, by reason, with a few example rows (25 Dec 2026).
    failReasons?: { reason: string; count: number; examples: { row: number; message: string }[] }[];
    flagCellsSkipped?: number;
    // Phones written without "+" read as international numbers (21 Dec 2026).
    phonesReadAsInternational?: number;
    sampleWarnings?: { row: number; message: string }[];
}


export const ACTIVE_IMPORT_STATUSES = new Set(['QUEUED', 'PROCESSING', 'PENDING_APPROVAL']);


export const IMPORT_STATUS_CLASSNAMES: Record<string, string> = {
    COMPLETED: 'border-status-success bg-status-success text-status-success-foreground',
    QUEUED: 'border-status-info bg-status-info text-status-info-foreground',
    PROCESSING: 'border-status-info bg-status-info text-status-info-foreground',
    PENDING_APPROVAL: 'border-status-warning bg-status-warning text-status-warning-foreground',
    COMPLETED_WITH_ERRORS: 'border-status-warning bg-status-warning text-status-warning-foreground',
    FAILED: 'border-destructive/30 bg-destructive/10 text-destructive',
    CANCELLED: 'border-muted bg-muted text-muted-foreground',
    REJECTED: 'border-destructive/30 bg-destructive/10 text-destructive',
};


export interface CallLog {
    id: string;
    provider: string;
    direction: string;
    fromNumber?: string;
    toNumber?: string;
    status: string;
    duration?: number;
    ringSeconds?: number | null;
    hasRecording?: boolean;
    startedAt: string;
}


export type CommunicationChannel = 'EMAIL' | 'WHATSAPP' | 'SMS';


export interface CommunicationProvider {
    id?: string;
    name: string;
    channel: CommunicationChannel;
    providerType: string;
    isActive: boolean;
    defaultFromName?: string;
    defaultFromAddress?: string;
    publicConfig?: Record<string, any>;
    secretConfig?: Record<string, any>;
    rateLimitPerMinute?: number;
    // This connector's own delivery-webhook address (admin settings only, G5 §3.6): lists carry only
    // whether it exists and the URL with its token masked. The full URL arrives once in the answer
    // that creates the connector (or replaces the URL), and otherwise only through the audited reveal.
    webhookConfigured?: boolean;
    webhookUrlMasked?: string | null;
    webhookUrl?: string | null;
}


export interface CommunicationTemplate {
    id?: string;
    name: string;
    channel: CommunicationChannel;
    category: string;
    subject?: string;
    body: string;
    tokens?: string[];
    /** `sms`: the template's ids on the DLT portal and in MSG91 (sms-template-fields.tsx). */
    metadata?: Record<string, any>;
    isActive: boolean;
    version?: number;
    locale?: string;
    approvalStatus?: TemplateApprovalStatus;
    approvedAt?: string | null;
    createdBy?: string | null;
    createdAt?: string;
    updatedAt?: string;
    /** IN-02: "plain" here; blocks / rich_text / html are designed (and approved) in Communications › Templates. */
    editorType?: string | null;
}

/** IN-02 (21 Dec 2026): a designed email template is edited and approved in Communications › Templates. */
export function isDesignedTemplate(template: Pick<CommunicationTemplate, "editorType">): boolean {
    return !!template.editorType && template.editorType !== "plain";
}


export type TemplateApprovalStatus = 'DRAFT' | 'PENDING_APPROVAL' | 'APPROVED' | 'REJECTED';


export interface CommunicationOutboxItem {
    id: string;
    channel: CommunicationChannel;
    recipientAddress: string;
    subject?: string;
    status: string;
    attempts: number;
    error?: string;
    createdAt: string;
}


export const IMPORT_FIELDS = {
    LEAD: [
        { key: 'name', label: 'Lead name', required: true },
        { key: 'email', label: 'Email' },
        { key: 'phone', label: 'Phone' },
        { key: 'company', label: 'Company' },
        { key: 'source', label: 'Source' },
        { key: 'status', label: 'Status' },
        // P3 WP-3M: true/false, yes/no or 1/0; blank = unchanged (false for a new lead). Imports only turn a flag on.
        { key: 'doNotEmail', label: 'Do not email' },
        { key: 'doNotCall', label: 'Do not call' },
        { key: 'doNotSms', label: 'Do not SMS' },
        { key: 'doNotWhatsapp', label: 'Do not WhatsApp' },
    ],
    OPPORTUNITY: [
        { key: 'title', label: 'Opportunity title', required: true },
        { key: 'leadId', label: 'Lead ID', required: true },
        { key: 'opportunityTypeId', label: 'Opportunity type ID', required: true },
        { key: 'stageId', label: 'Stage ID' },
        { key: 'amount', label: 'Amount' },
        { key: 'expectedCloseDate', label: 'Expected close date' },
        { key: 'priority', label: 'Priority' },
        // The flags live on the lead: these columns are applied to the opportunity's linked lead.
        { key: 'doNotEmail', label: 'Do not Email (linked lead)' },
        { key: 'doNotCall', label: 'Do not Call (linked lead)' },
        { key: 'doNotSms', label: 'Do not SMS (linked lead)' },
        { key: 'doNotWhatsapp', label: 'Do not WhatsApp (linked lead)' },
    ],
    ACTIVITY: [
        { key: 'typeId', label: 'Activity type ID', required: true },
        { key: 'leadId', label: 'Lead ID' },
        { key: 'opportunityId', label: 'Opportunity ID' },
        { key: 'outcome', label: 'Outcome' },
        { key: 'notes', label: 'Notes' },
        { key: 'dueAt', label: 'Due at' },
    ],
};


export interface ExternalIntegration {
    id?: string;
    name: string;
    targetSystem: string;
    /** From the server: always masked (src/lib/url-masking.ts). In the draft: the URL being typed. */
    endpointUrl: string;
    /** From the server: the saved URL could not be opened (wrong or retired key); it must be typed again. */
    endpointUrlUnreadable?: boolean;
    httpMethod: string;
    authType: 'NONE' | 'API_KEY_HEADER' | 'API_KEY_QUERY' | 'BEARER' | 'BASIC';
    config: {
        payloadTemplate: string;
        phoneFormat?: string;
        apiKeyHeaderName?: string;
        apiKeyQueryParamName?: string;
    };
    secretConfig?: {
        apiKey?: string;
        bearerToken?: string;
        basicUsername?: string;
        basicPassword?: string;
    };
    isActive: boolean;
}


export const DEFAULT_EXTERNAL_INTEGRATION: ExternalIntegration = {
    name: '',
    targetSystem: '',
    endpointUrl: '',
    httpMethod: 'POST',
    authType: 'NONE',
    config: { payloadTemplate: '{\n  "name": "{{lead.name}}",\n  "email": "{{lead.email}}",\n  "phone": "{{lead.phone}}"\n}' },
    secretConfig: {},
    isActive: true,
};


// Radix Select rejects an empty-string item value, so "no selection" is
// represented with this sentinel and translated back to '' at the call site.
export const NONE_VALUE = '__none__';

export const CHANNELS: { value: CommunicationChannel; label: string; icon: typeof Mail }[] = [
    { value: 'EMAIL', label: 'Email', icon: Mail },
    { value: 'WHATSAPP', label: 'WhatsApp', icon: MessageSquareText },
    { value: 'SMS', label: 'SMS', icon: Send },
];


export function parseCsv(text: string) {
    const rows: string[][] = [];
    // Where each row stands in the file, empty rows counted, as a spreadsheet numbers them.
    const lines: number[] = [];
    let line = 1;
    let current = '';
    let row: string[] = [];
    let quoted = false;

    for (let i = 0; i < text.length; i += 1) {
        const char = text[i];
        const next = text[i + 1];
        if (char === '"' && quoted && next === '"') {
            current += '"';
            i += 1;
        } else if (char === '"') {
            quoted = !quoted;
        } else if (char === ',' && !quoted) {
            row.push(current.trim());
            current = '';
        } else if ((char === '\n' || char === '\r') && !quoted) {
            if (char === '\r' && next === '\n') i += 1;
            row.push(current.trim());
            if (row.some(Boolean)) { rows.push(row); lines.push(line); }
            line += 1;
            row = [];
            current = '';
        } else {
            current += char;
        }
    }

    row.push(current.trim());
    if (row.some(Boolean)) { rows.push(row); lines.push(line); }
    const headers = rows[0] ?? [];
    return {
        headers,
        lines: lines.slice(1),
        rows: rows.slice(1).map((values) => Object.fromEntries(headers.map((header, index) => [header, values[index] ?? '']))),
    };
}


export function ApiBox({ value, onCopy }: { value: string; onCopy: (text: string) => void }) {
    return (
        <div className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md bg-muted p-3">
            <span className="break-all font-mono text-[0.8rem]">{value}</span>
            <Button aria-label="Copy" variant="ghost" size="icon" onClick={() => onCopy(value)}>
                <Copy className="size-4" />
            </Button>
        </div>
    );
}


export function FieldInput({
    label,
    value,
    onChange,
    type = 'text',
    disabled = false,
    className,
    placeholder,
    hint,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    type?: string;
    disabled?: boolean;
    className?: string;
    placeholder?: string;
    /** Short help shown under the field (linked with aria-describedby). */
    hint?: ReactNode;
}) {
    const id = useId();
    const hintId = `${id}-hint`;
    return (
        <div className={cn('min-w-0 space-y-1.5', className)}>
            <Label htmlFor={id}>{label}</Label>
            <Input id={id} type={type} value={value} disabled={disabled} placeholder={placeholder} aria-describedby={hint ? hintId : undefined} onChange={(event) => onChange(event.target.value)} />
            {hint && <div id={hintId} className="text-xs text-muted-foreground">{hint}</div>}
        </div>
    );
}


export function FieldTextarea({
    label,
    value,
    onChange,
    rows = 4,
    className,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    rows?: number;
    className?: string;
}) {
    const id = useId();
    return (
        <div className={cn('space-y-1.5', className)}>
            <Label htmlFor={id}>{label}</Label>
            <Textarea id={id} rows={rows} value={value} onChange={(event) => onChange(event.target.value)} className="font-mono text-sm" />
        </div>
    );
}
