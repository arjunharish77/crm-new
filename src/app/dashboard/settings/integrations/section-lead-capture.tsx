"use client";

import { useCallback, useRef, useState } from "react";
import { CheckCircle2, AlertTriangle, Eye, Send, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { StatusBadge } from "@/components/common/status-badge";
import { ErrorState } from "@/components/common/error-state";
import { FormSkeleton } from "@/components/communications/shared/form-skeleton";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Card, CardContent, CardHeader, CardTitle, CardDescription } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatWorkspaceDateTime } from "@/lib/date-format";
import { ApiBox, inboundEventStatus } from "./integrations-shared";
import { RevealedSecretValue, SECRET_MASK, useHideSecretOnLeave, type ShownSecret } from "./revealed-secret";
import type { IntegrationsSettings } from "./use-integrations-settings";

// The "lead-capture" section of Settings › Integrations, moved here from page.tsx.
// UI audit 2026-12-16: IN-10 event statuses in words (StatusBadge), sentence case, and the shared
// skeleton and inline error (same as the messaging tab, IN-13).
export function LeadCaptureSection({ s }: { s: IntegrationsSettings }) {
    const { loading, sectionState, inboundEvents, testPayload, setTestPayload, testingInbound, testResult, fetchInboundWebhookData, handleSendTestPayload, handleRetryInboundEvent, copyToClipboard } = s;
    return (
        <div className="min-w-0 space-y-4">{sectionState.inbound === 'loading' ? <FormSkeleton rows={3} label="Loading lead capture" /> : sectionState.inbound === 'error' ? <ErrorState variant="inline" title="Lead capture couldn't be loaded" description="Check your connection and try again." onRetry={fetchInboundWebhookData} /> : <>
                    <Card>
                        <CardHeader>
                            <CardTitle>Lead capture webhook</CardTitle>
                            <CardDescription>
                                Use this endpoint to push leads into your CRM from external web forms (e.g., Elementor, Typeform).
                            </CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-4">
                            <ApiBox value="/api/integrations/inbound/leads/YOUR_TENANT_ID" onCopy={copyToClipboard} />

                            <Alert>
                                <AlertTriangle className="text-status-warning-foreground" />
                                <AlertDescription>
                                    Send a POST body with at least <code>name</code>. Email, phone, company, source, and status are also accepted.
                                    Sign requests with <code>X-Webhook-Timestamp</code> (unix seconds) and <code>X-Webhook-Signature</code>
                                    (hex HMAC-SHA256 of <code>{'{timestamp}.{rawBody}'}</code> using the secret below). Requests older than 5 minutes are rejected.
                                    An optional <code>X-Idempotency-Key</code> header prevents duplicate leads on retry.
                                </AlertDescription>
                            </Alert>

                            <InboundSigningSecret s={s} />
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader>
                            <CardTitle>Test payload console</CardTitle>
                            <CardDescription>Send a real signed test request through the exact same path an external caller hits.</CardDescription>
                        </CardHeader>
                        <CardContent className="space-y-3">
                            <Textarea
                                rows={5}
                                aria-label="Test payload (JSON)"
                                className="font-mono text-xs"
                                value={testPayload}
                                onChange={(event) => setTestPayload(event.target.value)}
                            />
                            <Button variant="outline" disabled={testingInbound} onClick={handleSendTestPayload}>
                                <Send className="size-4" />
                                {testingInbound ? 'Sending…' : 'Send test payload'}
                            </Button>
                            {testResult && (
                                <Alert variant={testResult.error ? "destructive" : "info"}>
                                    {testResult.error ? <AlertTriangle /> : <CheckCircle2 />}
                                    <AlertDescription>
                                        {testResult.error ? `Failed: ${testResult.error}` : `Succeeded${testResult.result?.duplicate ? ' (duplicate, no new lead created)' : ` — lead ID ${testResult.result?.leadId}`}`}
                                        <pre className="mt-2 overflow-auto rounded bg-muted/40 p-2 text-xs">{JSON.stringify(testResult.request, null, 2)}</pre>
                                    </AlertDescription>
                                </Alert>
                            )}
                        </CardContent>
                    </Card>

                    <Card>
                        <CardHeader>
                            <CardTitle>Recent events</CardTitle>
                            <CardDescription>Every inbound request, including rejected and failed ones (dead-letter view).</CardDescription>
                        </CardHeader>
                        <CardContent>
                            {inboundEvents.length === 0 ? (
                                <p className="text-sm text-muted-foreground">No inbound events yet.</p>
                            ) : (
                                <Table>
                                    <TableHeader>
                                        <TableRow>
                                            <TableHead>Time</TableHead>
                                            <TableHead>Status</TableHead>
                                            <TableHead>Detail</TableHead>
                                            <TableHead></TableHead>
                                        </TableRow>
                                    </TableHeader>
                                    <TableBody>
                                        {inboundEvents.map((event) => (
                                            <TableRow key={event.id}>
                                                <TableCell className="whitespace-nowrap text-xs">{formatWorkspaceDateTime(event.createdAt)}</TableCell>
                                                <TableCell>
                                                    <StatusBadge {...inboundEventStatus(event.status)} />
                                                </TableCell>
                                                <TableCell className="whitespace-normal text-xs">
                                                    {event.errorMessage || (event.leadId ? `Lead ${event.leadId}` : '-')}
                                                </TableCell>
                                                <TableCell>
                                                    {event.status === 'FAILED' && (
                                                        <Button size="sm" variant="ghost" onClick={() => handleRetryInboundEvent(event.id)}>Retry</Button>
                                                    )}
                                                </TableCell>
                                            </TableRow>
                                        ))}
                                    </TableBody>
                                </Table>
                            )}
                        </CardContent>
                    </Card>
                </>}</div>
    );
}

// G5 §3.6: the signing secret is never in the page data. "Create secret"/"Rotate secret" shows the new
// one once; afterwards an admin presses Reveal (audited, 5 a minute). A shown secret is hidden again
// on Hide, when the tab is left and when the browser tab is hidden.
export function InboundSigningSecret({ s }: { s: IntegrationsSettings }) {
    const { inboundSettings, rotatingInboundSecret, handleRotateInboundSecret, handleRevealInboundSecret, copyToClipboard } = s;
    const [shown, setShown] = useState<ShownSecret | null>(null);
    const [revealing, setRevealing] = useState(false);
    const block = useRef<HTMLDivElement>(null);
    const hide = useCallback(() => setShown(null), []);
    useHideSecretOnLeave(!!shown, hide, block);
    if (!inboundSettings) return null;

    const rotate = async () => {
        const secret = await handleRotateInboundSecret();
        if (secret) setShown({ value: secret, once: true });
    };
    const reveal = async () => {
        setRevealing(true);
        try {
            const secret = await handleRevealInboundSecret();
            if (secret) setShown({ value: secret, once: false });
        } finally { setRevealing(false); }
    };

    return (
        <div ref={block} className="space-y-2 rounded-lg border p-3">
            <Label htmlFor="integrations-signing-secret-1">Signing secret</Label>
            {shown ? (
                <RevealedSecretValue id="integrations-signing-secret-1" label="Signing secret" shown={shown} onCopy={copyToClipboard} onHide={hide}
                    onceNote="Copy this secret now and paste it into the tool that sends your leads. You won't see it again here; later an admin can Reveal it, and each reveal is recorded in the audit log." />
            ) : inboundSettings.configured ? (
                <div className="flex min-w-0 items-center gap-2">
                    <Input id="integrations-signing-secret-1" readOnly type="password" value={SECRET_MASK} aria-label="Signing secret (saved, hidden)" className="font-mono text-xs" />
                    <Button type="button" variant="outline" className="min-h-11 shrink-0 sm:min-h-9" disabled={revealing} aria-busy={revealing || undefined} onClick={reveal}>
                        <Eye className="size-4" aria-hidden />Reveal
                    </Button>
                </div>
            ) : (
                <p id="integrations-signing-secret-1" className="text-xs text-muted-foreground">No secret created yet. Create one, then paste it into the tool that sends your leads.</p>
            )}
            {inboundSettings.configured && inboundSettings.lastChangedAt ? <p className="text-xs text-muted-foreground">Last changed {formatWorkspaceDateTime(inboundSettings.lastChangedAt)}.</p> : null}
            {inboundSettings.hasPreviousSecret && (
                <p className="text-xs text-muted-foreground">
                    Previous secret still valid until {inboundSettings.previousSecretExpiresAt ? formatWorkspaceDateTime(inboundSettings.previousSecretExpiresAt) : '—'}.
                </p>
            )}
            <Button type="button" variant="outline" size="sm" className="min-h-11 sm:min-h-8" disabled={rotatingInboundSecret} aria-busy={rotatingInboundSecret || undefined} onClick={rotate}>
                <RefreshCw className={rotatingInboundSecret ? 'size-4 animate-spin' : 'size-4'} aria-hidden />
                {inboundSettings.configured ? 'Rotate secret' : 'Create secret'}
            </Button>
            <p className="text-xs text-muted-foreground">The new secret is shown once. The old secret keeps working for 24 hours after a rotation. Reveal is for admins only and is recorded in the audit log.</p>
        </div>
    );
}
